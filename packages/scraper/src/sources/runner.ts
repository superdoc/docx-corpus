import {
  ExtractionMissing,
  isTransientDbError,
  publish,
  type PublicationRetry,
  PublicationLeak,
} from "@docx-corpus/shared";
import { documentKeys, promotionCopies } from "@docx-corpus/shared/storage/keys";
import { createDbGuard, guardCaptureStore, guardPromotions } from "../db-retry";
import { originalFilename } from "../filename";
import type { RetryGuard } from "../retry";
import { createStoreGuard, isTransientStoreError } from "../store-retry";
import {
  type CaptureStore,
  type CaptureWrite,
  type DocumentPromotions,
  isSettled,
  type PriorCapture,
  type PriorCaptures,
  publishableDuplicates,
  storedPublicly,
} from "./capture-store";
import {
  type Candidate,
  type FetchOutcome,
  type Locator,
  type Page,
  type ReadySource,
  type SourceAdapter,
  type SourceContext,
  type SourceStorage,
  type UrlSkip,
} from "./types";

export interface RunOptions {
  store: CaptureStore & DocumentPromotions;
  context: SourceContext;
  collections?: readonly string[];
  refresh?: boolean;
  retryFailed?: boolean;
  storeGuard?: RetryGuard;
  dbGuard?: RetryGuard;
  publicationRetry?: Partial<PublicationRetry>;
  onProgress?: (progress: {
    collection: string;
    reviewed: number;
    pages: number;
    tally: RunTally;
  }) => void;
  onCollection?: (collection: string, status: CollectionRun["status"], tally: RunTally) => void;
}

export interface RunTally {
  stored: number;
  duplicate: number;
  removed: number;
  skipped: number;
  failed: number;
  interrupted: number;
}

export interface CollectionRun {
  collection: string;
  status: "complete" | "incomplete" | "done-before" | "not-ready" | "stopped";
  detail?: string;
  tally: RunTally;
  unlisted?: number;
  deletedUpstream?: number;
}

const emptyTally = (): RunTally => ({
  stored: 0,
  duplicate: 0,
  removed: 0,
  skipped: 0,
  failed: 0,
  interrupted: 0,
});

function shouldFetch(here: PriorCapture | undefined, retryFailed: boolean): boolean {
  if (here === undefined || here.outcome === "skipped") return true;
  if (isSettled(here.outcome)) return false;
  return here.outcome === "interrupted" || (retryFailed && here.retryable);
}

export type NextStep = "fetch" | "leave" | "captured elsewhere";

export function nextStep(
  prior: PriorCaptures,
  itemKey: string,
  urlSkip: UrlSkip,
  retryFailed: boolean,
): NextStep {
  const here = prior.here.get(itemKey);
  if (!shouldFetch(here, retryFailed)) return "leave";
  const unseen = here === undefined || here.outcome === "skipped";
  const elsewhere = prior.elsewhere.get(itemKey);
  if (urlSkip === "source" && unseen && elsewhere && isSettled(elsewhere.outcome)) {
    return "captured elsewhere";
  }
  return "fetch";
}

interface Pooled<R> {
  results: R[];
  errors: unknown[];
}

const CAPTURE_BATCH = 100;
const PUBLICATION_CONCURRENCY = 4;
const PROMOTION_PAGE = 100;
const DELETION_PAGE = 5000;

export class PublicationUnconfirmed extends Error {
  override name = "PublicationUnconfirmed";

  constructor(readonly ids: readonly string[]) {
    super(
      `the database could not confirm that ${ids.join(", ")} ${ids.length === 1 ? "is" : "are"} public, so no public file was left for ${ids.length === 1 ? "it" : "them"}; run the source again or \`corpus publish --repair --apply\` once it answers`,
    );
  }
}

class StoredFileMissing extends Error {
  override name = "StoredFileMissing";

  constructor(id: string) {
    super(
      `neither ${documentKeys(id, "private").document} nor ${documentKeys(id, "public").document} exists, so restore the file or take the document down`,
    );
  }
}

export class PublicationFailed extends Error {
  override name = "PublicationFailed";

  constructor(
    readonly ids: readonly string[],
    cause: unknown,
  ) {
    const related: unknown[] = cause instanceof AggregateError ? cause.errors : [];
    const details = [cause, ...related]
      .map((err) => (err instanceof Error ? err.message : String(err)))
      .join(". ");
    const rerunHelps = ![cause, ...related].some(
      (err) => err instanceof PublicationLeak || err instanceof ExtractionMissing,
    );
    super(
      `could not publish the files of ${ids.join(", ")}: ${details}. The database may list ${ids.length === 1 ? "it" : "them"} as public without ${ids.length === 1 ? "its" : "their"} public files; run ${rerunHelps ? "the source again or " : ""}\`corpus publish --repair --apply\`${cause instanceof ExtractionMissing || cause instanceof StoredFileMissing || cause instanceof AggregateError ? "" : " once R2 answers"}`,
      { cause },
    );
  }
}

interface Publisher {
  storage: SourceStorage;
  promotions: Pick<
    DocumentPromotions,
    "isPublic" | "committedExtraction" | "committedPublication" | "settlePublications"
  >;
  storeGuard: RetryGuard;
  retry?: Partial<PublicationRetry>;
}

async function publishKept(
  ids: readonly string[],
  { storage, promotions, storeGuard, retry }: Publisher,
) {
  const copied: string[] = [];
  const { results, errors } = await pooled(
    ids,
    PUBLICATION_CONCURRENCY,
    () => false,
    async (id) => {
      const extraction = await promotions.committedExtraction(id);
      const published = documentKeys(id, "public").document;
      const exists = () => storeGuard.run(() => storage.exists(published));
      const { state, written } = await publish(
        id,
        promotionCopies(id, extraction),
        {
          db: promotions,
          storage: {
            copy: (from, to) => storeGuard.run(() => storage.copy(from, to)),
            delete: (key) => storeGuard.run(() => storage.delete(key)),
          },
          ...(retry === undefined ? {} : { retry }),
        },
        extraction,
      ).catch(async (err: unknown) => {
        if (!(err instanceof ExtractionMissing)) throw err;
        if (!(await exists())) throw new StoredFileMissing(id);
        copied.push(id);
        throw err;
      });
      if (state === "unconfirmed") throw new PublicationUnconfirmed([id]);
      if (state === "published" && !written.includes(published) && !(await exists())) {
        throw new StoredFileMissing(id);
      }
      copied.push(id);
      return id;
    },
  );
  const settling = promotions.settlePublications(copied);
  if (errors.length === 0) return settling;
  await settling.catch(() => {});
  const settled = new Set(results);
  const pending = ids.filter((id) => !settled.has(id));
  if (errors.every((err) => err instanceof PublicationUnconfirmed)) {
    throw new PublicationUnconfirmed(pending);
  }

  const leak = errors.some((err) => err instanceof PublicationLeak);
  if (
    !leak &&
    (errors.length === 1 ||
      errors.every((err) => isTransientDbError(err) || isTransientStoreError(err)))
  ) {
    throw new PublicationFailed(pending, errors[0]);
  }
  const summary = leak ? "public files may still need removal" : "multiple publication errors";
  throw new PublicationFailed(pending, new AggregateError(errors, summary));
}

interface Promoter extends Publisher {
  promotions: DocumentPromotions;
  signal: AbortSignal;
}

async function promoteEach(pending: readonly string[], promoter: Promoter) {
  const { storage, promotions, storeGuard, signal } = promoter;
  for (const id of pending) {
    if (signal.aborted) return;
    const kept = documentKeys(id, "private").document;
    const published = documentKeys(id, "public").document;
    const stored = await storeGuard.run(
      async () => (await storage.exists(kept)) || storage.exists(published),
    );
    if (!stored) continue;
    const result = await promotions.promoteDocument(id);
    if (result === "promoted") await publishKept([id], promoter);
    if (result === "public") await publishIfOwed([id], promoter);
  }
}

async function publishIfOwed(ids: readonly string[], promoter: Promoter) {
  const owed = new Set(await promoter.promotions.owedAmong(ids));
  if (owed.size === 0) return;
  await publishKept(
    ids.filter((id) => owed.has(id)),
    promoter,
  );
}

async function publishOwed(promoter: Promoter) {
  const { promotions, signal } = promoter;
  while (!signal.aborted) {
    const owed = await promotions.owedPublications(PROMOTION_PAGE);
    if (owed.length === 0) return;
    await publishKept(owed, promoter);
  }
}

async function promoteKeptCopies(promoter: Promoter) {
  const { promotions, signal } = promoter;
  let after = "";
  for (;;) {
    const pending = await promotions.pendingPromotions(PROMOTION_PAGE, after);
    await promoteEach(pending, promoter);
    if (signal.aborted) return;
    const last = pending.at(-1);
    if (last === undefined || pending.length < PROMOTION_PAGE) return;
    after = last;
  }
}

async function pooled<T, R>(
  items: readonly T[],
  size: number,
  stopped: () => boolean,
  work: (item: T) => Promise<R>,
): Promise<Pooled<R>> {
  const results: R[] = [];
  const errors: unknown[] = [];
  let next = 0;
  const lane = async () => {
    while (errors.length === 0 && !stopped() && next < items.length) {
      const item = items[next++];
      if (item === undefined) continue;
      try {
        results.push(await work(item));
      } catch (err) {
        errors.push(err);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(size, items.length)) }, lane));
  return { results, errors };
}

async function checkHeldItems(
  store: CaptureStore,
  source: SourceAdapter<Locator>["id"],
  collection: string,
  reasonFor: (itemKey: string) => string | undefined,
  signal: AbortSignal,
): Promise<number> {
  let deleted = 0;
  let after = "";
  while (!signal.aborted) {
    const held = await store.heldItems(source, collection, DELETION_PAGE, after);
    const last = held.at(-1);
    if (last === undefined) break;
    const checks = held.map((itemKey) => ({ itemKey, reason: reasonFor(itemKey) ?? null }));
    await store.recordDeletionChecks(source, checks);
    deleted += checks.filter((check) => check.reason !== null).length;
    after = last;
  }
  return deleted;
}

async function collectionRun<L extends Locator>(
  adapter: SourceAdapter<L>,
  collection: string,
  {
    store,
    context: ctx,
    refresh = false,
    retryFailed = false,
    storeGuard,
    promoteDuplicates,
    publishStored,
    onProgress,
  }: Omit<RunOptions, "store"> & {
    store: CaptureStore;
    storeGuard: RetryGuard;
    promoteDuplicates: (ids: readonly string[]) => Promise<void>;
    publishStored: (ids: readonly string[]) => Promise<void>;
  },
): Promise<CollectionRun> {
  const tally = emptyTally();
  const version = adapter.enumeratorVersion;
  const state = await store.collectionState(adapter.id, collection);
  const sameVersion = state?.version === version;
  const completed = sameVersion && state.completedAt !== null;
  if (completed && !refresh && !retryFailed) {
    return { collection, status: "done-before", tally };
  }
  const prepared = (await adapter.prepare?.(collection, ctx)) ?? { ready: true };
  if (!prepared.ready) return { collection, status: "not-ready", detail: prepared.reason, tally };
  const deletions = await adapter.deletions?.(ctx);
  const deletedUpstream = deletions
    ? await checkHeldItems(
        store,
        adapter.id,
        collection,
        (itemKey) => deletions.reasonFor(itemKey),
        ctx.signal,
      )
    : 0;
  const notes = {
    ...(deletedUpstream === 0 ? {} : { deletedUpstream }),
    ...(deletions === null
      ? { detail: "The source listed no deletions, so stored files were not checked for them" }
      : {}),
  };
  if (completed) await store.saveCursor(adapter.id, collection, version, state.cursor);

  const base = (candidate: Candidate<L>) => ({
    source: adapter.id,
    collection,
    itemKey: candidate.itemKey,
    publishable: adapter.publishable(candidate),
    locator: candidate.locator,
    ...(candidate.sourceUrl === undefined ? {} : { sourceUrl: candidate.sourceUrl }),
    ...(candidate.provenanceUrl === undefined ? {} : { provenanceUrl: candidate.provenanceUrl }),
    ...(candidate.expected === undefined ? {} : { expected: candidate.expected }),
    ...(candidate.license === undefined ? {} : { license: candidate.license }),
    ...(candidate.capturedAt === undefined ? {} : { capturedAt: candidate.capturedAt }),
  });

  const fetcher = adapter.open(ctx);

  const settle = async (candidate: Candidate<L>, outcome: FetchOutcome): Promise<CaptureWrite> => {
    const row = base(candidate);
    switch (outcome.kind) {
      case "invalid":
        return {
          ...row,
          outcome: "failed",
          failureReason: outcome.reason,
          detail: outcome.detail,
          sizeBytes: outcome.sizeBytes,
        };
      case "failed":
      case "interrupted":
        return {
          ...row,
          outcome: outcome.kind,
          failureReason: outcome.reason,
          detail: outcome.detail,
        };
      case "docx":
        break;
    }
    const { sha256, sizeBytes, repair } = outcome;
    const found = { ...row, sha256, sizeBytes, ...(repair === undefined ? {} : { repair }) };
    const unrecorded = (err: unknown): CaptureWrite => {
      if (!isTransientDbError(err)) throw err;
      const detail = err instanceof Error ? err.message : String(err);
      return { ...found, outcome: "interrupted", failureReason: "record_failed", detail };
    };
    let removal: Awaited<ReturnType<CaptureStore["removedContent"]>>;
    let existing: Awaited<ReturnType<CaptureStore["findDocument"]>>;
    try {
      removal = await store.removedContent(sha256);
      existing = removal ? null : await store.findDocument(sha256);
    } catch (err) {
      await outcome.discard().catch(() => {});
      return unrecorded(err);
    }
    if (removal) {
      await outcome.discard();
      return { ...found, outcome: "removed", detail: removal.reason };
    }
    if (existing) {
      await outcome.discard();
      return { ...found, outcome: "duplicate", documentId: existing.id };
    }
    const key = documentKeys(sha256, "private").document;
    try {
      await storeGuard.run(() => outcome.save(key));
    } catch (err) {
      if (!isTransientStoreError(err)) throw err;
      await outcome.discard().catch(() => {});
      const detail = err instanceof Error ? err.message : String(err);
      return { ...found, outcome: "interrupted", failureReason: "store_failed", detail };
    }
    const url = candidate.sourceUrl ?? "";
    const filename =
      candidate.filename ??
      (url === "" && outcome.contentDisposition === undefined
        ? undefined
        : originalFilename(url, outcome.contentDisposition));
    let inserted: boolean;
    try {
      inserted = await store.insertDocument({
        id: sha256,
        source: adapter.id,
        collection,
        sizeBytes,
        ...(candidate.sourceUrl === undefined ? {} : { sourceUrl: candidate.sourceUrl }),
        ...(filename === undefined ? {} : { filename }),
        ...outcome.digests,
      });
    } catch (err) {
      return unrecorded(err);
    }
    if (!inserted) return { ...found, outcome: "duplicate", documentId: sha256 };
    return {
      ...found,
      outcome: "stored",
      documentId: sha256,
      ...(filename === undefined ? {} : { filename }),
    };
  };

  const count = (write: CaptureWrite) => {
    tally[write.outcome]++;
  };

  const processBatch = async (candidates: Candidate<L>[], prior: PriorCaptures) => {
    const writes: CaptureWrite[] = [];
    const todo: Candidate<L>[] = [];
    for (const candidate of candidates) {
      const step = nextStep(prior, candidate.itemKey, adapter.urlSkip, retryFailed);
      if (step === "leave") continue;
      if (step === "captured elsewhere") {
        writes.push({
          ...base(candidate),
          outcome: "skipped",
          detail: "captured in another collection",
        });
        continue;
      }
      todo.push(candidate);
    }
    const removed = await store.removedItems(
      adapter.id,
      todo.map((c) => ({
        itemKey: c.itemKey,
        urls: c.sourceUrl === undefined ? [] : [c.sourceUrl],
      })),
    );
    const fetchable = todo.filter((candidate) => {
      const removal = removed.get(candidate.itemKey);
      if (removal !== undefined) {
        writes.push({ ...base(candidate), outcome: "removed", detail: removal.reason });
        return false;
      }
      const deletion = deletions?.reasonFor(candidate.itemKey, candidate.locator);
      if (deletion !== undefined) {
        writes.push({ ...base(candidate), outcome: "skipped", detail: deletion });
        return false;
      }
      return true;
    });
    const { results, errors } = await pooled(
      fetchable,
      fetcher.concurrency,
      () => ctx.signal.aborted,
      async (candidate) => settle(candidate, await fetcher.fetch(candidate, ctx.signal)),
    );
    writes.push(...results);
    if (writes.length > 0) await store.recordCaptures(writes);
    await publishStored(storedPublicly(writes));
    await promoteDuplicates(publishableDuplicates(writes));
    if (errors.length > 0) throw errors[0];
    writes.forEach(count);
    return results.length === fetchable.length && !results.some((w) => w.outcome === "interrupted");
  };

  let reviewed = 0;
  let savedPages = 0;
  const progress = () =>
    onProgress?.({ collection, reviewed, pages: savedPages, tally: { ...tally } });
  let pages: AsyncIterator<Page<L>> | undefined;
  try {
    await fetcher.preflight?.();
    const cursor = sameVersion ? state.cursor : null;
    if (cursor === null) await store.startListing(adapter.id, collection);
    pages = adapter.enumerate(collection, cursor, ctx)[Symbol.asyncIterator]();
    for (;;) {
      let next: IteratorResult<Page<L>>;
      try {
        next = await pages.next();
      } catch (err) {
        if (ctx.signal.aborted && err === ctx.signal.reason) {
          return { collection, status: "stopped", tally, ...notes };
        }
        throw err;
      }
      if (next.done) break;
      const page = next.value;
      const candidates = page.candidates;
      const prior = await store.priorCaptures(
        adapter.id,
        collection,
        candidates.map((c) => c.itemKey),
      );
      let finished = true;
      for (let i = 0; i < candidates.length; i += CAPTURE_BATCH) {
        if (ctx.signal.aborted) {
          finished = false;
          break;
        }
        const batch = candidates.slice(i, i + CAPTURE_BATCH);
        const complete = await processBatch(batch, prior);
        if (complete || !ctx.signal.aborted) {
          reviewed += batch.length;
          if (i + batch.length < candidates.length) progress();
        }
        if (!complete) finished = false;
      }
      const aborted = ctx.signal.aborted;
      if (!aborted || finished) {
        await store.saveCursor(adapter.id, collection, version, page.cursor);
        savedPages++;
        progress();
      }
      if (aborted && !(finished && page.cursor === null)) {
        return { collection, status: "stopped", tally, ...notes };
      }
    }
  } finally {
    fetcher.stop?.();
    await pages?.return?.();
  }
  if ((await store.interruptedCount(adapter.id, collection)) > 0) {
    await store.saveCursor(adapter.id, collection, version, null);
    return { collection, status: "incomplete", tally, ...notes };
  }
  const unlisted = await store.unlistedCount(adapter.id, collection);
  await store.completeCollection(adapter.id, collection, version);
  return {
    collection,
    status: "complete",
    tally,
    ...notes,
    ...(unlisted === 0 ? {} : { unlisted }),
  };
}

export function runSource(entry: ReadySource, options: RunOptions): Promise<CollectionRun[]> {
  const storeGuard = options.storeGuard ?? createStoreGuard({});
  const dbGuard = options.dbGuard ?? createDbGuard({});
  const store = guardCaptureStore(options.store, dbGuard);
  const promoter: Promoter = {
    storage: options.context.storage,
    promotions: guardPromotions(options.store, dbGuard),
    storeGuard,
    signal: options.context.signal,
    ...(options.publicationRetry === undefined ? {} : { retry: options.publicationRetry }),
  };
  const promoteDuplicates = async (ids: readonly string[]) => {
    if (ids.length === 0) return;
    await promoteEach(await promoter.promotions.pendingAmong(ids), promoter);
  };
  const publishStored = (ids: readonly string[]) => publishIfOwed(ids, promoter);
  return entry.use(async (adapter) => {
    await publishOwed(promoter);
    await promoteKeptCopies(promoter);
    const runs: CollectionRun[] = [];
    const collections = options.collections ?? (await adapter.collections(options.context));
    for (const collection of collections) {
      if (options.context.signal.aborted) break;
      const run = await collectionRun(adapter, collection, {
        ...options,
        store,
        storeGuard,
        promoteDuplicates,
        publishStored,
      });
      options.onCollection?.(collection, run.status, run.tally);
      runs.push(run);
    }
    return runs;
  });
}

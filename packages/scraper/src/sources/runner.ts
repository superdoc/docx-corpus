import { originalFilename } from "../filename";
import { createStoreGuard, isTransientStoreError, type StoreGuard } from "../store-retry";
import {
  type CaptureStore,
  type CaptureWrite,
  isSettled,
  type PriorCapture,
} from "./capture-store";
import type {
  Candidate,
  FetchOutcome,
  Locator,
  ReadySource,
  SourceAdapter,
  SourceContext,
} from "./types";

export interface RunOptions {
  store: CaptureStore;
  context: SourceContext;
  collections?: readonly string[];
  retryFailed?: boolean;
  storeGuard?: StoreGuard;
  onCollection?: (collection: string, status: CollectionRun["status"]) => void;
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

interface Pooled<R> {
  results: R[];
  errors: unknown[];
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

async function collectionRun<L extends Locator>(
  adapter: SourceAdapter<L>,
  collection: string,
  { store, context: ctx, retryFailed = false, storeGuard }: RunOptions & { storeGuard: StoreGuard },
): Promise<CollectionRun> {
  const tally = emptyTally();
  const version = adapter.enumeratorVersion;
  const state = await store.collectionState(adapter.id, collection);
  const sameVersion = state?.version === version;
  const completed = sameVersion && state.completedAt !== null;
  if (completed && !retryFailed) {
    return { collection, status: "done-before", tally };
  }
  const prepared = (await adapter.prepare?.(collection, ctx)) ?? { ready: true };
  if (!prepared.ready) return { collection, status: "not-ready", detail: prepared.reason, tally };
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
    const { sha256, sizeBytes } = outcome;
    const found = { ...row, sha256, sizeBytes };
    const removal = await store.removedContent(sha256);
    if (removal) {
      await outcome.discard();
      return { ...found, outcome: "removed", detail: removal.reason };
    }
    const existing = await store.findDocument(sha256);
    if (existing) {
      await outcome.discard();
      return { ...found, outcome: "duplicate", documentId: existing.id };
    }
    try {
      await storeGuard.save(() => outcome.save());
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
    const inserted = await store.insertDocument({
      id: sha256,
      sizeBytes,
      ...(candidate.sourceUrl === undefined ? {} : { sourceUrl: candidate.sourceUrl }),
      ...(filename === undefined ? {} : { filename }),
      ...outcome.digests,
    });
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

  try {
    await fetcher.preflight?.();
    for await (const page of adapter.enumerate(
      collection,
      sameVersion ? state.cursor : null,
      ctx,
    )) {
      const candidates = [...page.candidates];
      const prior = await store.priorCaptures(
        adapter.id,
        collection,
        candidates.map((c) => c.itemKey),
      );
      const writes: CaptureWrite[] = [];
      const todo: Candidate<L>[] = [];
      for (const candidate of candidates) {
        const here = prior.here.get(candidate.itemKey);
        if (!shouldFetch(here, retryFailed)) continue;
        const unseen = here === undefined || here.outcome === "skipped";
        const elsewhere = prior.elsewhere.get(candidate.itemKey);
        if (adapter.urlSkip === "source" && unseen && elsewhere && isSettled(elsewhere.outcome)) {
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
        if (removal)
          writes.push({ ...base(candidate), outcome: "removed", detail: removal.reason });
        return removal === undefined;
      });
      const { results, errors } = await pooled(
        fetchable,
        fetcher.concurrency,
        () => ctx.signal.aborted,
        async (candidate) => settle(candidate, await fetcher.fetch(candidate, ctx.signal)),
      );
      writes.push(...results);
      await store.recordCaptures(writes);
      if (errors.length > 0) throw errors[0];
      writes.forEach(count);
      const aborted = ctx.signal.aborted;
      const finished =
        results.length === fetchable.length && !results.some((w) => w.outcome === "interrupted");
      if (!aborted || finished) {
        await store.saveCursor(adapter.id, collection, version, page.cursor);
      }
      if (aborted && !(finished && page.cursor === null)) {
        return { collection, status: "stopped", tally };
      }
    }
  } finally {
    fetcher.stop?.();
  }
  if ((await store.interruptedCount(adapter.id, collection)) > 0) {
    await store.saveCursor(adapter.id, collection, version, null);
    return { collection, status: "incomplete", tally };
  }
  await store.completeCollection(adapter.id, collection, version);
  return { collection, status: "complete", tally };
}

export function runSource(entry: ReadySource, options: RunOptions): Promise<CollectionRun[]> {
  const storeGuard = options.storeGuard ?? createStoreGuard({});
  return entry.use(async (adapter) => {
    const runs: CollectionRun[] = [];
    const collections = options.collections ?? (await adapter.collections(options.context));
    for (const collection of collections) {
      if (options.context.signal.aborted) break;
      const run = await collectionRun(adapter, collection, { ...options, storeGuard });
      options.onCollection?.(collection, run.status);
      runs.push(run);
    }
    return runs;
  });
}

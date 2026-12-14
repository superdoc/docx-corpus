import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ConfigError,
  type DbClient,
  publish as publishPublicKeys,
  PublicationLeak,
  type PublicationRetry,
  type ExtractionFacets,
  type ExtractionTarget,
  formatProgress,
  type Storage,
  type SuccessfulExtraction,
  writeErrorLine,
  writeLine,
  writeMultiLineProgress,
} from "@docx-corpus/shared";
import { UNKNOWN_LANGUAGE } from "@docx-corpus/shared/language";
import { SQL } from "bun";
import {
  documentKey,
  documentKeys,
  extractedJsonKey,
  extractedTextKey,
  keptExtractionKeys,
} from "@docx-corpus/shared/storage/keys";
import {
  DOCUMENT_TIME_LIMIT_SECONDS,
  type ExtractionWorker,
  MALFORMED_RESPONSE,
  pythonWorkerPool,
  timeoutMessage,
  WORKER_CRASHED,
  WORKER_NOT_INITIALIZED,
  type ExtractionResponse,
  WorkerError,
  type WorkerFactory,
} from "./worker";

export type ExtractDb = Pick<
  DbClient,
  | "getExtractionStats"
  | "getUnextractedDocuments"
  | "getDocumentsWithExtractionErrors"
  | "countExtractionTargets"
  | "getExtractionTargets"
  | "recordExtraction"
  | "checkExtraction"
  | "recordExtractionError"
  | "isPublic"
  | "committedPublication"
>;

export interface Timeouts {
  documentMs: number;
  settleMs: number;
  startMs: number;
  errorWriteMs: number;
  checkMs: number;
  checkRetryMs: number;
}

const CHECK_RETRY_CAP_MS = 30_000;

const DEFAULT_TIMEOUTS: Timeouts = {
  documentMs: 30_000,
  settleMs: 10_000,
  startMs: 300_000,
  errorWriteMs: 5_000,
  checkMs: 180_000,
  checkRetryMs: 1_000,
};

const FILE_NOT_FOUND = "File not found: ";

const exactly = (message: string) => message.replace(/[\\%_]/g, (c) => `\\${c}`);

export const RETRYABLE_ERRORS = {
  worker: [WORKER_CRASHED, WORKER_NOT_INITIALIZED, MALFORMED_RESPONSE].map(exactly),
  timeout: [
    timeoutMessage(DOCUMENT_TIME_LIMIT_SECONDS),
    timeoutMessage(DEFAULT_TIMEOUTS.documentMs / 1000),
  ].map(exactly),
  storage: [`${exactly(FILE_NOT_FOUND)}${documentKey("%")}`, exactly("read ECONNRESET")],
} satisfies Record<string, readonly string[]>;

export type RetryKind = keyof typeof RETRYABLE_ERRORS;

export interface ExtractConfig {
  db: ExtractDb;
  storage: Storage;
  limit?: number;
  workers: number;
  retryErrors?: RetryKind;
  reextract?: string;
  ids?: readonly string[];
  unrecorded?: boolean;
  pageSize?: number;
  pageRetryMs?: number;
  startWorker?: WorkerFactory;
  documentsPerWorker?: number;
  timeouts?: Partial<Timeouts>;
}

export class IncompleteExtractionError extends Error {
  override name = "IncompleteExtractionError";

  constructor(
    readonly unprocessed: number,
    readonly total: number,
    readonly reason?: string,
  ) {
    super(
      `${unprocessed > 0 ? `${unprocessed} of ${total} documents were not processed` : "The run stopped before selecting every document"}${reason ? `: ${reason}` : ""}`,
    );
  }
}

interface DocumentSource {
  total: number;
  next(): Promise<{ id: string }[]>;
}

const DEFAULT_PAGE_SIZE = 1000;
const DOCUMENTS_PER_WORKER = 100;
const PAGE_ATTEMPTS = 3;
const PAGE_RETRY_MS = 2_000;

function listSource(documents: { id: string }[]): DocumentSource {
  let taken = false;
  return {
    total: documents.length,
    next: async () => {
      if (taken) return [];
      taken = true;
      return documents;
    },
  };
}

function keysetSource(
  db: ExtractDb,
  target: ExtractionTarget,
  total: number,
  pageSize: number,
  limit: number | undefined,
  retryMs: number,
): DocumentSource {
  let after = "";
  let remaining = limit ?? Number.POSITIVE_INFINITY;
  return {
    total,
    next: async () => {
      if (remaining <= 0) return [];
      const size = Math.min(pageSize, remaining);
      let page: { id: string }[] | undefined;
      for (let attempt = 1; page === undefined; attempt++) {
        try {
          page = await db.getExtractionTargets(target, after, size);
        } catch (err) {
          if (attempt >= PAGE_ATTEMPTS) throw err;
          await Bun.sleep(retryMs * attempt);
        }
      }
      remaining -= page.length;
      after = page.at(-1)?.id ?? after;
      if (page.length === 0) remaining = 0;
      return page;
    },
  };
}

async function targetSource(
  config: ExtractConfig,
  target: ExtractionTarget,
): Promise<DocumentSource> {
  const { db, limit } = config;
  const count = await db.countExtractionTargets(target);
  if ("ids" in target) {
    const absent = new Set(target.ids).size - count;
    if (absent > 0) writeErrorLine(`Skipping ${absent} of the given ids: no uploaded document`);
  }
  return keysetSource(
    db,
    target,
    limit === undefined ? count : Math.min(count, limit),
    config.pageSize ?? DEFAULT_PAGE_SIZE,
    limit,
    config.pageRetryMs ?? PAGE_RETRY_MS,
  );
}

async function reextractionSource(
  config: ExtractConfig,
  extractor: string,
): Promise<DocumentSource> {
  const { retryErrors } = config;
  writeLine(
    retryErrors
      ? `Counting documents whose ${extractor} extraction hit ${retryErrors} errors...`
      : `Counting documents with no ${extractor} extraction...`,
  );
  return targetSource(
    config,
    retryErrors ? { extractor, errorPatterns: RETRYABLE_ERRORS[retryErrors] } : { extractor },
  );
}

async function selectedSource(config: ExtractConfig): Promise<DocumentSource | undefined> {
  if (config.ids) {
    writeLine(`Selecting the given documents...`);
    return targetSource(config, { ids: config.ids });
  }
  if (config.unrecorded) {
    writeLine(`Counting private documents whose extraction recorded no files...`);
    return targetSource(config, { unrecorded: true });
  }
  return config.reextract ? reextractionSource(config, config.reextract) : undefined;
}

async function pendingSource(config: ExtractConfig): Promise<DocumentSource> {
  const { db, limit, retryErrors } = config;
  if (retryErrors) {
    writeLine(`Querying database for documents with ${retryErrors} errors...`);
    return listSource(
      await db.getDocumentsWithExtractionErrors(RETRYABLE_ERRORS[retryErrors], limit),
    );
  }
  writeLine(`Querying database for unextracted documents...`);
  return listSource(await db.getUnextractedDocuments(limit));
}

export async function processDirectory(
  config: ExtractConfig,
  verbose: boolean = false,
): Promise<void> {
  const { db } = config;

  const stats = await db.getExtractionStats();
  if (stats.extracted > 0) {
    writeLine(`Already extracted: ${stats.extracted} documents`);
  }
  if (stats.errors > 0) {
    writeLine(`Previous errors: ${stats.errors} documents`);
  }

  const source = (await selectedSource(config)) ?? (await pendingSource(config));

  if (source.total === 0) {
    writeLine(`No documents to extract`);
    return;
  }

  writeLine(`Found ${source.total} documents to extract`);

  const tempDir = await mkdtemp(join(tmpdir(), "docx-extract-"));
  const pool = pythonWorkerPool();

  let result: BatchResult;
  try {
    result = await processBatch(source, config, config.startWorker ?? pool.start, tempDir, verbose);
  } finally {
    await pool.stop();
    await rm(tempDir, { recursive: true, force: true });
  }

  const { extracted, failed, selected, exhausted, fatal, unconfirmed, withheld } = result;
  writeLine(`Processed: ${extracted} success, ${failed} errors`);

  const total = exhausted ? selected : Math.max(source.total, selected);
  const unprocessed = total - extracted - failed;
  const kept =
    unconfirmed > 0
      ? `the database could not confirm ${unconfirmed} document(s), whose private extracted files may remain; if any was removed meanwhile, \`corpus takedown --sweep --delete\` deletes its files`
      : undefined;
  const unshared =
    withheld > 0
      ? `${withheld} document(s) may lack their text under extracted/, because the extractor could not confirm its publication; \`corpus publish --repair --apply\` publishes it`
      : undefined;
  if (unprocessed > 0 || fatal) {
    const reason = [fatal, kept, unshared].filter(Boolean).join("; ");
    throw new IncompleteExtractionError(unprocessed, total, reason || undefined);
  }
  if (kept) writeErrorLine(`Warning: ${kept}`);
  if (unshared) writeErrorLine(`Warning: ${unshared}`);

  writeLine("\nExtraction complete!");
  writeLine(`  Output: ${extractedTextKey("{hash}")}, ${extractedJsonKey("{hash}")}`);
}

interface BatchResult {
  extracted: number;
  failed: number;
  selected: number;
  exhausted: boolean;
  fatal?: string;
  unconfirmed: number;
  withheld: number;
}

type Attempt =
  | { kind: "extracted"; wordCount: number; workerStopped?: true }
  | { kind: "failed"; error: string }
  | { kind: "worker-failed"; error: string }
  | { kind: "timed-out"; error: string }
  | { kind: "unpublished"; error: string; workerStopped?: true }
  | { kind: "unread"; error: string; workerStopped?: true }
  | { kind: "abandoned" };

class AttemptAbandoned extends Error {
  constructor() {
    super("The attempt was abandoned after timing out");
  }
}

class PublicationFailed extends Error {}

class StoredFileUnreadable extends Error {}

const sha256 = (content: string): string =>
  new Bun.CryptoHasher("sha256").update(content).digest("hex");

async function readStored(storage: Storage, id: string): Promise<Uint8Array> {
  const published = documentKeys(id, "public");
  let content: Uint8Array | null;
  try {
    content =
      (await storage.read(published.document)) ??
      (await storage.read(documentKeys(id, "private").document));
  } catch (err) {
    throw new StoredFileUnreadable(errorMessage(err), { cause: err });
  }
  if (content) return content;
  throw new Error(`${FILE_NOT_FOUND}${published.document}`);
}

interface Publication {
  started: boolean;
  unconfirmed: boolean;
  withheld: boolean;
}

const isDataError = (err: unknown) =>
  err instanceof SQL.PostgresError && /^2[23]/.test(err.errno ?? "");

type Success = Extract<ExtractionResponse, { success: true }>;

function facetColumns({ facets: f }: Success): ExtractionFacets {
  return {
    has_tracked_changes: f.hasTrackedChanges,
    has_merged_cells: f.hasMergedCells,
    has_nested_tables: f.hasNestedTables,
    has_content_controls: f.hasContentControls,
    has_fields: f.hasFields,
    has_text_boxes: f.hasTextBoxes,
    has_footnotes: f.hasFootnotes,
    has_comments: f.hasComments,
    has_rtl: f.hasRtl,
    has_equations: f.hasEquations,
    is_protected: f.isProtected,
  };
}

const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));

async function within<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms);
  });
  try {
    return await Promise.race([promise, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

interface Deadline {
  expired: Promise<undefined>;
  pause(): void;
  resume(): void;
  clear(): void;
}

function deadline(ms: number): Deadline {
  let expire = () => {};
  const expired = new Promise<undefined>((resolve) => {
    expire = () => resolve(undefined);
  });
  let remaining = ms;
  let since = Date.now();
  let state: "running" | "paused" | "done" = "running";
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = () => {
    since = Date.now();
    timer = setTimeout(() => {
      state = "done";
      expire();
    }, remaining);
  };
  arm();
  return {
    expired,
    pause() {
      if (state !== "running") return;
      clearTimeout(timer);
      remaining -= Date.now() - since;
      state = "paused";
    },
    resume() {
      if (state !== "paused") return;
      state = "running";
      arm();
    },
    clear() {
      clearTimeout(timer);
      state = "done";
    },
  };
}

async function processBatch(
  source: DocumentSource,
  config: ExtractConfig,
  startWorker: WorkerFactory,
  tempDir: string,
  verbose: boolean,
): Promise<BatchResult> {
  const { db, storage, workers } = config;
  const timeouts = { ...DEFAULT_TIMEOUTS, ...config.timeouts };
  let extracted = 0;
  let failed = 0;
  let unconfirmed = 0;
  let withheld = 0;
  let fatal: string | undefined;
  const leaks: string[] = [];
  const stopped = () => fatal !== undefined || leaks.length > 0;
  let selected = 0;
  let queue: { id: string }[] = [];
  let head = 0;
  let exhausted = false;
  let fetching: Promise<void> | undefined;

  const take = async (): Promise<{ id: string } | undefined> => {
    while (head === queue.length && !exhausted && !stopped()) {
      fetching ??= source
        .next()
        .then(
          (page) => {
            if (page.length === 0) exhausted = true;
            selected += page.length;
            queue = page;
            head = 0;
          },
          (err) => {
            fatal ??= `Could not select documents: ${errorMessage(err)}`;
          },
        )
        .finally(() => {
          fetching = undefined;
        });
      await fetching;
    }
    if (stopped() || head === queue.length) return undefined;
    const next = queue[head];
    head += 1;
    return next;
  };

  const startTime = Date.now();
  let lastThroughputUpdate = startTime;
  let docsAtLastUpdate = 0;
  let currentDocsPerSec = 0;
  let prevLineCount = 0;

  const updateProgress = () => {
    const now = Date.now();
    const elapsed = (now - lastThroughputUpdate) / 1000;
    if (elapsed >= 1) {
      currentDocsPerSec = (extracted + failed - docsAtLastUpdate) / elapsed;
      lastThroughputUpdate = now;
      docsAtLastUpdate = extracted + failed;
    }

    const lines = formatProgress({
      saved: extracted + failed,
      total: Math.max(source.total, selected),
      docsPerSec: currentDocsPerSec,
      failed: failed > 0 ? failed : undefined,
      elapsedMs: now - startTime,
    });

    prevLineCount = writeMultiLineProgress(lines, prevLineCount);
  };

  const start = async (): Promise<ExtractionWorker> => {
    const cancel = new AbortController();
    const starting = startWorker(cancel.signal);
    const worker = await within(starting, timeouts.startMs);
    if (worker) {
      if (config.reextract && worker.extractor !== config.reextract) {
        await worker.stop().catch(() => {});
        throw new ConfigError(
          `the installed extractor is ${worker.extractor}, not ${config.reextract}`,
        );
      }
      return worker;
    }
    cancel.abort();
    starting.then((late) => late.stop()).catch(() => {});
    throw new WorkerError(`Worker did not start within ${timeouts.startMs / 1000}s`);
  };

  const replace = async (worker: ExtractionWorker): Promise<ExtractionWorker | undefined> => {
    await worker.stop().catch(() => {});
    try {
      return await start();
    } catch (err) {
      fatal ??= `Could not restart the Python extractor: ${errorMessage(err)}`;
      return undefined;
    }
  };

  const check = async (
    extraction: SuccessfulExtraction,
    signal: AbortSignal,
    clock: Deadline,
  ): Promise<"recorded" | "uploaded" | "gone" | undefined> => {
    clock.pause();
    try {
      const giveUp = Date.now() + timeouts.checkMs;
      for (let delay = timeouts.checkRetryMs; ; delay = Math.min(delay * 2, CHECK_RETRY_CAP_MS)) {
        const state = await within(
          db.checkExtraction(extraction).catch((err: unknown) => {
            if (verbose) {
              writeErrorLine(`  Could not check ${extraction.document_id}: ${errorMessage(err)}`);
            }
            return undefined;
          }),
          Math.max(giveUp - Date.now(), 0),
        );
        if (state) return state;
        if (signal.aborted || Date.now() + delay >= giveUp) return undefined;
        await Bun.sleep(delay);
      }
    } finally {
      clock.resume();
    }
  };

  const processDocument = async (
    doc: { id: string },
    worker: ExtractionWorker,
    signal: AbortSignal,
    clock: Deadline,
    publication: Publication,
  ): Promise<number> => {
    const guard = () => {
      if (signal.aborted) throw new AttemptAbandoned();
    };
    const content = await readStored(storage, doc.id);

    const tempFile = join(tempDir, `${doc.id}.docx`);
    try {
      await Bun.write(tempFile, content);
      guard();
      const result = await worker.extract(tempFile);
      if (!result.success) {
        throw new Error(result.error || "Extraction failed");
      }
      if (result.extractor !== worker.extractor) {
        throw new Error(`${result.extractor} answered for ${worker.extractor}`);
      }

      const detected = result.language && result.language !== UNKNOWN_LANGUAGE;
      const json = JSON.stringify(result.extraction);
      const hashes = { text: sha256(result.text), json: sha256(json) };
      const extraction: SuccessfulExtraction = {
        document_id: doc.id,
        extractor: worker.extractor,
        extracted_at: new Date().toISOString(),
        word_count: result.wordCount,
        char_count: result.charCount,
        table_count: result.tableCount,
        image_count: result.imageCount,
        page_count: result.pageCount,
        section_count: result.sectionCount,
        language: detected ? result.language : null,
        language_confidence: detected ? result.languageConfidence : null,
        facets: facetColumns(result),
        doc_props: result.docProps,
        text_sha256: hashes.text,
        json_sha256: hashes.json,
      };
      const kept = keptExtractionKeys(doc.id, hashes);
      const unpublish = async () => {
        const deleted = await Promise.allSettled([
          storage.delete(kept.text),
          storage.delete(kept.json),
        ]);
        for (const outcome of deleted) {
          if (outcome.status === "rejected") throw outcome.reason;
        }
      };
      const retry: PublicationRetry = {
        giveUpMs: timeouts.checkMs,
        firstDelayMs: timeouts.checkRetryMs,
        maxDelayMs: CHECK_RETRY_CAP_MS,
      };
      const followPublication = async () => {
        publication.withheld = true;
        if (signal.aborted) return;
        clock.pause();
        try {
          const shared = await publishPublicKeys(
            doc.id,
            [
              { from: kept.text, to: extractedTextKey(doc.id) },
              { from: kept.json, to: extractedJsonKey(doc.id) },
            ],
            {
              db,
              storage,
              retry,
              onCheckError: (err) => {
                if (verbose) {
                  writeErrorLine(`  Could not check ${doc.id}: ${errorMessage(err)}`);
                }
              },
            },
            hashes,
          );
          publication.withheld = shared.state === "unconfirmed";
        } catch (err) {
          if (err instanceof PublicationLeak) {
            publication.withheld = false;
            leaks.push(`${doc.id}: ${err.message}`);
          }
          throw err;
        } finally {
          clock.resume();
        }
      };
      const publish = async (): Promise<boolean> => {
        publication.started = true;
        let recording = false;
        try {
          await storage.write(kept.text, result.text);
          guard();
          await storage.write(kept.json, json);
          guard();
          recording = true;
          if (await db.recordExtraction(extraction)) {
            await followPublication();
            return true;
          }
        } catch (err) {
          if (err instanceof PublicationLeak) throw err;
          const state = await check(extraction, signal, clock);
          if (state === "recorded") {
            await followPublication();
            return true;
          }
          if (state === "gone") await unpublish();
          if (state === undefined) {
            publication.unconfirmed = true;
            if (!isDataError(err)) {
              if (recording) publication.withheld = true;
              throw new PublicationFailed(
                `${errorMessage(err)}; the database could not be checked, so the extracted files were kept`,
              );
            }
          }
          throw err;
        }
        await unpublish();
        return false;
      };

      guard();
      const recorded = await publish().catch((err: unknown) => {
        throw isDataError(err) || err instanceof PublicationFailed
          ? err
          : new PublicationFailed(errorMessage(err));
      });
      if (!recorded) throw new Error("Document is no longer uploaded");
      return result.wordCount;
    } finally {
      await rm(tempFile, { force: true }).catch(() => {});
    }
  };

  const attempt = async (doc: { id: string }, worker: ExtractionWorker): Promise<Attempt> => {
    const publication: Publication = { started: false, unconfirmed: false, withheld: false };
    const outcome = await attemptWith(doc, worker, publication);
    if (outcome.kind === "abandoned" ? publication.started : publication.unconfirmed) {
      unconfirmed++;
    }
    if (publication.withheld || (outcome.kind === "abandoned" && publication.started)) withheld++;
    return outcome;
  };

  const attemptWith = async (
    doc: { id: string },
    worker: ExtractionWorker,
    publication: Publication,
  ): Promise<Attempt> => {
    const controller = new AbortController();
    const clock = deadline(timeouts.documentMs);
    const work: Promise<Attempt> = processDocument(
      doc,
      worker,
      controller.signal,
      clock,
      publication,
    ).then(
      (wordCount) => ({ kind: "extracted", wordCount }),
      (err) =>
        err instanceof WorkerError
          ? { kind: "worker-failed", error: err.message }
          : err instanceof PublicationFailed
            ? { kind: "unpublished", error: err.message }
            : err instanceof StoredFileUnreadable
              ? { kind: "unread", error: err.message }
              : { kind: "failed", error: errorMessage(err) },
    );

    const onTime = await Promise.race([work, clock.expired]);
    clock.clear();
    if (onTime) return onTime;

    controller.abort();
    await worker.stop().catch(() => {});
    const late = await within(work, timeouts.settleMs);
    if (!late) return { kind: "abandoned" };
    if (late.kind === "extracted" || late.kind === "unpublished" || late.kind === "unread") {
      return { ...late, workerStopped: true };
    }
    return { kind: "timed-out", error: timeoutMessage(timeouts.documentMs / 1000) };
  };

  const record = async (doc: { id: string }, extractor: string, outcome: Attempt) => {
    if (outcome.kind === "abandoned") {
      if (verbose) writeErrorLine(`  Abandoned: ${doc.id}: attempt did not stop after timing out`);
      return;
    }
    if (outcome.kind === "unpublished") {
      if (verbose) writeErrorLine(`  Unpublished: ${doc.id}: ${outcome.error}`);
      return;
    }
    if (outcome.kind === "unread") {
      if (verbose) writeErrorLine(`  Unread: ${doc.id}: ${outcome.error}`);
      return;
    }
    if (outcome.kind === "extracted") {
      extracted++;
      if (verbose) writeLine(`  Extracted: ${doc.id} (${outcome.wordCount} words)`);
      return;
    }
    const saved = await within(
      db
        .recordExtractionError({
          document_id: doc.id,
          extractor,
          extracted_at: new Date().toISOString(),
          error: outcome.error,
        })
        .then(
          () => true,
          (err) => {
            if (verbose)
              writeErrorLine(`  Could not record error for ${doc.id}: ${errorMessage(err)}`);
            return false;
          },
        ),
      timeouts.errorWriteMs,
    );
    if (!saved) {
      if (verbose) writeErrorLine(`  Unrecorded: ${doc.id}: ${outcome.error}`);
      return;
    }
    failed++;
    if (verbose) writeErrorLine(`  Failed: ${doc.id}: ${outcome.error}`);
  };

  const documentsPerWorker = config.documentsPerWorker ?? DOCUMENTS_PER_WORKER;
  const runSlot = async (initial: ExtractionWorker): Promise<void> => {
    let worker: ExtractionWorker | undefined = initial;
    let served = 0;
    const renew = (current: ExtractionWorker) => {
      served = 0;
      return replace(current);
    };
    try {
      while (worker && !stopped()) {
        const doc = await take();
        if (!doc) break;
        if (served >= documentsPerWorker) {
          worker = await renew(worker);
          if (!worker) break;
        }
        let { extractor } = worker;

        let outcome = await attempt(doc, worker);
        served++;
        if (outcome.kind === "worker-failed") {
          if (verbose) writeErrorLine(`  Worker failed on ${doc.id}: ${outcome.error}, retrying`);
          worker = await renew(worker);
          if (!worker) break;
          extractor = worker.extractor;
          outcome = await attempt(doc, worker);
          served++;
        }
        const workerUsable =
          outcome.kind === "failed" ||
          ((outcome.kind === "extracted" ||
            outcome.kind === "unpublished" ||
            outcome.kind === "unread") &&
            !outcome.workerStopped);
        if (!workerUsable) {
          worker = await renew(worker);
        }
        await record(doc, extractor, outcome);
      }
    } finally {
      await worker?.stop().catch(() => {});
    }
  };

  const numWorkers = Math.min(workers, source.total);
  const initial: ExtractionWorker[] = [];

  writeLine(`Starting ${numWorkers} persistent Python extractor(s)...`);
  try {
    for (let i = 0; i < numWorkers; i++) {
      initial.push(await start());
    }
  } catch (err) {
    await Promise.all(initial.map((w) => w.stop().catch(() => {})));
    if (err instanceof ConfigError) throw err;
    return {
      extracted,
      failed,
      selected,
      exhausted,
      unconfirmed,
      withheld,
      fatal: `Could not start the Python extractor: ${errorMessage(err)}`,
    };
  }
  writeLine(`${numWorkers} extractor(s) ready, processing documents...`);

  const progressInterval = !verbose ? setInterval(updateProgress, 100) : null;
  try {
    await Promise.all(initial.map(runSlot));
  } finally {
    if (progressInterval) {
      clearInterval(progressInterval);
      updateProgress();
      writeLine();
    }
  }

  const leaked =
    leaks.length > 0
      ? `${leaks.join("; ")}; \`corpus publish --repair --apply\` withdraws what is left`
      : undefined;
  return {
    extracted,
    failed,
    selected,
    exhausted,
    fatal: [fatal, leaked].filter(Boolean).join("; ") || undefined,
    unconfirmed,
    withheld,
  };
}

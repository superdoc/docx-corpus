import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type DbClient,
  formatProgress,
  type Storage,
  writeMultiLineProgress,
} from "@docx-corpus/shared";
import {
  type ExtractionWorker,
  MALFORMED_RESPONSE,
  pythonWorkerFactory,
  WORKER_CRASHED,
  WORKER_NOT_INITIALIZED,
  WorkerError,
  type WorkerFactory,
} from "./worker";

export type ExtractDb = Pick<
  DbClient,
  | "getExtractionStats"
  | "getUnextractedDocuments"
  | "getDocumentsWithExtractionErrors"
  | "updateExtraction"
  | "updateExtractionError"
>;

export interface Timeouts {
  /** Budget for one document: download, extraction, and writes. */
  documentMs: number;
  /** How long a timed-out attempt may take to stop before its document is left untouched. */
  settleMs: number;
  /** Budget for starting a worker. */
  startMs: number;
  /** Budget for recording a document's error. */
  errorWriteMs: number;
}

const DEFAULT_TIMEOUTS: Timeouts = {
  documentMs: 30_000,
  settleMs: 10_000,
  startMs: 300_000,
  errorWriteMs: 5_000,
};

const timeoutMessage = (ms: number) => `Document processing timed out after ${ms / 1000}s`;

/**
 * Recorded extraction errors that say nothing about the document, by the `--retry-errors` kind
 * that re-runs them. "worker" errors come from a crashed or desynced worker. Timeouts are their
 * own kind: some came from overloaded or stalled runs, but most are documents that take too long,
 * so re-running them is a deliberate choice rather than part of routine recovery.
 */
export const RETRYABLE_ERRORS = {
  worker: [WORKER_CRASHED, WORKER_NOT_INITIALIZED, MALFORMED_RESPONSE],
  timeout: [timeoutMessage(DEFAULT_TIMEOUTS.documentMs)],
} as const satisfies Record<string, readonly string[]>;

export type RetryKind = keyof typeof RETRYABLE_ERRORS;

export interface ExtractConfig {
  db: ExtractDb;
  storage: Storage;
  inputPrefix: string;
  outputPrefix: string;
  /** Documents to process; all pending when unset. */
  limit?: number;
  workers: number;
  /** Re-run documents whose recorded error is of this kind instead of pending documents. */
  retryErrors?: RetryKind;
  startWorker?: WorkerFactory;
  timeouts?: Partial<Timeouts>;
}

/** The run ended with documents neither extracted nor marked failed. */
export class IncompleteExtractionError extends Error {
  override name = "IncompleteExtractionError";

  constructor(
    readonly unprocessed: number,
    readonly total: number,
    readonly reason?: string,
  ) {
    super(`${unprocessed} of ${total} documents were not processed${reason ? `: ${reason}` : ""}`);
  }
}

export async function processDirectory(
  config: ExtractConfig,
  verbose: boolean = false,
): Promise<void> {
  const { db, outputPrefix, limit, retryErrors } = config;

  const stats = await db.getExtractionStats();
  if (stats.extracted > 0) {
    console.log(`Already extracted: ${stats.extracted} documents`);
  }
  if (stats.errors > 0) {
    console.log(`Previous errors: ${stats.errors} documents`);
  }

  let documents: { id: string }[];
  if (retryErrors) {
    console.log(`Querying database for documents with ${retryErrors} errors...`);
    documents = await db.getDocumentsWithExtractionErrors(RETRYABLE_ERRORS[retryErrors], limit);
  } else {
    console.log(`Querying database for unextracted documents...`);
    documents = await db.getUnextractedDocuments(limit);
  }

  if (documents.length === 0) {
    console.log(`No documents to extract`);
    return;
  }

  console.log(`Found ${documents.length} documents to extract`);

  const tempDir = join(tmpdir(), `docx-extract-${Date.now()}`);
  await mkdir(tempDir, { recursive: true });

  let result: BatchResult;
  try {
    result = await processBatch(documents, config, tempDir, verbose);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }

  const { extracted, failed, fatal } = result;
  console.log(`Processed: ${extracted} success, ${failed} errors`);

  const unprocessed = documents.length - extracted - failed;
  if (unprocessed > 0) {
    throw new IncompleteExtractionError(unprocessed, documents.length, fatal);
  }

  console.log("\nExtraction complete!");
  console.log(`  Output: ${outputPrefix}/{hash}.txt, ${outputPrefix}/{hash}.json`);
}

interface BatchResult {
  extracted: number;
  failed: number;
  /** Why the run stopped early, when it did. */
  fatal?: string;
}

type Attempt =
  | { kind: "extracted"; wordCount: number; workerStopped?: true }
  | { kind: "failed"; error: string }
  | { kind: "worker-failed"; error: string }
  | { kind: "timed-out"; error: string }
  | { kind: "abandoned" };

class AttemptAbandoned extends Error {}

const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Resolves to the promise's value, or undefined when it has not settled within ms. */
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

async function processBatch(
  documents: { id: string }[],
  config: ExtractConfig,
  tempDir: string,
  verbose: boolean,
): Promise<BatchResult> {
  const { db, storage, inputPrefix, outputPrefix, workers } = config;
  const startWorker = config.startWorker ?? pythonWorkerFactory();
  const timeouts = { ...DEFAULT_TIMEOUTS, ...config.timeouts };
  let extracted = 0;
  let failed = 0;
  let fatal: string | undefined;
  const queue = [...documents];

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
      total: documents.length,
      docsPerSec: currentDocsPerSec,
      failed: failed > 0 ? failed : undefined,
      elapsedMs: now - startTime,
    });

    prevLineCount = writeMultiLineProgress(lines, prevLineCount);
  };

  /** Starts a worker within the start budget; past it, startup is cancelled and a late worker stopped. */
  const start = async (): Promise<ExtractionWorker> => {
    const cancel = new AbortController();
    const starting = startWorker(cancel.signal);
    const worker = await within(starting, timeouts.startMs);
    if (worker) return worker;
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

  const processDocument = async (
    doc: { id: string },
    worker: ExtractionWorker,
    signal: AbortSignal,
  ): Promise<number> => {
    const guard = () => {
      if (signal.aborted) throw new AttemptAbandoned();
    };
    const sourceKey = `${inputPrefix}/${doc.id}.docx`;

    const content = await storage.read(sourceKey);
    if (!content) {
      throw new Error(`File not found: ${sourceKey}`);
    }

    const tempFile = join(tempDir, `${doc.id}.docx`);
    try {
      await Bun.write(tempFile, content);
      guard();
      const result = await worker.extract(tempFile);
      if (!result.success) {
        throw new Error(result.error || "Extraction failed");
      }

      guard();
      await storage.write(`${outputPrefix}/${doc.id}.txt`, result.text);
      guard();
      await storage.write(`${outputPrefix}/${doc.id}.json`, JSON.stringify(result.extraction));
      guard();
      await db.updateExtraction({
        id: doc.id,
        word_count: result.wordCount,
        char_count: result.charCount,
        table_count: result.tableCount,
        image_count: result.imageCount,
        language: result.language || "unknown",
        language_confidence: result.languageConfidence || 0,
        extracted_at: new Date().toISOString(),
      });
      return result.wordCount;
    } finally {
      await rm(tempFile, { force: true });
    }
  };

  /**
   * Runs one attempt within the document budget. A timed-out attempt is cancelled and its worker
   * stopped; it is reported only after it settles, so it cannot write after its error is recorded.
   */
  const attempt = async (doc: { id: string }, worker: ExtractionWorker): Promise<Attempt> => {
    const controller = new AbortController();
    const work: Promise<Attempt> = processDocument(doc, worker, controller.signal).then(
      (wordCount) => ({ kind: "extracted", wordCount }),
      (err) =>
        err instanceof WorkerError
          ? { kind: "worker-failed", error: err.message }
          : { kind: "failed", error: errorMessage(err) },
    );

    const onTime = await within(work, timeouts.documentMs);
    if (onTime) return onTime;

    controller.abort();
    await worker.stop().catch(() => {});
    const late = await within(work, timeouts.settleMs);
    if (!late) return { kind: "abandoned" };
    if (late.kind === "extracted") return { ...late, workerStopped: true };
    return { kind: "timed-out", error: timeoutMessage(timeouts.documentMs) };
  };

  const record = async (doc: { id: string }, outcome: Attempt) => {
    if (outcome.kind === "abandoned") {
      if (verbose) console.error(`  Abandoned: ${doc.id}: attempt did not stop after timing out`);
      return;
    }
    if (outcome.kind === "extracted") {
      extracted++;
      if (verbose) console.log(`  Extracted: ${doc.id} (${outcome.wordCount} words)`);
      return;
    }
    const saved = await within(
      db.updateExtractionError(doc.id, outcome.error).then(
        () => true,
        (err) => {
          if (verbose)
            console.error(`  Could not record error for ${doc.id}: ${errorMessage(err)}`);
          return false;
        },
      ),
      timeouts.errorWriteMs,
    );
    if (!saved) {
      if (verbose) console.error(`  Unrecorded: ${doc.id}: ${outcome.error}`);
      return;
    }
    failed++;
    if (verbose) console.error(`  Failed: ${doc.id}: ${outcome.error}`);
  };

  /**
   * Takes documents until the queue is empty or the run is stopping. A worker failure retries the
   * document once on a fresh worker; a document that also fails its fresh worker is recorded as
   * the cause. When no fresh worker can start, the run stops and the document is left untouched.
   */
  const runSlot = async (initial: ExtractionWorker): Promise<void> => {
    let worker: ExtractionWorker | undefined = initial;
    try {
      while (worker && !fatal) {
        const doc = queue.shift();
        if (!doc) break;

        let outcome = await attempt(doc, worker);
        if (outcome.kind === "worker-failed") {
          if (verbose) console.error(`  Worker failed on ${doc.id}: ${outcome.error}, retrying`);
          worker = await replace(worker);
          if (!worker) break;
          outcome = await attempt(doc, worker);
        }
        const workerUsable =
          outcome.kind === "failed" || (outcome.kind === "extracted" && !outcome.workerStopped);
        if (!workerUsable) {
          worker = await replace(worker);
        }
        await record(doc, outcome);
      }
    } finally {
      await worker?.stop().catch(() => {});
    }
  };

  const numWorkers = Math.min(workers, documents.length);
  const initial: ExtractionWorker[] = [];

  console.log(`Starting ${numWorkers} persistent Python extractor(s)...`);
  try {
    for (let i = 0; i < numWorkers; i++) {
      initial.push(await start());
    }
  } catch (err) {
    await Promise.all(initial.map((w) => w.stop().catch(() => {})));
    return {
      extracted,
      failed,
      fatal: `Could not start the Python extractor: ${errorMessage(err)}`,
    };
  }
  console.log(`${numWorkers} extractor(s) ready, processing documents...`);

  const progressInterval = !verbose ? setInterval(updateProgress, 100) : null;
  try {
    await Promise.all(initial.map(runSlot));
  } finally {
    if (progressInterval) {
      clearInterval(progressInterval);
      updateProgress();
      console.log();
    }
  }

  return { extracted, failed, fatal };
}

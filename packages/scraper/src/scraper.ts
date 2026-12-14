import {
  blank,
  ConfigError,
  clearLines,
  createDb,
  createR2Storage,
  type DbClient,
  describeR2,
  formatDuration,
  formatProgress,
  generateManifest,
  header,
  INTERRUPTED_PREFIX,
  isTransientDbError,
  keyValue,
  logError,
  type R2Config,
  type Storage,
  section,
  writeErrorLine,
  writeLine,
  writeMultiLineProgress,
} from "@docx-corpus/shared";
import { isRefusedAgain, refusedAgain } from "@docx-corpus/shared/failure-reasons";
import pLimit from "p-limit";
import { ccFetchInvoker, lambdaSender, lambdaSource, r2StagingFor } from "./commoncrawl/cc-fetch";
import type { CdxRecord } from "./commoncrawl/cdx-filter-protocol";
import { streamCdxFromR2 } from "./commoncrawl/cdx-r2";
import { type CrawlCompleteness, getCrawlCompleteness, r2CrawlDeps } from "./commoncrawl/crawls";
import { getLatestCrawlId } from "./commoncrawl/index";
import type { Config } from "./config";
import { createDbGuard, guardDb, type ScrapeDb } from "./db-retry";
import { isAuthError, r2AuthError } from "./fatal-errors";
import { originalFilename } from "./filename";
import { createRateLimiter, type RateLimiter } from "./rate-limiter";
import { type RetryGuard, type RetryOptions, sleep } from "./retry";
import {
  FetchFailed,
  type FetchedRecord,
  httpsSource,
  SourceError,
  StoreInterrupted,
  type WarcSource,
} from "./source";
import { createStoreGuard, isTransientStoreError } from "./store-retry";

function md5Url(url: string): string {
  return new Bun.CryptoHasher("md5").update(url).digest("hex");
}

function urlCrawlHash(url: string, crawlId: string): string {
  return new Bun.CryptoHasher("sha256").update(url + crawlId).digest("hex");
}

export interface ProcessContext {
  db: Pick<DbClient, "recordOutcome" | "getDocument" | "findRemoved">;
  source: WarcSource;
  config: Config;
  crawlId: string;
  stats: { saved: number; skipped: number; failed: number; retryable: number };
  rateLimiter: RateLimiter;
  processedHashes: Set<string>;
  onError?: (status: number, url: string, message: string) => void;
  onDeferred?: (err: SourceError) => void;
  storeGuard?: RetryGuard;
  refusedBefore?: ReadonlyMap<string, readonly string[]>;
}

export async function processRecord(record: CdxRecord, ctx: ProcessContext) {
  const { db, source, config, crawlId, stats, rateLimiter, processedHashes, onError, onDeferred } =
    ctx;
  const scopedId = urlCrawlHash(record.url, crawlId);

  let fetched: FetchedRecord;
  try {
    fetched = await source.fetch(record, {
      crawlId,
      timeoutMs: config.crawl.timeoutMs,
      rateLimiter,
      onError,
    });
  } catch (err) {
    if (err instanceof ConfigError) throw err;
    const interrupted = err instanceof SourceError || err instanceof StoreInterrupted;
    const message = err instanceof Error ? err.message : String(err);
    const reason = err instanceof FetchFailed ? err.reason : undefined;
    const settled = interrupted
      ? null
      : refusedAgain(message, ctx.refusedBefore?.get(record.url), reason);
    try {
      await db.recordOutcome({
        id: interrupted ? `${INTERRUPTED_PREFIX}${scopedId}` : `failed-${scopedId}`,
        source_url: record.url,
        crawl_id: crawlId,
        original_filename: originalFilename(record.url),
        status: "failed",
        error_message: settled ?? message,
        is_valid_docx: null,
      });
    } catch (recordErr) {
      if (!(err instanceof SourceError) || !isTransientDbError(recordErr)) throw recordErr;
    }
    if (err instanceof SourceError && !err.deferred) throw err;
    if (err instanceof SourceError) {
      onDeferred?.(err);
      return;
    }
    stats.failed++;
    if (settled === null) stats.retryable++;
    return;
  }

  const filename = originalFilename(record.url, fetched.contentDisposition);

  if (fetched.kind === "invalid") {
    await db.recordOutcome({
      id: `failed-${scopedId}`,
      source_url: record.url,
      crawl_id: crawlId,
      original_filename: filename,
      file_size_bytes: fetched.sizeBytes,
      status: "failed",
      error_message: fetched.error,
      is_valid_docx: false,
    });
    stats.failed++;
    return;
  }

  let settled: boolean;
  try {
    settled = await oneAtATime(fetched.sha256, () =>
      recordDocx(record, fetched, ctx, scopedId, filename),
    );
  } catch (err) {
    await fetched.discard().catch(() => {});
    throw err;
  }
  if (settled) processedHashes.add(md5Url(record.url));
}

function keyedQueue() {
  const tails = new Map<string, Promise<void>>();
  return <T>(key: string, fn: () => Promise<T>): Promise<T> => {
    const result = (tails.get(key) ?? Promise.resolve()).then(fn);
    const tail = result.then(
      () => {},
      () => {},
    );
    tails.set(key, tail);
    void tail.then(() => {
      if (tails.get(key) === tail) tails.delete(key);
    });
    return result;
  };
}

function captureOutcomes(db: ProcessContext["db"]): ProcessContext["db"] {
  const interrupted = new Set<string>();
  return {
    ...db,
    async recordOutcome(doc) {
      if (doc.status === "failed") {
        if (doc.id.startsWith(INTERRUPTED_PREFIX)) interrupted.add(doc.source_url);
        else if (interrupted.has(doc.source_url)) return;
      }
      await db.recordOutcome(doc);
    },
  };
}

const oneAtATime = keyedQueue();

async function recordDocx(
  record: CdxRecord,
  fetched: Extract<FetchedRecord, { kind: "docx" }>,
  { db, crawlId, stats, storeGuard }: ProcessContext,
  scopedId: string,
  filename: string,
): Promise<boolean> {
  const hash = fetched.sha256;
  const repair = {
    repair: fetched.repair?.kind ?? null,
    repair_bytes: fetched.repair?.bytes ?? null,
    fetched_sha256: fetched.repair?.fetchedSha256 ?? null,
  };
  const interrupt = (failure: string, err: unknown) =>
    db.recordOutcome({
      id: `${INTERRUPTED_PREFIX}${scopedId}`,
      source_url: record.url,
      crawl_id: crawlId,
      original_filename: filename,
      file_size_bytes: fetched.sizeBytes,
      status: "failed",
      error_message: `${failure}: ${err instanceof Error ? err.message : String(err)}`,
      is_valid_docx: true,
    });

  let removed: Awaited<ReturnType<ProcessContext["db"]["findRemoved"]>>;
  let existing: Awaited<ReturnType<ProcessContext["db"]["getDocument"]>> = null;
  try {
    removed = await db.findRemoved(hash, record.url);
    if (!removed) existing = await db.getDocument(hash);
  } catch (err) {
    if (!isTransientDbError(err)) throw err;
    await fetched.discard().catch(() => {});
    await interrupt("Recording upload failed", err);
    stats.failed++;
    stats.retryable++;
    return false;
  }

  if (removed) {
    await fetched.discard();
    await db.recordOutcome({
      id: `removed-${scopedId}`,
      source_url: record.url,
      crawl_id: crawlId,
      original_filename: filename,
      status: "removed",
      error_message:
        removed.match === "content"
          ? `duplicate content of ${removed.id}`
          : `same URL as ${removed.id}`,
      removed_at: new Date().toISOString(),
      removal_reason: removed.removal_reason,
    });
    stats.skipped++;
    return true;
  }

  if (existing && (existing.id !== hash || existing.source_url !== record.url)) {
    await fetched.discard();
    await db.recordOutcome({
      id: `dup-${scopedId}`,
      source_url: record.url,
      crawl_id: crawlId,
      original_filename: filename,
      file_size_bytes: fetched.sizeBytes,
      status: "duplicate",
      error_message: `duplicate content of ${existing.id}`,
      ...repair,
    });
    stats.skipped++;
    return true;
  }

  let isNew: boolean;
  let failure = "R2 upload failed";
  try {
    isNew = await (storeGuard ? storeGuard.run(() => fetched.save()) : fetched.save());
    failure = "Recording upload failed";
    await db.recordOutcome({
      id: hash,
      source_url: record.url,
      crawl_id: crawlId,
      original_filename: filename,
      file_size_bytes: fetched.sizeBytes,
      status: "uploaded",
      error_message: null,
      is_valid_docx: true,
      ...repair,
      downloaded_at: new Date().toISOString(),
      uploaded_at: new Date().toISOString(),
    });
  } catch (err) {
    if (failure === "R2 upload failed" && isAuthError(err)) {
      throw r2AuthError(err, `the upload of ${hash}`);
    }
    const storeFailed =
      failure === "R2 upload failed" && storeGuard !== undefined && isTransientStoreError(err);
    const recordFailed = failure === "Recording upload failed" && isTransientDbError(err);
    try {
      await interrupt(failure, err);
    } catch (recordErr) {
      throw storeFailed || recordFailed ? recordErr : err;
    }
    if (storeFailed) {
      await fetched.discard().catch(() => {});
      stats.failed++;
      stats.retryable++;
      return false;
    }
    if (recordFailed) {
      stats.failed++;
      stats.retryable++;
      return false;
    }
    throw err;
  }
  if (isNew) stats.saved++;
  else stats.skipped++;
  return true;
}

export interface ScrapeOptions {
  config: Config;
  verbose?: boolean;
  force?: boolean;
  retryFailed?: boolean;
  allowPartial?: boolean;
  crawlIds?: string[];
  version: string;
  lambda?: { region: string; invocations: number };
  stopTimeoutMs?: number;
  skipManifest?: boolean;
}

export interface ScrapeDeps {
  createDb: (url: string) => Promise<ScrapeDb>;
  createStorage: (r2: R2Config) => Storage;
  createSource: (storage: Storage, r2: R2Config, options: ScrapeOptions) => WarcSource;
  streamCdx: (r2: R2Config, crawlId: string, onInvalid: () => void) => AsyncIterable<CdxRecord>;
  crawlCompleteness: (r2: R2Config, crawlId: string) => Promise<CrawlCompleteness>;
  generateManifest: typeof generateManifest;
  onStopSignal?: (stop: () => void) => () => void;
  storeRetry?: RetryOptions;
  dbRetry?: RetryOptions;
}

export interface ScrapeResult {
  saved: number;
  skipped: number;
  failed: number;
  retryable: number;
}

export class ScrapeInterrupted extends Error {}

const STOP_TIMEOUT_MS = 330_000;

type StopSignal = "SIGINT" | "SIGTERM";

interface StopSignals {
  on(signal: StopSignal, listener: () => void): unknown;
  off(signal: StopSignal, listener: () => void): unknown;
}

export function processStopSignals(
  stop: () => void,
  signals: StopSignals = process,
  exit: (code: number) => never = (code) => process.exit(code),
): () => void {
  let stopping = false;
  const handler = () => {
    if (stopping) exit(130);
    stopping = true;
    stop();
  };
  signals.on("SIGINT", handler);
  signals.on("SIGTERM", handler);
  return () => {
    signals.off("SIGINT", handler);
    signals.off("SIGTERM", handler);
  };
}

type Raced<T> = { fired: false; value: T } | { fired: true };

function latch() {
  let fired = false;
  const waiters = new Set<() => void>();
  return {
    get fired() {
      return fired;
    },
    fire() {
      if (fired) return;
      fired = true;
      for (const wake of waiters) wake();
      waiters.clear();
    },
    race<T>(work: Promise<T>): Promise<Raced<T>> {
      if (fired) {
        void work.catch(() => {});
        return Promise.resolve({ fired: true });
      }
      const { promise, resolve } = Promise.withResolvers<Raced<T>>();
      const wake = () => resolve({ fired: true });
      waiters.add(wake);
      return Promise.race([
        work.then((value): Raced<T> => ({ fired: false, value })),
        promise,
      ]).finally(() => waiters.delete(wake));
    },
  };
}

function stoppedCleanly() {
  return new ScrapeInterrupted(
    "Stopped. Records in flight finished and were recorded. The manifest was not " +
      "regenerated. Rerun the same command to continue.",
  );
}

export const defaultScrapeDeps: ScrapeDeps = {
  createDb,
  createStorage: createR2Storage,
  createSource: (storage, r2, { config, lambda }) => {
    if (!lambda) return httpsSource(storage, config.crawl.concurrency);
    return lambdaSource({
      invoke: ccFetchInvoker(lambdaSender(lambda.region)),
      staging: r2StagingFor(r2),
      invocations: lambda.invocations,
    });
  },
  streamCdx: streamCdxFromR2,
  crawlCompleteness: (r2, crawlId) => getCrawlCompleteness(crawlId, r2CrawlDeps(r2)),
  generateManifest,
};

export function refusedTwiceIn(failures: ReadonlyMap<string, readonly string[]>): Set<string> {
  const urls = new Set<string>();
  for (const [url, messages] of failures) if (messages.some(isRefusedAgain)) urls.add(url);
  return urls;
}

function incompleteCrawlMessage({ crawlId, status, expected, missing }: CrawlCompleteness) {
  if (status === "unfiltered") {
    return `${crawlId} has not been filtered. Run \`corpus cdx-filter --crawl ${crawlId}\` first.`;
  }
  return (
    `${crawlId} is partially filtered (${missing.length} of ${expected.length} CDX shards missing). ` +
    `Run \`corpus cdx-filter --crawl ${crawlId}\` to filter the missing shards, ` +
    "or pass --allow-partial to scrape what is there."
  );
}

function keepBunAliveWhileAsyncGeneratorsRun(): () => void {
  const timer = setInterval(() => {}, 60_000);
  return () => clearInterval(timer);
}

export async function scrape(
  options: ScrapeOptions,
  deps: ScrapeDeps = defaultScrapeDeps,
): Promise<ScrapeResult> {
  const { config, verbose, force, retryFailed, allowPartial, crawlIds, version } = options;
  const startTime = Date.now();
  const { r2 } = config;
  if (!r2) {
    throw new ConfigError(
      "scrape needs R2 credentials: it reads filtered CDX records from R2 and stores documents there",
    );
  }

  const stopTimeoutMs = options.stopTimeoutMs ?? STOP_TIMEOUT_MS;
  const stop = latch();
  const gaveUp = latch();
  let stopTimer: ReturnType<typeof setTimeout> | undefined;
  let recordsInFlight = 0;
  let progressLines = 0;
  let activeSource: WarcSource | undefined;
  const stopKeepingAlive = keepBunAliveWhileAsyncGeneratorsRun();
  const unsubscribe = (deps.onStopSignal ?? processStopSignals)(() => {
    if (stop.fired) return;
    stop.fire();
    activeSource?.stop?.();
    stopTimer = setTimeout(() => gaveUp.fire(), stopTimeoutMs);
    clearLines(progressLines);
    progressLines = 0;
    writeErrorLine(
      `Stopping: no new records will start. Waiting up to ${Math.round(stopTimeoutMs / 1000)}s ` +
        "for records in flight. Press Ctrl-C again to quit now.",
    );
  });
  const run = async (): Promise<ScrapeResult> => {
    header("docx-corpus", version);

    let resolvedCrawlIds: string[];
    if (crawlIds !== undefined) {
      if (crawlIds.length === 0) {
        throw new Error("crawlIds array is empty");
      }
      resolvedCrawlIds = crawlIds;
    } else if (config.crawl.id) {
      resolvedCrawlIds = [config.crawl.id];
    } else {
      resolvedCrawlIds = [await getLatestCrawlId()];
    }

    const storage = deps.createStorage(r2);
    const source = deps.createSource(storage, r2, options);
    activeSource = source;

    section("Configuration");
    keyValue("Storage", describeR2(r2));
    keyValue("Crawl(s)", resolvedCrawlIds.join(", "));
    keyValue("Fetch", options.lambda ? `cc-fetch Lambda (${options.lambda.region})` : "HTTPS");
    keyValue("Workers", source.concurrency);
    if (force) keyValue("Force", "re-process all URLs");
    if (retryFailed) keyValue("Retry", "re-download URLs that failed for a retryable reason");
    if (verbose) keyValue("Verbose", "enabled");
    if (allowPartial) keyValue("Partial", "allowed");
    blank();

    await source.preflight?.();

    for (const crawlId of resolvedCrawlIds) {
      const completeness = await deps.crawlCompleteness(r2, crawlId);
      if (completeness.status === "complete") continue;
      if (completeness.status === "partial" && allowPartial) {
        keyValue(
          "Warning",
          `${crawlId} is missing ${completeness.missing.length} of ${completeness.expected.length} CDX shards`,
        );
        continue;
      }
      throw new ConfigError(incompleteCrawlMessage(completeness));
    }

    const dbSleep = deps.dbRetry?.sleep ?? sleep;
    const dbGuard = createDbGuard({
      onPause: (ms, failures) => {
        clearLines(progressLines);
        progressLines = 0;
        writeErrorLine(
          `${failures} database calls in a row failed with a transient error; pausing ` +
            `database calls for ${Math.round(ms / 1000)}s`,
        );
      },
      ...deps.dbRetry,
      sleep: async (ms) => {
        await stop.race(dbSleep(ms));
      },
    });
    const db = guardDb(await deps.createDb(config.database.url), dbGuard);

    section("Loading");
    const processedHashes = force
      ? new Set<string>()
      : await db.getProcessedUrlHashes({ excludeFailed: retryFailed });
    keyValue("Processed", `${processedHashes.size} hashes`);
    const permanentFailures = new Set<string>();
    if (retryFailed && !force) {
      for (const hash of await db.getPermanentlyFailedUrlHashes()) {
        if (processedHashes.has(hash)) continue;
        permanentFailures.add(hash);
        processedHashes.add(hash);
      }
      keyValue("Permanent", `${permanentFailures.size} failed URLs will not be retried`);
    }

    const storeSleep = deps.storeRetry?.sleep ?? sleep;
    const storeGuard = createStoreGuard({
      onPause: (ms, failures) => {
        clearLines(progressLines);
        progressLines = 0;
        writeErrorLine(
          `${failures} stores in a row failed with a transient R2 error; pausing stores for ` +
            `${Math.round(ms / 1000)}s`,
        );
      },
      ...deps.storeRetry,
      sleep: async (ms) => {
        await stop.race(storeSleep(ms));
      },
    });

    const outcomes = captureOutcomes(db);
    const totalStats = {
      saved: 0,
      skipped: 0,
      failed: 0,
      retryable: 0,
      invalidCdx: 0,
      permanent: 0,
    };
    const streamFailures: string[] = [];
    const deferred = { count: 0, first: "" };
    const onDeferred = (err: SourceError) => {
      deferred.count++;
      deferred.first ||= err.message;
    };

    for (const crawlId of resolvedCrawlIds) {
      const loaded = await stop.race(
        force ? Promise.resolve(new Set<string>()) : db.getUrlsForCrawl(crawlId),
      );
      if (loaded.fired) throw stoppedCleanly();
      const crawlUrls = loaded.value;
      keyValue("Crawl URLs", `${crawlUrls.size} tracked in ${crawlId}`);
      const failures = await stop.race(
        retryFailed && !force
          ? db.getFetchFailures(crawlId)
          : Promise.resolve(new Map<string, string[]>()),
      );
      if (failures.fired) throw stoppedCleanly();
      const refusedBefore = failures.value;
      const refusedTwice = refusedTwiceIn(refusedBefore);

      const crawlStartTime = Date.now();

      const stats = {
        saved: 0,
        skipped: 0,
        failed: 0,
        retryable: 0,
        discovered: 0,
        invalidCdx: 0,
        permanent: 0,
      };

      const downloadLimit = pLimit(source.concurrency);
      const rateLimiter = createRateLimiter({
        initialRps: config.crawl.rateLimitRps,
        minRps: config.crawl.minRps,
        maxRps: config.crawl.maxRps,
      });

      let lastThroughputUpdate = crawlStartTime;
      let docsAtLastUpdate = 0;
      let currentDocsPerSec = 0;

      progressLines = 2;

      const onError = verbose
        ? (_status: number, url: string, message: string) => {
            clearLines(progressLines);
            logError(`${message} - ${url}`);
            progressLines = 0;
          }
        : undefined;

      const updateProgress = () => {
        const now = Date.now();
        const elapsed = (now - lastThroughputUpdate) / 1000;
        if (elapsed >= 1) {
          currentDocsPerSec = (stats.saved - docsAtLastUpdate) / elapsed;
          lastThroughputUpdate = now;
          docsAtLastUpdate = stats.saved;
        }

        const { errorCount } = rateLimiter.getStats();

        const lines = formatProgress({
          saved: stats.saved,
          total: Infinity,
          docsPerSec: currentDocsPerSec,
          currentRps: rateLimiter.getCurrentRps(),
          discovered: stats.discovered,
          skipped: stats.skipped,
          failed: stats.failed,
          retried: errorCount,
          elapsedMs: Date.now() - crawlStartTime,
        });

        progressLines = writeMultiLineProgress(lines, progressLines);
      };

      blank();
      section(`Processing ${crawlId}`);
      updateProgress();

      const tasks: Set<Promise<void>> = new Set();
      let processingFailure: Error | undefined;

      type DupRecord = { id: string; sourceUrl: string; crawlId: string; filename: string };
      const pendingDups: DupRecord[] = [];
      const DUP_BATCH_SIZE = 100;

      const flushDups = async () => {
        if (pendingDups.length === 0) return;
        const batch = pendingDups.splice(0);
        try {
          await db.upsertDuplicateBatch(batch);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (isTransientDbError(err)) {
            stats.retryable += batch.length;
            clearLines(progressLines);
            logError(
              `Recording ${batch.length} cross-crawl duplicates failed: ${message}. ` +
                "A rerun records them.",
            );
            progressLines = 0;
            return;
          }
          source.stop?.();
          processingFailure ??= new Error(
            `Recording duplicates for ${crawlId} failed: ${message}. The manifest was not regenerated.`,
            { cause: err },
          );
        }
      };

      const onInvalidCdx = () => {
        stats.invalidCdx++;
      };
      const records = deps.streamCdx(r2, crawlId, onInvalidCdx)[Symbol.asyncIterator]();
      try {
        while (!processingFailure) {
          const next = await stop.race(records.next());
          if (next.fired || next.value.done) break;
          const record = next.value.value;
          stats.discovered++;

          const urlHash = md5Url(record.url);
          if (!force && processedHashes.has(urlHash)) {
            stats.skipped++;
            if (permanentFailures.has(urlHash)) stats.permanent++;
            else if (!crawlUrls.has(record.url)) {
              pendingDups.push({
                id: `dup-${urlCrawlHash(record.url, crawlId)}`,
                sourceUrl: record.url,
                crawlId,
                filename: originalFilename(record.url),
              });
              crawlUrls.add(record.url);
              if (pendingDups.length >= DUP_BATCH_SIZE) {
                await flushDups();
                if (processingFailure) break;
              }
            }
            updateProgress();
            continue;
          }
          if (refusedTwice.has(record.url)) {
            stats.skipped++;
            stats.permanent++;
            updateProgress();
            continue;
          }

          updateProgress();

          const task = downloadLimit(async () => {
            if (stop.fired || processingFailure) return;
            recordsInFlight++;
            try {
              await processRecord(record, {
                db: outcomes,
                source,
                config,
                crawlId,
                stats,
                rateLimiter,
                processedHashes,
                onError,
                onDeferred,
                storeGuard,
                refusedBefore,
              });
              crawlUrls.add(record.url);
              updateProgress();
            } catch (err) {
              if (isTransientDbError(err)) {
                stats.failed++;
                stats.retryable++;
                clearLines(progressLines);
                logError(
                  `Recording ${record.url} failed: ${err instanceof Error ? err.message : String(err)}. ` +
                    "A rerun fetches it again.",
                );
                progressLines = 0;
                return;
              }
              source.stop?.();
              if (err instanceof ConfigError) {
                processingFailure ??= err;
                return;
              }
              stats.failed++;
              clearLines(progressLines);
              const message = `Error processing ${record.url}: ${err instanceof Error ? err.message : String(err)}`;
              processingFailure ??= new Error(`${message}. The manifest was not regenerated.`, {
                cause: err,
              });
              logError(message);
              progressLines = 0;
            } finally {
              recordsInFlight--;
            }
          }).finally(() => tasks.delete(task));

          tasks.add(task);

          if (tasks.size >= source.concurrency * 2) {
            await stop.race(Promise.race(tasks));
          }
        }
      } catch (err) {
        clearLines(progressLines);
        const message = err instanceof Error ? err.message : String(err);
        logError(`CDX stream error: ${message}`);
        streamFailures.push(`${crawlId}: ${message}`);
        progressLines = 0;
      } finally {
        void records.return?.().catch(() => {});
      }

      await Promise.all(tasks);
      await flushDups();
      clearLines(progressLines);
      progressLines = 0;
      if (processingFailure) throw processingFailure;
      if (stop.fired) throw stoppedCleanly();

      totalStats.saved += stats.saved;
      totalStats.skipped += stats.skipped;
      totalStats.failed += stats.failed;
      totalStats.retryable += stats.retryable;
      totalStats.invalidCdx += stats.invalidCdx;
      totalStats.permanent += stats.permanent;
    }

    blank();
    section("Summary");
    keyValue("Saved", totalStats.saved);
    keyValue("Skipped", totalStats.skipped);
    keyValue("Failed", totalStats.failed);
    if (totalStats.retryable > 0) {
      keyValue(
        "Retryable",
        `${totalStats.retryable} failed for a reason that may pass, such as throttling; ` +
          "--retry-failed fetches them again",
      );
    }
    if (retryFailed && !force) {
      keyValue(
        "Not retried",
        `${totalStats.permanent} permanent failures (not a docx, truncated or corrupt, ` +
          "or refused through cc-fetch twice)",
      );
    }
    if (totalStats.invalidCdx > 0) keyValue("Bad CDX", `${totalStats.invalidCdx} lines skipped`);
    if (deferred.count > 0) keyValue("Deferred", `${deferred.count} records, retried on rerun`);
    blank();

    if (streamFailures.length > 0) {
      throw new Error(
        `CDX stream failed, so the manifest was not regenerated:\n  ${streamFailures.join("\n  ")}`,
      );
    }

    if (deferred.count > 0) {
      throw new Error(
        `${deferred.count} records were not fetched because their cc-fetch invocation failed ` +
          `(first error: ${deferred.first}). They are recorded as interrupted, so rerunning the ` +
          "same command retries them. Files those invocations staged in incoming/ can be " +
          "deleted with `corpus incoming` an hour later. The manifest was not regenerated.",
      );
    }

    const manifest = options.skipManifest
      ? null
      : await deps.generateManifest(config.database.url, config.storage.localPath, r2);
    if (manifest) {
      section("Manifest");
      keyValue("Documents", manifest.count);
      keyValue("File", "manifest.txt");
      keyValue("Uploaded", "R2");
      blank();
    }

    const duration = Date.now() - startTime;
    writeLine(`Done in ${formatDuration(duration)}`);
    const { saved, skipped, failed, retryable } = totalStats;
    return { saved, skipped, failed, retryable };
  };
  try {
    const finished = await gaveUp.race(run());
    if (finished.fired) {
      throw new ScrapeInterrupted(
        `Stopped after waiting ${Math.round(stopTimeoutMs / 1000)}s with ${recordsInFlight} records ` +
          "still in flight. They may have left staged files in incoming/; `corpus incoming` " +
          "lists them once they are old enough. The manifest was not regenerated.",
      );
    }
    return finished.value;
  } finally {
    clearTimeout(stopTimer);
    stopKeepingAlive();
    unsubscribe();
  }
}

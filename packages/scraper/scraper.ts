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
  keyValue,
  logError,
  type R2Config,
  type Storage,
  section,
  writeLine,
  writeMultiLineProgress,
} from "@docx-corpus/shared";
import pLimit from "p-limit";
import { ccFetchInvoker, lambdaSender, lambdaSource, r2StagingFor } from "./commoncrawl/cc-fetch";
import { type CdxRecord, streamCdxFromR2 } from "./commoncrawl/cdx-r2";
import { type CrawlCompleteness, getCrawlCompleteness, r2CrawlDeps } from "./commoncrawl/crawls";
import { getLatestCrawlId } from "./commoncrawl/index";
import type { Config } from "./config";
import { originalFilename } from "./filename";
import { createRateLimiter, type RateLimiter } from "./rate-limiter";
import { type FetchedRecord, httpsSource, SourceError, type WarcSource } from "./source";

function md5Url(url: string): string {
  return new Bun.CryptoHasher("md5").update(url).digest("hex");
}

// Failures and duplicates store no content, so their IDs are scoped to the URL and crawl.
function urlCrawlHash(url: string, crawlId: string): string {
  return new Bun.CryptoHasher("sha256").update(url + crawlId).digest("hex");
}

export interface ProcessContext {
  db: Pick<DbClient, "recordOutcome" | "getDocument" | "findRemoved">;
  source: WarcSource;
  config: Config;
  crawlId: string;
  stats: { saved: number; skipped: number; failed: number };
  rateLimiter: RateLimiter;
  processedHashes: Set<string>;
  onError?: (status: number, url: string, message: string) => void;
}

export async function processRecord(record: CdxRecord, ctx: ProcessContext) {
  const { db, source, config, crawlId, stats, rateLimiter, processedHashes, onError } = ctx;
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
    await db.recordOutcome({
      id: err instanceof SourceError ? `${INTERRUPTED_PREFIX}${scopedId}` : `failed-${scopedId}`,
      source_url: record.url,
      crawl_id: crawlId,
      original_filename: originalFilename(record.url),
      status: "failed",
      error_message: err instanceof Error ? err.message : String(err),
    });
    if (err instanceof SourceError) throw err;
    stats.failed++;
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
    // Another capture of this URL can still contain a valid document.
    return;
  }

  try {
    await oneAtATime(fetched.sha256, () => recordDocx(record, fetched, ctx, scopedId, filename));
  } catch (err) {
    await fetched.discard().catch(() => {});
    throw err;
  }
  processedHashes.add(md5Url(record.url));
}

/** Runs `fn` once every earlier call with the same key has settled. */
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

// Block queued ordinary failures even if writing the interruption itself fails.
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

// Captures of the same bytes take turns, so the first is recorded under the hash and the others
// see it and become duplicates instead of replacing its source URL.
const oneAtATime = keyedQueue();

async function recordDocx(
  record: CdxRecord,
  fetched: Extract<FetchedRecord, { kind: "docx" }>,
  { db, crawlId, stats }: ProcessContext,
  scopedId: string,
  filename: string,
) {
  const hash = fetched.sha256;

  // A document taken down stays down, whichever URL serves its bytes and whatever its URL serves now
  const removed = await db.findRemoved(hash, record.url);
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
    return;
  }

  // Same content under another URL, or the corrected bytes of an earlier document
  const existing = await db.getDocument(hash);
  if (existing && (existing.id !== hash || existing.source_url !== record.url)) {
    await fetched.discard();
    await db.recordOutcome({
      id: `dup-${scopedId}`,
      source_url: record.url,
      crawl_id: crawlId,
      original_filename: filename,
      status: "duplicate",
      error_message: `duplicate content of ${existing.id}`,
    });
    stats.skipped++;
    return;
  }

  let isNew: boolean;
  let failure = "R2 upload failed";
  try {
    isNew = await fetched.save();
    failure = "Recording upload failed";
    await db.recordOutcome({
      id: hash,
      source_url: record.url,
      crawl_id: crawlId,
      original_filename: filename,
      file_size_bytes: fetched.sizeBytes,
      status: "uploaded",
      is_valid_docx: true,
      downloaded_at: new Date().toISOString(),
      uploaded_at: new Date().toISOString(),
    });
  } catch (err) {
    await db.recordOutcome({
      id: `${INTERRUPTED_PREFIX}${scopedId}`,
      source_url: record.url,
      crawl_id: crawlId,
      original_filename: filename,
      file_size_bytes: fetched.sizeBytes,
      status: "failed",
      error_message: `${failure}: ${err instanceof Error ? err.message : String(err)}`,
      is_valid_docx: true,
    });
    throw err;
  }
  if (isNew) stats.saved++;
  else stats.skipped++;
}

export interface ScrapeOptions {
  config: Config;
  verbose?: boolean;
  force?: boolean;
  retryFailed?: boolean;
  allowPartial?: boolean;
  crawlIds?: string[];
  version: string;
  /** Fetch WARC records through the cc-fetch Lambda instead of data.commoncrawl.org. */
  lambda?: { region: string; invocations: number };
}

export interface ScrapeDeps {
  createDb: (
    url: string,
  ) => Promise<
    Pick<
      DbClient,
      | "recordOutcome"
      | "getDocument"
      | "findRemoved"
      | "getProcessedUrlHashes"
      | "getUrlsForCrawl"
      | "upsertDuplicateBatch"
    >
  >;
  createStorage: (r2: R2Config) => Storage;
  createSource: (storage: Storage, r2: R2Config, options: ScrapeOptions) => WarcSource;
  streamCdx: (r2: R2Config, crawlId: string, onInvalid: () => void) => AsyncIterable<CdxRecord>;
  crawlCompleteness: (r2: R2Config, crawlId: string) => Promise<CrawlCompleteness>;
  generateManifest: typeof generateManifest;
}

const defaultDeps: ScrapeDeps = {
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

/** A CDX read or persistence error leaves the published manifest as it was. */
export async function scrape(options: ScrapeOptions, deps: ScrapeDeps = defaultDeps) {
  const { config, verbose, force, retryFailed, allowPartial, crawlIds, version } = options;
  const startTime = Date.now();
  const { r2 } = config;
  if (!r2) {
    throw new ConfigError(
      "scrape needs R2 credentials: it reads filtered CDX records from R2 and stores documents there",
    );
  }

  // Keep-alive: prevent Bun from exiting when event loop has no native I/O pending
  // (Bun may drain the event loop while async generators/promises are still active)
  const keepAlive = setInterval(() => {}, 60_000);
  const cleanup = () => {
    clearInterval(keepAlive);
    process.exit(0);
  };
  process.on("SIGINT", cleanup);
  process.on("SIGTERM", cleanup);
  try {
    header("docx-corpus", version);

    // Resolve crawl IDs: from param, config, or fetch latest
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

    section("Configuration");
    keyValue("Storage", describeR2(r2));
    keyValue("Crawl(s)", resolvedCrawlIds.join(", "));
    keyValue("Fetch", options.lambda ? `cc-fetch Lambda (${options.lambda.region})` : "HTTPS");
    keyValue("Workers", source.concurrency);
    if (force) keyValue("Force", "re-process all URLs");
    if (retryFailed) keyValue("Retry", "re-download failed URLs");
    if (verbose) keyValue("Verbose", "enabled");
    if (allowPartial) keyValue("Partial", "allowed");
    blank();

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

    const db = await deps.createDb(config.database.url);

    // Pre-load known URL hashes for fast skip checking
    // --retry-failed: exclude failed URLs so they get re-downloaded
    // --force: skip loading entirely, re-process all URLs
    section("Loading");
    const processedHashes = force
      ? new Set<string>()
      : await db.getProcessedUrlHashes({ excludeFailed: retryFailed });
    keyValue("Processed", `${processedHashes.size} hashes`);

    // Aggregate stats across all crawls
    const totalStats = { saved: 0, skipped: 0, failed: 0, invalidCdx: 0 };
    const streamFailures: string[] = [];

    // Process each crawl
    for (const crawlId of resolvedCrawlIds) {
      // Pre-load URLs already tracked under this crawl for cross-crawl dedup
      const crawlUrls = force ? new Set<string>() : await db.getUrlsForCrawl(crawlId);
      keyValue("Crawl URLs", `${crawlUrls.size} tracked in ${crawlId}`);

      const crawlStartTime = Date.now();

      // Per-crawl stats
      const stats = {
        saved: 0,
        skipped: 0,
        failed: 0,
        discovered: 0,
        invalidCdx: 0,
      };

      // Parallel download setup
      const downloadLimit = pLimit(source.concurrency);
      const rateLimiter = createRateLimiter({
        initialRps: config.crawl.rateLimitRps,
        minRps: config.crawl.minRps,
        maxRps: config.crawl.maxRps,
      });

      // Track throughput (reset per crawl)
      let lastThroughputUpdate = crawlStartTime;
      let docsAtLastUpdate = 0;
      let currentDocsPerSec = 0;

      // Track line count for clearing
      let prevLineCount = 2;

      // Error logging for verbose mode
      const onError = verbose
        ? (_status: number, url: string, message: string) => {
            clearLines(prevLineCount);
            logError(`${message} - ${url}`);
            prevLineCount = 0;
          }
        : undefined;

      // Progress update function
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

        prevLineCount = writeMultiLineProgress(lines, prevLineCount);
      };

      blank();
      section(`Processing ${crawlId}`);
      updateProgress();

      const outcomes = captureOutcomes(db);
      const tasks: Set<Promise<void>> = new Set();
      let processingFailure: Error | undefined;

      // Batch cross-crawl dup inserts to avoid per-record DB round trips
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
          processingFailure ??= new Error(
            `Recording duplicates for ${crawlId} failed: ${message}. The manifest was not regenerated.`,
            { cause: err },
          );
        }
      };

      try {
        const onInvalidCdx = () => {
          stats.invalidCdx++;
        };
        for await (const record of deps.streamCdx(r2, crawlId, onInvalidCdx)) {
          if (processingFailure) break;
          stats.discovered++;

          // Fast skip: URL already processed (outside downloadLimit for instant throughput)
          if (!force && processedHashes.has(md5Url(record.url))) {
            stats.skipped++;
            // Queue cross-crawl dup record if URL exists in DB but not under this crawl
            if (!crawlUrls.has(record.url)) {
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

          updateProgress();

          const task = downloadLimit(async () => {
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
              });
              crawlUrls.add(record.url);
              updateProgress();
            } catch (err) {
              stats.failed++;
              clearLines(prevLineCount);
              const message = `Error processing ${record.url}: ${err instanceof Error ? err.message : String(err)}`;
              processingFailure ??= new Error(`${message}. The manifest was not regenerated.`, {
                cause: err,
              });
              logError(message);
              prevLineCount = 0;
            }
          }).finally(() => tasks.delete(task));

          tasks.add(task);

          if (tasks.size >= source.concurrency * 2) {
            await Promise.race(tasks);
          }
        }
      } catch (err) {
        clearLines(prevLineCount);
        const message = err instanceof Error ? err.message : String(err);
        logError(`CDX stream error: ${message}`);
        streamFailures.push(`${crawlId}: ${message}`);
        prevLineCount = 0;
      }

      // Flush remaining cross-crawl dup records
      await Promise.all(tasks);
      await flushDups();
      clearLines(prevLineCount);
      if (processingFailure) throw processingFailure;

      // Accumulate totals
      totalStats.saved += stats.saved;
      totalStats.skipped += stats.skipped;
      totalStats.failed += stats.failed;
      totalStats.invalidCdx += stats.invalidCdx;
    }

    blank();
    section("Summary");
    keyValue("Saved", totalStats.saved);
    keyValue("Skipped", totalStats.skipped);
    keyValue("Failed", totalStats.failed);
    if (totalStats.invalidCdx > 0) keyValue("Bad CDX", `${totalStats.invalidCdx} lines skipped`);
    blank();

    if (streamFailures.length > 0) {
      throw new Error(
        `CDX stream failed, so the manifest was not regenerated:\n  ${streamFailures.join("\n  ")}`,
      );
    }

    const manifest = await deps.generateManifest(config.database.url, config.storage.localPath, r2);
    if (manifest) {
      section("Manifest");
      keyValue("Documents", manifest.count);
      keyValue("File", "manifest.txt");
      keyValue("Uploaded", "R2");
      blank();
    }

    const duration = Date.now() - startTime;
    writeLine(`Done in ${formatDuration(duration)}`);
  } finally {
    clearInterval(keepAlive);
    process.off("SIGINT", cleanup);
    process.off("SIGTERM", cleanup);
  }
}

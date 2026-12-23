import { mkdir, open, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";
import {
  CDX_FILTER_VERSION,
  type CrawlDeps,
  defaultScrapeDeps,
  getAllCrawlIds,
  getCrawlCompleteness,
  type InvokeCdxShard,
  isCrawlId,
  lambdaInvoker,
  loadConfig,
  processStopSignals,
  r2CrawlDeps,
  READABLE_CDX_FILTER_VERSIONS,
  type ScrapeDeps,
  ScrapeInterrupted,
  type ScrapeOptions,
  type ScrapeResult,
  scrape,
} from "@docx-corpus/scraper";
import {
  ConfigError,
  createDb,
  formatDuration,
  header,
  positiveInt,
  writeErrorLine,
  writeLine,
} from "@docx-corpus/shared";
import { isRecord } from "@docx-corpus/shared/is-record";
import { parseFlags } from "../flags";
import { version } from "../../../../package.json";
import { filterMissingShards } from "./cdx-filter";

const HELP = `
corpus backfill - Filter and scrape every Common Crawl crawl, unattended

Usage
  corpus backfill [options]

Walks every crawl Common Crawl lists, newest first. For each crawl it does
what 'corpus cdx-filter --crawl <id>' and then
'corpus scrape --crawl <id> --fetch lambda --retry-failed' do: it invokes
the cdx-filter Lambda for the CDX shards that are not filtered yet (see
'corpus cdx-filter --help'), and once every shard is there, scrapes the
crawl through the cc-fetch Lambda. The two steps run one after the other, so no more than
--filter-concurrency or --lambda-concurrency Lambdas run at once. Keep
each within the AWS account's Lambda concurrency limit (10).

A crawl is complete when filtering leaves no shard missing and its scrape
finishes without an error and without records that failed for a reason
that may pass, such as Common Crawl throttling. Records that are not a
docx, truncated or corrupt do not hold a crawl back, nor do records whose
WARC read cc-fetch was refused (403) or found missing (404 or 416) after the
record had already failed the same way: those are not fetched again. With --state, completed crawls are recorded in
that file with the filter version, so a restart skips them. A crawl
completed under a filter version whose shards are no longer read is done
again. The run stops before the first crawl if it cannot write the file.

A crawl that fails, in either step, or is left incomplete is logged and
retried on the next pass, whose scrape fetches again only the records
that failed for a reason that may pass. The run backs off, from 1 minute doubling up to 30, and goes on with
the next crawl. A configuration error, such as a missing environment
variable or credentials AWS or R2 refuses, stops the run.

After a pass the run sleeps 6 hours and starts another, which picks up
new crawls and retries the ones that failed. With --once it stops after
one pass, and exits non-zero if a crawl failed.

Ctrl-C or SIGTERM starts no new crawl. A scrape in progress stops the way
'corpus scrape' does, waiting up to 5.5 minutes for records in flight.
cdx-filter invocations in flight are left to finish on their own; the
shards they write are used on the next run. Press Ctrl-C again to quit
at once.

Options
  --from <id>       Start the first pass at this crawl (e.g. CC-MAIN-2024-10)
                    and go on to older ones. Later passes cover every crawl
  --state <path>    JSON file recording completed crawls (default: none,
                    so a restart checks every crawl again)
  --once            Stop after one pass instead of sleeping and passing again
  --filter-concurrency <n>
                    cdx-filter Lambdas running at once (default: 5)
  --lambda-concurrency <n>
                    Maximum cc-fetch invocations in flight, 50 records each
                    (default: 5)
  --region <r>      AWS region of both Lambdas (default: us-east-1)
  --help, -h        Show this help

Environment Variables
  DATABASE_URL            Postgres the scrape records outcomes in
  CLOUDFLARE_ACCOUNT_ID   Cloudflare account ID
  R2_ACCESS_KEY_ID        R2 access key
  R2_SECRET_ACCESS_KEY    R2 secret key
  R2_BUCKET_NAME          R2 bucket (default: docx-corpus)
  AWS_ACCESS_KEY_ID       AWS credentials allowed to invoke cdx-filter and
  AWS_SECRET_ACCESS_KEY   cc-fetch (or AWS_PROFILE)

Examples
  corpus backfill --state backfill-state.json
  corpus backfill --once --from CC-MAIN-2024-10
`;

export const PASS_INTERVAL_MS = 6 * 60 * 60_000;
export const FAILURE_BACKOFF_MS = 60_000;
export const MAX_FAILURE_BACKOFF_MS = 30 * 60_000;

export function failureBackoff(failuresInARow: number): number {
  return Math.min(MAX_FAILURE_BACKOFF_MS, FAILURE_BACKOFF_MS * 2 ** (failuresInARow - 1));
}

export interface CompletedCrawl {
  filterVersion: number;
  completedAt: string;
}

export interface BackfillState {
  completed: Record<string, CompletedCrawl>;
}

export interface StateStore {
  load(): Promise<BackfillState>;
  save(state: BackfillState): Promise<void>;
}

function isCompletedCrawl(value: unknown): value is CompletedCrawl {
  return (
    isRecord(value) &&
    typeof value.filterVersion === "number" &&
    typeof value.completedAt === "string"
  );
}

export function parseBackfillState(text: string, path: string): BackfillState {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new ConfigError(
      `${path} is not valid JSON (${err instanceof Error ? err.message : String(err)}). ` +
        "Fix or delete it; without it every crawl is checked again.",
    );
  }
  const completed = isRecord(parsed) ? parsed.completed : undefined;
  if (!isRecord(completed) || !Object.values(completed).every(isCompletedCrawl)) {
    throw new ConfigError(
      `${path} is not a backfill state file: it needs "completed", mapping crawl IDs to ` +
        "{ filterVersion, completedAt }. Fix or delete it; without it every crawl is checked again.",
    );
  }
  const crawls: Record<string, CompletedCrawl> = {};
  for (const [id, crawl] of Object.entries(completed)) {
    if (isCompletedCrawl(crawl)) crawls[id] = crawl;
  }
  return { completed: crawls };
}

export function fileStateStore(path: string): StateStore {
  return {
    async load() {
      const file = Bun.file(path);
      if (!(await file.exists())) return { completed: {} };
      return parseBackfillState(await file.text(), path);
    },
    async save(state) {
      const partial = `${path}.${process.pid}.partial`;
      await mkdir(dirname(path), { recursive: true });
      try {
        const file = await open(partial, "w");
        try {
          await file.writeFile(`${JSON.stringify(state, null, 2)}\n`);
          await file.sync();
        } finally {
          await file.close();
        }
        await rename(partial, path);
      } catch (err) {
        await rm(partial, { force: true });
        throw err;
      }
    },
  };
}

export function memoryStateStore(): StateStore {
  let saved: BackfillState = { completed: {} };
  return {
    load: async () => structuredClone(saved),
    save: async (state) => {
      saved = structuredClone(state);
    },
  };
}

export interface StopControl {
  readonly stopped: boolean;
  onStop(listener: () => void): () => void;
  stop(): void;
}

export function stopControl(): StopControl {
  let stopped = false;
  const listeners = new Set<() => void>();
  return {
    get stopped() {
      return stopped;
    },
    onStop(listener) {
      if (stopped) {
        listener();
        return () => {};
      }
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    stop() {
      if (stopped) return;
      stopped = true;
      const woken = Array.from(listeners);
      listeners.clear();
      for (const listener of woken) listener();
    },
  };
}

export interface FilterResult {
  shards: number;
  missing: number;
}

export interface BackfillDeps {
  listCrawls: () => Promise<string[]>;
  filter: (crawlId: string) => Promise<FilterResult>;
  scrape: (
    crawlId: string,
    onStopSignal: (stop: () => void) => () => void,
  ) => Promise<ScrapeResult>;
  state: StateStore;
  stop: StopControl;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  log?: (line: string) => void;
  logError?: (line: string) => void;
}

export interface BackfillOptions {
  from?: string;
  once?: boolean;
}

export type BackfillResult = "complete" | "failed" | "stopped";

type CrawlOutcome =
  | { kind: "complete"; detail: string }
  | { kind: "failed" | "incomplete"; reason: string }
  | { kind: "stopped"; message?: string };

type Raced<T> = { stopped: true } | { stopped: false; value: T };

function untilStopped<T>(work: Promise<T>, stop: StopControl): Promise<Raced<T>> {
  return new Promise((resolve, reject) => {
    const off = stop.onStop(() => {
      void work.catch(() => {});
      resolve({ stopped: true });
    });
    work.then(
      (value) => {
        off();
        resolve({ stopped: false, value });
      },
      (err: unknown) => {
        off();
        reject(err);
      },
    );
  });
}

const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));

async function backfillCrawl(crawlId: string, deps: BackfillDeps): Promise<CrawlOutcome> {
  let filtered: FilterResult;
  try {
    const raced = await untilStopped(deps.filter(crawlId), deps.stop);
    if (raced.stopped) return { kind: "stopped" };
    filtered = raced.value;
  } catch (err) {
    if (err instanceof ConfigError) throw err;
    return { kind: "failed", reason: `filtering failed: ${errorMessage(err)}` };
  }
  if (filtered.missing > 0) {
    return {
      kind: "failed",
      reason: `${filtered.missing} of ${filtered.shards} CDX shards are still missing after filtering, so it was not scraped`,
    };
  }
  if (deps.stop.stopped) return { kind: "stopped" };

  let scraped: ScrapeResult;
  try {
    scraped = await deps.scrape(crawlId, (stop) => deps.stop.onStop(stop));
  } catch (err) {
    if (err instanceof ConfigError) throw err;
    if (err instanceof ScrapeInterrupted) return { kind: "stopped", message: err.message };
    return { kind: "failed", reason: `scraping failed: ${errorMessage(err)}` };
  }
  if (scraped.retryable > 0) {
    return {
      kind: "incomplete",
      reason:
        `${scraped.retryable} ${scraped.retryable === 1 ? "record" : "records"} failed for a ` +
        "reason that may pass, such as Common Crawl throttling",
    };
  }
  return { kind: "complete", detail: `${filtered.shards} CDX shards filtered, scraped` };
}

export async function runBackfillLoop(
  options: BackfillOptions,
  deps: BackfillDeps,
): Promise<BackfillResult> {
  const { stop, state: store } = deps;
  const sleep = deps.sleep ?? ((ms: number) => Bun.sleep(ms));
  const now = deps.now ?? Date.now;
  const timestamp = (at = now()) => new Date(at).toISOString();
  const log = (line: string) => (deps.log ?? writeLine)(`${timestamp()} backfill: ${line}`);
  const logError = (line: string) =>
    (deps.logError ?? writeErrorLine)(`${timestamp()} backfill: ${line}`);
  const pause = async (ms: number) => {
    await untilStopped(sleep(ms), stop);
  };

  const state = await store.load();
  try {
    await store.save(state);
  } catch (err) {
    throw new ConfigError(
      `The backfill state cannot be saved, so no crawl would be recorded complete: ${errorMessage(err)}`,
      { cause: err },
    );
  }
  let from = options.from;
  let failuresInARow = 0;

  for (let pass = 1; !stop.stopped;) {
    let crawls: string[];
    try {
      crawls = await deps.listCrawls();
    } catch (err) {
      if (err instanceof ConfigError || options.once) throw err;
      failuresInARow++;
      const wait = failureBackoff(failuresInARow);
      logError(
        `listing Common Crawl's crawls failed: ${errorMessage(err)}. Trying again in ${formatDuration(wait)}.`,
      );
      await pause(wait);
      continue;
    }
    failuresInARow = 0;
    if (from !== undefined) {
      const start = crawls.indexOf(from);
      if (start < 0) {
        throw new ConfigError(`--from ${from} is not a crawl Common Crawl lists`);
      }
      crawls = crawls.slice(start);
      from = undefined;
    }

    const pending = crawls.filter(
      (id) => !READABLE_CDX_FILTER_VERSIONS.includes(state.completed[id]?.filterVersion ?? 0),
    );
    log(
      `pass ${pass}: ${pending.length} of ${crawls.length} crawls to filter and scrape, newest first`,
    );
    let completed = 0;
    const failed: string[] = [];
    const incomplete: string[] = [];
    for (const [i, crawlId] of pending.entries()) {
      if (stop.stopped) return "stopped";
      log(`${crawlId}: filtering and scraping`);
      const started = now();
      const outcome = await backfillCrawl(crawlId, deps);
      const took = formatDuration(now() - started);
      if (outcome.kind === "stopped") {
        if (outcome.message) logError(outcome.message);
        log(`${crawlId} stopped after ${took}, not complete; a restart picks it up again`);
        return "stopped";
      }
      if (outcome.kind === "complete") {
        state.completed[crawlId] = {
          filterVersion: CDX_FILTER_VERSION,
          completedAt: timestamp(),
        };
        try {
          await store.save(state);
        } catch (err) {
          logError(
            `saving the backfill state failed: ${errorMessage(err)}. ${crawlId} counts as complete ` +
              "for this run, but a restart before the next successful save does it again.",
          );
        }
        failuresInARow = 0;
        completed++;
        log(`${crawlId} complete in ${took}: ${outcome.detail}`);
        continue;
      }
      (outcome.kind === "incomplete" ? incomplete : failed).push(crawlId);
      failuresInARow++;
      logError(
        `${crawlId} ${outcome.kind === "incomplete" ? "is incomplete" : "failed"} after ${took}: ` +
          `${outcome.reason}. It is retried next pass.`,
      );
      if (i < pending.length - 1) {
        const wait = failureBackoff(failuresInARow);
        log(`backing off ${formatDuration(wait)} before the next crawl`);
        await pause(wait);
      }
    }

    const listed = (ids: string[]) => (ids.length > 0 ? ` (${ids.join(", ")})` : "");
    log(
      `pass ${pass} done: ${completed} completed, ${incomplete.length} incomplete` +
        `${listed(incomplete)}, ${failed.length} failed${listed(failed)}` +
        `, ${crawls.length - pending.length} already complete`,
    );
    if (options.once) return failed.length + incomplete.length > 0 ? "failed" : "complete";
    if (stop.stopped) break;
    log(`next pass at ${timestamp(now() + PASS_INTERVAL_MS)}`);
    await pause(PASS_INTERVAL_MS);
    pass++;
  }
  return "stopped";
}

export async function closingWhatItOpens<D extends { close(): Promise<void> }, T>(
  open: (url: string) => Promise<D>,
  run: (open: (url: string) => Promise<D>) => Promise<T>,
): Promise<T> {
  const opened: D[] = [];
  try {
    return await run(async (url) => {
      const client = await open(url);
      opened.push(client);
      return client;
    });
  } finally {
    await Promise.allSettled(opened.map((client) => client.close()));
  }
}

export function filterCrawl(
  crawlDeps: CrawlDeps,
  invoke: InvokeCdxShard,
  concurrency: number,
): BackfillDeps["filter"] {
  return async (crawlId) => {
    await filterMissingShards(crawlId, crawlDeps, invoke, { concurrency });
    const { expected, missing } = await getCrawlCompleteness(crawlId, crawlDeps);
    return { shards: expected.length, missing: missing.length };
  };
}

type ScrapeDb = Awaited<ReturnType<ScrapeDeps["createDb"]>>;

export type BackfillScrapeDeps = Omit<ScrapeDeps, "createDb"> & {
  createDb: (url: string) => Promise<ScrapeDb & { close(): Promise<void> }>;
};

export function scrapeCrawl(
  config: ScrapeOptions["config"],
  lambda: NonNullable<ScrapeOptions["lambda"]>,
  scrapeDeps: BackfillScrapeDeps = { ...defaultScrapeDeps, createDb },
): BackfillDeps["scrape"] {
  return (crawlId, onStopSignal) =>
    closingWhatItOpens(scrapeDeps.createDb, (openDb) =>
      scrape(
        { config, retryFailed: true, crawlIds: [crawlId], version, lambda },
        { ...scrapeDeps, createDb: openDb, onStopSignal },
      ),
    );
}

export async function runBackfill(
  args: string[],
  {
    loop = runBackfillLoop,
    exit = (code) => process.exit(code),
  }: { loop?: typeof runBackfillLoop; exit?: (code: number) => never } = {},
) {
  const flags = parseFlags(args, HELP, {
    from: { type: "string" },
    state: { type: "string" },
    once: { type: "boolean", default: false },
    "filter-concurrency": { type: "string", default: "5" },
    "lambda-concurrency": { type: "string", default: "5" },
    region: { type: "string", default: "us-east-1" },
  });
  const filterConcurrency = positiveInt(flags["filter-concurrency"], "--filter-concurrency") ?? 5;
  const invocations = positiveInt(flags["lambda-concurrency"], "--lambda-concurrency") ?? 5;
  const { region } = flags;
  if (flags.from !== undefined && !isCrawlId(flags.from)) {
    throw new ConfigError(`--from got an invalid crawl ID "${flags.from}"`);
  }

  const config = loadConfig();
  const { r2 } = config;
  if (!r2) {
    throw new ConfigError(
      "backfill needs R2 credentials to check filtered shards and store documents. " +
        "Set CLOUDFLARE_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY",
    );
  }
  if (r2.endpoint) {
    throw new ConfigError(
      `The Lambdas write to their own R2 bucket, not ${r2.endpoint}: unset R2_ENDPOINT to backfill`,
    );
  }
  const crawlDeps = r2CrawlDeps(r2);
  const invoke = lambdaInvoker(region);

  header("docx-corpus", version);
  const stop = stopControl();
  const unsubscribe = processStopSignals(() => {
    writeErrorLine("Stopping backfill: no new crawl will start. Press Ctrl-C again to quit now.");
    stop.stop();
  });
  try {
    const result = await loop(
      { from: flags.from, once: flags.once },
      {
        listCrawls: getAllCrawlIds,
        filter: filterCrawl(crawlDeps, invoke, filterConcurrency),
        scrape: scrapeCrawl(config, { region, invocations }),
        state: flags.state ? fileStateStore(flags.state) : memoryStateStore(),
        stop,
      },
    );
    exit(result === "stopped" ? 130 : result === "failed" ? 1 : 0);
  } finally {
    unsubscribe();
  }
}

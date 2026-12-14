import {
  getCrawlIds,
  isCrawlId,
  loadConfig,
  ScrapeInterrupted,
  scrape,
} from "@docx-corpus/scraper";
import { ConfigError, writeErrorLine, positiveInt } from "@docx-corpus/shared";
import { parseFlags } from "../flags";
import { version } from "../../../../package.json";

export type CrawlSpec = { count: number } | { ids: string[] };

export function parseCrawlSpec(value: string): CrawlSpec {
  if (/^\d+$/.test(value)) return { count: parseInt(value, 10) };
  const ids = value
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  const invalid = ids.find((id) => !isCrawlId(id));
  if (invalid !== undefined) throw new ConfigError(`--crawl got an invalid crawl ID "${invalid}"`);
  return { ids };
}

const HELP = `
corpus scrape - Download .docx files from Common Crawl

Usage
  corpus scrape [options]

Options
  --crawl <spec>  Crawl(s) to process (default: latest)
                    <n>         Latest n crawls (e.g., --crawl 3)
                    <id>        Single crawl ID
                    <id>,<id>   Comma-separated list
  --force, -f       Re-process all URLs from scratch
  --retry-failed    Also re-download URLs whose download failed
  --allow-partial   Scrape crawls that are missing filtered CDX shards
  --fetch <how>     Where WARC records come from (default: https)
                      https    data.commoncrawl.org, rate limited
                      lambda   Common Crawl's S3 bucket, through the cc-fetch
                               Lambda, which also stores documents in R2
  --region <r>      AWS region of the cc-fetch Lambda (default: us-east-1)
  --lambda-concurrency <n>
                    Maximum cc-fetch invocations in flight, 50 records each
                    (default: 5)
  --no-manifest     Do not regenerate the manifest at the end (see
                    'corpus manifest')
  --verbose, -v     Show detailed logs for debugging
  --help, -h        Show this help

Each crawl must be completely filtered (see 'corpus crawls'). A crawl
missing CDX shards is refused unless --allow-partial is passed. The run
exits non-zero and leaves the manifest unchanged if reading the index,
invoking the Lambda, storing a document or recording its outcome fails,
unless the store failed with a transient R2 error: an HTTP 5xx other than
501 or 505, SlowDown or a dropped connection. Such a store is retried 3
more times with backoff; if it still fails, the record is left interrupted
for the rerun and the run goes on. After 5 such records in a row, stores
pause for 15 to 30 seconds, doubling up to 5 minutes, until one succeeds.
Ctrl-C ends a pause. With --fetch lambda, a transient R2 failure inside
the Lambda also leaves its record interrupted, and slows invocations as
Common Crawl throttling does (see below).
A database call that fails with a transient error, such as a dropped,
refused or timed-out connection, a server shutdown, too many connections,
a serialization failure or a deadlock, is retried the same way, on a new
connection if the old one was lost. If it still fails, the record is left
interrupted, or not recorded, for the rerun, and the run goes on; database
calls pause after 5 such failures in a row. Any other database error stops
the run.
With --fetch lambda it invokes the Lambda once with no records before
scanning, so if AWS refuses the credentials or cannot find the function, the
run stops before fetching any record. If R2 refuses its keys, the run stops
with an error without marking the refused records failed; other records in
flight can still be marked failed for their own errors.
A failed or timed-out Lambda invocation fails only its batch: the run goes
on and exits non-zero at the end. Five failed invocations in a row stop it.
Rerun the same command to retry interrupted uploads and Lambda requests.

When the Lambda reports that Common Crawl's bucket is throttling it (S3
SlowDown) and records still failed after its retries, the run halves the
invocations in flight and pauses new ones, for 7.5 seconds up to 5 minutes.
A failed invocation backs off the same way. Throttling the Lambda retried
past does not lower the count. The run adds an invocation back after a
full round of invocations in a row that did not fail and in which no
record failed under throttling.

Ctrl-C stops starting new records and waits up to 5.5 minutes, the
Lambda's timeout plus a margin, for records in flight to finish and be
recorded, then exits without regenerating the manifest. Records whose
invocation had not started are left to the rerun. Press Ctrl-C again to
quit at once. Staged files a stopped scrape or a failed invocation leaves
in incoming/ can be deleted later with 'corpus incoming'.
Use --retry-failed to also retry ordinary download failures, such as
network errors, throttling and Lambda errors. A URL whose every capture was
not a docx, or was truncated or corrupt, is never retried. Neither is a
record whose WARC read Common Crawl's S3 bucket refused (403) or did not
have (404 or 416) through the cc-fetch Lambda after the record had already
failed the same way in that crawl: other crawls' records of its URL still are.
Over HTTPS, a 403, 429 or 503 from Common Crawl pauses every worker and
lowers the request rate. If Common Crawl refuses every request for 30
minutes, the run stops, and the next run retries the records it stopped on.

Environment Variables
  CRAWL_ID             Common Crawl index ID (e.g., CC-MAIN-2025-51)
  CONCURRENCY          Parallel WARC file downloads over HTTPS (default: 1)
  RATE_LIMIT_RPS       WARC requests per second over HTTPS (default: 2)
  AWS_PROFILE          AWS credentials allowed to invoke cc-fetch (--fetch lambda)

Examples
  corpus scrape --crawl CC-MAIN-2025-51
  corpus scrape --crawl CC-MAIN-2025-51,CC-MAIN-2025-48
  corpus scrape --crawl CC-MAIN-2026-12 --fetch lambda --retry-failed
`;

export function parseFetchFlags(flags: {
  fetch?: string;
  region?: string;
  "lambda-concurrency"?: string;
}): { region: string; invocations: number } | undefined {
  const fetch = flags.fetch ?? "https";
  if (fetch !== "https" && fetch !== "lambda") {
    throw new ConfigError(`--fetch must be https or lambda, got "${fetch}"`);
  }
  const invocations = positiveInt(flags["lambda-concurrency"], "--lambda-concurrency");
  if (fetch === "https") {
    if (flags.region !== undefined || invocations !== undefined) {
      throw new ConfigError("--region and --lambda-concurrency need --fetch lambda");
    }
    return undefined;
  }
  return { region: flags.region ?? "us-east-1", invocations: invocations ?? 5 };
}

export async function runScrape(
  args: string[],
  {
    run = scrape,
    exit = (code) => process.exit(code),
  }: { run?: typeof scrape; exit?: (code: number) => never } = {},
) {
  const flags = parseFlags(args, HELP, {
    crawl: { type: "string" },
    verbose: { type: "boolean", short: "v" },
    force: { type: "boolean", short: "f" },
    "retry-failed": { type: "boolean" },
    "allow-partial": { type: "boolean" },
    fetch: { type: "string" },
    region: { type: "string" },
    "lambda-concurrency": { type: "string" },
    "no-manifest": { type: "boolean" },
  });
  const lambda = parseFetchFlags(flags);
  const config = loadConfig();
  const spec = flags.crawl === undefined ? undefined : parseCrawlSpec(flags.crawl);

  let crawlIds: string[] | undefined;
  if (spec && "count" in spec) {
    if (spec.count < 1) {
      writeErrorLine("Error: --crawl count must be at least 1");
      process.exit(1);
    }
    crawlIds = await getCrawlIds(spec.count);
    if (crawlIds.length === 0) {
      writeErrorLine("Error: No crawls available");
      process.exit(1);
    }
    if (crawlIds.length < spec.count) {
      writeErrorLine(`Warning: Only ${crawlIds.length} crawls available (requested ${spec.count})`);
    }
  } else if (spec) {
    if (spec.ids.length === 0) {
      writeErrorLine("Error: --crawl requires at least one valid crawl ID");
      process.exit(1);
    }
    crawlIds = spec.ids;
  }

  try {
    await run({
      config,
      verbose: flags.verbose,
      force: flags.force,
      retryFailed: flags["retry-failed"],
      allowPartial: flags["allow-partial"],
      crawlIds,
      version,
      lambda,
      skipManifest: flags["no-manifest"],
    });
  } catch (err) {
    if (!(err instanceof ScrapeInterrupted)) throw err;
    writeErrorLine(err.message);
    exit(130);
  }

  exit(0);
}

import {
  type CrawlCompleteness,
  type CrawlDeps,
  getAllCrawlIds,
  type InvokeCdxShard,
  invokeCdxFilter,
  lambdaInvoker,
  listFilteredCrawls,
  planCdxFilter,
  r2CrawlDeps,
} from "@docx-corpus/scraper";
import {
  blank,
  ConfigError,
  header,
  keyValue,
  loadR2Config,
  section,
  writeErrorLine,
  writeLine,
} from "@docx-corpus/shared";
import { parseFlags, positiveInt } from "../flags";
import { version } from "../../../package.json";

const HELP = `
corpus cdx-filter - Filter Common Crawl indexes for .docx URLs via Lambda

Usage
  corpus cdx-filter [options]

The Lambda runs in us-east-1, next to Common Crawl's S3 bucket, which
avoids the rate limits on Common Crawl's HTTPS API.

With no flags, shows which crawls are complete, partial, or unfiltered.
A crawl is complete when R2 has a filtered file for every CDX shard
Common Crawl lists for it.

Filtering a crawl invokes the Lambda only for its missing shards: all of
them for an unfiltered crawl, the missing ones for a partial crawl, none
for a complete crawl. Invocations run asynchronously, so wait for them
to finish before re-running, or in-flight shards are invoked again.

Options
  --crawl <id>      Filter a specific crawl (e.g. CC-MAIN-2026-08)
  --all             Filter every crawl that is not complete
  --latest <n>      Filter the latest N crawls that are not complete
  --region <r>      AWS region for Lambda (default: us-east-1)
  --concurrency <n> Parallel Lambda invocations per crawl (default: 10)
  --help, -h        Show this help

Environment Variables
  AWS_PROFILE                 AWS credentials for Lambda invocation
  CLOUDFLARE_ACCOUNT_ID       Cloudflare account ID (for R2 lookup)
  R2_ACCESS_KEY_ID            R2 access key
  R2_SECRET_ACCESS_KEY        R2 secret key
  R2_ENDPOINT                 Shows status from this store; filtering needs it unset,
                              since the Lambda writes to its own R2 bucket

Examples
  corpus cdx-filter                          # Show crawl status
  corpus cdx-filter --crawl CC-MAIN-2026-08  # Filter one crawl's missing shards
  corpus cdx-filter --latest 3               # Filter 3 newest incomplete crawls
  corpus cdx-filter --all                    # Filter everything incomplete
`;

const MONITOR = "aws logs tail /aws/lambda/cdx-filter --follow --region us-east-1";

export function describeCompleteness({ status, expected, present, missing }: CrawlCompleteness) {
  if (status === "complete") return `complete, ${expected.length} shards`;
  if (status === "unfiltered") return `unfiltered, ${expected.length} shards`;
  return `partial, ${present.length}/${expected.length} shards (${missing.length} missing)`;
}

export async function filterMissingShards(
  crawlId: string,
  deps: CrawlDeps,
  invoke: InvokeCdxShard,
  concurrency: number,
): Promise<string[]> {
  const { completeness, shardPaths } = await planCdxFilter(crawlId, deps);
  writeLine(`  ${crawlId}: ${describeCompleteness(completeness)}`);
  if (shardPaths.length === 0) return [];

  const { queued, failed } = await invokeCdxFilter(crawlId, shardPaths, { invoke, concurrency });
  writeLine(`  Queued ${queued.length} Lambda invocations`);
  for (const { path, error } of failed) {
    writeErrorLine(`  Failed to queue ${path}: ${error}`);
  }
  return failed.map((f) => f.path);
}

export async function runCdxFilter(args: string[]) {
  const flags = parseFlags(args, HELP, {
    crawl: { type: "string" },
    all: { type: "boolean", default: false },
    latest: { type: "string" },
    region: { type: "string", default: "us-east-1" },
    concurrency: { type: "string", default: "10" },
  });
  const { crawl: crawlId, all: filterAll, region } = flags;
  const latest = positiveInt(flags.latest, "--latest");
  const concurrency = positiveInt(flags.concurrency, "--concurrency") ?? 10;

  const r2 = loadR2Config();
  if (!r2) {
    throw new ConfigError(
      "Cloudflare R2 credentials are required to check filtered shards. " +
        "Set CLOUDFLARE_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY",
    );
  }
  if (r2.endpoint && (crawlId || filterAll || latest)) {
    throw new ConfigError(
      `The Lambda writes filtered shards to its own R2 bucket, not ${r2.endpoint}: ` +
        "unset R2_ENDPOINT to filter crawls",
    );
  }
  const deps = r2CrawlDeps(r2);

  header("docx-corpus", version);

  writeLine("Fetching crawl index from Common Crawl...");
  const allCrawlIds = await getAllCrawlIds();
  writeLine(`Found ${allCrawlIds.length} crawls available\n`);

  let toProcess: string[];
  if (crawlId) {
    if (!allCrawlIds.includes(crawlId)) {
      throw new ConfigError(
        `Unknown crawl ID: ${crawlId}. Use 'corpus cdx-filter' to see available crawls`,
      );
    }
    toProcess = [crawlId];
  } else {
    const filtered = await listFilteredCrawls(deps);
    const statusById = new Map(filtered.map((c) => [c.id, c.completeness]));
    const complete = filtered.filter((c) => c.completeness.status === "complete");
    const partial = filtered.filter((c) => c.completeness.status === "partial");
    const unfiltered = allCrawlIds.filter((id) => !statusById.has(id));
    const incomplete = allCrawlIds.filter((id) => statusById.get(id)?.status !== "complete");

    section(`Crawl status (${allCrawlIds.length} total)`);
    keyValue("Complete", `${complete.length} crawls`);
    keyValue("Partial", `${partial.length} crawls`);
    keyValue("Unfiltered", `${unfiltered.length} crawls`);
    blank();

    if (partial.length > 0) {
      section("Partial crawls (newest first)");
      for (const crawl of partial) keyValue(crawl.id, describeCompleteness(crawl.completeness));
      blank();
    }

    if (unfiltered.length > 0) {
      section("Unfiltered crawls (newest first)");
      for (const id of unfiltered.slice(0, 20)) writeLine(`  ${id}`);
      if (unfiltered.length > 20) writeLine(`  ... and ${unfiltered.length - 20} more`);
      blank();
    }

    if (!filterAll && !latest) {
      if (incomplete.length > 0) {
        writeLine("To filter incomplete crawls (only missing shards are invoked):");
        writeLine("  corpus cdx-filter --latest 1       # newest incomplete");
        writeLine(`  corpus cdx-filter --all            # all ${incomplete.length} incomplete`);
        writeLine(`  corpus cdx-filter --crawl ${incomplete[0]}  # specific crawl`);
      }
      return;
    }

    toProcess = filterAll ? incomplete : incomplete.slice(0, latest);
  }

  const invoke = lambdaInvoker(region);
  const failed: string[] = [];
  section(`Filtering ${toProcess.length} crawl${toProcess.length === 1 ? "" : "s"}`);
  for (const id of toProcess) {
    failed.push(...(await filterMissingShards(id, deps, invoke, concurrency)));
  }

  blank();
  writeLine(`Monitor: ${MONITOR}`);
  if (failed.length > 0) {
    writeErrorLine(
      `${failed.length} Lambda invocation(s) failed to queue. Re-run the same command to retry the missing shards.`,
    );
    process.exit(1);
  }
}

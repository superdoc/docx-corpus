import {
  type CrawlCompleteness,
  type CrawlDeps,
  getAllCrawlIds,
  isCrawlId,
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
  positiveInt,
} from "@docx-corpus/shared";
import { parseFlags } from "../flags";
import { version } from "../../../../package.json";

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
for a complete crawl. Each invocation waits for its shard to finish, so
--concurrency is the number of Lambdas running at once. A shard that
fails is retried, then reported; re-run the same command to resume.

Shards written by the current filter version or the one before it count,
since the current version only drops records the one before it kept;
readers drop those records as they read. Shards an older version wrote
stay in R2 but are filtered again.

Options
  --crawl <id>      Filter a specific crawl (e.g. CC-MAIN-2026-08)
  --all             Filter every crawl that is not complete
  --latest <n>      Filter the latest N crawls that are not complete
  --region <r>      AWS region for Lambda (default: us-east-1)
  --concurrency <n> Lambdas running at once (default: 10)
  --attempts <n>    Invocations per shard before it is reported failed (default: 3)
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

export interface FilterOptions {
  concurrency: number;
  attempts?: number;
  sleep?: (ms: number) => Promise<void>;
}

export async function filterMissingShards(
  crawlId: string,
  deps: CrawlDeps,
  invoke: InvokeCdxShard,
  { concurrency, attempts, sleep }: FilterOptions,
): Promise<string[]> {
  const { completeness, shardPaths } = await planCdxFilter(crawlId, deps);
  writeLine(`  ${crawlId}: ${describeCompleteness(completeness)}`);
  if (shardPaths.length === 0) return [];

  const { filtered, failed } = await invokeCdxFilter(crawlId, shardPaths, {
    invoke,
    concurrency,
    attempts,
    sleep,
    onProgress: (done, total) => process.stdout.write(`\r  Filtered ${done}/${total} shards`),
  });
  process.stdout.write("\n");
  const total = (key: "records" | "docx" | "ooxml" | "invalid") =>
    filtered.reduce((sum, shard) => sum + shard[key], 0);
  writeLine(
    `  Filtered ${filtered.length} shards: ${total("records")} candidates ` +
      `(${total("docx")} labeled docx, ${total("ooxml")} detected OOXML), ` +
      `${total("invalid")} malformed lines`,
  );
  for (const { path, error } of failed) {
    writeErrorLine(`  Failed ${path}: ${error}`);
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
    attempts: { type: "string", default: "3" },
  });
  const { crawl: crawlId, all: filterAll, region } = flags;
  if (crawlId !== undefined && !isCrawlId(crawlId)) {
    throw new ConfigError(`--crawl got an invalid crawl ID "${crawlId}"`);
  }
  const latest = positiveInt(flags.latest, "--latest");
  const concurrency = positiveInt(flags.concurrency, "--concurrency") ?? 10;
  const attempts = positiveInt(flags.attempts, "--attempts") ?? 3;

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
  writeLine(`  Lambda logs: ${MONITOR}`);
  for (const id of toProcess) {
    failed.push(...(await filterMissingShards(id, deps, invoke, { concurrency, attempts })));
  }

  blank();
  if (failed.length > 0) {
    writeErrorLine(
      `${failed.length} shard(s) failed after retries. Re-run the same command to filter the missing shards.`,
    );
    process.exit(1);
  }
}

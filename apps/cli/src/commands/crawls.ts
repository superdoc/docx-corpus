import { listFilteredCrawls, r2CrawlDeps } from "@docx-corpus/scraper";
import {
  blank,
  header,
  keyValue,
  loadR2Config,
  section,
  writeErrorLine,
  writeLine,
} from "@docx-corpus/shared";
import { parseFlags } from "../flags";
import { version } from "../../../../package.json";
import { describeCompleteness } from "./cdx-filter";

const HELP = `
corpus crawls - List CDX-filtered crawls in R2 and whether they are complete

Usage
  corpus crawls [options]

Lists every Common Crawl index the cdx-filter Lambda has written to R2.
A crawl is complete when every CDX shard Common Crawl lists for it has
been filtered; complete crawls are ready to scrape. A partial crawl is
missing shards: run 'corpus cdx-filter --crawl <id>' to filter them.
Common Crawl's list of CDX shards for each crawl is fetched one crawl at
a time and kept in $XDG_CACHE_HOME/docx-corpus/cc-index-paths (default
~/.cache), so later runs only fetch the lists of new crawls.

Options
  --help, -h    Show this help

Environment Variables
  CLOUDFLARE_ACCOUNT_ID   Cloudflare account ID (required)
  R2_ACCESS_KEY_ID        R2 access key (required)
  R2_SECRET_ACCESS_KEY    R2 secret key (required)
  R2_BUCKET_NAME          R2 bucket (default: docx-corpus)

Examples
  corpus crawls
`;

export async function runCrawls(args: string[]) {
  parseFlags(args, HELP, {});
  const r2 = loadR2Config();
  if (!r2) {
    writeErrorLine("Error: Cloudflare R2 credentials are required");
    writeErrorLine("Set CLOUDFLARE_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY");
    process.exit(1);
  }

  header("docx-corpus", version);

  const crawls = await listFilteredCrawls(r2CrawlDeps(r2));

  if (crawls.length === 0) {
    writeLine("No filtered crawls found in R2.");
    writeLine("Run the cdx-filter Lambda first: corpus cdx-filter --latest 1");
    process.exit(0);
  }

  section(`Filtered crawls (${crawls.length})`);
  for (const crawl of crawls) {
    const sizeMb = (crawl.totalSize / (1024 * 1024)).toFixed(1);
    keyValue(crawl.id, `${describeCompleteness(crawl.completeness)}, ${sizeMb} MB`);
  }

  blank();
  const partial = crawls.find((c) => c.completeness.status === "partial");
  if (partial) writeLine(`Filter missing shards: corpus cdx-filter --crawl ${partial.id}`);
  const complete = crawls.find((c) => c.completeness.status === "complete");
  if (complete) writeLine(`Scrape the latest complete: corpus scrape --crawl ${complete.id}`);
}

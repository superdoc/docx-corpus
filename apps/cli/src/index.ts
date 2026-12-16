#!/usr/bin/env bun

import { ConfigError, writeErrorLine, writeLine } from "@docx-corpus/shared";
import { runAccounts } from "./commands/accounts";
import { runAudit } from "./commands/audit";
import { runBackfill } from "./commands/backfill";
import { runCaptures } from "./commands/captures";
import { runCdxFilter } from "./commands/cdx-filter";
import { runClassify } from "./commands/classify";
import { runCrawls } from "./commands/crawls";
import { runDb } from "./commands/db";
import { runExport } from "./commands/export";
import { runExtract } from "./commands/extract";
import { runIncoming } from "./commands/incoming";
import { runManifest } from "./commands/manifest";
import { runPublish } from "./commands/publish";
import { runScrape } from "./commands/scrape";
import { runEnumerate, runSourceCommand, runSources } from "./commands/sources";
import { runStatus } from "./commands/status";
import { runTakedown } from "./commands/takedown";
import { version as VERSION } from "../../../package.json";

const HELP = `
corpus v${VERSION}

Usage
  corpus <command> [options]

Commands
  cdx-filter  Filter Common Crawl indexes for .docx URLs (Lambda)
  sources     List the sources the corpus collects from
  audit       Compare the Dataverse catalog with saved captures
  enumerate   Print a source's candidates without fetching them
  run         Collect documents from a source other than Common Crawl
  scrape      Download .docx files from Common Crawl
  backfill    Filter and scrape every crawl, unattended (Lambda)
  extract     Extract text from DOCX files with docxir
  classify    Classify documents by type and topic (ML)
  crawls      List available CDX-filtered crawls from R2
  incoming    Delete staged files a stopped scrape left in incoming/
  manifest    Regenerate manifest.txt and upload it to R2
  export      Export corpus metadata to HuggingFace
  status      Show corpus statistics or per-source activity
  takedown    Remove documents on request
  publish     Make the public files in R2 match the database (corpus publish --repair [--apply])
  db          Run database migrations (corpus db migrate), or fetch again
              duplicates of files never stored (corpus db requeue-duplicates)
  captures    Fill the captures table from documents (corpus captures backfill)
  accounts    List download key sign-ups and their downloads

Options
  --help, -h       Show help for a command
  --version, -v    Show version

Examples
  corpus crawls                        # List available crawls
  corpus scrape --crawl 3              # Scrape latest 3 crawls
  corpus backfill --state state.json   # Filter and scrape every crawl, nonstop
  corpus extract -b 100                # Extract text
  corpus classify                      # Classify all pending
  corpus export --push                 # Push to HuggingFace
  corpus audit dataverse --json        # Compare listings without downloading documents
  corpus run dataverse --refresh --progress  # Resume or check for new files
  corpus status --sources --json       # Report source activity and failures
  corpus status                        # Show pipeline stats
  corpus takedown --url <url> --reason "Owner request"   # Dry run a removal
  corpus accounts                      # Who signed up for download keys
`;

async function main() {
  const args = process.argv.slice(2);
  const command = args[0];

  if (!command || command === "--help" || command === "-h") {
    writeLine(HELP);
    process.exit(0);
  }

  if (command === "--version" || command === "-v") {
    writeLine(VERSION);
    process.exit(0);
  }

  const commandArgs = args.slice(1);

  switch (command) {
    case "cdx-filter":
      await runCdxFilter(commandArgs);
      break;
    case "sources":
      runSources(commandArgs);
      break;
    case "audit":
      await runAudit(commandArgs);
      break;
    case "enumerate":
      await runEnumerate(commandArgs);
      break;
    case "run":
      await runSourceCommand(commandArgs);
      break;
    case "scrape":
      await runScrape(commandArgs);
      break;
    case "backfill":
      await runBackfill(commandArgs);
      break;
    case "extract":
      await runExtract(commandArgs);
      break;
    case "classify":
      await runClassify(commandArgs);
      break;
    case "crawls":
      await runCrawls(commandArgs);
      break;
    case "incoming":
      await runIncoming(commandArgs);
      break;
    case "manifest":
      await runManifest(commandArgs);
      break;
    case "export":
      await runExport(commandArgs);
      break;
    case "status":
      await runStatus(commandArgs);
      break;
    case "takedown":
      await runTakedown(commandArgs);
      break;
    case "publish":
      await runPublish(commandArgs);
      break;
    case "db":
      await runDb(commandArgs);
      break;
    case "captures":
      await runCaptures(commandArgs);
      break;
    case "accounts":
      await runAccounts(commandArgs);
      break;
    default:
      writeErrorLine(`Unknown command: ${command}`);
      writeLine(HELP);
      process.exit(1);
  }
}

main().catch((err) => {
  writeErrorLine(err instanceof ConfigError ? `Error: ${err.message}` : Bun.inspect(err));
  process.exit(1);
});

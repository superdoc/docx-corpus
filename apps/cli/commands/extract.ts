import {
  type ExtractConfig,
  IncompleteExtractionError,
  processDirectory,
  RETRYABLE_ERRORS,
  type RetryKind,
} from "@docx-corpus/extractor";
import {
  ConfigError,
  createDb,
  loadDatabaseUrl,
  loadStorage,
  writeErrorLine,
  writeLine,
} from "@docx-corpus/shared";
import { parseFlags, positiveInt } from "../flags";
import { runExtractBackfill } from "./extract-backfill";

const HELP = `
corpus extract - Extract text from DOCX files with docxir

Usage
  corpus extract [options]
  corpus extract backfill [--apply]   Record extractions from before migration 019

Storage is auto-selected based on environment:
  - With R2 credentials: reads from r2://documents/, writes to r2://extracted/
  - Without R2 credentials: reads from ./corpus/documents/, writes to ./corpus/extracted/

Each document's text and JSON go to extracted/{id}.txt and .json. The
extractions table records each document's latest extraction: the extractor's
name and version, its counts, language and facets, or its error. The documents
table keeps the counts, language and extractor of the last successful one. A
document whose extraction fails is recorded with its error and skipped by later
runs. If the Python worker crashes, the document is retried once on a fresh
worker; if no worker can start, the run stops. The command exits non-zero when
any document was left unprocessed.

Options
  --batch, -b <n>         Limit to n documents (default: all)
  --workers, -w <n>       Number of parallel workers (default: from EXTRACT_WORKERS or 4)
  --reextract <extractor> Extract every uploaded document that has no extraction by
                          this extractor version, such as docxir/1.1.0, in id order,
                          instead of pending documents. It includes documents that
                          failed with other versions, skips ones this version already
                          tried, and resumes where a stopped run left off. The name
                          must be the installed extractor's.
  --retry-errors <kind>   Re-extract documents that previously failed with an error
                          of this kind, instead of pending documents. With
                          --reextract, the documents whose extraction by that
                          version failed with it:
                            worker   the Python worker crashed, was not running,
                                     or sent a malformed response
                            timeout  docxir took longer than 20s, or the worker
                                     did not answer within 30s
  --verbose, -v           Show detailed progress
  --help, -h              Show this help

Environment Variables
  DATABASE_URL            PostgreSQL connection string (required)
  STORAGE_PATH            Local storage path (default: ./corpus)
  CLOUDFLARE_ACCOUNT_ID   Cloudflare account ID (enables R2)
  R2_ACCESS_KEY_ID        R2 access key
  R2_SECRET_ACCESS_KEY    R2 secret key
  R2_BUCKET_NAME          R2 bucket (default: docx-corpus)
  R2_ENDPOINT             S3-compatible endpoint to use in place of R2 (e.g. local)
  EXTRACT_WORKERS         Worker count (default: 4)

Examples
  corpus extract                    # Extract all documents
  corpus extract -b 100             # Limit to 100 documents
  corpus extract -v                 # With verbose output
  corpus extract -b 50 -w 8         # Custom batch/workers
  corpus extract --retry-errors worker   # Re-run documents hit by worker crashes
  corpus extract --reextract docxir/1.1.0 -w 16   # Re-extract the corpus with a new version
  corpus extract --reextract docxir/1.1.0 --retry-errors timeout
`;

export async function runExtract(args: string[]) {
  if (args[0] === "backfill") return runExtractBackfill(args.slice(1));
  const flags = parseFlags(args, HELP, {
    batch: { type: "string", short: "b" },
    workers: { type: "string", short: "w" },
    "retry-errors": { type: "string" },
    reextract: { type: "string" },
    verbose: { type: "boolean", short: "v", default: false },
  });
  const retryErrors = retryKind(flags["retry-errors"]);
  if (flags.reextract !== undefined && !flags.reextract.includes("/")) {
    throw new ConfigError(
      `--reextract must name an extractor and version, such as docxir/1.1.0, got "${flags.reextract}"`,
    );
  }
  const { storage, location } = loadStorage();
  const db = await createDb(loadDatabaseUrl());

  const config: ExtractConfig = {
    db,
    storage,
    limit: positiveInt(flags.batch, "--batch"),
    workers:
      positiveInt(flags.workers, "--workers") ??
      positiveInt(process.env.EXTRACT_WORKERS || undefined, "EXTRACT_WORKERS") ??
      4,
    retryErrors,
    reextract: flags.reextract,
  };

  writeLine("Text Extractor");
  writeLine("==============");
  writeLine(`Storage: ${location}`);
  writeLine(`Workers: ${config.workers}`);
  writeLine(`Batch:   ${config.limit ?? "all"}`);
  if (flags.reextract) writeLine(`Target:  ${flags.reextract}`);
  if (retryErrors) writeLine(`Retry:   ${retryErrors} errors`);
  writeLine("");

  let failed = false;
  try {
    await processDirectory(config, flags.verbose);
  } catch (err) {
    failed = true;
    if (err instanceof IncompleteExtractionError) {
      writeErrorLine(`Extraction incomplete: ${err.message}`);
    } else if (err instanceof ConfigError) {
      writeErrorLine(`Error: ${err.message}`);
    } else {
      writeErrorLine(`Fatal error: ${Bun.inspect(err)}`);
    }
  } finally {
    await db.close();
  }
  if (failed) process.exit(1);
}

export function retryKind(value: string | undefined): RetryKind | undefined {
  if (value === undefined) return undefined;
  if (isRetryKind(value)) return value;
  const kinds = Object.keys(RETRYABLE_ERRORS).join(", ");
  throw new ConfigError(`--retry-errors must be one of ${kinds}, got "${value}"`);
}

function isRetryKind(value: string): value is RetryKind {
  return Object.hasOwn(RETRYABLE_ERRORS, value);
}

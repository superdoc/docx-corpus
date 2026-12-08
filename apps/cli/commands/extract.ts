import {
  type ExtractConfig,
  IncompleteExtractionError,
  processDirectory,
  RETRYABLE_ERRORS,
  type RetryKind,
} from "@docx-corpus/extractor";
import { ConfigError, createDb, loadDatabaseUrl, loadStorage } from "@docx-corpus/shared";
import { parseFlags, positiveInt } from "../flags";

const HELP = `
corpus extract - Extract text from DOCX files using Docling

Usage
  corpus extract [options]

Storage is auto-selected based on environment:
  - With R2 credentials: reads from r2://documents/, writes to r2://extracted/
  - Without R2 credentials: reads from ./corpus/documents/, writes to ./corpus/extracted/

Extraction progress is tracked in the database (extracted_at column). A document
whose extraction fails is recorded with its error and skipped by later runs. If the
Python worker crashes, the document is retried once on a fresh worker; if no worker
can start, the run stops. The command exits non-zero when any document was left
unprocessed.

Options
  --batch, -b <n>         Limit to n documents (default: all)
  --workers, -w <n>       Number of parallel workers (default: from EXTRACT_WORKERS or 4)
  --retry-errors <kind>   Re-extract documents that previously failed with an error
                          of this kind, instead of pending documents:
                            worker   the Python worker crashed, was not running,
                                     or sent a malformed response
                            timeout  extraction took longer than 30s
  --verbose, -v           Show detailed progress
  --help, -h              Show this help

Environment Variables
  DATABASE_URL            PostgreSQL connection string (required)
  STORAGE_PATH            Local storage path (default: ./corpus)
  CLOUDFLARE_ACCOUNT_ID   Cloudflare account ID (enables R2)
  R2_ACCESS_KEY_ID        R2 access key
  R2_SECRET_ACCESS_KEY    R2 secret key
  R2_BUCKET_NAME          R2 bucket (default: docx-corpus)
  EXTRACT_INPUT_PREFIX    Input prefix (default: documents)
  EXTRACT_OUTPUT_PREFIX   Output prefix (default: extracted)
  EXTRACT_WORKERS         Worker count (default: 4)

Examples
  corpus extract                    # Extract all documents
  corpus extract -b 100             # Limit to 100 documents
  corpus extract -v                 # With verbose output
  corpus extract -b 50 -w 8         # Custom batch/workers
  corpus extract --retry-errors worker   # Re-run documents hit by worker crashes
`;

export async function runExtract(args: string[]) {
  const flags = parseFlags(args, HELP, {
    batch: { type: "string", short: "b" },
    workers: { type: "string", short: "w" },
    "retry-errors": { type: "string" },
    verbose: { type: "boolean", short: "v", default: false },
  });
  const retryErrors = retryKind(flags["retry-errors"]);
  const { storage, location } = loadStorage();
  const db = await createDb(loadDatabaseUrl());

  const config: ExtractConfig = {
    db,
    storage,
    inputPrefix: process.env.EXTRACT_INPUT_PREFIX || "documents",
    outputPrefix: process.env.EXTRACT_OUTPUT_PREFIX || "extracted",
    limit: positiveInt(flags.batch, "--batch"),
    workers:
      positiveInt(flags.workers, "--workers") ??
      positiveInt(process.env.EXTRACT_WORKERS || undefined, "EXTRACT_WORKERS") ??
      4,
    retryErrors,
  };

  console.log("Text Extractor");
  console.log("==============");
  console.log(`Storage: ${location}`);
  console.log(`Input:   ${config.inputPrefix}/`);
  console.log(`Output:  ${config.outputPrefix}/`);
  console.log(`Workers: ${config.workers}`);
  console.log(`Batch:   ${config.limit ?? "all"}`);
  if (retryErrors) console.log(`Retry:   ${retryErrors} errors`);
  console.log("");

  let failed = false;
  try {
    await processDirectory(config, flags.verbose);
  } catch (err) {
    failed = true;
    if (err instanceof IncompleteExtractionError) {
      console.error(`Extraction incomplete: ${err.message}`);
    } else {
      console.error("Fatal error:", err);
    }
  } finally {
    await db.close();
  }
  if (failed) process.exit(1);
}

/** The `--retry-errors` kind, or undefined when the flag is absent. */
export function retryKind(value: string | undefined): RetryKind | undefined {
  if (value === undefined) return undefined;
  if (Object.hasOwn(RETRYABLE_ERRORS, value)) return value as RetryKind;
  const kinds = Object.keys(RETRYABLE_ERRORS).join(", ");
  throw new ConfigError(`--retry-errors must be one of ${kinds}, got "${value}"`);
}

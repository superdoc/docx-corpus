import {
  type ExtractConfig,
  IncompleteExtractionError,
  processDirectory,
  RETRYABLE_ERRORS,
  type RetryKind,
} from "@docx-corpus/extractor";
import { processStopSignals } from "@docx-corpus/scraper";
import {
  ConfigError,
  createDb,
  formatDuration,
  loadDatabaseUrl,
  loadStorage,
  writeErrorLine,
  writeLine,
  positiveInt,
} from "@docx-corpus/shared";
import { parseFlags } from "../flags";

const HELP = `
corpus extract - Extract text from DOCX files with docxir

Usage
  corpus extract [options]

Storage is auto-selected based on environment:
  - With R2 credentials: reads from r2://documents/, writes to r2://extracted/
  - Without R2 credentials: reads from ./corpus/documents/, writes to ./corpus/extracted/

Each document's text and JSON are written to private/extracted/{id}/, named by
their SHA-256, and recorded with the extraction, which names those two hashes.
A public document's are then copied to extracted/{id}.txt and .json. A file
kept privately, because its source does not let the corpus publish it, is read
from private/documents/ and its text and JSON stay under private/. The
extractions table records each document's latest extraction: the extractor's
name and version, its counts, language and facets, or its error. The documents
table keeps the counts, language and extractor of the last successful one. A
document whose extraction fails is recorded with its error and skipped by later
runs. A document whose file could not be read from storage is left
unrecorded, so the next run tries it again. If the Python worker crashes, the
document is retried once on a fresh worker; if no worker can start, the run
stops. The command exits non-zero when any document was left unprocessed.

The workers are forked from one Python server that loads the language models
once, so they share them: a worker costs tens of megabytes, not a gigabyte, and
most of a document's time is spent waiting on storage and the database, so use
more workers than CPUs. Each worker is replaced by a fresh one after 100
documents, which keeps its memory from growing.

With --watch the command runs again 30 minutes after each run ends, so it
picks up documents added since, such as the ones a backfill scrapes. A run
that leaves documents unprocessed or fails is logged and the next one tries
again; a configuration error, such as a missing environment variable or
another extractor version than --reextract names, stops it.

With --watch, Ctrl-C or SIGTERM ends a pause at once. During a run it exits
at once too: each document is recorded in one transaction, so the ones in
flight are left unrecorded and the next start extracts them.

Options
  --batch, -b <n>         Limit to n documents (default: all)
  --workers, -w <n>       Number of parallel workers (default: from EXTRACT_WORKERS or 4)
  --reextract <extractor> Extract every uploaded document that has no extraction by
                          this extractor version, such as docxir/1.1.0, in id order,
                          instead of pending documents. It includes documents that
                          failed with other versions, skips ones this version already
                          tried, and resumes where a stopped run left off. The name
                          must be the installed extractor's.
  --unrecorded            Extract again, with the installed extractor, every private
                          document whose last successful extraction recorded no file
                          hashes because it ran before migration 034, in id order,
                          instead of pending documents. A promotion publishes only
                          the recorded text and JSON, so without this such a document
                          becomes public with its DOCX alone.
  --ids <id,...>          Extract again, with the installed extractor, the uploaded
                          documents with these ids, whatever their extraction state,
                          instead of pending documents. \`corpus publish --repair\`
                          prints this command for every public document whose
                          recorded text or JSON it cannot publish.
  --retry-errors <kind>   Re-extract documents that previously failed with an error
                          of this kind, instead of pending documents. With
                          --reextract, the documents whose extraction by that
                          version failed with it:
                            worker   the Python worker crashed, was not running,
                                     or sent a malformed response
                            timeout  docxir took longer than 20s, or the worker
                                     did not answer within 30s
                            storage  the file was in neither documents/ nor
                                     private/documents/, or an earlier version
                                     recorded a read reset (ECONNRESET)
  --watch                 Run again 30 minutes after each run ends, until stopped.
                          Cannot be combined with --retry-errors, --unrecorded or --ids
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
  corpus extract --reextract docxir/1.1.0 --retry-errors storage
  corpus extract --reextract docxir/1.1.0 -w 16 --watch   # Keep up with new documents
  corpus extract --unrecorded       # Record the files of private documents extracted before migration 034
  corpus extract --ids <id>,<id>    # Extract these documents again
`;

export const WATCH_PAUSE_MS = 30 * 60_000;

export interface WatchDeps {
  run: () => Promise<void>;
  onStopSignal?: (stop: () => void) => () => void;
  exit?: (code: number) => never;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  now?: () => number;
  log?: (line: string) => void;
  logError?: (line: string) => void;
}

function sleepUnlessAborted(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const wake = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", wake);
      resolve();
    }, ms);
    signal.addEventListener("abort", wake, { once: true });
  });
}

function failureLine(err: unknown): string {
  if (err instanceof IncompleteExtractionError) return `Extraction incomplete: ${err.message}`;
  if (err instanceof ConfigError) return `Error: ${err.message}`;
  return `Fatal error: ${Bun.inspect(err)}`;
}

export async function watchExtraction(deps: WatchDeps): Promise<void> {
  const { run } = deps;
  const sleep = deps.sleep ?? sleepUnlessAborted;
  const now = deps.now ?? Date.now;
  const exit = deps.exit ?? ((code: number) => process.exit(code));
  const timestamp = (at = now()) => new Date(at).toISOString();
  const log = (line: string) => (deps.log ?? writeLine)(`${timestamp()} extract: ${line}`);
  const logError = (line: string) =>
    (deps.logError ?? writeErrorLine)(`${timestamp()} extract: ${line}`);

  const stop = new AbortController();
  const { signal } = stop;
  let running = false;
  const unsubscribe = (deps.onStopSignal ?? processStopSignals)(() => {
    if (running) {
      logError(
        "stopping now: the documents in flight are not recorded, so the next start extracts them",
      );
      exit(130);
    }
    stop.abort();
  });
  try {
    for (let pass = 1; !signal.aborted; pass++) {
      log(`run ${pass} starting`);
      const started = now();
      running = true;
      try {
        await run();
        log(`run ${pass} done in ${formatDuration(now() - started)}`);
      } catch (err) {
        if (err instanceof ConfigError) throw err;
        logError(`run ${pass} ended after ${formatDuration(now() - started)}. ${failureLine(err)}`);
      } finally {
        running = false;
      }
      if (signal.aborted) break;
      log(`next run at ${timestamp(now() + WATCH_PAUSE_MS)}`);
      await sleep(WATCH_PAUSE_MS, signal);
    }
    log("stopped");
  } finally {
    unsubscribe();
  }
}

export async function runExtract(args: string[]) {
  const flags = parseFlags(args, HELP, {
    batch: { type: "string", short: "b" },
    workers: { type: "string", short: "w" },
    "retry-errors": { type: "string" },
    reextract: { type: "string" },
    unrecorded: { type: "boolean", default: false },
    ids: { type: "string" },
    watch: { type: "boolean", default: false },
    verbose: { type: "boolean", short: "v", default: false },
  });
  const retryErrors = retryKind(flags["retry-errors"]);
  if (flags.watch && retryErrors) {
    throw new ConfigError(
      "--watch cannot be combined with --retry-errors: every run would retry the same documents",
    );
  }
  if (flags.reextract !== undefined && !flags.reextract.includes("/")) {
    throw new ConfigError(
      `--reextract must name an extractor and version, such as docxir/1.1.0, got "${flags.reextract}"`,
    );
  }
  const ids = documentIds(flags.ids);
  const selection = [
    ["--ids", ids !== undefined],
    ["--unrecorded", flags.unrecorded],
    ["--reextract", flags.reextract !== undefined],
    ["--retry-errors", retryErrors !== undefined],
    ["--watch", flags.watch],
  ].flatMap(([flag, set]) => (set ? [flag] : []));
  const [only] = selection;
  if ((ids !== undefined || flags.unrecorded) && selection.length > 1) {
    throw new ConfigError(`${only} cannot be combined with ${selection.slice(1).join(", ")}`);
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
    ids,
    unrecorded: flags.unrecorded,
  };

  writeLine("Text Extractor");
  writeLine("==============");
  writeLine(`Storage: ${location}`);
  writeLine(`Workers: ${config.workers}`);
  writeLine(`Batch:   ${config.limit ?? "all"}`);
  if (flags.reextract) writeLine(`Target:  ${flags.reextract}`);
  if (ids) writeLine(`Target:  ${ids.length} given documents`);
  if (flags.unrecorded) writeLine(`Target:  private documents whose extraction recorded no files`);
  if (retryErrors) writeLine(`Retry:   ${retryErrors} errors`);
  if (flags.watch)
    writeLine(`Watch:   runs again ${WATCH_PAUSE_MS / 60_000} minutes after each run`);
  writeLine("");

  const run = () => processDirectory(config, flags.verbose);
  let code = 0;
  try {
    if (flags.watch) {
      await watchExtraction({ run });
      code = 130;
    } else {
      await run();
    }
  } catch (err) {
    code = 1;
    writeErrorLine(failureLine(err));
  } finally {
    await db.close();
  }
  if (code !== 0) process.exit(code);
}

export function documentIds(value: string | undefined): string[] | undefined {
  if (value === undefined) return undefined;
  const ids = value.split(",").map((id) => id.trim());
  const bad = ids.find((id) => !/^[0-9a-f]{64}$/.test(id));
  if (bad !== undefined) {
    throw new ConfigError(`--ids takes document ids, 64 lowercase hex characters, got "${bad}"`);
  }
  return ids;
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

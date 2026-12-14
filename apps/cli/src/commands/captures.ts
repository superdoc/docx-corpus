import { ConfigError, loadDatabaseUrl, positiveInt, writeLine } from "@docx-corpus/shared";
import { SQL } from "bun";
import { parseFlags } from "../flags";
import { backfillCaptures, mismatches, reportLines } from "./capture-backfill";

const HELP = `
corpus captures backfill - Fill captures and removals from documents

Usage
  corpus captures backfill [--dry-run | --apply] [--batch-size <n>] [--after <id>]

Reads documents in id order and records each row the legacy scraper wrote as
a Common Crawl capture (migration 025), with the crawl as its collection and
md5(source_url) as its item key: uploaded rows and files kept out of the
catalog as stored, dup- rows as duplicates of the document they name,
cross-crawl duplicates as skipped, failed- rows as failed with a code from
failure_reasons, failed-infra- rows as interrupted, and removed rows as
removed. A crawl and URL keeps one capture per stored file and one for
everything else, the highest ranked. Every removed URL goes into removals, and
so does every removed file, by its id and by the SHA-256 of the bytes served
in its place. It also sets documents.quarantine_reason on files migration 014
took out of the catalog and documents.canonical_id on retired copies; it
changes no status. Backfilled captures may be published, as every legacy row
is public.

A row is the legacy scraper's when its crawl_id is a Common Crawl crawl ID, no
capture corpus run recorded stored it, and it is not an uploaded private file
unless an earlier --apply stored it.
A row is corpus run's when its crawl_id is a source and collection, such as
zenodo/records, and its id a SHA-256, or when a capture corpus run recorded
stored it: corpus run gives every capture a locator, and the backfill none.
The backfill leaves corpus run's rows, captures, removals and collections as
they are, and stops before writing anything if a row is neither, listing it.

Each batch is one transaction and writes only what is missing or outranked,
so the backfill can be stopped and rerun, or resumed with --after. It never
changes a capture corpus run recorded, or a removal: a legacy capture of the
same item and document as one of corpus run's is left out, and a removal
already recorded is kept as it is. The removals are written after the last
batch.

It then reports the documents by source, the legacy rows by class, failure
codes by is_valid_docx, messages no code matches, rows naming a document
without a file, collapsed rows, and whether the scraper's Common Crawl sets
are the same before and after: processed URLs, with and without
--retry-failed, permanent failures, each crawl's URLs, the crawl and URL pairs
--retry-failed retries, and removed URLs and files. A pair is retried before
when the crawl has not refused it twice and it holds an interrupted record or
a failed one with is_valid_docx not false; after, when corpus run would fetch
it again. Before means the legacy rows together with corpus run's Common
Crawl captures and the removals already recorded, leaving out a legacy row whose
crawl, URL and document corpus run already recorded; after means every Common
Crawl capture and removal. It also counts the public documents before and
after, and checks that corpus run's rows, captures, collections and the
removals already recorded are unchanged. It exits with an error if any differ.

A dry run, the default, writes into temporary copies of the Common Crawl
captures and of removals in read-only transactions, so it changes nothing,
and predicts which public documents migration 026's triggers would make
private, batch by batch as --apply writes them. It needs one session throughout: use the direct DATABASE_URL, not a
connection pooler. Stop scrapes, corpus run, takedowns and classification
while it runs, and until the scraper writes captures.

Options
  --dry-run           Report without writing (default)
  --apply             Write captures, removals and the documents columns
  --batch-size <n>    Documents per batch (default 10000)
  --after <id>        Start after this id, to resume a stopped --apply
  --help, -h          Show this help

Environment Variables
  DATABASE_URL        PostgreSQL connection string (required)

Examples
  corpus captures backfill                      # Dry run
  corpus captures backfill --apply              # Fill the tables
`;

const USAGE =
  "usage: corpus captures backfill [--dry-run | --apply] [--batch-size <n>] [--after <id>]";
const DEFAULT_BATCH_SIZE = 10_000;

export interface CapturesDeps {
  databaseUrl: () => string;
  log: (line: string) => void;
}

const defaultDeps: CapturesDeps = {
  databaseUrl: loadDatabaseUrl,
  log: (line) => writeLine(line),
};

export async function runCaptures(args: string[], deps: CapturesDeps = defaultDeps) {
  if (args[0] !== "backfill") {
    if (args.length === 0 || args.includes("--help") || args.includes("-h")) {
      writeLine(HELP);
      return;
    }
    throw new ConfigError(USAGE);
  }
  const flags = parseFlags(args.slice(1), HELP, {
    "dry-run": { type: "boolean", default: false },
    apply: { type: "boolean", default: false },
    "batch-size": { type: "string" },
    after: { type: "string" },
  });
  if (flags.apply && flags["dry-run"]) throw new ConfigError("pass --dry-run or --apply, not both");
  if (!flags.apply && flags.after !== undefined) {
    throw new ConfigError("--after resumes an --apply; a dry run reads every document");
  }
  const batchSize = positiveInt(flags["batch-size"], "--batch-size") ?? DEFAULT_BATCH_SIZE;

  const { log } = deps;
  const sql = new SQL({ url: deps.databaseUrl(), max: 1 });
  try {
    log(
      flags.apply
        ? "Backfilling captures"
        : "Backfilling captures (dry run; pass --apply to write)",
    );
    const result = await backfillCaptures(sql, {
      apply: flags.apply,
      batchSize,
      after: flags.after,
      log,
    });
    for (const line of reportLines(result, flags.apply)) log(line);
    const differences = mismatches(result);
    if (differences.length > 0) {
      throw new ConfigError(`captures do not reproduce documents:\n  ${differences.join("\n  ")}`);
    }
  } finally {
    await sql.close();
  }
}

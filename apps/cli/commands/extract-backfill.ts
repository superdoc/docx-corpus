import { backfillExtractions } from "@docx-corpus/extractor";
import { ConfigError, createDb, loadDatabaseUrl, writeLine } from "@docx-corpus/shared";
import { parseFlags, positiveInt } from "../flags";

const HELP = `
corpus extract backfill - Record extractions from before migration 019

Usage
  corpus extract backfill [--apply] [--batch-size <n>] [--after <id>]

Adds an extractions row for each uploaded document that was extracted, or
failed to extract, before migration 019 and has none, from the documents
table's columns: ok with its counts and language, or error with its error. The
extractor is recorded as legacy:<documents.extractor>, or legacy:docling where
that is NULL, so \`corpus extract --reextract\` selects every backfilled
document, facets included. It skips documents with a negative count, and those with extracted_at but neither
a word count nor an error. It changes neither documents nor R2.

Without --apply it only counts. With --apply it records the documents in id
order, a batch per statement, and can be stopped and rerun: a rerun skips the
documents already recorded.

Options
  --apply             Record the rows
  --batch-size <n>    Documents per batch, at most 10000 (default: 5000)
  --after <id>        Start after this document id, such as the last one printed
  --help, -h          Show this help

Environment Variables
  DATABASE_URL        PostgreSQL connection string (required)
`;

const MAX_BATCH = 10_000;

export async function runExtractBackfill(args: string[]) {
  const flags = parseFlags(args, HELP, {
    apply: { type: "boolean", default: false },
    "batch-size": { type: "string" },
    after: { type: "string" },
  });
  const batchSize = positiveInt(flags["batch-size"], "--batch-size") ?? 5000;
  if (batchSize > MAX_BATCH) throw new ConfigError(`--batch-size must be at most ${MAX_BATCH}`);
  const db = await createDb(loadDatabaseUrl());
  try {
    await backfillExtractions({
      db,
      apply: flags.apply,
      batchSize,
      after: flags.after,
      log: (line) => writeLine(line),
    });
  } finally {
    await db.close();
  }
}

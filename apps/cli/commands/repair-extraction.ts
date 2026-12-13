import { loadDatabaseUrl, writeLine } from "@docx-corpus/shared";
import { integer, nullable, rows, text } from "@docx-corpus/shared/rows";
import { SQL } from "bun";
import { parseFlags, positiveInt } from "../flags";

export const REPAIR_EXTRACTION_HELP = `
corpus db repair-extraction - Clear extraction_error on documents that were extracted

Usage
  corpus db repair-extraction [--apply] [--batch <n>]

Before the fix that came with this command, a failed extraction recorded
extraction_error even on a document an earlier attempt had extracted, so a
document could have both. Its id is the hash of its bytes, so the earlier
extraction is of the same file and its text, counts and language still stand.
This command clears extraction_error on them, which is what a failed extraction
leaves now, and keeps extracted_at, the counts, language and extractor. Without
--apply it only counts them.

It updates the rows in batches in id order. Rerunning it, or running it again
after it stopped partway, changes only the rows still left.

Options
  --apply         Clear extraction_error on the rows
  --batch <n>     Rows per batch (default: 1000)
  --help, -h      Show this help

Environment Variables
  DATABASE_URL    PostgreSQL connection string (required)
`;

const BOTH = "extracted_at IS NOT NULL AND extraction_error IS NOT NULL";
const DEFAULT_BATCH = 1000;
const ERRORS_SHOWN = 10;

export interface RepairExtractionDeps {
  databaseUrl: () => string;
  log: (line: string) => void;
}

const defaultDeps: RepairExtractionDeps = {
  databaseUrl: loadDatabaseUrl,
  log: (line) => writeLine(line),
};

export async function runRepairExtraction(
  args: string[],
  deps: RepairExtractionDeps = defaultDeps,
): Promise<number> {
  const flags = parseFlags(args, REPAIR_EXTRACTION_HELP, {
    apply: { type: "boolean", default: false },
    batch: { type: "string" },
  });
  const batch = positiveInt(flags.batch, "--batch") ?? DEFAULT_BATCH;
  const { log } = deps;
  const sql = new SQL({ url: deps.databaseUrl(), max: 1 });
  try {
    const byError = rows(
      "repair-extraction counts",
      { status: nullable(text), extraction_error: text, count: integer },
      await sql.unsafe(
        `SELECT status, extraction_error, COUNT(*)::int AS count FROM documents
         WHERE ${BOTH}
         GROUP BY status, extraction_error
         ORDER BY count DESC, status, extraction_error`,
      ),
    );
    const total = byError.reduce((sum, row) => sum + row.count, 0);
    log(`Documents with both extracted_at and extraction_error: ${total}`);
    for (const row of byError.slice(0, ERRORS_SHOWN)) {
      log(
        `  ${String(row.count).padStart(7)}  ${row.status ?? "no status"}  ${row.extraction_error}`,
      );
    }
    if (byError.length > ERRORS_SHOWN) {
      log(`  ... and ${byError.length - ERRORS_SHOWN} more status and error pairs`);
    }
    if (!flags.apply) {
      if (total > 0) log("Dry run; pass --apply to clear extraction_error on them.");
      return 0;
    }

    let after = "";
    let cleared = 0;
    for (;;) {
      const [result] = rows(
        "repair-extraction batch",
        { cleared: integer, last: nullable(text) },
        await sql.unsafe(
          `WITH batch AS (
             SELECT id FROM documents
             WHERE ${BOTH} AND id > $1
             ORDER BY id
             LIMIT $2
             FOR UPDATE
           ),
           cleared AS (
             UPDATE documents AS d SET extraction_error = NULL
             FROM batch WHERE d.id = batch.id
             RETURNING d.id
           )
           SELECT (SELECT COUNT(*)::int FROM cleared) AS cleared, (SELECT MAX(id) FROM batch) AS last`,
          [after, batch],
        ),
      );
      if (!result?.last) break;
      cleared += result.cleared;
      after = result.last;
      log(`Cleared ${cleared} so far (last id ${after})`);
    }
    log(`Cleared extraction_error on ${cleared} documents.`);
    return cleared;
  } finally {
    await sql.close();
  }
}

import { loadDatabaseUrl, writeLine } from "@docx-corpus/shared";
import { SQL } from "bun";
import { parseFlags, positiveInt } from "../flags";

export const REPAIR_EXTRACTION_HELP = `
corpus db repair-extraction - Clear extracted_at on documents whose extraction failed

Usage
  corpus db repair-extraction [--apply] [--batch <n>]

Before the fix that came with this command, a failed extraction recorded
extraction_error but left the extracted_at of an earlier successful one, so a
document could have both. A successful extraction clears extraction_error, so
in those rows the error is the later attempt. This command clears extracted_at
on them, which is what a failed extraction writes now, and leaves the counts,
language and extractor alone. Without --apply it only counts them.

It updates the rows in batches in id order. Rerunning it, or running it again
after it stopped partway, changes only the rows still left.

Options
  --apply         Clear extracted_at on the rows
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
    const byError = await sql.unsafe<{ status: string; extraction_error: string; count: number }[]>(
      `SELECT status, extraction_error, COUNT(*)::int AS count FROM documents
       WHERE ${BOTH}
       GROUP BY status, extraction_error
       ORDER BY count DESC, status, extraction_error`,
    );
    const total = byError.reduce((sum, row) => sum + row.count, 0);
    log(`Documents with both extracted_at and extraction_error: ${total}`);
    for (const row of byError.slice(0, ERRORS_SHOWN)) {
      log(`  ${String(row.count).padStart(7)}  ${row.status}  ${row.extraction_error}`);
    }
    if (byError.length > ERRORS_SHOWN) {
      log(`  ... and ${byError.length - ERRORS_SHOWN} more status and error pairs`);
    }
    if (!flags.apply) {
      if (total > 0) log("Dry run; pass --apply to clear extracted_at on them.");
      return 0;
    }

    let after = "";
    let cleared = 0;
    for (;;) {
      const [result] = await sql.unsafe<{ cleared: number; last: string | null }[]>(
        `WITH batch AS (
           SELECT id FROM documents
           WHERE ${BOTH} AND id > $1
           ORDER BY id
           LIMIT $2
           FOR UPDATE
         ),
         cleared AS (
           UPDATE documents AS d SET extracted_at = NULL
           FROM batch WHERE d.id = batch.id
           RETURNING d.id
         )
         SELECT (SELECT COUNT(*)::int FROM cleared) AS cleared, (SELECT MAX(id) FROM batch) AS last`,
        [after, batch],
      );
      if (!result?.last) break;
      cleared += result.cleared;
      after = result.last;
      log(`Cleared ${cleared} so far (last id ${after})`);
    }
    log(`Cleared extracted_at on ${cleared} documents.`);
    return cleared;
  } finally {
    await sql.close();
  }
}

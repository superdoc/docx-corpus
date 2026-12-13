import type { SQL } from "bun";

export interface BackfillOptions {
  apply: boolean;
  batchSize: number;
  after?: string;
  log: (line: string) => void;
}

export interface BackfillResult {
  scanned: number;
  wrong: number;
  changed: number;
  lastId: string | null;
}

interface BatchRow {
  last_id: string | null;
  scanned: number;
  wrong: number;
  changed: number;
}

const EXPECTED = `
  SELECT b.id, b.served_sha256 AS current,
         CASE WHEN b.id ~ '^[0-9a-f]{64}$' THEN COALESCE(c.corrected_id, b.id) END AS served
  FROM batch b
  LEFT JOIN document_corrections c
    ON c.raw_id = b.id AND c.status = 'corrected' AND c.served_at IS NOT NULL
`;

const BATCH = `SELECT id, served_sha256 FROM documents WHERE id > $1 ORDER BY id LIMIT $2`;

const DRY_RUN = `
  WITH batch AS (${BATCH}), expected AS (${EXPECTED})
  SELECT (SELECT max(id) FROM batch) AS last_id,
         (SELECT count(*) FROM batch)::int AS scanned,
         (SELECT count(*) FROM expected WHERE current IS DISTINCT FROM served)::int AS wrong,
         0 AS changed
`;

const APPLY = `
  WITH batch AS (${BATCH}), expected AS (${EXPECTED}),
  changed AS (
    UPDATE documents d SET served_sha256 = e.served
    FROM expected e
    WHERE d.id = e.id AND d.served_sha256 IS DISTINCT FROM e.served
    RETURNING d.id
  )
  SELECT (SELECT max(id) FROM batch) AS last_id,
         (SELECT count(*) FROM batch)::int AS scanned,
         (SELECT count(*) FROM expected WHERE current IS DISTINCT FROM served)::int AS wrong,
         (SELECT count(*) FROM changed)::int AS changed
`;

const PROGRESS_EVERY = 20;

export async function unservedCorrections(sql: SQL): Promise<number> {
  const [row] = await sql<{ count: number }[]>`
    SELECT count(*)::int AS count FROM document_corrections
    WHERE status = 'corrected' AND served_at IS NULL
  `;
  if (!row) throw new Error("Counting unserved corrections returned no row");
  return row.count;
}

export async function backfillServedSha256(
  sql: SQL,
  { apply, batchSize, after = "", log }: BackfillOptions,
): Promise<BackfillResult> {
  const unserved = await unservedCorrections(sql);
  if (unserved > 0) {
    log(
      `Warning: ${unserved} corrections are stored but not served; their documents get their own id, and migration 021_b refuses until none are left.`,
    );
  }
  const result: BackfillResult = { scanned: 0, wrong: 0, changed: 0, lastId: null };
  let cursor = after;
  for (let batch = 1; ; batch++) {
    const [row] = await sql.unsafe<BatchRow[]>(apply ? APPLY : DRY_RUN, [cursor, batchSize]);
    if (!row) throw new Error("Backfill batch returned no row");
    if (row.last_id === null) break;
    result.scanned += row.scanned;
    result.wrong += row.wrong;
    result.changed += row.changed;
    result.lastId = row.last_id;
    cursor = row.last_id;
    if (batch % PROGRESS_EVERY === 0) {
      log(
        `  ${result.scanned} rows scanned, ${apply ? `${result.changed} set` : `${result.wrong} to set`}, up to id ${cursor}`,
      );
    }
  }
  if (apply) {
    log(`Scanned ${result.scanned} documents and set served_sha256 on ${result.changed}.`);
  } else {
    log(
      `Scanned ${result.scanned} documents: ${result.wrong} need served_sha256 set. Dry run; pass --apply to set them.`,
    );
  }
  return result;
}

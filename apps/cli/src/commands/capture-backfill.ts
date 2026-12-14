import { FAILURE_REASONS } from "@docx-corpus/shared/failure-reasons";
import { isRecord } from "@docx-corpus/shared/is-record";
import { boolean, type Column, integer, nullable, rows, text } from "@docx-corpus/shared/rows";
import type { SQL } from "bun";
import {
  CROSS_CRAWL,
  type LegacyMapping,
  type LegacyRow,
  mapLegacyRow,
  type NamedDocument,
  namedDocumentOf,
  QUARANTINE_LIST,
} from "./capture-mapping";

export interface BackfillOptions {
  apply: boolean;
  batchSize: number;
  after?: string;
  log: (line: string) => void;
}

export interface SetComparison {
  name: string;
  old: number;
  new: number;
  onlyOld: number;
  onlyNew: number;
  onlyOldSample: string[];
  onlyNewSample: string[];
}

export interface BackfillResult {
  rows: number;
  lastId: string | null;
  classes: Map<string, number>;
  crosstab: Map<string, number>;
  conflicts: Map<string, number>;
  unclassified: Map<string, number>;
  named: Record<Exclude<NamedDocument, "stored">, { count: number; sample: string[] }>;
  unexpected: { count: number; sample: string[] };
  inserted: number;
  replaced: number;
  merged: Map<string, number>;
  quarantineReasons: number;
  canonicalIds: number;
  comparisons: SetComparison[];
  unlinkedDocuments: { count: number; sample: string[] };
  sharedKeys: { count: number; sample: string[] };
}

const anything: Column<unknown> = {
  expected: "any value",
  is: (_value): _value is unknown => true,
};

const LEGACY_ROW = {
  id: text,
  status: text,
  error_message: nullable(text),
  is_valid_docx: nullable(boolean),
};

const SAMPLE = 5;
const MESSAGE_LENGTH = 160;
const MAX_MESSAGES = 10_000;
const PROGRESS_EVERY = 20;
const OTHER_MESSAGES = "(other messages)";

const quoted = (values: readonly string[]) =>
  values.map((v) => `'${v.replaceAll("'", "''")}'`).join(", ");

const NON_RETRYABLE = quoted(
  Object.entries(FAILURE_REASONS).flatMap(([code, { retryable }]) => (retryable ? [] : [code])),
);

const precedence = (row: string) => `CASE ${row}.outcome
  WHEN 'removed' THEN 6 WHEN 'stored' THEN 5 WHEN 'duplicate' THEN 4
  WHEN 'interrupted' THEN 3
  WHEN 'failed' THEN CASE WHEN ${row}.failure_reason IN (${NON_RETRYABLE}) THEN 1 ELSE 2 END
  ELSE 0 END`;

interface Tables {
  captures: string;
  removals: string;
}

const REAL: Tables = { captures: "captures", removals: "removals" };
const SHADOW: Tables = { captures: "pg_temp.captures", removals: "pg_temp.removals" };
const COMMON_CRAWL = "source = 'commoncrawl'";

const writeCaptures = ({ captures }: Tables) => `
WITH planned AS (
  SELECT * FROM jsonb_to_recordset($1::text::jsonb) AS p(
    legacy_id text, outcome text, failure_reason text, error_detail text, document_id text, sha256 text
  )
),
candidates AS (
  SELECT d.id AS legacy_id, 'commoncrawl' AS source, d.crawl_id AS collection,
         md5(d.source_url) AS item_key, d.source_url,
         p.outcome, p.failure_reason, p.error_detail, p.document_id, p.sha256,
         d.original_filename, d.file_size_bytes,
         CASE WHEN p.outcome <> 'skipped' THEN d.discovered_at END AS first_attempted_at,
         CASE WHEN p.outcome <> 'skipped'
              THEN GREATEST(d.discovered_at, d.downloaded_at, d.uploaded_at) END AS last_attempted_at,
         CASE WHEN p.outcome = 'skipped' THEN 0 ELSE 1 END AS attempts,
         ${precedence("p")} AS precedence
  FROM planned p JOIN documents d ON d.id = p.legacy_id
),
winners AS (
  SELECT DISTINCT ON (collection, item_key, document_id) *
  FROM candidates
  ORDER BY collection, item_key, document_id, precedence DESC, first_attempted_at NULLS LAST, legacy_id
),
written AS (
  INSERT INTO ${captures} AS existing (
    source, collection, item_key, source_url, outcome, failure_reason, error_detail,
    document_id, sha256, original_filename, file_size_bytes, publishable,
    first_attempted_at, last_attempted_at, attempts
  )
  SELECT source, collection, item_key, source_url, outcome, failure_reason, error_detail,
         document_id, sha256, original_filename, file_size_bytes, true,
         first_attempted_at, last_attempted_at, attempts
  FROM winners
  ON CONFLICT (source, collection, item_key, document_id) DO UPDATE SET
    outcome = EXCLUDED.outcome, failure_reason = EXCLUDED.failure_reason,
    error_detail = EXCLUDED.error_detail, sha256 = EXCLUDED.sha256,
    original_filename = EXCLUDED.original_filename, file_size_bytes = EXCLUDED.file_size_bytes,
    first_attempted_at = EXCLUDED.first_attempted_at,
    last_attempted_at = EXCLUDED.last_attempted_at, attempts = EXCLUDED.attempts
  WHERE ${precedence("EXCLUDED")} > ${precedence("existing")}
     OR (${precedence("EXCLUDED")} = ${precedence("existing")}
         AND COALESCE(EXCLUDED.first_attempted_at, 'infinity')
             < COALESCE(existing.first_attempted_at, 'infinity'))
  RETURNING collection, item_key, document_id, xmax = 0 AS inserted
),
kept AS (
  SELECT w.legacy_id FROM winners w
  JOIN written x ON x.collection = w.collection AND x.item_key = w.item_key
                AND x.document_id IS NOT DISTINCT FROM w.document_id
)
SELECT (SELECT count(*) FROM written WHERE inserted)::int AS inserted,
       (SELECT count(*) FROM written WHERE NOT inserted)::int AS replaced,
       (SELECT COALESCE(jsonb_object_agg(outcome, n), '{}') FROM (
          SELECT outcome, count(*)::int AS n FROM candidates
          WHERE legacy_id NOT IN (SELECT legacy_id FROM kept)
          GROUP BY outcome
        ) m) AS merged
`;

const writeRemovals = ({ removals }: Tables) => `
WITH removed AS (
  SELECT id, source_url, served_sha256, removal_reason, removed_at FROM documents
  WHERE id > $1 AND id <= $2 AND status = 'removed'
)
INSERT INTO ${removals} AS existing (match, value, reason, removed_at)
SELECT DISTINCT ON (match, value) match, value, removal_reason, removed_at
FROM (
  SELECT 'url' AS match, source_url AS value, removal_reason, removed_at, id FROM removed
  UNION ALL
  SELECT 'content', id, removal_reason, removed_at, id FROM removed WHERE id ~ '^[0-9a-f]{64}$'
  UNION ALL
  SELECT 'content', served_sha256, removal_reason, removed_at, id FROM removed
  WHERE served_sha256 IS NOT NULL
) named
ORDER BY match, value, removed_at, id
ON CONFLICT (match, source, value) DO UPDATE SET
  reason = EXCLUDED.reason, removed_at = EXCLUDED.removed_at
WHERE EXCLUDED.removed_at < existing.removed_at
`;

const WRITE_QUARANTINE_REASONS = `
UPDATE documents d SET quarantine_reason = v.value
FROM jsonb_to_recordset($1::text::jsonb) AS v(id text, value text)
WHERE d.id = v.id AND d.quarantine_reason IS DISTINCT FROM v.value
`;

const WRITE_CANONICAL_IDS = `
UPDATE documents d SET canonical_id = v.value
FROM jsonb_to_recordset($1::text::jsonb) AS v(id text, value text)
WHERE d.id = v.id AND d.canonical_id IS DISTINCT FROM v.value
`;

const SETTLED_OUTCOMES = "('stored', 'duplicate', 'removed')";

const LEGACY_SETTLED = `(
  status IN ('uploaded', 'removed')
  OR (status = 'duplicate' AND error_message IS DISTINCT FROM '${CROSS_CRAWL}')
  OR (status = 'failed' AND error_message IN (${quoted(QUARANTINE_LIST)}))
)`;

export const SET_COMPARISONS = [
  {
    name: "processed URLs",
    legacy: `SELECT md5(source_url) AS k, source_url AS url FROM documents
      WHERE ${LEGACY_SETTLED} OR (status = 'failed' AND source_url NOT IN (
        SELECT source_url FROM documents WHERE status = 'failed' AND id LIKE 'failed-infra-%'
      ))`,
    captures: ({ captures }: Tables) => `SELECT encode(url_hash, 'hex') AS k, min(source_url) AS url
      FROM ${captures}
      WHERE ${COMMON_CRAWL}
      GROUP BY url_hash
      HAVING bool_or(outcome IN ${SETTLED_OUTCOMES})
          OR (bool_or(outcome = 'failed') AND NOT bool_or(outcome = 'interrupted'))`,
  },
  {
    name: "processed URLs with --retry-failed",
    legacy: `SELECT md5(source_url) AS k, source_url AS url FROM documents WHERE ${LEGACY_SETTLED}`,
    captures: ({ captures }: Tables) => `SELECT encode(url_hash, 'hex') AS k, min(source_url) AS url
      FROM ${captures}
      WHERE ${COMMON_CRAWL}
      GROUP BY url_hash
      HAVING bool_or(outcome IN ${SETTLED_OUTCOMES})`,
  },
  {
    name: "permanently failed URLs with --retry-failed",
    legacy: `SELECT md5(source_url) AS k, source_url AS url FROM documents
      WHERE status = 'failed'
      GROUP BY source_url
      HAVING bool_and(is_valid_docx IS FALSE)
      EXCEPT
      SELECT md5(source_url), source_url FROM documents WHERE ${LEGACY_SETTLED}`,
    captures: ({
      captures,
    }: Tables) => `SELECT encode(c.url_hash, 'hex') AS k, min(c.source_url) AS url
      FROM ${captures} c LEFT JOIN failure_reasons r ON r.code = c.failure_reason
      WHERE c.${COMMON_CRAWL}
      GROUP BY c.url_hash
      HAVING NOT bool_or(c.outcome IN ${SETTLED_OUTCOMES})
         AND bool_or(c.outcome IN ('failed', 'interrupted'))
         AND bool_and(c.outcome NOT IN ('failed', 'interrupted') OR NOT r.retryable)`,
  },
  {
    name: "removed URLs",
    legacy: `SELECT source_url AS k, source_url AS url FROM documents WHERE status = 'removed'`,
    captures: ({ removals }: Tables) =>
      `SELECT value AS k, value AS url FROM ${removals} WHERE match = 'url'`,
  },
  {
    name: "removed content",
    legacy: `SELECT id AS k, id AS url FROM documents
      WHERE status = 'removed' AND id ~ '^[0-9a-f]{64}$'
      UNION ALL
      SELECT served_sha256, served_sha256 FROM documents
      WHERE status = 'removed' AND served_sha256 IS NOT NULL`,
    captures: ({ removals }: Tables) =>
      `SELECT value AS k, value AS url FROM ${removals} WHERE match = 'content'`,
  },
  {
    name: "crawl and URL pairs",
    legacy: `SELECT crawl_id || ' ' || source_url AS k, crawl_id || ' ' || source_url AS url
      FROM documents`,
    captures: ({ captures }: Tables) => `SELECT collection || ' ' || source_url AS k,
      collection || ' ' || source_url AS url
      FROM ${captures}
      WHERE ${COMMON_CRAWL}`,
  },
];

const COMPARISON = {
  old: integer,
  new: integer,
  only_old: integer,
  only_new: integer,
  only_old_sample: text,
  only_new_sample: text,
};

const compare = (oldSet: string, newSet: string) => `
WITH old AS MATERIALIZED (SELECT k, min(url) AS url FROM (${oldSet}) o GROUP BY k),
     new AS MATERIALIZED (SELECT k, min(url) AS url FROM (${newSet}) n GROUP BY k),
     only_old AS MATERIALIZED (SELECT k FROM old EXCEPT SELECT k FROM new),
     only_new AS MATERIALIZED (SELECT k FROM new EXCEPT SELECT k FROM old)
SELECT (SELECT count(*) FROM old)::int AS old,
       (SELECT count(*) FROM new)::int AS new,
       (SELECT count(*) FROM only_old)::int AS only_old,
       (SELECT count(*) FROM only_new)::int AS only_new,
       COALESCE((SELECT string_agg(url, E'\\n' ORDER BY url) FROM (
         SELECT url FROM old WHERE k IN (SELECT k FROM only_old) ORDER BY url LIMIT ${SAMPLE}
       ) s), '') AS only_old_sample,
       COALESCE((SELECT string_agg(url, E'\\n' ORDER BY url) FROM (
         SELECT url FROM new WHERE k IN (SELECT k FROM only_new) ORDER BY url LIMIT ${SAMPLE}
       ) s), '') AS only_new_sample
`;

const SAMPLED = { count: integer, sample: text };

const unlinkedDocuments = ({ captures }: Tables) => `
WITH unlinked AS (
  SELECT d.id FROM documents d
  WHERE d.id ~ '^[0-9a-f]{64}$'
    AND (d.status IN ('uploaded', 'removed', 'quarantined', 'retired')
         OR (d.status = 'duplicate' AND d.error_message IS DISTINCT FROM '${CROSS_CRAWL}')
         OR (d.status = 'failed' AND d.error_message IN (${quoted(QUARANTINE_LIST)})))
    AND NOT EXISTS (SELECT FROM ${captures} c WHERE c.document_id = d.id)
)
SELECT (SELECT count(*) FROM unlinked)::int AS count,
       COALESCE((SELECT string_agg(id, E'\\n' ORDER BY id) FROM (
         SELECT id FROM unlinked ORDER BY id LIMIT ${SAMPLE}
       ) s), '') AS sample
`;

const sharedKeys = ({ captures }: Tables) => `
WITH shared AS (
  SELECT collection || ' ' || min(source_url) AS key FROM ${captures}
  WHERE ${COMMON_CRAWL}
  GROUP BY collection, item_key
  HAVING count(*) FILTER (WHERE outcome = 'stored') > 1
)
SELECT (SELECT count(*) FROM shared)::int AS count,
       COALESCE((SELECT string_agg(key, E'\\n' ORDER BY key) FROM (
         SELECT key FROM shared ORDER BY key LIMIT ${SAMPLE}
       ) s), '') AS sample
`;

const lines = (joined: string) => (joined === "" ? [] : joined.split("\n"));

const bump = (counts: Map<string, number>, key: string, by = 1) =>
  counts.set(key, (counts.get(key) ?? 0) + by);

function countsOf(value: unknown): Map<string, number> {
  const parsed: unknown = typeof value === "string" ? JSON.parse(value) : value;
  if (!isRecord(parsed)) throw new Error("merged counts are not a JSON object");
  const counts = new Map<string, number>();
  for (const [key, n] of Object.entries(parsed)) {
    if (typeof n !== "number") throw new Error(`merged count for ${key} is not a number`);
    counts.set(key, n);
  }
  return counts;
}

async function namedStates(sql: SQL, batch: LegacyRow[]): Promise<Map<string, NamedDocument>> {
  const ids = [...new Set(batch.flatMap((r) => namedDocumentOf(r.error_message) ?? []))];
  const states = new Map<string, NamedDocument>(ids.map((id) => [id, "missing"]));
  if (ids.length === 0) return states;
  const found = rows(
    "named documents",
    LEGACY_ROW,
    await sql`
      SELECT id, status, error_message, is_valid_docx FROM documents
      WHERE id = ANY(${sql.array(ids, "TEXT")})
    `,
  );
  for (const row of found) {
    const own = mapLegacyRow(row, () => "missing").capture?.document_id === row.id;
    states.set(row.id, own ? "stored" : "no file");
  }
  return states;
}

function tally(result: BackfillResult, row: LegacyRow, mapping: LegacyMapping) {
  bump(result.classes, mapping.rowClass);
  if (mapping.capture === null) {
    result.unexpected.count++;
    if (result.unexpected.sample.length < SAMPLE) result.unexpected.sample.push(row.id);
  }
  if (mapping.named && mapping.named.state !== "stored" && mapping.capture?.outcome !== "skipped") {
    const named = result.named[mapping.named.state];
    named.count++;
    if (named.sample.length < SAMPLE) named.sample.push(`${row.id} -> ${mapping.named.id}`);
  }
  if (mapping.quarantineReason) result.quarantineReasons++;
  if (mapping.canonicalId) result.canonicalIds++;
  const { failure } = mapping;
  if (!failure) return;
  bump(result.crosstab, `${failure.code}\t${row.is_valid_docx}`);
  if (failure.recorded !== failure.code) {
    bump(
      result.conflicts,
      `${failure.code} with is_valid_docx ${row.is_valid_docx} -> ${failure.recorded}`,
    );
  }
  if (failure.code.startsWith("legacy_unclassified")) {
    const message = (row.error_message ?? "(no message)").slice(0, MESSAGE_LENGTH);
    const key =
      result.unclassified.has(message) || result.unclassified.size < MAX_MESSAGES
        ? message
        : OTHER_MESSAGES;
    bump(result.unclassified, key);
  }
}

async function writeBatch(
  sql: SQL,
  apply: boolean,
  range: { after: string; last: string },
  mappings: LegacyMapping[],
  result: BackfillResult,
) {
  const tables = apply ? REAL : SHADOW;
  const planned = mappings.flatMap((m) => (m.capture ? [m.capture] : []));
  const quarantine = mappings.flatMap((m) =>
    m.quarantineReason && m.capture?.document_id
      ? [{ id: m.capture.document_id, value: m.quarantineReason }]
      : [],
  );
  const canonical = mappings.flatMap((m) =>
    m.canonicalId && m.capture?.document_id
      ? [{ id: m.capture.document_id, value: m.canonicalId }]
      : [],
  );
  await sql.begin(async (tx) => {
    if (!apply) await tx`SET TRANSACTION READ ONLY`;
    const [written] = rows(
      "write captures",
      { inserted: integer, replaced: integer, merged: anything },
      await tx.unsafe(writeCaptures(tables), [JSON.stringify(planned)]),
    );
    if (!written) throw new Error("Writing captures returned no row");
    result.inserted += written.inserted;
    result.replaced += written.replaced;
    for (const [outcome, n] of countsOf(written.merged)) bump(result.merged, outcome, n);
    await tx.unsafe(writeRemovals(tables), [range.after, range.last]);
    if (!apply) return;
    if (quarantine.length > 0) {
      await tx.unsafe(WRITE_QUARANTINE_REASONS, [JSON.stringify(quarantine)]);
    }
    if (canonical.length > 0) await tx.unsafe(WRITE_CANONICAL_IDS, [JSON.stringify(canonical)]);
  });
}

async function compareSets(sql: SQL, tables: Tables): Promise<SetComparison[]> {
  const comparisons: SetComparison[] = [];
  for (const { name, legacy, captures } of SET_COMPARISONS) {
    const [row] = rows(
      `compare ${name}`,
      COMPARISON,
      await sql.unsafe(compare(legacy, captures(tables))),
    );
    if (!row) throw new Error(`Comparing ${name} returned no row`);
    comparisons.push({
      name,
      old: row.old,
      new: row.new,
      onlyOld: row.only_old,
      onlyNew: row.only_new,
      onlyOldSample: lines(row.only_old_sample),
      onlyNewSample: lines(row.only_new_sample),
    });
  }
  return comparisons;
}

async function sampled(sql: SQL, query: string, name: string) {
  const [row] = rows(name, SAMPLED, await sql.unsafe(query));
  if (!row) throw new Error(`${name} returned no row`);
  return { count: row.count, sample: lines(row.sample) };
}

function emptyResult(): BackfillResult {
  return {
    rows: 0,
    lastId: null,
    classes: new Map(),
    crosstab: new Map(),
    conflicts: new Map(),
    unclassified: new Map(),
    named: { "no file": { count: 0, sample: [] }, missing: { count: 0, sample: [] } },
    unexpected: { count: 0, sample: [] },
    inserted: 0,
    replaced: 0,
    merged: new Map(),
    quarantineReasons: 0,
    canonicalIds: 0,
    comparisons: [],
    unlinkedDocuments: { count: 0, sample: [] },
    sharedKeys: { count: 0, sample: [] },
  };
}

async function shadowTables(sql: SQL) {
  await sql.unsafe(`CREATE TEMP TABLE captures (LIKE ${REAL.captures} INCLUDING ALL)`);
  await sql.unsafe(`CREATE TEMP TABLE removals (LIKE ${REAL.removals} INCLUDING ALL)`);
}

export async function backfillCaptures(
  sql: SQL,
  { apply, batchSize, after = "", log }: BackfillOptions,
): Promise<BackfillResult> {
  const [other] = rows(
    "documents of other sources",
    { id: text, crawl_id: text },
    await sql`SELECT id, crawl_id FROM documents WHERE crawl_id LIKE '%/%' LIMIT 1`,
  );
  if (other) {
    throw new Error(
      `documents ${other.id} came from ${other.crawl_id}, not a Common Crawl crawl: ` +
        "the backfill reads documents only from before corpus run stored any file",
    );
  }
  if (!apply) await shadowTables(sql);
  const result = emptyResult();
  let cursor = after;
  for (let batch = 1; ; batch++) {
    const legacy = rows(
      "legacy documents",
      LEGACY_ROW,
      await sql`
        SELECT id, status, error_message, is_valid_docx FROM documents
        WHERE id > ${cursor} ORDER BY id LIMIT ${batchSize}
      `,
    );
    const last = legacy.at(-1);
    if (!last) break;
    const states = await namedStates(sql, legacy);
    const mappings = legacy.map((row) => {
      const mapping = mapLegacyRow(row, (id) => states.get(id) ?? "missing");
      tally(result, row, mapping);
      return mapping;
    });
    await writeBatch(sql, apply, { after: cursor, last: last.id }, mappings, result);
    result.rows += legacy.length;
    result.lastId = last.id;
    cursor = last.id;
    if (batch % PROGRESS_EVERY === 0) log(`  ${result.rows} documents read, up to id ${cursor}`);
  }
  const tables = apply ? REAL : SHADOW;
  return sql.begin(async (tx) => {
    await tx`SET TRANSACTION READ ONLY`;
    result.comparisons = await compareSets(tx, tables);
    result.unlinkedDocuments = await sampled(tx, unlinkedDocuments(tables), "unlinked documents");
    result.sharedKeys = await sampled(tx, sharedKeys(tables), "crawl and URL pairs with files");
    return result;
  });
}

const pad = (value: string | number, width: number) => String(value).padEnd(width);
const sorted = (counts: Map<string, number>) =>
  [...counts].sort(([a, x], [b, y]) => y - x || a.localeCompare(b));

export function mismatches(result: BackfillResult): string[] {
  return [
    ...result.comparisons.flatMap((c) =>
      c.onlyOld + c.onlyNew > 0
        ? [`${c.name}: ${c.onlyOld} only before, ${c.onlyNew} only after`]
        : [],
    ),
    ...(result.unlinkedDocuments.count > 0
      ? [`${result.unlinkedDocuments.count} documents with a file have no capture`]
      : []),
  ];
}

export function reportLines(result: BackfillResult, apply: boolean): string[] {
  const out: string[] = [];
  const section = (title: string) => out.push("", title);
  const samples = (items: string[]) => out.push(...items.map((s) => `      ${s}`));

  section(`Documents read: ${result.rows}${result.lastId ? `, up to id ${result.lastId}` : ""}`);
  for (const [rowClass, n] of sorted(result.classes)) out.push(`  ${pad(n, 9)} ${rowClass}`);
  if (result.unexpected.count > 0) {
    out.push(
      `  ${result.unexpected.count} rows have no capture because their id or status is unexpected:`,
    );
    samples(result.unexpected.sample);
  }

  section("Failure codes by is_valid_docx (false / null / true)");
  const codes = [...new Set([...result.crosstab.keys()].map((k) => k.split("\t")[0] ?? ""))].sort();
  for (const code of codes) {
    const cell = (v: string) => result.crosstab.get(`${code}\t${v}`) ?? 0;
    out.push(`  ${pad(code, 30)} ${pad(cell("false"), 9)} ${pad(cell("null"), 9)} ${cell("true")}`);
  }
  if (result.conflicts.size > 0) {
    out.push("  Recorded as legacy_unclassified_*, keeping whether --retry-failed retries them:");
    for (const [conflict, n] of sorted(result.conflicts)) out.push(`    ${pad(n, 9)} ${conflict}`);
  }

  section("Messages no code matches");
  if (result.unclassified.size === 0) out.push("  none");
  for (const [message, n] of sorted(result.unclassified).slice(0, 20)) {
    out.push(`  ${pad(n, 9)} ${message}`);
  }

  section("Rows naming a document that has no capture of its own");
  for (const [state, { count, sample }] of Object.entries(result.named)) {
    out.push(
      `  ${count} name a document that ${state === "missing" ? "does not exist" : "has no file"}`,
    );
    samples(sample);
  }

  section(
    apply
      ? "Not written: already recorded, or collapsed into another row's capture"
      : "Collapsed into another row's capture",
  );
  for (const [outcome, n] of sorted(result.merged)) out.push(`  ${pad(n, 9)} ${outcome}`);
  out.push(`  ${result.replaced} captures replaced by a later row of higher rank`);
  out.push(`  ${result.inserted} captures ${apply ? "written" : "planned"}`);
  out.push(`  ${result.sharedKeys.count} crawl and URL pairs stored more than one file`);
  samples(result.sharedKeys.sample);

  section(apply ? "documents columns set" : "documents columns to set");
  out.push(
    `  quarantine_reason on ${result.quarantineReasons}, canonical_id on ${result.canonicalIds}`,
  );

  section("Before and after");
  for (const c of result.comparisons) {
    const same = c.onlyOld + c.onlyNew === 0;
    out.push(
      `  ${pad(c.name, 46)} ${pad(c.old, 9)} ${pad(c.new, 9)} ${same ? "equal" : "DIFFERENT"}`,
    );
    if (c.onlyOld > 0) {
      out.push(`    ${c.onlyOld} only before:`);
      samples(c.onlyOldSample);
    }
    if (c.onlyNew > 0) {
      out.push(`    ${c.onlyNew} only after:`);
      samples(c.onlyNewSample);
    }
  }
  out.push(`  documents with a file but no capture: ${result.unlinkedDocuments.count}`);
  samples(result.unlinkedDocuments.sample);
  return out;
}

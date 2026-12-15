import { SOURCE_IDS } from "@docx-corpus/scraper";
import { INTERRUPTED_PREFIX } from "@docx-corpus/shared";
import { FAILURE_REASONS, REFUSED_AGAIN } from "@docx-corpus/shared/failure-reasons";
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

export interface SourceCount {
  origin: string;
  documents: number;
  public: number;
}

export interface PublicCounts {
  uploaded: number;
  other: number;
}

export interface Fingerprint {
  part: string;
  rows: number;
  hash: string;
}

export interface BackfillResult {
  scanned: number;
  rows: number;
  lastId: string | null;
  sources: SourceCount[];
  classes: Map<string, number>;
  crosstab: Map<string, number>;
  conflicts: Map<string, number>;
  unclassified: Map<string, number>;
  named: Record<Exclude<NamedDocument, "stored">, { count: number; sample: string[] }>;
  unexpected: { count: number; sample: string[] };
  inserted: number;
  replaced: number;
  yielded: number;
  merged: Map<string, number>;
  removals: number;
  quarantineReasons: number;
  canonicalIds: number;
  comparisons: SetComparison[];
  unlinkedDocuments: { count: number; sample: string[] };
  sharedKeys: { count: number; sample: string[] };
  publicBefore: PublicCounts;
  publicAfter: PublicCounts;
  madePrivate: { uploaded: number; other: number; sample: string[] };
  runnerBefore: Fingerprint[];
  runnerAfter: Fingerprint[];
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

const REFUSED_AGAIN_CODES = quoted(Object.keys(REFUSED_AGAIN));

const LEGACY_REFUSED_AGAIN = `COALESCE(d.status = 'failed' AND d.is_valid_docx IS NULL
  AND d.id NOT LIKE '${INTERRUPTED_PREFIX}%'
  AND (${Object.values(REFUSED_AGAIN)
    .map((prefix) => `starts_with(d.error_message, ${quoted([prefix])})`)
    .join(" OR ")}), false)`;

const SHA256_ID = "d.id ~ '^[0-9a-f]{64}$'";

const COMMON_CRAWL_ID = "(d.crawl_id ~ '^[A-Za-z0-9_.-]+$' AND d.crawl_id !~ '^[.]+$')";

const SOURCE_AND_COLLECTION = `(d.crawl_id ~ '^[a-z0-9-]+/\\S{1,200}$'
  AND split_part(d.crawl_id, '/', 1) IN (${quoted(SOURCE_IDS.filter((id) => id !== "commoncrawl"))}))`;

const storedBy = (runner: boolean) => `EXISTS (
  SELECT FROM captures s
  WHERE s.document_id = d.id AND s.outcome = 'stored'
    AND s.locator IS ${runner ? "NOT NULL" : "NULL"}
)`;
const STORED_BY_RUNNER = storedBy(true);

export const LEGACY = `(${COMMON_CRAWL_ID} AND NOT ${STORED_BY_RUNNER}
  AND (NOT (d.status = 'uploaded' AND d.visibility = 'private') OR ${storedBy(false)}))`;

const RUNNER = `((${SOURCE_AND_COLLECTION} AND ${SHA256_ID})
  OR (${COMMON_CRAWL_ID} AND ${STORED_BY_RUNNER}))`;

const ORIGIN = `CASE
  WHEN ${LEGACY} THEN 'commoncrawl, legacy scraper'
  WHEN ${SOURCE_AND_COLLECTION} AND ${SHA256_ID} THEN split_part(d.crawl_id, '/', 1) || ', corpus run'
  WHEN ${COMMON_CRAWL_ID} AND ${STORED_BY_RUNNER} THEN 'commoncrawl, corpus run'
  ELSE 'neither'
END`;

const AMBIGUOUS = `
WITH ambiguous AS (
  SELECT d.id, CASE
    WHEN ${COMMON_CRAWL_ID} THEN 'an uploaded private file in crawl ' || d.crawl_id
      || ' that no corpus run capture stored'
    WHEN ${SOURCE_AND_COLLECTION} THEN 'a ' || d.crawl_id || ' row whose id is not a SHA-256'
    ELSE 'crawl_id ' || quote_literal(d.crawl_id)
      || ' is neither a Common Crawl crawl nor a corpus run source and collection'
  END AS reason
  FROM documents d
  WHERE NOT ${LEGACY} AND NOT ${RUNNER}
)
SELECT (SELECT count(*) FROM ambiguous)::int AS count,
       COALESCE((SELECT string_agg(id || ': ' || reason, E'\\n' ORDER BY id) FROM (
         SELECT id, reason FROM ambiguous ORDER BY id LIMIT ${SAMPLE}
       ) s), '') AS sample
`;

const SOURCES = `
SELECT origin, count(*)::int AS documents,
       count(*) FILTER (WHERE status = 'uploaded' AND visibility = 'public')::int AS public
FROM (SELECT ${ORIGIN} AS origin, d.status, d.visibility FROM documents d) o
GROUP BY origin
ORDER BY origin
`;

const PUBLIC = `
SELECT count(*) FILTER (WHERE status = 'uploaded')::int AS uploaded,
       count(*) FILTER (WHERE status <> 'uploaded')::int AS other
FROM documents WHERE visibility = 'public'
`;

const hashOf = (row: string) =>
  `COALESCE(sum(('x' || substr(md5(${row}::text), 1, 15))::bit(60)::bigint), 0)::text`;

const runnerState = (removalsBefore: string) => `
SELECT 1 AS n, 'corpus run''s documents' AS part, count(*)::int AS rows, ${hashOf("d")} AS hash
FROM documents d WHERE ${RUNNER}
UNION ALL
SELECT 2, 'corpus run''s captures', count(*)::int, ${hashOf("c")}
FROM captures c WHERE c.locator IS NOT NULL
UNION ALL
SELECT 3, 'corpus run''s collections', count(*)::int, ${hashOf("s")} FROM source_collections s
UNION ALL
SELECT 4, 'removals already recorded', count(*)::int, ${hashOf("r")}
FROM removals r WHERE r.id <= ${removalsBefore}
ORDER BY n
`;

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
const SHADOW: Tables = {
  captures: "pg_temp.backfill_captures",
  removals: "pg_temp.backfill_removals",
};
const COMMON_CRAWL = "source = 'commoncrawl'";

const CAPTURE_COLUMNS = `id, source, collection, item_key, outcome, failure_reason, error_detail,
  document_id, sha256, source_url, provenance_url, original_filename, file_size_bytes, expected,
  license, publishable, locator, captured_at, first_attempted_at, last_attempted_at, attempts,
  repair, repair_bytes, fetched_sha256`;
const REMOVAL_COLUMNS = "id, match, source, value, reason, removed_at";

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
         d.original_filename, d.file_size_bytes, d.repair, d.repair_bytes,
         d.fetched_sha256,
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
yielded AS (
  SELECT w.legacy_id FROM winners w
  WHERE EXISTS (
    SELECT FROM ${captures} e
    WHERE e.source = w.source AND e.collection = w.collection AND e.item_key = w.item_key
      AND e.document_id IS NOT DISTINCT FROM w.document_id AND e.locator IS NOT NULL
  )
),
written AS (
  INSERT INTO ${captures} AS existing (
    source, collection, item_key, source_url, outcome, failure_reason, error_detail,
    document_id, sha256, original_filename, file_size_bytes, repair, repair_bytes,
    fetched_sha256, publishable, first_attempted_at, last_attempted_at, attempts
  )
  SELECT source, collection, item_key, source_url, outcome, failure_reason, error_detail,
         document_id, sha256, original_filename, file_size_bytes, repair, repair_bytes,
         fetched_sha256, true, first_attempted_at, last_attempted_at, attempts
  FROM winners
  ON CONFLICT (source, collection, item_key, document_id) DO UPDATE SET
    outcome = EXCLUDED.outcome, failure_reason = EXCLUDED.failure_reason,
    error_detail = EXCLUDED.error_detail, sha256 = EXCLUDED.sha256,
    original_filename = EXCLUDED.original_filename, file_size_bytes = EXCLUDED.file_size_bytes,
    repair = EXCLUDED.repair, repair_bytes = EXCLUDED.repair_bytes,
    fetched_sha256 = EXCLUDED.fetched_sha256,
    first_attempted_at = EXCLUDED.first_attempted_at,
    last_attempted_at = EXCLUDED.last_attempted_at, attempts = EXCLUDED.attempts
  WHERE existing.locator IS NULL
    AND (${precedence("EXCLUDED")} > ${precedence("existing")}
         OR (${precedence("EXCLUDED")} = ${precedence("existing")}
             AND COALESCE(EXCLUDED.first_attempted_at, 'infinity')
                 < COALESCE(existing.first_attempted_at, 'infinity')))
  RETURNING collection, item_key, document_id, xmax = 0 AS inserted
),
kept AS (
  SELECT w.legacy_id FROM winners w
  JOIN written x ON x.collection = w.collection AND x.item_key = w.item_key
                AND x.document_id IS NOT DISTINCT FROM w.document_id
)
SELECT (SELECT count(*) FROM written WHERE inserted)::int AS inserted,
       (SELECT count(*) FROM written WHERE NOT inserted)::int AS replaced,
       (SELECT count(*) FROM yielded)::int AS yielded,
       (SELECT COALESCE(jsonb_agg(DISTINCT document_id), '[]') FROM written
        WHERE document_id IS NOT NULL)::text AS documents,
       (SELECT COALESCE(jsonb_object_agg(outcome, n), '{}') FROM (
          SELECT outcome, count(*)::int AS n FROM candidates
          WHERE legacy_id NOT IN (SELECT legacy_id FROM kept)
            AND legacy_id NOT IN (SELECT legacy_id FROM yielded)
          GROUP BY outcome
        ) m) AS merged
`;

const LEGACY_REMOVED = `SELECT d.id, d.source_url, d.served_sha256, d.removal_reason, d.removed_at
  FROM documents d WHERE d.status = 'removed' AND ${LEGACY}`;

const writeRemovals = ({ removals }: Tables) => `
WITH removed AS (${LEGACY_REMOVED})
INSERT INTO ${removals} (match, value, reason, removed_at)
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
ON CONFLICT (match, source, value) DO NOTHING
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
  d.status IN ('uploaded', 'removed', 'retired')
  OR (d.status = 'duplicate' AND d.error_message IS DISTINCT FROM '${CROSS_CRAWL}')
  OR (d.status = 'failed' AND d.error_message IN (${quoted(QUARANTINE_LIST)}))
)`;

const hasOwnFile = (row: string) => `(${row}.id ~ '^[0-9a-f]{64}$' AND (
  ${row}.status IN ('uploaded', 'removed', 'quarantined', 'retired')
  OR (${row}.status = 'duplicate' AND ${row}.error_message IS DISTINCT FROM '${CROSS_CRAWL}')
  OR (${row}.status = 'failed' AND ${row}.error_message IN (${quoted(QUARANTINE_LIST)}))
))`;

export const LEGACY_DOCUMENT_ID = `CASE
  WHEN ${SHA256_ID} THEN CASE WHEN ${hasOwnFile("d")} THEN d.id END
  WHEN d.status IN ('removed', 'duplicate') THEN (
    SELECT n.id FROM documents n
    WHERE n.id = substring(d.error_message from '^duplicate content of (.+)$')
      AND n.id <> d.id AND ${hasOwnFile("n")}
  )
END`;

export const LEGACY_CAPTURES = `
SELECT d.crawl_id AS collection, d.source_url,
       CASE WHEN ${LEGACY_SETTLED} THEN 'stored'
            WHEN d.status = 'failed' AND d.id LIKE 'failed-infra-%' THEN 'interrupted'
            WHEN d.status = 'failed' THEN 'failed'
            ELSE 'skipped' END AS outcome,
       d.is_valid_docx IS NOT FALSE AND NOT ${LEGACY_REFUSED_AGAIN} AS retryable,
       ${LEGACY_REFUSED_AGAIN} AS refused_again,
       ${LEGACY_DOCUMENT_ID} AS document_id
FROM documents d WHERE ${LEGACY}`;

export const commonCrawlCaptures = (captures: string, runnerOnly: boolean) => `
SELECT c.collection, c.source_url, c.outcome, COALESCE(r.retryable, false) AS retryable,
       COALESCE(c.failure_reason IN (${REFUSED_AGAIN_CODES}), false) AS refused_again
FROM ${captures} c LEFT JOIN failure_reasons r ON r.code = c.failure_reason
WHERE c.${COMMON_CRAWL}${runnerOnly ? " AND c.locator IS NOT NULL" : ""}`;

const byUrl = (captures: string, having: string) => `
SELECT md5(source_url) AS k, min(source_url) AS url FROM (${captures}) x
WHERE source_url IS NOT NULL
GROUP BY md5(source_url)
HAVING ${having}`;

export const CAPTURE_SETS = [
  {
    name: "processed URLs",
    of: (captures: string) =>
      byUrl(
        captures,
        `bool_or(outcome IN ${SETTLED_OUTCOMES})
         OR (bool_or(outcome = 'failed') AND NOT bool_or(outcome = 'interrupted'))`,
      ),
  },
  {
    name: "processed URLs with --retry-failed",
    of: (captures: string) => byUrl(captures, `bool_or(outcome IN ${SETTLED_OUTCOMES})`),
  },
  {
    name: "permanently failed URLs with --retry-failed",
    of: (captures: string) =>
      byUrl(
        captures,
        `NOT bool_or(outcome IN ${SETTLED_OUTCOMES})
         AND bool_or(outcome IN ('failed', 'interrupted'))
         AND bool_and(outcome NOT IN ('failed', 'interrupted') OR NOT (retryable OR refused_again))`,
      ),
  },
  {
    name: "crawl and URL pairs",
    of: (captures: string) => `SELECT collection || ' ' || source_url AS k,
      collection || ' ' || source_url AS url
      FROM (${captures}) x WHERE source_url IS NOT NULL`,
  },
];

const byPair = (captures: string, having: string) => `
SELECT collection || ' ' || md5(source_url) AS k, collection || ' ' || min(source_url) AS url
FROM (${captures}) x
WHERE source_url IS NOT NULL
GROUP BY collection, md5(source_url)
HAVING NOT bool_or(outcome IN ${SETTLED_OUTCOMES}) AND ${having}`;

export const LEGACY_RETRIES = (captures: string) =>
  byPair(
    captures,
    `bool_or(outcome = 'interrupted' OR (outcome = 'failed' AND retryable))
     AND NOT bool_or(refused_again)`,
  );

export const RUNNER_RETRIES = (captures: string) =>
  byPair(
    captures,
    `(bool_or(outcome = 'interrupted')
      OR (bool_or(outcome = 'failed') AND bool_and(outcome <> 'failed' OR retryable)))`,
  );

const removedSets = ({ removals }: Tables, removalsBefore: string) => [
  {
    name: "removed URLs",
    old: `SELECT value AS k, value AS url FROM removals
      WHERE match = 'url' AND id <= ${removalsBefore}
      UNION ALL
      SELECT source_url, source_url FROM (${LEGACY_REMOVED}) r`,
    new: `SELECT value AS k, value AS url FROM ${removals} WHERE match = 'url'`,
  },
  {
    name: "removed content",
    old: `SELECT value AS k, value AS url FROM removals
      WHERE match = 'content' AND id <= ${removalsBefore}
      UNION ALL
      SELECT id, id FROM (${LEGACY_REMOVED}) r WHERE id ~ '^[0-9a-f]{64}$'
      UNION ALL
      SELECT served_sha256, served_sha256 FROM (${LEGACY_REMOVED}) r
      WHERE served_sha256 IS NOT NULL`,
    new: `SELECT value AS k, value AS url FROM ${removals} WHERE match = 'content'`,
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

const sampledQuery = (found: string, column: string) => `
WITH found AS MATERIALIZED (${found})
SELECT (SELECT count(*) FROM found)::int AS count,
       COALESCE((SELECT string_agg(${column}, E'\\n' ORDER BY ${column}) FROM (
         SELECT ${column} FROM found ORDER BY ${column} LIMIT ${SAMPLE}
       ) s), '') AS sample
`;

const unlinkedDocuments = ({ captures }: Tables) =>
  sampledQuery(
    `SELECT d.id FROM documents d
     WHERE ${SHA256_ID}
       AND (d.status IN ('uploaded', 'removed', 'quarantined', 'retired')
            OR (d.status = 'duplicate' AND d.error_message IS DISTINCT FROM '${CROSS_CRAWL}')
            OR (d.status = 'failed' AND d.error_message IN (${quoted(QUARANTINE_LIST)})))
       AND ${LEGACY}
       AND NOT EXISTS (SELECT FROM ${captures} c WHERE c.document_id = d.id)`,
    "id",
  );

const sharedKeys = ({ captures }: Tables) =>
  sampledQuery(
    `SELECT collection || ' ' || min(source_url) AS key FROM ${captures}
     WHERE ${COMMON_CRAWL}
     GROUP BY collection, item_key
     HAVING count(*) FILTER (WHERE outcome = 'stored') > 1`,
    "key",
  );

const MADE_PRIVATE = { uploaded: integer, other: integer, sample: text };

const PRIVATE = "pg_temp.backfill_private";

const madePrivate = ({ captures, removals }: Tables, documents: string) => {
  const every = `(
    SELECT document_id, source, item_key, source_url, url_hash, outcome, publishable
    FROM ${captures} WHERE ${COMMON_CRAWL}
    UNION ALL
    SELECT document_id, source, item_key, source_url, url_hash, outcome, publishable
    FROM captures WHERE source <> 'commoncrawl'
  )`;
  const covered = (c: string) => `EXISTS (
    SELECT FROM ${removals} r
    WHERE (r.match = 'url' AND r.url_hash = ${c}.url_hash AND r.value = ${c}.source_url)
       OR (r.match = 'item' AND r.source = ${c}.source AND r.value = ${c}.item_key)
  )`;
  const contentRemoved = `EXISTS (
    SELECT FROM ${removals} r
    WHERE r.match = 'content' AND r.source IS NULL AND r.value IN (d.id, d.served_sha256)
  )`;
  return `
INSERT INTO ${PRIVATE} (id, status)
SELECT d.id, d.status FROM documents d
WHERE d.id IN (${documents})
  AND d.visibility = 'public'
  AND NOT EXISTS (SELECT FROM ${PRIVATE} p WHERE p.id = d.id)
  AND NOT (
    d.status = 'uploaded' AND NOT ${contentRemoved}
    AND EXISTS (
      SELECT FROM ${every} c
      WHERE c.document_id = d.id AND c.publishable AND c.outcome IN ('stored', 'duplicate')
        AND NOT ${covered("c")}
    )
  )
  AND (
    ${contentRemoved}
    OR (
      EXISTS (SELECT FROM ${every} s WHERE s.document_id = d.id AND s.outcome = 'stored')
      AND EXISTS (SELECT FROM ${every} c WHERE c.document_id = d.id AND ${covered("c")})
    )
  )
`;
};

const WRITTEN_DOCUMENTS = "SELECT jsonb_array_elements_text($1::text::jsonb)";

const coveredByNewRemovals = ({ captures, removals }: Tables, removalsBefore: string) => `
  SELECT d.id FROM ${removals} r JOIN documents d ON r.value IN (d.id, d.served_sha256)
  WHERE r.id > ${removalsBefore} AND r.match = 'content'
  UNION
  SELECT c.document_id FROM ${removals} r
  JOIN (SELECT document_id, source, item_key, source_url, url_hash FROM ${captures}
        WHERE ${COMMON_CRAWL}
        UNION ALL
        SELECT document_id, source, item_key, source_url, url_hash FROM captures
        WHERE source <> 'commoncrawl') c
    ON (r.match = 'url' AND c.url_hash = r.url_hash AND c.source_url = r.value)
    OR (r.match = 'item' AND c.source = r.source AND c.item_key = r.value)
  WHERE r.id > ${removalsBefore} AND c.document_id IS NOT NULL`;

const MADE_PRIVATE_SUMMARY = `
SELECT (SELECT count(*) FROM ${PRIVATE} WHERE status = 'uploaded')::int AS uploaded,
       (SELECT count(*) FROM ${PRIVATE} WHERE status <> 'uploaded')::int AS other,
       COALESCE((SELECT string_agg(status || ' ' || id, E'\\n' ORDER BY status DESC, id) FROM (
         SELECT status, id FROM ${PRIVATE} ORDER BY status DESC, id LIMIT ${SAMPLE}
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
  removalsRecorded: boolean,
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
      { inserted: integer, replaced: integer, yielded: integer, documents: text, merged: anything },
      await tx.unsafe(writeCaptures(tables), [JSON.stringify(planned)]),
    );
    if (!written) throw new Error("Writing captures returned no row");
    result.inserted += written.inserted;
    result.replaced += written.replaced;
    result.yielded += written.yielded;
    for (const [outcome, n] of countsOf(written.merged)) bump(result.merged, outcome, n);
    if (!apply) {
      if (removalsRecorded) {
        await tx.unsafe(madePrivate(tables, WRITTEN_DOCUMENTS), [written.documents]);
      }
      return;
    }
    if (quarantine.length > 0) {
      await tx.unsafe(WRITE_QUARANTINE_REASONS, [JSON.stringify(quarantine)]);
    }
    if (canonical.length > 0) await tx.unsafe(WRITE_CANONICAL_IDS, [JSON.stringify(canonical)]);
  });
}

async function compareSets(
  sql: SQL,
  tables: Tables,
  removalsBefore: string,
): Promise<SetComparison[]> {
  const before = `SELECT l.collection, l.source_url, l.outcome, l.retryable, l.refused_again
    FROM (${LEGACY_CAPTURES}) l
    WHERE NOT EXISTS (
      SELECT FROM ${REAL.captures} r
      WHERE r.${COMMON_CRAWL} AND r.collection = l.collection AND r.item_key = md5(l.source_url)
        AND r.document_id IS NOT DISTINCT FROM l.document_id AND r.locator IS NOT NULL
    )
    UNION ALL${commonCrawlCaptures(REAL.captures, true)}`;
  const after = commonCrawlCaptures(tables.captures, false);
  const sets = [
    ...CAPTURE_SETS.map(({ name, of }) => ({ name, old: of(before), new: of(after) })),
    {
      name: "crawl and URL pairs --retry-failed retries",
      old: LEGACY_RETRIES(before),
      new: RUNNER_RETRIES(after),
    },
    ...removedSets(tables, removalsBefore),
  ];
  const comparisons: SetComparison[] = [];
  for (const set of sets) {
    const [row] = rows(
      `compare ${set.name}`,
      COMPARISON,
      await sql.unsafe(compare(set.old, set.new)),
    );
    if (!row) throw new Error(`Comparing ${set.name} returned no row`);
    comparisons.push({
      name: set.name,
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

async function publicCounts(sql: SQL): Promise<PublicCounts> {
  const [row] = rows(
    "public documents",
    { uploaded: integer, other: integer },
    await sql.unsafe(PUBLIC),
  );
  if (!row) throw new Error("Counting public documents returned no row");
  return row;
}

async function fingerprint(sql: SQL, removalsBefore: string): Promise<Fingerprint[]> {
  return rows(
    "corpus run's rows",
    { part: text, rows: integer, hash: text },
    await sql.unsafe(runnerState(removalsBefore)),
  );
}

function emptyResult(): BackfillResult {
  return {
    scanned: 0,
    rows: 0,
    lastId: null,
    sources: [],
    classes: new Map(),
    crosstab: new Map(),
    conflicts: new Map(),
    unclassified: new Map(),
    named: { "no file": { count: 0, sample: [] }, missing: { count: 0, sample: [] } },
    unexpected: { count: 0, sample: [] },
    inserted: 0,
    replaced: 0,
    yielded: 0,
    merged: new Map(),
    removals: 0,
    quarantineReasons: 0,
    canonicalIds: 0,
    comparisons: [],
    unlinkedDocuments: { count: 0, sample: [] },
    sharedKeys: { count: 0, sample: [] },
    publicBefore: { uploaded: 0, other: 0 },
    publicAfter: { uploaded: 0, other: 0 },
    madePrivate: { uploaded: 0, other: 0, sample: [] },
    runnerBefore: [],
    runnerAfter: [],
  };
}

async function shadowTables(sql: SQL) {
  await sql.unsafe(
    `CREATE TEMP TABLE ${PRIVATE.replace("pg_temp.", "")} (id TEXT PRIMARY KEY, status TEXT NOT NULL)`,
  );
  for (const [shadow, real, columns, where] of [
    [SHADOW.captures, REAL.captures, CAPTURE_COLUMNS, `WHERE ${COMMON_CRAWL}`],
    [SHADOW.removals, REAL.removals, REMOVAL_COLUMNS, ""],
  ] as const) {
    const name = shadow.replace("pg_temp.", "");
    await sql.unsafe(`CREATE TEMP TABLE ${name} (LIKE ${real} INCLUDING ALL)`);
    await sql.unsafe(
      `INSERT INTO ${shadow} (${columns}) OVERRIDING SYSTEM VALUE
       SELECT ${columns} FROM ${real} ${where}`,
    );
    const [last] = rows(
      `last ${real} id`,
      { id: text },
      await sql.unsafe(`SELECT (COALESCE(max(id), 0) + 1)::text AS id FROM ${real}`),
    );
    await sql.unsafe(`ALTER TABLE ${shadow} ALTER COLUMN id RESTART WITH ${last?.id ?? "1"}`);
  }
}

async function refuseAmbiguous(sql: SQL) {
  const ambiguous = await sampled(sql, AMBIGUOUS, "ambiguous documents");
  if (ambiguous.count === 0) return;
  throw new Error(
    `${ambiguous.count} documents are neither the legacy scraper's nor corpus run's, ` +
      `so the backfill cannot tell whether to map them:\n  ${ambiguous.sample.join("\n  ")}`,
  );
}

export async function backfillCaptures(
  sql: SQL,
  { apply, batchSize, after = "", log }: BackfillOptions,
): Promise<BackfillResult> {
  await refuseAmbiguous(sql);
  const result = emptyResult();
  const [last] = rows(
    "last removal",
    { id: text },
    await sql`SELECT COALESCE(max(id), 0)::text AS id FROM removals`,
  );
  const removalsBefore = last?.id ?? "0";
  if (!/^\d+$/.test(removalsBefore)) {
    throw new Error(`removals id ${removalsBefore} is not a number`);
  }
  await sql.begin(async (tx) => {
    await tx`SET TRANSACTION READ ONLY`;
    result.sources = rows(
      "documents by source",
      { origin: text, documents: integer, public: integer },
      await tx.unsafe(SOURCES),
    );
    result.publicBefore = await publicCounts(tx);
    result.runnerBefore = await fingerprint(tx, removalsBefore);
  });
  if (!apply) await shadowTables(sql);
  let cursor = after;
  for (let batch = 1; ; batch++) {
    const read = rows(
      "documents",
      { ...LEGACY_ROW, legacy: boolean },
      await sql.unsafe(
        `SELECT d.id, d.status, d.error_message, d.is_valid_docx, ${LEGACY} AS legacy
         FROM documents d WHERE d.id > $1 ORDER BY d.id LIMIT $2`,
        [cursor, batchSize],
      ),
    );
    const lastRow = read.at(-1);
    if (!lastRow) break;
    const legacy = read.filter((row) => row.legacy);
    const states = await namedStates(sql, legacy);
    const mappings = legacy.map((row) => {
      const mapping = mapLegacyRow(row, (id) => states.get(id) ?? "missing");
      tally(result, row, mapping);
      return mapping;
    });
    await writeBatch(sql, apply, removalsBefore !== "0", mappings, result);
    result.scanned += read.length;
    result.rows += legacy.length;
    result.lastId = lastRow.id;
    cursor = lastRow.id;
    if (batch % PROGRESS_EVERY === 0) log(`  ${result.scanned} documents read, up to id ${cursor}`);
  }
  const tables = apply ? REAL : SHADOW;
  await sql.begin(async (tx) => {
    if (!apply) await tx`SET TRANSACTION READ ONLY`;
    const written: unknown = await tx.unsafe(writeRemovals(tables));
    if (
      typeof written !== "object" ||
      written === null ||
      !("count" in written) ||
      typeof written.count !== "number"
    ) {
      throw new Error("Writing removals did not report a row count");
    }
    result.removals = written.count;
    if (!apply) {
      await tx.unsafe(madePrivate(tables, coveredByNewRemovals(tables, removalsBefore)));
    }
  });
  if (!apply) await sql.unsafe(`ANALYZE ${SHADOW.captures}, ${SHADOW.removals}`);
  return sql.begin(async (tx) => {
    await tx`SET TRANSACTION READ ONLY`;
    result.comparisons = await compareSets(tx, tables, removalsBefore);
    result.unlinkedDocuments = await sampled(tx, unlinkedDocuments(tables), "unlinked documents");
    result.sharedKeys = await sampled(tx, sharedKeys(tables), "crawl and URL pairs with files");
    if (apply) {
      result.publicAfter = await publicCounts(tx);
    } else {
      const [predicted] = rows(
        "documents made private",
        MADE_PRIVATE,
        await tx.unsafe(MADE_PRIVATE_SUMMARY),
      );
      if (!predicted) throw new Error("Predicting the documents made private returned no row");
      result.madePrivate = { ...predicted, sample: lines(predicted.sample) };
      result.publicAfter = {
        uploaded: result.publicBefore.uploaded - predicted.uploaded,
        other: result.publicBefore.other - predicted.other,
      };
    }
    result.runnerAfter = await fingerprint(tx, removalsBefore);
    return result;
  });
}

const pad = (value: string | number, width: number) => String(value).padEnd(width);
const sorted = (counts: Map<string, number>) =>
  [...counts].sort(([a, x], [b, y]) => y - x || a.localeCompare(b));

function changedParts(result: BackfillResult): string[] {
  const before = new Map(result.runnerBefore.map((f) => [f.part, f]));
  return result.runnerAfter.flatMap((after) => {
    const was = before.get(after.part);
    return was?.rows === after.rows && was.hash === after.hash ? [] : [after.part];
  });
}

export function mismatches(result: BackfillResult): string[] {
  const { publicBefore, publicAfter } = result;
  return [
    ...result.comparisons.flatMap((c) =>
      c.onlyOld + c.onlyNew > 0
        ? [`${c.name}: ${c.onlyOld} only before, ${c.onlyNew} only after`]
        : [],
    ),
    ...(result.unlinkedDocuments.count > 0
      ? [`${result.unlinkedDocuments.count} documents with a file have no capture`]
      : []),
    ...(publicBefore.uploaded === publicAfter.uploaded
      ? []
      : [
          `public uploaded documents: ${publicBefore.uploaded} before, ${publicAfter.uploaded} after`,
        ]),
    ...changedParts(result).map((part) => `${part} changed`),
  ];
}

export function reportLines(result: BackfillResult, apply: boolean): string[] {
  const out: string[] = [];
  const section = (title: string) => out.push("", title);
  const samples = (items: string[]) => out.push(...items.map((s) => `      ${s}`));

  section("Documents by source: all, then public and uploaded");
  for (const { origin, documents, public: published } of result.sources) {
    out.push(`  ${pad(documents, 9)} ${pad(published, 9)} ${origin}`);
  }

  section(
    `Legacy scraper documents read: ${result.rows} of ${result.scanned}` +
      `${result.lastId ? `, up to id ${result.lastId}` : ""}`,
  );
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
  out.push(`  ${result.yielded} left to corpus run's capture of the same item and document`);
  out.push(`  ${result.replaced} captures replaced by a later row of higher rank`);
  out.push(`  ${result.inserted} captures ${apply ? "written" : "planned"}`);
  out.push(`  ${result.removals} removals ${apply ? "written" : "planned"}`);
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

  const { publicBefore, publicAfter } = result;
  out.push(
    `  ${pad("public uploaded documents", 46)} ${pad(publicBefore.uploaded, 9)} ` +
      `${pad(publicAfter.uploaded, 9)} ` +
      (publicBefore.uploaded === publicAfter.uploaded ? "equal" : "DIFFERENT"),
  );
  out.push(
    `  ${pad("public documents of other statuses", 46)} ${pad(publicBefore.other, 9)} ` +
      `${pad(publicAfter.other, 9)} ` +
      (publicBefore.other === publicAfter.other ? "equal" : "made private by removals"),
  );
  samples(result.madePrivate.sample);
  const changed = new Set(changedParts(result));
  const was = new Map(result.runnerBefore.map((f) => [f.part, f.rows]));
  for (const { part, rows: n } of result.runnerAfter) {
    out.push(
      `  ${pad(part, 46)} ${pad(was.get(part) ?? 0, 9)} ${pad(n, 9)} ` +
        (changed.has(part) ? "CHANGED" : "equal"),
    );
  }
  return out;
}

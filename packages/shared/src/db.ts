import { SQL, type TransactionSQL } from "bun";
import { QUARANTINE_MESSAGES as QUARANTINED } from "./failure-reasons";
import { STORED, UPLOADED } from "./document-sets";
import { isLostConnection } from "./db-errors";
import { UNKNOWN_LANGUAGE } from "./language";
import { integer, nullable, oneOf, type RowOf, rows, text } from "./rows";
import type { CommittedPublication } from "./publication";
import type { ExtractionHashes } from "./storage/keys";

const DOCUMENT_STATUSES = [
  "uploaded",
  "failed",
  "duplicate",
  "removed",
  "quarantined",
  "retired",
] as const;
type DocumentStatus = (typeof DOCUMENT_STATUSES)[number];
type WrittenStatus = Exclude<DocumentStatus, "quarantined" | "retired">;

const QUARANTINE_MESSAGES = Object.values(QUARANTINED);

const QUARANTINE_LIST = QUARANTINE_MESSAGES.map((m) => `'${m.replaceAll("'", "''")}'`).join(", ");

export const INTERRUPTED_PREFIX = "failed-infra-";

const CROSS_CRAWL = "cross-crawl duplicate";
const LOCK_ORDER_THAT_AVOIDS_DEADLOCKS = "ORDER BY hashtext(source_url), hashtext(crawl_id)";
export const SETTLED_CAPTURE = `(
  status IN ('uploaded', 'removed', 'retired')
  OR (status = 'duplicate' AND error_message IS DISTINCT FROM '${CROSS_CRAWL}')
  OR (status = 'failed' AND error_message IN (${QUARANTINE_LIST}))
)`;

export const NEVER_STORED = `(
  (documents.status = 'failed' AND documents.quarantine_reason IS NULL
   AND (documents.error_message IS NULL OR documents.error_message NOT IN (${QUARANTINE_LIST})))
  OR (documents.status = 'duplicate' AND documents.error_message IS NOT DISTINCT FROM '${CROSS_CRAWL}')
)`;

const SYNTHETIC_ID = "'^(dup|failed|removed)-'";
const DUPLICATE_OF = "duplicate content of ";

const LEGACY_LINK_OUTCOMES = "('duplicate', 'removed')";

const legacyLink = (d: string, c: string) => `(
  ${c}.source = 'commoncrawl' AND ${c}.item_key = md5(${d}.source_url)
  AND ${c}.collection = ${d}.crawl_id AND ${c}.outcome IN ${LEGACY_LINK_OUTCOMES}
  AND ${c}.document_id IS NOT NULL
)`;

const linkedOnlyByMessageUntilContract = (d: string) => `(
  ${d}.error_message LIKE '${DUPLICATE_OF}%'
  AND ${d}.canonical_id IS NULL
  AND NOT EXISTS (SELECT FROM captures lc WHERE ${legacyLink(d, "lc")})
)`;

const messageTarget = (d: string) =>
  `substring(${d}.error_message FROM ${DUPLICATE_OF.length + 1})`;

const NAMED_CAPTURE = `(
  (c.url_hash = ANY(ARRAY(SELECT decode(md5(u), 'hex') FROM unnest($2::text[]) u))
   AND c.source_url = ANY($2::text[]))
  OR (c.source, c.item_key) IN (SELECT s, k FROM unnest($3::text[], $4::text[]) AS i(s, k))
  OR c.document_id = ANY($1::text[])
  OR c.sha256 = ANY($1::text[])
)`;

const TAKEDOWN_FILES = `
WITH RECURSIVE
named AS (
  SELECT id, crawl_id, source_url, error_message, canonical_id FROM documents
  WHERE id = ANY($1::text[]) OR source_url = ANY($2::text[]) OR served_sha256 = ANY($1::text[])
),
seeds(id) AS (
  SELECT id FROM named
  UNION ALL
  SELECT ${messageTarget("d")} FROM named d WHERE ${linkedOnlyByMessageUntilContract("d")}
  UNION ALL
  SELECT lc.document_id FROM named d JOIN captures lc ON ${legacyLink("d", "lc")}
  WHERE d.id ~ ${SYNTHETIC_ID}
  UNION ALL
  SELECT unnest(ARRAY[c.document_id, c.sha256]) FROM captures c WHERE ${NAMED_CAPTURE}
  UNION ALL
  SELECT value FROM removals WHERE match = 'content' AND value = ANY($1::text[])
),
files(id) AS (
  SELECT id FROM seeds WHERE id IS NOT NULL AND id !~ ${SYNTHETIC_ID}
  UNION
  SELECT linked.id FROM files f CROSS JOIN LATERAL (
    SELECT d.served_sha256 FROM documents d WHERE d.id = f.id
    UNION ALL
    SELECT d.canonical_id FROM documents d WHERE d.id = f.id
    UNION ALL
    SELECT ${messageTarget("d")} FROM documents d
    WHERE d.id = f.id AND ${linkedOnlyByMessageUntilContract("d")}
    UNION ALL
    SELECT d.id FROM documents d WHERE d.served_sha256 = f.id
    UNION ALL
    SELECT d.id FROM documents d WHERE d.canonical_id = f.id
    UNION ALL
    SELECT c.document_id FROM captures c WHERE c.sha256 = f.id
    UNION ALL
    SELECT c.sha256 FROM captures c WHERE c.document_id = f.id
  ) linked(id)
  WHERE linked.id IS NOT NULL AND linked.id !~ ${SYNTHETIC_ID}
)
SELECT id FROM files ORDER BY id
`;

const TAKEDOWN_ROWS = `
SELECT id, source_url, status FROM documents
WHERE id = ANY($1::text[]) OR source_url = ANY($2::text[]) OR id = ANY($3::text[])
UNION
SELECT d.id, d.source_url, d.status FROM captures c
JOIN documents d ON d.crawl_id = c.collection AND d.source_url = c.source_url
WHERE ${legacyLink("d", "c")} AND d.id ~ ${SYNTHETIC_ID} AND c.document_id = ANY($3::text[])
UNION
SELECT d.id, d.source_url, d.status FROM documents d
WHERE d.error_message = ANY($4::text[]) AND ${linkedOnlyByMessageUntilContract("d")}
ORDER BY id
`;

const STORED_COPIES_LINKED_BY_MESSAGE = `
SELECT d.id FROM documents d
WHERE d.error_message = ANY($1::text[]) AND d.id !~ ${SYNTHETIC_ID}
  AND ${linkedOnlyByMessageUntilContract("d")}
`;

const LEGACY_COMMON_CRAWL_ITEMS = `
SELECT id, md5(source_url) AS item_key FROM documents
WHERE md5(source_url) = ANY($1::text[]) AND position('/' IN crawl_id) = 0
`;

const TAKEDOWN_CAPTURES = `
SELECT c.id::text AS id, c.source, c.collection, c.item_key, c.outcome, c.source_url,
       c.document_id, c.sha256
FROM captures c
WHERE ${NAMED_CAPTURE} OR c.document_id = ANY($5::text[]) OR c.sha256 = ANY($5::text[])
ORDER BY c.source, c.collection, c.item_key, c.id
`;

const RECORDED_REMOVALS = `
SELECT match, source, value FROM removals
WHERE (match = 'url' AND source IS NULL AND value = ANY($1::text[]))
   OR (match = 'item' AND (source, value) IN (
         SELECT s, k FROM unnest($2::text[], $3::text[]) AS i(s, k)))
`;

const NAMED_REMOVALS = `
  SELECT 'url' AS match, NULL::text AS source, v AS value FROM unnest($1::text[]) v
  UNION ALL
  SELECT 'item', s, k FROM unnest($2::text[], $3::text[]) AS i(s, k)
  UNION ALL
  SELECT 'content', NULL, v FROM unnest($4::text[]) v
  UNION ALL
  SELECT 'url', NULL, source_url FROM documents WHERE id = ANY($5::text[])
  UNION ALL
  SELECT 'content', NULL, id FROM documents WHERE id = ANY($5::text[]) AND id ~ '^[0-9a-f]{64}$'
  UNION ALL
  SELECT 'content', NULL, served_sha256 FROM documents
  WHERE id = ANY($5::text[]) AND served_sha256 IS NOT NULL
`;

const RECORD_REMOVALS = `
INSERT INTO removals (match, source, value, reason)
SELECT DISTINCT match, source, value, $6::text FROM (${NAMED_REMOVALS}) named
ON CONFLICT (match, source, value) DO NOTHING
`;

const COVERED_BY_REMOVALS = `
WITH named AS (${NAMED_REMOVALS})
SELECT d.id FROM named r JOIN documents d ON d.id = r.value WHERE r.match = 'content'
UNION
SELECT d.id FROM named r JOIN documents d ON d.served_sha256 = r.value WHERE r.match = 'content'
UNION
SELECT c.document_id FROM named r
JOIN captures c ON c.url_hash = decode(md5(r.value), 'hex') AND c.source_url = r.value
WHERE r.match = 'url' AND c.document_id IS NOT NULL
UNION
SELECT c.document_id FROM named r
JOIN captures c ON c.source = r.source AND c.item_key = r.value
WHERE r.match = 'item' AND c.document_id IS NOT NULL
`;

const FILE_STATE = `
CASE
  WHEN EXISTS (
    SELECT FROM documents d WHERE d.id = k AND d.status = 'uploaded' AND d.visibility = 'public'
  ) THEN 'public'
  WHEN EXISTS (
    SELECT FROM documents d
    WHERE d.served_sha256 = k AND d.status = 'uploaded' AND d.visibility = 'public'
  ) THEN 'served'
  WHEN EXISTS (SELECT FROM documents d WHERE d.id = k AND d.status <> 'removed')
    AND NOT EXISTS (
      SELECT FROM removals r WHERE r.match = 'content' AND r.source IS NULL AND r.value = k
    )
    AND NOT EXISTS (SELECT FROM documents d WHERE d.served_sha256 = k AND d.status = 'removed')
    THEN 'private'
  ELSE 'gone'
END`;

const NO_REMOVALS: TakedownRemovals = { urls: [], items: [], content: [] };

class RolledBack extends Error {
  constructor(readonly unpublished: UnpublishedDocument[]) {
    super("rolled back a preview");
  }
}

interface DocumentRecord {
  id: string;
  source_url: string;
  crawl_id: string;
  original_filename: string | null;
  file_size_bytes: number | null;
  status: WrittenStatus;
  error_message: string | null;
  is_valid_docx: boolean | null;
  discovered_at: string;
  downloaded_at: string | null;
  uploaded_at: string | null;

  extracted_at: string | null;
  word_count: number | null;
  char_count: number | null;
  table_count: number | null;
  image_count: number | null;
  language: string | null;
  language_confidence: number | null;
  extraction_error: string | null;
  extractor: string | null;

  document_type: string | null;
  document_topic: string | null;
  classification_confidence: number | null;
  classification_model: string | null;
  classified_at: string | null;

  removed_at: string | null;
  removal_reason: string | null;

  repair: string | null;
  repair_bytes: number | null;
  fetched_sha256: string | null;
}

const TAKEDOWN_ROW = { id: text, source_url: text, status: nullable(oneOf(DOCUMENT_STATUSES)) };

const TAKEDOWN_CAPTURE = {
  id: text,
  source: text,
  collection: text,
  item_key: text,
  outcome: text,
  source_url: nullable(text),
  document_id: nullable(text),
  sha256: nullable(text),
};

export interface ExtractionFacets {
  has_tracked_changes: boolean | null;
  has_merged_cells: boolean | null;
  has_nested_tables: boolean | null;
  has_content_controls: boolean | null;
  has_fields: boolean | null;
  has_text_boxes: boolean | null;
  has_footnotes: boolean | null;
  has_comments: boolean | null;
  has_rtl: boolean | null;
  has_equations: boolean | null;
  is_protected: boolean | null;
}

export interface SuccessfulExtraction {
  document_id: string;
  extractor: string;
  extracted_at: string;
  word_count: number;
  char_count: number;
  table_count: number;
  image_count: number;
  page_count: number | null;
  section_count: number | null;
  language: string | null;
  language_confidence: number | null;
  facets: ExtractionFacets;
  doc_props: Record<string, string> | null;
  text_sha256: string;
  json_sha256: string;
}

export interface FailedExtraction {
  document_id: string;
  extractor: string;
  extracted_at: string;
  error: string;
}

export type ExtractionTarget =
  | { extractor: string; errorPatterns?: readonly string[] }
  | { unrecorded: true }
  | { ids: readonly string[] };

const UNRECORDED_PRIVATE = `${STORED} AND visibility = 'private'
  AND extracted_at IS NOT NULL AND extracted_text_sha256 IS NULL`;

export type OwedFiles = "documents" | "extracted";

const OWING: Record<OwedFiles, string> = {
  documents: UPLOADED,
  extracted: `${STORED} AND extracted_at IS NOT NULL`,
};

export interface SourceItem {
  source: string;
  itemKey: string;
}

export interface TakedownTarget {
  ids: readonly string[];
  urls: readonly string[];
  items?: readonly SourceItem[];
}

export interface UnpublishedDocument {
  id: string;
  stored: boolean;
}

export const FILE_STATES = ["public", "served", "private", "gone"] as const;
export type FileState = (typeof FILE_STATES)[number];

export interface TakedownRemovals {
  urls: string[];
  items: SourceItem[];
  content: string[];
}

export interface TakedownPlan {
  rows: RowOf<typeof TAKEDOWN_ROW>[];
  captures: RowOf<typeof TAKEDOWN_CAPTURE>[];
  fileIds: string[];
  removals: TakedownRemovals;
  unmatched: string[];
}

const DOWNLOAD_ACCOUNT = {
  created_on: text,
  email: text,
  name: nullable(text),
  company: nullable(text),
  building: text,
  building_note: nullable(text),
  contact_opt_in_on: nullable(text),
  active_keys: integer,
  downloads_recent: integer,
  downloads_total: integer,
  last_used_on: nullable(text),
};

export type DownloadAccount = RowOf<typeof DOWNLOAD_ACCOUNT>;

interface OutcomeKey {
  id: string;
  source_url: string;
  crawl_id: string;
  status: WrittenStatus;
}

export const DEFAULT_MIN_WORDS = 10;

export const CHARS_PER_WORD = 5;

const UNCLASSIFIED_TEXT_WHERE =
  "status = 'uploaded' AND extracted_at IS NOT NULL AND extraction_error IS NULL AND classification_model IS NULL";

function longEnoughSql(minWords: number): string {
  if (!Number.isInteger(minWords) || minWords < 1) {
    throw new RangeError(`minWords must be a positive integer, got ${minWords}`);
  }
  return `(word_count >= ${minWords} OR COALESCE(char_count, 0) >= ${minWords * CHARS_PER_WORD})`;
}

export function classificationPendingWhere(minWords: number): string {
  return `${UNCLASSIFIED_TEXT_WHERE} AND word_count > 0 AND ${longEnoughSql(minWords)}`;
}

const classificationTooShortWhere = (minWords: number) =>
  `${UNCLASSIFIED_TEXT_WHERE} AND word_count > 0 AND NOT ${longEnoughSql(minWords)}`;

const CLASSIFICATION_NO_TEXT_WHERE = `${UNCLASSIFIED_TEXT_WHERE} AND COALESCE(word_count, 0) = 0`;

export interface DbClient {
  recordOutcome(doc: Partial<DocumentRecord> & OutcomeKey): Promise<void>;
  getDocument(sha256: string): Promise<Pick<DocumentRecord, "id" | "source_url"> | null>;
  findRemoved(
    sha256: string,
    url: string,
  ): Promise<(Pick<DocumentRecord, "id" | "removal_reason"> & { match: "content" | "url" }) | null>;
  getProcessedUrlHashes(opts?: { excludeFailed?: boolean }): Promise<Set<string>>;
  getPermanentlyFailedUrlHashes(): Promise<Set<string>>;
  upsertDuplicateBatch(
    records: { id: string; sourceUrl: string; crawlId: string; filename: string }[],
  ): Promise<void>;
  getUrlsForCrawl(crawlId: string): Promise<Set<string>>;
  getFetchFailures(crawlId: string): Promise<Map<string, string[]>>;
  getStats(): Promise<{ status: string | null; count: number }[]>;

  getTakedownPlan(target: TakedownTarget): Promise<TakedownPlan>;
  markRemoved(
    ids: readonly string[],
    reason: string,
    removals?: TakedownRemovals,
  ): Promise<{ rows: number; removals: number; unpublished: UnpublishedDocument[] }>;
  previewRemoval(
    ids: readonly string[],
    reason: string,
    removals?: TakedownRemovals,
  ): Promise<UnpublishedDocument[]>;
  getRemovedFileIds(): Promise<string[]>;
  isPublic(id: string): Promise<boolean>;
  committedPublication(id: string): Promise<CommittedPublication>;
  publicationStates(fileIds: readonly string[]): Promise<Map<string, FileState>>;
  committedExtractions(ids: readonly string[]): Promise<Map<string, ExtractionHashes>>;
  documentsOwingFiles(files: OwedFiles, after: string, limit: number): Promise<string[]>;

  recordExtraction(extraction: SuccessfulExtraction): Promise<boolean>;
  checkExtraction(
    extraction: Pick<SuccessfulExtraction, "document_id" | "extractor" | "extracted_at">,
  ): Promise<"recorded" | "uploaded" | "gone">;
  recordExtractionError(failure: FailedExtraction): Promise<void>;
  countExtractionTargets(target: ExtractionTarget): Promise<number>;
  getExtractionTargets(
    target: ExtractionTarget,
    after: string,
    limit: number,
  ): Promise<{ id: string }[]>;
  getUnextractedDocuments(limit?: number): Promise<{ id: string }[]>;
  getDocumentsWithExtractionErrors(
    errorPatterns: readonly string[],
    limit?: number,
  ): Promise<{ id: string }[]>;

  getClassificationStats(minWords?: number): Promise<{
    classified: number;
    pending: number;
    noText: number;
    tooShort: number;
    byType: Record<string, number>;
  }>;
  getExtractionStats(): Promise<{ extracted: number; pending: number; errors: number }>;

  getDownloadAccounts(days: number): Promise<DownloadAccount[]>;

  close(): Promise<void>;
}

function hasCount(result: unknown): result is { count: number } {
  return (
    typeof result === "object" &&
    result !== null &&
    "count" in result &&
    typeof result.count === "number"
  );
}

const STORED_FILE_ID = /^[0-9a-f]{64}$/;

async function upsert(sql: SQL, doc: Partial<DocumentRecord> & OutcomeKey) {
  const entries: [string, unknown][] = Object.entries(doc).filter(
    ([, value]) => value !== undefined,
  );
  const columns = entries.map(([column]) => column);
  const values = entries.map(([, value]) => value);
  const updateClauses = columns
    .filter((k) => k !== "id")
    .map((key) => `${key} = EXCLUDED.${key}`)
    .join(", ");
  if (STORED_FILE_ID.test(doc.id)) {
    columns.push("served_sha256");
    values.push(doc.id);
  }
  const placeholders = columns.map((_, i) => `$${i + 1}`).join(", ");

  await sql.unsafe(
    `INSERT INTO documents (${columns.join(", ")}) VALUES (${placeholders})
     ON CONFLICT (id) DO UPDATE SET ${updateClauses}
     WHERE documents.status IS DISTINCT FROM 'removed'
       AND NOT (documents.status = 'failed'
                AND documents.error_message IS NOT NULL
                AND documents.error_message IN (${QUARANTINE_LIST}))`,
    values,
  );
}

async function lockUploadedDocument(tx: SQL, id: string): Promise<boolean> {
  const [locked] = rows(
    "lockUploadedDocument",
    { status: nullable(oneOf(DOCUMENT_STATUSES)) },
    await tx`SELECT status FROM documents WHERE id = ${id} FOR NO KEY UPDATE`,
  );
  if (!locked) throw new Error(`no document ${id}`);
  return locked.status === "uploaded";
}

export const DEFAULT_POOL_MAX = 10;

const DRAIN_SECONDS = 30;
const PUBLICATION_READ_MS = 20_000;

class PublicationReadTimeout extends Error {
  override name = "PublicationReadTimeout";
  readonly code = "ERR_POSTGRES_CONNECTION_TIMEOUT";
}

export async function createDb(
  databaseUrl: string,
  {
    max = DEFAULT_POOL_MAX,
    publicationReadMs = PUBLICATION_READ_MS,
  }: { max?: number; publicationReadMs?: number } = {},
): Promise<DbClient> {
  let sql = new SQL({ url: databaseUrl, max });
  let closed = false;
  const draining = new Set<Promise<void>>();

  const publicationRead = async <T>(read: (tx: TransactionSQL) => Promise<T>): Promise<T> => {
    const reservation = sql.reserve();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new PublicationReadTimeout("Timed out reading publication state")),
        publicationReadMs,
      );
    });
    let connection: Awaited<typeof reservation> | undefined;
    try {
      connection = await Promise.race([reservation, deadline]);
      return await Promise.race([
        connection.begin(async (tx) => {
          await tx`SET LOCAL lock_timeout = '10s'`;
          return read(tx);
        }),
        deadline,
      ]);
    } catch (err) {
      if (err instanceof PublicationReadTimeout) {
        if (connection) {
          await connection.close({ timeout: 0 }).catch(() => {});
          connection = undefined;
        } else {
          void reservation.then((late) => late.release()).catch(() => {});
        }
      }
      throw err;
    } finally {
      clearTimeout(timer);
      connection?.release();
    }
  };

  const onPool = async <T>(run: () => Promise<T>): Promise<T> => {
    const used = sql;
    try {
      return await run();
    } catch (err) {
      if (!closed && used === sql && isLostConnection(err)) {
        sql = new SQL({ url: databaseUrl, max });
        const drained = used
          .close({ timeout: DRAIN_SECONDS })
          .catch(() => {})
          .finally(() => draining.delete(drained));
        draining.add(drained);
      }
      throw err;
    }
  };

  const removeIn = async (
    tx: TransactionSQL,
    ids: readonly string[],
    reason: string,
    removals: TakedownRemovals,
  ) => {
    const idList = sql.array([...ids], "TEXT");
    const named = [
      removals.urls,
      removals.items.map((i) => i.source),
      removals.items.map((i) => i.itemKey),
      removals.content,
      [...ids],
    ];
    const covered = rows(
      "markRemoved covered documents",
      { id: text },
      await tx.unsafe(COVERED_BY_REMOVALS, named),
    ).map((row) => row.id);
    const recorded: unknown = await tx.unsafe(RECORD_REMOVALS, [...named, reason]);
    if (!hasCount(recorded)) throw new Error("INSERT INTO removals did not report a row count");
    const changed: unknown = await tx`
      UPDATE documents
      SET status = 'removed', removed_at = NOW(), removal_reason = ${reason}
      WHERE id = ANY(${idList}) AND status IS DISTINCT FROM 'removed'
    `;
    if (!hasCount(changed)) throw new Error("UPDATE documents did not report a row count");
    await tx`DELETE FROM extractions WHERE document_id = ANY(${idList})`;
    await tx`DELETE FROM labels WHERE document_id = ANY(${idList})`;
    const unpublished = rows(
      "markRemoved unpublished documents",
      { id: text, state: oneOf(FILE_STATES) },
      await tx`
        WITH files(k) AS (
          SELECT id FROM documents
          WHERE id = ANY(${sql.array(covered, "TEXT")}) AND status IS DISTINCT FROM 'removed'
          UNION
          SELECT served_sha256 FROM documents
          WHERE id = ANY(${sql.array(covered, "TEXT")}) AND status IS DISTINCT FROM 'removed'
            AND served_sha256 IS NOT NULL
        ),
        states AS (SELECT k, ${sql.unsafe(FILE_STATE)} AS state FROM files)
        SELECT k AS id, state FROM states WHERE state IN ('private', 'gone') ORDER BY k
      `,
    ).map((row) => ({ id: row.id, stored: row.state === "private" }));
    return { rows: changed.count, removals: recorded.count, unpublished };
  };

  const client: DbClient = {
    async recordOutcome(doc) {
      await sql.begin(async (tx) => {
        await tx`SELECT pg_advisory_xact_lock(hashtext(${doc.source_url}), hashtext(${doc.crawl_id}))`;
        const quarantined = sql.array([...QUARANTINE_MESSAGES], "TEXT");
        const interrupted = `${INTERRUPTED_PREFIX}%`;
        await tx`
          DELETE FROM documents
          WHERE source_url = ${doc.source_url} AND crawl_id = ${doc.crawl_id}
            AND id <> ${doc.id}
            AND (${doc.status} <> 'failed' OR id NOT LIKE ${interrupted})
            AND ((status = 'failed' AND (error_message IS NULL OR error_message <> ALL(${quarantined})))
                 OR (status = 'duplicate' AND error_message = ${CROSS_CRAWL}))
        `;
        if (doc.status === "failed") {
          const besideInterruption = doc.is_valid_docx === null;
          const priorityRows = rows(
            "recordOutcome priority capture",
            {},
            await tx`
              SELECT 1 FROM documents
              WHERE source_url = ${doc.source_url} AND crawl_id = ${doc.crawl_id}
                AND (status <> 'failed' OR error_message = ANY(${quarantined})
                     OR (id LIKE ${interrupted} AND id <> ${doc.id} AND NOT ${besideInterruption}))
              LIMIT 1
            `,
          );
          if (priorityRows.length > 0) {
            await tx`DELETE FROM documents WHERE id = ${doc.id} AND status = 'failed'`;
            return;
          }
        }
        await upsert(tx, doc);
      });
    },

    async getDocument(sha256: string) {
      const [row] = rows(
        "getDocument",
        { id: text, source_url: text },
        await sql`
        SELECT id, source_url FROM (
          SELECT id, source_url, 0 AS rank FROM documents
          WHERE served_sha256 = ${sha256} AND id <> ${sha256} AND ${sql.unsafe(STORED)}
          UNION ALL
          SELECT id, source_url, 1 AS rank FROM documents
          WHERE id = ${sha256} AND NOT ${sql.unsafe(NEVER_STORED)}
        ) matches
        ORDER BY rank, id
        LIMIT 1
      `,
      );
      return row ?? null;
    },

    async findRemoved(sha256: string, url: string) {
      const [row] = rows(
        "findRemoved",
        { id: text, removal_reason: text, match: oneOf(["content", "url"]) },
        await sql`
        SELECT id, removal_reason, match FROM (
          SELECT id, removal_reason, 'content' AS match, 0 AS rank FROM documents
          WHERE served_sha256 = ${sha256} AND id <> ${sha256} AND status = 'removed'
          UNION ALL
          SELECT id, removal_reason, 'content', 1 FROM documents
          WHERE id = ${sha256} AND status = 'removed'
          UNION ALL
          SELECT id, removal_reason, 'url', 2 FROM documents
          WHERE source_url = ${url} AND status = 'removed'
          UNION ALL
          SELECT value, reason, 'content', 3 FROM removals
          WHERE match = 'content' AND source IS NULL AND value = ${sha256}
          UNION ALL
          SELECT value, reason, 'url', 4 FROM removals
          WHERE match = 'url' AND source IS NULL AND value = ${url}
          UNION ALL
          SELECT ${url}::text, reason, 'url', 5 FROM removals
          WHERE match = 'item' AND source = 'commoncrawl' AND value = md5(${url})
        ) matches
        ORDER BY rank, id
        LIMIT 1
      `,
      );
      return row ?? null;
    },

    async getProcessedUrlHashes(opts?: { excludeFailed?: boolean }) {
      const processed = opts?.excludeFailed
        ? SETTLED_CAPTURE
        : `${SETTLED_CAPTURE} OR (status = 'failed' AND source_url NOT IN (
            SELECT source_url FROM documents WHERE status = 'failed' AND id LIKE '${INTERRUPTED_PREFIX}%'
          ))`;
      const hashes = rows(
        "getProcessedUrlHashes",
        { h: text },
        await sql.unsafe(`SELECT md5(source_url) AS h FROM documents WHERE ${processed}`),
      );
      return new Set(hashes.map((r) => r.h));
    },

    async getPermanentlyFailedUrlHashes() {
      const hashes = rows(
        "getPermanentlyFailedUrlHashes",
        { h: text },
        await sql`
          SELECT md5(source_url) AS h FROM documents
          WHERE status = 'failed'
          GROUP BY source_url
          HAVING bool_and(is_valid_docx IS FALSE)
        `,
      );
      return new Set(hashes.map((r) => r.h));
    },

    async upsertDuplicateBatch(records) {
      if (records.length === 0) return;
      const values = records
        .map((_, i) => {
          const b = i * 4;
          return `($${b + 1}, $${b + 2}, $${b + 3}, $${b + 4})`;
        })
        .join(", ");
      const params = records.flatMap((r) => [r.id, r.sourceUrl, r.crawlId, r.filename]);
      const batch = `(VALUES ${values}) AS v(id, source_url, crawl_id, original_filename)`;
      await sql.begin(async (tx) => {
        await tx.unsafe(
          `SELECT pg_advisory_xact_lock(hashtext(source_url), hashtext(crawl_id))
           FROM ${batch} ${LOCK_ORDER_THAT_AVOIDS_DEADLOCKS}`,
          params,
        );
        await tx.unsafe(
          `INSERT INTO documents (id, source_url, crawl_id, original_filename, status, error_message)
           SELECT v.*, 'duplicate', '${CROSS_CRAWL}'
           FROM ${batch}
           WHERE EXISTS (
             SELECT 1 FROM documents WHERE source_url = v.source_url AND ${SETTLED_CAPTURE}
           ) AND NOT EXISTS (
             SELECT 1 FROM documents WHERE source_url = v.source_url AND crawl_id = v.crawl_id
           )
           ON CONFLICT (id) DO NOTHING`,
          params,
        );
      });
    },

    async getUrlsForCrawl(crawlId: string) {
      const urls = rows(
        "getUrlsForCrawl",
        { source_url: text },
        await sql`SELECT source_url FROM documents WHERE crawl_id = ${crawlId}`,
      );
      return new Set(urls.map((r) => r.source_url));
    },

    async getFetchFailures(crawlId: string) {
      const failures = rows(
        "getFetchFailures",
        { source_url: text, error_message: text },
        await sql`
          SELECT source_url, error_message FROM documents
          WHERE crawl_id = ${crawlId} AND status = 'failed' AND is_valid_docx IS NULL
            AND error_message IS NOT NULL AND id NOT LIKE ${`${INTERRUPTED_PREFIX}%`}
        `,
      );
      const byUrl = new Map<string, string[]>();
      for (const { source_url, error_message } of failures) {
        byUrl.set(source_url, [...(byUrl.get(source_url) ?? []), error_message]);
      }
      return byUrl;
    },

    async getStats() {
      return rows(
        "getStats",
        { status: nullable(text), count: integer },
        await sql`SELECT status, COUNT(*)::int as count FROM documents GROUP BY status`,
      );
    },

    async getTakedownPlan({ ids, urls, items = [] }) {
      const idList = [...ids];
      const urlList = [...urls];
      const sources = items.map((i) => i.source);
      const keys = items.map((i) => i.itemKey);
      const commonCrawlKeys = items.flatMap((i) => (i.source === "commoncrawl" ? [i.itemKey] : []));
      const legacyItems =
        commonCrawlKeys.length === 0
          ? []
          : rows(
              "getTakedownPlan legacy Common Crawl items",
              { id: text, item_key: text },
              await sql.unsafe(LEGACY_COMMON_CRAWL_ITEMS, [commonCrawlKeys]),
            );
      const legacyIds = legacyItems.map((r) => r.id);
      let seedIds = [...idList, ...legacyIds];
      let fileIds: string[] = [];
      for (;;) {
        fileIds = rows(
          "getTakedownPlan files",
          { id: text },
          await sql.unsafe(TAKEDOWN_FILES, [seedIds, urlList, sources, keys]),
        ).map((f) => f.id);
        const found = new Set(fileIds);
        const copies = rows(
          "getTakedownPlan stored copies",
          { id: text },
          await sql.unsafe(STORED_COPIES_LINKED_BY_MESSAGE, [
            fileIds.map((id) => `${DUPLICATE_OF}${id}`),
          ]),
        ).flatMap((c) => (found.has(c.id) ? [] : [c.id]));
        if (copies.length === 0) break;
        seedIds = [...seedIds, ...copies];
      }
      const named = rows(
        "getTakedownPlan rows",
        TAKEDOWN_ROW,
        await sql.unsafe(TAKEDOWN_ROWS, [
          [...idList, ...legacyIds],
          urlList,
          fileIds,
          fileIds.map((id) => `${DUPLICATE_OF}${id}`),
        ]),
      );
      const captures = rows(
        "getTakedownPlan captures",
        TAKEDOWN_CAPTURE,
        await sql.unsafe(TAKEDOWN_CAPTURES, [idList, urlList, sources, keys, fileIds]),
      );
      const recorded = rows(
        "getTakedownPlan recorded removals",
        { match: text, source: nullable(text), value: text },
        await sql.unsafe(RECORDED_REMOVALS, [urlList, sources, keys]),
      );

      const itemKey = (source: string, key: string) => JSON.stringify([source, key]);
      const files = new Set(fileIds);
      const holdsFile = (id: string | null) => id !== null && files.has(id);
      const linked = captures.filter((c) => holdsFile(c.document_id) || holdsFile(c.sha256));
      const removedUrls = new Set([
        ...urlList,
        ...named.map((r) => r.source_url),
        ...linked.flatMap((c) => (c.source_url === null ? [] : [c.source_url])),
      ]);
      const removedItems = new Map<string, SourceItem>();
      for (const item of [
        ...items,
        ...captures.map((c) => ({ source: c.source, itemKey: c.item_key })),
      ]) {
        removedItems.set(itemKey(item.source, item.itemKey), item);
      }

      const foundIds = new Set([...named.map((r) => r.id), ...fileIds]);
      const foundUrls = new Set([
        ...named.map((r) => r.source_url),
        ...captures.flatMap((c) => (c.source_url === null ? [] : [c.source_url])),
        ...recorded.flatMap((r) => (r.match === "url" ? [r.value] : [])),
      ]);
      const foundItems = new Set([
        ...captures.map((c) => itemKey(c.source, c.item_key)),
        ...legacyItems.map((r) => itemKey("commoncrawl", r.item_key)),
        ...recorded.flatMap((r) =>
          r.match === "item" && r.source !== null ? [itemKey(r.source, r.value)] : [],
        ),
      ]);
      return {
        rows: named,
        captures,
        fileIds,
        removals: {
          urls: [...removedUrls].sort(),
          items: [...removedItems.entries()]
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([, item]) => item),
          content: fileIds.filter((id) => STORED_FILE_ID.test(id)),
        },
        unmatched: [
          ...idList.filter((id) => !foundIds.has(id)),
          ...urlList.filter((u) => !foundUrls.has(u)),
          ...items
            .filter((i) => !foundItems.has(itemKey(i.source, i.itemKey)))
            .map((i) => `${i.source}:${i.itemKey}`),
        ],
      };
    },

    async markRemoved(ids, reason, removals = NO_REMOVALS) {
      return sql.begin((tx) => removeIn(tx, ids, reason, removals));
    },

    async previewRemoval(ids, reason, removals = NO_REMOVALS) {
      try {
        await sql.begin(async (tx) => {
          await tx`SET LOCAL lock_timeout = '10s'`;
          throw new RolledBack((await removeIn(tx, ids, reason, removals)).unpublished);
        });
      } catch (err) {
        if (err instanceof RolledBack) return err.unpublished;
        throw err;
      }
      throw new Error("previewRemoval did not roll back");
    },

    async isPublic(id) {
      return publicationRead(async (tx) => {
        const [doc] = rows(
          "isPublic document",
          { status: nullable(oneOf(DOCUMENT_STATUSES)), visibility: text },
          await tx`SELECT status, visibility FROM documents WHERE id = ${id} FOR SHARE`,
        );
        return doc?.status === "uploaded" && doc.visibility === "public";
      });
    },

    async committedPublication(id) {
      return publicationRead(async (tx) => {
        const [doc] = rows(
          "committedPublication document",
          {
            status: nullable(oneOf(DOCUMENT_STATUSES)),
            visibility: text,
            text_sha256: nullable(text),
            json_sha256: nullable(text),
          },
          await tx`
            SELECT status, visibility,
                   extracted_text_sha256 AS text_sha256, extracted_json_sha256 AS json_sha256
            FROM documents WHERE id = ${id} FOR SHARE
          `,
        );
        return {
          isPublic: doc?.status === "uploaded" && doc.visibility === "public",
          extraction:
            doc?.text_sha256 && doc.json_sha256
              ? { text: doc.text_sha256, json: doc.json_sha256 }
              : null,
        };
      });
    },

    async publicationStates(fileIds) {
      const found = rows(
        "publicationStates",
        { id: text, state: oneOf(FILE_STATES) },
        await sql`
          SELECT k AS id, ${sql.unsafe(FILE_STATE)} AS state
          FROM unnest(${sql.array([...fileIds], "TEXT")}::text[]) k
        `,
      );
      return new Map(found.map((row) => [row.id, row.state]));
    },

    async committedExtractions(ids) {
      const found = rows(
        "committedExtractions",
        { id: text, text_sha256: text, json_sha256: text },
        await sql`
          SELECT id, extracted_text_sha256 AS text_sha256, extracted_json_sha256 AS json_sha256
          FROM documents
          WHERE id = ANY(${sql.array([...ids], "TEXT")}) AND extracted_text_sha256 IS NOT NULL
        `,
      );
      return new Map(
        found.map((row) => [row.id, { text: row.text_sha256, json: row.json_sha256 }]),
      );
    },

    async documentsOwingFiles(files, after, limit) {
      const found = rows(
        "documentsOwingFiles",
        { id: text },
        await sql`
          SELECT id FROM documents
          WHERE ${sql.unsafe(OWING[files])} AND id ~ '^[0-9a-f]{64}$' AND id > ${after}
          ORDER BY id
          LIMIT ${limit}
        `,
      );
      return found.map((row) => row.id);
    },

    async getRemovedFileIds() {
      const removed = rows(
        "getRemovedFileIds",
        { id: text },
        await sql`
          SELECT id FROM (
            SELECT id FROM documents WHERE status = 'removed'
            UNION
            SELECT served_sha256 FROM documents WHERE status = 'removed' AND served_sha256 IS NOT NULL
          ) removed
          WHERE NOT EXISTS (
            SELECT 1 FROM documents d
            WHERE d.status = 'uploaded' AND (d.id = removed.id OR d.served_sha256 = removed.id)
          )
          ORDER BY id
        `,
      );
      return removed.map((r) => r.id);
    },

    async recordExtraction(e) {
      const f = e.facets;
      return sql.begin(async (tx) => {
        if (!(await lockUploadedDocument(tx, e.document_id))) return false;
        await tx`
          INSERT INTO extractions (
            document_id, extractor, status, error, extracted_at,
            word_count, char_count, table_count, image_count, page_count, section_count,
            language, language_confidence,
            has_tracked_changes, has_merged_cells, has_nested_tables, has_content_controls,
            has_fields, has_text_boxes, has_footnotes, has_comments, has_rtl, has_equations,
            is_protected, doc_props
          ) VALUES (
            ${e.document_id}, ${e.extractor}, 'ok', NULL, ${e.extracted_at},
            ${e.word_count}, ${e.char_count}, ${e.table_count}, ${e.image_count},
            ${e.page_count}, ${e.section_count}, ${e.language}, ${e.language_confidence},
            ${f.has_tracked_changes}, ${f.has_merged_cells}, ${f.has_nested_tables},
            ${f.has_content_controls}, ${f.has_fields}, ${f.has_text_boxes}, ${f.has_footnotes},
            ${f.has_comments}, ${f.has_rtl}, ${f.has_equations}, ${f.is_protected},
            ${e.doc_props}::jsonb
          )
          ON CONFLICT (document_id) DO UPDATE SET
            extractor = EXCLUDED.extractor, status = EXCLUDED.status, error = NULL,
            extracted_at = EXCLUDED.extracted_at, word_count = EXCLUDED.word_count,
            char_count = EXCLUDED.char_count, table_count = EXCLUDED.table_count,
            image_count = EXCLUDED.image_count, page_count = EXCLUDED.page_count,
            section_count = EXCLUDED.section_count, language = EXCLUDED.language,
            language_confidence = EXCLUDED.language_confidence,
            has_tracked_changes = EXCLUDED.has_tracked_changes,
            has_merged_cells = EXCLUDED.has_merged_cells,
            has_nested_tables = EXCLUDED.has_nested_tables,
            has_content_controls = EXCLUDED.has_content_controls,
            has_fields = EXCLUDED.has_fields, has_text_boxes = EXCLUDED.has_text_boxes,
            has_footnotes = EXCLUDED.has_footnotes, has_comments = EXCLUDED.has_comments,
            has_rtl = EXCLUDED.has_rtl, has_equations = EXCLUDED.has_equations,
            is_protected = EXCLUDED.is_protected, doc_props = EXCLUDED.doc_props
        `;
        await tx`
          UPDATE documents SET
            extracted_at = ${e.extracted_at},
            word_count = ${e.word_count},
            char_count = ${e.char_count},
            table_count = ${e.table_count},
            image_count = ${e.image_count},
            language = ${e.language ?? UNKNOWN_LANGUAGE},
            language_confidence = ${e.language_confidence ?? 0},
            extractor = ${e.extractor},
            extraction_error = NULL,
            extracted_text_sha256 = ${e.text_sha256},
            extracted_json_sha256 = ${e.json_sha256}
          WHERE id = ${e.document_id}
        `;
        return true;
      });
    },

    async checkExtraction(e) {
      return publicationRead(async (tx) => {
        const [doc] = rows(
          "checkExtraction document",
          { status: nullable(oneOf(DOCUMENT_STATUSES)) },
          await tx`SELECT status FROM documents WHERE id = ${e.document_id} FOR SHARE`,
        );
        if (doc?.status !== "uploaded") return "gone";
        const found = rows(
          "checkExtraction extraction",
          {},
          await tx`
            SELECT 1 FROM extractions
            WHERE document_id = ${e.document_id} AND status = 'ok'
              AND extractor = ${e.extractor} AND extracted_at = ${e.extracted_at}
          `,
        );
        return found.length > 0 ? "recorded" : "uploaded";
      });
    },

    async recordExtractionError(e) {
      await sql.begin(async (tx) => {
        if (!(await lockUploadedDocument(tx, e.document_id))) return;
        await tx`
          INSERT INTO extractions (document_id, extractor, status, error, extracted_at)
          VALUES (${e.document_id}, ${e.extractor}, 'error', ${e.error}, ${e.extracted_at})
          ON CONFLICT (document_id) DO UPDATE SET
            extractor = EXCLUDED.extractor, status = EXCLUDED.status, error = EXCLUDED.error,
            extracted_at = EXCLUDED.extracted_at, word_count = NULL, char_count = NULL,
            table_count = NULL, image_count = NULL, page_count = NULL, section_count = NULL,
            language = NULL, language_confidence = NULL, has_tracked_changes = NULL,
            has_merged_cells = NULL, has_nested_tables = NULL, has_content_controls = NULL,
            has_fields = NULL, has_text_boxes = NULL, has_footnotes = NULL, has_comments = NULL,
            has_rtl = NULL, has_equations = NULL, is_protected = NULL, doc_props = NULL
        `;
        await tx`
          UPDATE documents SET extraction_error = ${e.error}
          WHERE id = ${e.document_id} AND extracted_at IS NULL
        `;
      });
    },

    async countExtractionTargets(target) {
      if ("ids" in target || "unrecorded" in target) {
        const [found] = rows(
          "countExtractionTargets",
          { count: integer },
          "ids" in target
            ? await sql`
                SELECT COUNT(*)::int AS count FROM documents
                WHERE ${sql.unsafe(STORED)} AND id = ANY(${sql.array([...target.ids], "TEXT")})
              `
            : await sql`SELECT COUNT(*)::int AS count FROM documents WHERE ${sql.unsafe(UNRECORDED_PRIVATE)}`,
        );
        if (!found) throw new Error("Extraction target count returned no row");
        return found.count;
      }
      const { extractor, errorPatterns } = target;
      const [row] = rows(
        "countExtractionTargets",
        { count: integer },
        errorPatterns
          ? await sql`
              SELECT COUNT(*)::int AS count
              FROM extractions e JOIN documents d ON d.id = e.document_id
              WHERE e.extractor = ${extractor} AND e.status = 'error'
                AND e.error LIKE ANY(${sql.array([...errorPatterns], "TEXT")}) AND d.status = 'uploaded'
            `
          : await sql`
              SELECT COUNT(*)::int AS count
              FROM documents d LEFT JOIN extractions e ON e.document_id = d.id
              WHERE d.status = 'uploaded' AND e.extractor IS DISTINCT FROM ${extractor}
            `,
      );
      if (!row) throw new Error("Extraction target count returned no row");
      return row.count;
    },

    async getExtractionTargets(target, after, limit) {
      if ("ids" in target || "unrecorded" in target) {
        return rows(
          "getExtractionTargets",
          { id: text },
          "ids" in target
            ? await sql`
                SELECT id FROM documents
                WHERE ${sql.unsafe(STORED)} AND id = ANY(${sql.array([...target.ids], "TEXT")})
                  AND id > ${after}
                ORDER BY id
                LIMIT ${limit}
              `
            : await sql`
                SELECT id FROM documents
                WHERE ${sql.unsafe(UNRECORDED_PRIVATE)} AND id > ${after}
                ORDER BY id
                LIMIT ${limit}
              `,
        );
      }
      const { extractor, errorPatterns } = target;
      return rows(
        "getExtractionTargets",
        { id: text },
        errorPatterns
          ? await sql`
              SELECT e.document_id AS id
              FROM extractions e JOIN documents d ON d.id = e.document_id
              WHERE e.extractor = ${extractor} AND e.status = 'error' AND e.document_id > ${after}
                AND e.error LIKE ANY(${sql.array([...errorPatterns], "TEXT")}) AND d.status = 'uploaded'
              ORDER BY e.document_id
              LIMIT ${limit}
            `
          : await sql`
              SELECT d.id
              FROM documents d
              LEFT JOIN extractions e ON e.document_id = d.id AND e.document_id > ${after}
              WHERE d.status = 'uploaded' AND d.id > ${after}
                AND e.extractor IS DISTINCT FROM ${extractor}
              ORDER BY d.id
              LIMIT ${limit}
            `,
      );
    },

    async getUnextractedDocuments(limit?: number) {
      return rows(
        "getUnextractedDocuments",
        { id: text },
        await sql`
          SELECT id FROM documents
          WHERE ${sql.unsafe(STORED)}
            AND extracted_at IS NULL
            AND extraction_error IS NULL
          ORDER BY uploaded_at ASC
          LIMIT ${limit ?? null}
        `,
      );
    },

    async getDocumentsWithExtractionErrors(errorPatterns: readonly string[], limit?: number) {
      if (errorPatterns.length === 0) return [];
      return rows(
        "getDocumentsWithExtractionErrors",
        { id: text },
        await sql`
          SELECT id FROM documents
          WHERE ${sql.unsafe(STORED)}
            AND extracted_at IS NULL
            AND extraction_error LIKE ANY(${sql.array([...errorPatterns], "TEXT")})
          ORDER BY uploaded_at ASC
          LIMIT ${limit ?? null}
        `,
      );
    },

    async getClassificationStats(minWords = DEFAULT_MIN_WORDS) {
      const [counts] = rows(
        "getClassificationStats counts",
        { classified: integer, pending: integer, no_text: integer, too_short: integer },
        await sql.unsafe(`
          SELECT
            COUNT(*) FILTER (WHERE ${STORED} AND classification_model IS NOT NULL)::int as classified,
            COUNT(*) FILTER (WHERE ${classificationPendingWhere(minWords)})::int as pending,
            COUNT(*) FILTER (WHERE ${CLASSIFICATION_NO_TEXT_WHERE})::int as no_text,
            COUNT(*) FILTER (WHERE ${classificationTooShortWhere(minWords)})::int as too_short
          FROM documents
        `),
      );
      if (!counts) throw new Error("Classification stats query returned no row");

      const byTypeRows = rows(
        "getClassificationStats by type",
        { type: text, count: integer },
        await sql`
          SELECT document_type as type, COUNT(*)::int as count
          FROM documents
          WHERE ${sql.unsafe(STORED)} AND document_type IS NOT NULL
          GROUP BY document_type
        `,
      );

      const byType: Record<string, number> = {};
      for (const row of byTypeRows) {
        byType[row.type] = row.count;
      }

      return {
        classified: counts.classified,
        pending: counts.pending,
        noText: counts.no_text,
        tooShort: counts.too_short,
        byType,
      };
    },

    async getExtractionStats() {
      const [stats] = rows(
        "getExtractionStats",
        { extracted: integer, pending: integer, errors: integer },
        await sql`
          SELECT
            COUNT(*) FILTER (WHERE extracted_at IS NOT NULL AND extraction_error IS NULL)::int as extracted,
            COUNT(*) FILTER (WHERE extracted_at IS NULL)::int as pending,
            COUNT(*) FILTER (WHERE extraction_error IS NOT NULL)::int as errors
          FROM documents
          WHERE ${sql.unsafe(STORED)}
        `,
      );
      if (!stats) throw new Error("Extraction stats query returned no row");
      return stats;
    },

    async getDownloadAccounts(days) {
      return rows(
        "getDownloadAccounts",
        DOWNLOAD_ACCOUNT,
        await sql`
        SELECT
          (a.created_at AT TIME ZONE 'UTC')::date::text AS created_on, a.email, a.name, a.company, a.building,
          a.building_note, (a.contact_opt_in_at AT TIME ZONE 'UTC')::date::text AS contact_opt_in_on,
          COALESCE(k.active_keys, 0)::int AS active_keys,
          COALESCE(u.recent, 0)::int AS downloads_recent,
          COALESCE(u.total, 0)::int AS downloads_total,
          k.last_used_on::text AS last_used_on
        FROM download_accounts a
        LEFT JOIN (
          SELECT clerk_user_id, COUNT(*) FILTER (WHERE revoked_at IS NULL) AS active_keys,
                 MAX(last_used_on) AS last_used_on
          FROM download_keys GROUP BY clerk_user_id
        ) k ON k.clerk_user_id = a.clerk_user_id
        LEFT JOIN (
          SELECT k.clerk_user_id,
                 SUM(u.downloads) FILTER (
                   WHERE u.day > (NOW() AT TIME ZONE 'UTC')::date - ${days}::int
                 ) AS recent,
                 SUM(u.downloads) AS total
          FROM download_key_usage u JOIN download_keys k ON k.prefix = u.key_prefix
          GROUP BY k.clerk_user_id
        ) u ON u.clerk_user_id = a.clerk_user_id
        ORDER BY a.created_at DESC
      `,
      );
    },

    async close() {
      closed = true;
      await Promise.all([sql.close(), ...draining]);
    },
  };

  return {
    ...client,
    recordOutcome: (doc) => onPool(() => client.recordOutcome(doc)),
    getDocument: (sha256) => onPool(() => client.getDocument(sha256)),
    findRemoved: (sha256, url) => onPool(() => client.findRemoved(sha256, url)),
    getProcessedUrlHashes: (opts) => onPool(() => client.getProcessedUrlHashes(opts)),
    getPermanentlyFailedUrlHashes: () => onPool(() => client.getPermanentlyFailedUrlHashes()),
    upsertDuplicateBatch: (records) => onPool(() => client.upsertDuplicateBatch(records)),
    getUrlsForCrawl: (crawlId) => onPool(() => client.getUrlsForCrawl(crawlId)),
    getFetchFailures: (crawlId) => onPool(() => client.getFetchFailures(crawlId)),
  };
}

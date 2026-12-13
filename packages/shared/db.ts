import { SQL } from "bun";
import { boolean, integer, nullable, oneOf, type RowOf, rows, text } from "./rows";

const DOCUMENT_STATUSES = ["uploaded", "failed", "duplicate", "removed"] as const;
type DocumentStatus = (typeof DOCUMENT_STATUSES)[number];

export const QUARANTINE_MESSAGES = [
  "stored file is truncated: no end of central directory",
  "stored file is corrupt: zip integrity check failed",
  "stored file is corrupt: unexpected bytes after the zip archive",
] as const;

const QUARANTINE_LIST = QUARANTINE_MESSAGES.map((m) => `'${m.replaceAll("'", "''")}'`).join(", ");

export const INTERRUPTED_PREFIX = "failed-infra-";

const CROSS_CRAWL = "cross-crawl duplicate";
const LOCK_ORDER_THAT_AVOIDS_DEADLOCKS = "ORDER BY hashtext(source_url), hashtext(crawl_id)";
const SETTLED_CAPTURE = `(
  status IN ('uploaded', 'removed')
  OR (status = 'duplicate' AND error_message IS DISTINCT FROM '${CROSS_CRAWL}')
  OR (status = 'failed' AND error_message IN (${QUARANTINE_LIST}))
)`;

interface DocumentRecord {
  id: string;
  source_url: string;
  crawl_id: string;
  original_filename: string | null;
  file_size_bytes: number | null;
  status: DocumentStatus;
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
}

interface ExtractionData {
  id: string;
  word_count: number;
  char_count: number;
  table_count: number;
  image_count: number;
  language: string;
  language_confidence: number;
  extractor: string;
  extracted_at?: string;
}

const TAKEDOWN_ROW = { id: text, source_url: text, status: nullable(oneOf(DOCUMENT_STATUSES)) };

export interface TakedownPlan {
  rows: RowOf<typeof TAKEDOWN_ROW>[];
  fileIds: string[];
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
  status: DocumentStatus;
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
  getStats(): Promise<{ status: string | null; count: number }[]>;

  getTakedownPlan(target: { ids: string[]; urls: string[] }): Promise<TakedownPlan>;
  markRemoved(ids: string[], reason: string): Promise<number>;

  updateExtraction(data: ExtractionData): Promise<void>;
  updateExtractionError(id: string, error: string): Promise<void>;
  getUnextractedDocuments(limit?: number): Promise<{ id: string }[]>;
  getDocumentsWithExtractionErrors(
    errors: readonly string[],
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
  hasExtractorColumn(): Promise<boolean>;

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

export async function createDb(databaseUrl: string): Promise<DbClient> {
  const sql = new SQL({ url: databaseUrl });

  return {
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
          const priorityRows = rows(
            "recordOutcome priority capture",
            {},
            await tx`
              SELECT 1 FROM documents
              WHERE source_url = ${doc.source_url} AND crawl_id = ${doc.crawl_id}
                AND (status <> 'failed' OR error_message = ANY(${quarantined})
                     OR (id LIKE ${interrupted} AND id <> ${doc.id}))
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
          SELECT d.id, d.source_url, 0 AS rank
          FROM document_corrections c JOIN documents d ON d.id = c.raw_id
          WHERE c.corrected_id = ${sha256} AND c.status = 'corrected' AND c.served_at IS NOT NULL
            AND d.status = 'uploaded'
          UNION ALL
          SELECT id, source_url, 1 AS rank FROM documents WHERE id = ${sha256}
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
          SELECT d.id, d.removal_reason, 'content' AS match, 0 AS rank
          FROM document_corrections c JOIN documents d ON d.id = c.raw_id
          WHERE c.corrected_id = ${sha256} AND c.status = 'corrected' AND d.status = 'removed'
          UNION ALL
          SELECT id, removal_reason, 'content', 1 FROM documents
          WHERE id = ${sha256} AND status = 'removed'
          UNION ALL
          SELECT id, removal_reason, 'url', 2 FROM documents
          WHERE source_url = ${url} AND status = 'removed'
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

    async getStats() {
      return rows(
        "getStats",
        { status: nullable(text), count: integer },
        await sql`SELECT status, COUNT(*)::int as count FROM documents GROUP BY status`,
      );
    },

    async getTakedownPlan({ ids, urls }) {
      const idList = sql.array(ids, "TEXT");
      const urlList = sql.array(urls, "TEXT");
      const files = rows(
        "getTakedownPlan files",
        { id: text, corrected_id: nullable(text) },
        await sql`
        WITH named AS (
          SELECT id, status, error_message FROM documents
          WHERE id = ANY(${idList}) OR source_url = ANY(${urlList})
          UNION
          SELECT d.id, d.status, d.error_message
          FROM document_corrections c JOIN documents d ON d.id = c.raw_id
          WHERE c.status = 'corrected' AND c.served_at IS NOT NULL
            AND c.corrected_id = ANY(${idList})
        ),
        seeds AS (
          SELECT CASE
                   WHEN error_message LIKE 'duplicate content of %' THEN substring(error_message FROM 22)
                   ELSE id
                 END AS id
          FROM named
          WHERE error_message LIKE 'duplicate content of %'
             OR (status IN ('uploaded', 'failed', 'removed') AND id !~ '^(dup|failed|removed)-')
        ),
        corrected AS (
          SELECT corrected_id FROM document_corrections
          WHERE status = 'corrected' AND raw_id IN (SELECT id FROM seeds)
        )
        SELECT d.id, c.corrected_id
        FROM documents d
        LEFT JOIN document_corrections c ON c.raw_id = d.id AND c.status = 'corrected'
        WHERE d.status IN ('uploaded', 'failed', 'removed')
          AND (d.id IN (SELECT id FROM seeds)
               OR (c.served_at IS NOT NULL
                   AND (c.corrected_id IN (SELECT id FROM seeds)
                        OR c.corrected_id IN (SELECT corrected_id FROM corrected))))
      `,
      );
      const fileIds = [
        ...new Set(files.flatMap((f) => (f.corrected_id ? [f.id, f.corrected_id] : [f.id]))),
      ].sort();
      const named = rows(
        "getTakedownPlan rows",
        TAKEDOWN_ROW,
        await sql`
        SELECT id, source_url, status FROM documents
        WHERE id = ANY(${idList})
           OR source_url = ANY(${urlList})
           OR id = ANY(${sql.array(fileIds, "TEXT")})
           OR error_message = ANY(${sql.array(
             fileIds.map((id) => `duplicate content of ${id}`),
             "TEXT",
           )})
        ORDER BY id
      `,
      );
      return { rows: named, fileIds };
    },

    async markRemoved(ids: string[], reason: string) {
      const changed: unknown = await sql`
        UPDATE documents
        SET status = 'removed', removed_at = NOW(), removal_reason = ${reason}
        WHERE id = ANY(${sql.array(ids, "TEXT")}) AND status IS DISTINCT FROM 'removed'
      `;
      if (!hasCount(changed)) throw new Error("UPDATE documents did not report a row count");
      return changed.count;
    },

    async updateExtraction(data: ExtractionData) {
      const extractedAt = data.extracted_at || new Date().toISOString();
      await sql`
        UPDATE documents SET
          extracted_at = ${extractedAt},
          word_count = ${data.word_count},
          char_count = ${data.char_count},
          table_count = ${data.table_count},
          image_count = ${data.image_count},
          language = ${data.language},
          language_confidence = ${data.language_confidence},
          extractor = ${data.extractor},
          extraction_error = NULL
        WHERE id = ${data.id}
      `;
    },

    async updateExtractionError(id: string, error: string) {
      await sql`
        UPDATE documents SET
          extraction_error = ${error}
        WHERE id = ${id}
      `;
    },

    async getUnextractedDocuments(limit?: number) {
      return rows(
        "getUnextractedDocuments",
        { id: text },
        await sql`
          SELECT id FROM documents
          WHERE status = 'uploaded'
            AND extracted_at IS NULL
            AND extraction_error IS NULL
          ORDER BY uploaded_at ASC
          LIMIT ${limit ?? null}
        `,
      );
    },

    async getDocumentsWithExtractionErrors(errors: readonly string[], limit?: number) {
      if (errors.length === 0) return [];
      return rows(
        "getDocumentsWithExtractionErrors",
        { id: text },
        await sql`
          SELECT id FROM documents
          WHERE status = 'uploaded'
            AND extracted_at IS NULL
            AND extraction_error IN ${sql([...errors])}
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
            COUNT(*) FILTER (WHERE status = 'uploaded' AND classification_model IS NOT NULL)::int as classified,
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
          WHERE status = 'uploaded' AND document_type IS NOT NULL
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
            COUNT(*) FILTER (WHERE status = 'uploaded' AND extracted_at IS NULL)::int as pending,
            COUNT(*) FILTER (WHERE extraction_error IS NOT NULL)::int as errors
          FROM documents
        `,
      );
      if (!stats) throw new Error("Extraction stats query returned no row");
      return stats;
    },

    async hasExtractorColumn() {
      const [row] = rows(
        "hasExtractorColumn",
        { present: boolean },
        await sql`
          SELECT EXISTS (
            SELECT FROM pg_attribute
            WHERE attrelid = to_regclass('documents') AND attname = 'extractor' AND NOT attisdropped
          ) AS present
        `,
      );
      if (!row) throw new Error("Extractor column query returned no row");
      return row.present;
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
      await sql.close();
    },
  };
}

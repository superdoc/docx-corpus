import { SQL } from "bun";

type DocumentStatus = "uploaded" | "failed" | "duplicate" | "removed";

/** The error_message values db/migrations/014_quarantine_unreadable_files.sql gives the stored files it fails. */
export const QUARANTINE_MESSAGES = [
  "stored file is truncated: no end of central directory",
  "stored file is corrupt: zip integrity check failed",
  "stored file is corrupt: unexpected bytes after the zip archive",
] as const;

const QUARANTINE_LIST = QUARANTINE_MESSAGES.map((m) => `'${m.replaceAll("'", "''")}'`).join(", ");

// Infrastructure failures interrupt a scrape and must resume even without --retry-failed.
export const INTERRUPTED_PREFIX = "failed-infra-";

// A cross-crawl skip only records that the URL was seen. It cannot establish that
// the URL was fetched successfully, even if older runs marked it as a duplicate.
const CROSS_CRAWL = "cross-crawl duplicate";
const SETTLED_CAPTURE = `(
  status IN ('uploaded', 'removed')
  OR (status = 'duplicate' AND error_message IS DISTINCT FROM '${CROSS_CRAWL}')
  OR (status = 'failed' AND error_message IN (${QUARANTINE_LIST}))
)`;

interface DocumentRecord {
  id: string; // SHA-256 hash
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

  // Extraction metadata
  extracted_at: string | null;
  word_count: number | null;
  char_count: number | null;
  table_count: number | null;
  image_count: number | null;
  language: string | null;
  language_confidence: number | null;
  extraction_error: string | null;

  // Classification data
  document_type: string | null;
  document_topic: string | null;
  classification_confidence: number | null;
  classification_model: string | null;
  classified_at: string | null;

  // Takedown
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
  extracted_at?: string;
}

/** What `corpus takedown` would mark removed, and the stored files it would delete. */
export interface TakedownPlan {
  rows: Pick<DocumentRecord, "id" | "source_url" | "status">[];
  /** Content hashes stored under documents/ and extracted/. */
  fileIds: string[];
}

/** A signed-up downloader from docxcorp.us/keys, with their answers and key usage. */
export interface DownloadAccount {
  created_on: string;
  email: string;
  name: string | null;
  company: string | null;
  building: string;
  building_note: string | null;
  contact_opt_in_on: string | null;
  active_keys: number;
  downloads_recent: number;
  downloads_total: number;
  last_used_on: string | null;
}

interface OutcomeKey {
  id: string;
  source_url: string;
  crawl_id: string;
  status: DocumentStatus;
}

/** Documents with fewer words stay unclassified; DEFAULT_MIN_WORDS in ml/classify.py. */
export const DEFAULT_MIN_WORDS = 10;

/** Characters per required word that also make a document long enough; CHARS_PER_WORD in ml/classify.py. */
export const CHARS_PER_WORD = 5;

const UNCLASSIFIED_TEXT_WHERE =
  "status = 'uploaded' AND extracted_at IS NOT NULL AND extraction_error IS NULL AND classification_model IS NULL";

function longEnoughSql(minWords: number): string {
  if (!Number.isInteger(minWords) || minWords < 1) {
    throw new RangeError(`minWords must be a positive integer, got ${minWords}`);
  }
  return `(word_count >= ${minWords} OR COALESCE(char_count, 0) >= ${minWords * CHARS_PER_WORD})`;
}

// Must select exactly the documents PENDING_WHERE in ml/classify.py
// selects; apps/cli/classification.test.ts checks that the two match.
export function classificationPendingWhere(minWords: number): string {
  return `${UNCLASSIFIED_TEXT_WHERE} AND word_count > 0 AND ${longEnoughSql(minWords)}`;
}

const classificationTooShortWhere = (minWords: number) =>
  `${UNCLASSIFIED_TEXT_WHERE} AND word_count > 0 AND NOT ${longEnoughSql(minWords)}`;

const CLASSIFICATION_NO_TEXT_WHERE = `${UNCLASSIFIED_TEXT_WHERE} AND COALESCE(word_count, 0) = 0`;

export interface DbClient {
  // Scraping
  // A settled capture replaces earlier failures and cross-crawl skips for its URL and crawl.
  recordOutcome(doc: Partial<DocumentRecord> & OutcomeKey): Promise<void>;
  // The document whose URL serves bytes hashing to `sha256`: a raw document already serving its correction before an exact match.
  getDocument(sha256: string): Promise<Pick<DocumentRecord, "id" | "source_url"> | null>;
  // The removed document a capture would bring back: same bytes (raw or corrected) or same URL.
  findRemoved(
    sha256: string,
    url: string,
  ): Promise<(Pick<DocumentRecord, "id" | "removal_reason"> & { match: "content" | "url" }) | null>;
  getProcessedUrlHashes(opts?: { excludeFailed?: boolean }): Promise<Set<string>>;
  upsertDuplicateBatch(
    records: { id: string; sourceUrl: string; crawlId: string; filename: string }[],
  ): Promise<void>;
  getUrlsForCrawl(crawlId: string): Promise<Set<string>>;
  getStats(): Promise<{ status: string; count: number }[]>;

  // Takedown
  // The documents whose file the ids or URLs name, the rows for those URLs, and every copy.
  getTakedownPlan(target: { ids: string[]; urls: string[] }): Promise<TakedownPlan>;
  /** Marks rows removed with the reason, leaving rows already removed as they were; returns how many changed. */
  markRemoved(ids: string[], reason: string): Promise<number>;

  // Extraction
  updateExtraction(data: ExtractionData): Promise<void>;
  updateExtractionError(id: string, error: string): Promise<void>;
  getUnextractedDocuments(limit?: number): Promise<{ id: string }[]>;
  /** Unextracted uploaded documents whose recorded extraction error is exactly one of `errors`. */
  getDocumentsWithExtractionErrors(
    errors: readonly string[],
    limit?: number,
  ): Promise<{ id: string }[]>;

  // Stats
  // pending: what ml/classify.py will classify with --min-words minWords (default DEFAULT_MIN_WORDS).
  // noText: extracted without error but with no words, so never classified.
  // tooShort: extracted with words, but fewer than minWords words and
  // minWords * CHARS_PER_WORD characters, so left unclassified.
  getClassificationStats(minWords?: number): Promise<{
    classified: number;
    pending: number;
    noText: number;
    tooShort: number;
    byType: Record<string, number>;
  }>;
  getExtractionStats(): Promise<{ extracted: number; pending: number; errors: number }>;

  // Download keys
  /** Accounts, newest first, with downloads in the last `days` UTC days (today included) and in total. */
  getDownloadAccounts(days: number): Promise<DownloadAccount[]>;

  close(): Promise<void>;
}

function isRow(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function rowsOf(result: unknown): unknown[] {
  if (!Array.isArray(result)) throw new Error("Database query did not return rows");
  return result;
}

function hasCount(result: unknown): result is { count: number } {
  return isRow(result) && typeof result.count === "number";
}

interface ClassificationCounts {
  classified: number;
  pending: number;
  no_text: number;
  too_short: number;
}

function isClassificationCounts(row: unknown): row is ClassificationCounts {
  return (
    isRow(row) &&
    typeof row.classified === "number" &&
    typeof row.pending === "number" &&
    typeof row.no_text === "number" &&
    typeof row.too_short === "number"
  );
}

async function upsert(sql: SQL, doc: Partial<DocumentRecord> & OutcomeKey) {
  const entries: [string, unknown][] = Object.entries(doc).filter(
    ([, value]) => value !== undefined,
  );
  const columns = entries.map(([column]) => column);
  const values = entries.map(([, value]) => value);
  const placeholders = columns.map((_, i) => `$${i + 1}`).join(", ");
  const updateClauses = columns
    .filter((k) => k !== "id")
    .map((key) => `${key} = EXCLUDED.${key}`)
    .join(", ");

  // Removed documents, and stored files found unreadable (migration 014), keep their status
  // when the same bytes are scraped again; other failed rows are retried.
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
    // ==================== Scraping Methods ====================

    async recordOutcome(doc) {
      await sql.begin(async (tx) => {
        // Serialize captures of the same URL in the same crawl until commit.
        await tx`SELECT pg_advisory_xact_lock(hashtext(${doc.source_url}), hashtext(${doc.crawl_id}))`;
        // A stored file found unreadable (migration 014) is a settled outcome, like a success:
        // it is never replaced, and a failure never sits beside it.
        const quarantined = sql.array([...QUARANTINE_MESSAGES], "TEXT");
        // A recovery scan may stop after an invalid capture but before the valid
        // one. Only a settled outcome can clear a pending interruption.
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
          const priorityRows: unknown = await tx`
            SELECT 1 FROM documents
            WHERE source_url = ${doc.source_url} AND crawl_id = ${doc.crawl_id}
              AND (status <> 'failed' OR error_message = ANY(${quarantined})
                   OR (id LIKE ${interrupted} AND id <> ${doc.id}))
            LIMIT 1
          `;
          // A failure never replaces or sits beside a success; drop any row under its own ID too.
          if (rowsOf(priorityRows).length > 0) {
            await tx`DELETE FROM documents WHERE id = ${doc.id} AND status = 'failed'`;
            return;
          }
        }
        await upsert(tx, doc);
      });
    },

    async getDocument(sha256: string) {
      const rows = await sql<{ id: string; source_url: string }[]>`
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
      `;
      return rows[0] || null;
    },

    async findRemoved(sha256: string, url: string) {
      const rows = await sql<{ id: string; removal_reason: string; match: "content" | "url" }[]>`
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
      `;
      return rows[0] || null;
    },

    async getProcessedUrlHashes(opts?: { excludeFailed?: boolean }) {
      // A previous crawl's ordinary failure cannot hide a later interrupted upload.
      const processed = opts?.excludeFailed
        ? SETTLED_CAPTURE
        : `${SETTLED_CAPTURE} OR (status = 'failed' AND source_url NOT IN (
            SELECT source_url FROM documents WHERE status = 'failed' AND id LIKE '${INTERRUPTED_PREFIX}%'
          ))`;
      const rows = await sql.unsafe<{ h: string }[]>(
        `SELECT md5(source_url) AS h FROM documents WHERE ${processed}`,
      );
      return new Set(rows.map((r) => r.h));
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
        // Take recordOutcome's locks in a consistent order across overlapping batches.
        // The next statement gets a fresh snapshot after any in-flight captures commit.
        await tx.unsafe(
          `SELECT pg_advisory_xact_lock(hashtext(source_url), hashtext(crawl_id))
           FROM ${batch} ORDER BY hashtext(source_url), hashtext(crawl_id)`,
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
      const rows = await sql<{ source_url: string }[]>`
        SELECT source_url FROM documents WHERE crawl_id = ${crawlId}
      `;
      return new Set(rows.map((r) => r.source_url));
    },

    async getStats() {
      return sql<{ status: string; count: number }[]>`
        SELECT status, COUNT(*)::int as count FROM documents GROUP BY status
      `;
    },

    // ==================== Takedown ====================

    async getTakedownPlan({ ids, urls }) {
      const idList = sql.array(ids, "TEXT");
      const urlList = sql.array(urls, "TEXT");
      // A published, failed or removed row under its content hash may store a file: an unreadable
      // one (migration 014) does, a legacy failure may not, and its keys are deleted if present.
      // dup-, failed- and removed- rows store nothing. A row whose content duplicates a document
      // names it in error_message. Raw documents whose served corrections have the same bytes
      // serve the same file; until served_at is set, a raw document still serves its own bytes.
      const files = await sql<{ id: string; corrected_id: string | null }[]>`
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
      `;
      const fileIds = [
        ...new Set(files.flatMap((f) => (f.corrected_id ? [f.id, f.corrected_id] : [f.id]))),
      ].sort();
      const rows = await sql<Pick<DocumentRecord, "id" | "source_url" | "status">[]>`
        SELECT id, source_url, status FROM documents
        WHERE id = ANY(${idList})
           OR source_url = ANY(${urlList})
           OR id = ANY(${sql.array(fileIds, "TEXT")})
           OR error_message = ANY(${sql.array(
             fileIds.map((id) => `duplicate content of ${id}`),
             "TEXT",
           )})
        ORDER BY id
      `;
      return { rows: [...rows], fileIds };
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

    // ==================== Extraction Methods ====================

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
      // Get docs that haven't been extracted yet (excludes previously failed ones)
      return sql<{ id: string }[]>`
        SELECT id FROM documents
        WHERE status = 'uploaded'
          AND extracted_at IS NULL
          AND extraction_error IS NULL
        ORDER BY uploaded_at ASC
        LIMIT ${limit ?? null}
      `;
    },

    async getDocumentsWithExtractionErrors(errors: readonly string[], limit?: number) {
      if (errors.length === 0) return [];
      return sql<{ id: string }[]>`
        SELECT id FROM documents
        WHERE status = 'uploaded'
          AND extracted_at IS NULL
          AND extraction_error IN ${sql([...errors])}
        ORDER BY uploaded_at ASC
        LIMIT ${limit ?? null}
      `;
    },

    // ==================== Stats ====================

    async getClassificationStats(minWords = DEFAULT_MIN_WORDS) {
      const result: unknown = await sql.unsafe(`
        SELECT
          COUNT(*) FILTER (WHERE status = 'uploaded' AND classification_model IS NOT NULL)::int as classified,
          COUNT(*) FILTER (WHERE ${classificationPendingWhere(minWords)})::int as pending,
          COUNT(*) FILTER (WHERE ${CLASSIFICATION_NO_TEXT_WHERE})::int as no_text,
          COUNT(*) FILTER (WHERE ${classificationTooShortWhere(minWords)})::int as too_short
        FROM documents
      `);

      const [counts] = rowsOf(result);
      if (!isClassificationCounts(counts)) {
        throw new Error("Classification stats query returned an unexpected row");
      }

      const byTypeRows = await sql<{ type: string; count: number }[]>`
        SELECT document_type as type, COUNT(*)::int as count
        FROM documents
        WHERE status = 'uploaded' AND document_type IS NOT NULL
        GROUP BY document_type
      `;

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
      const result = await sql<{ extracted: number; pending: number; errors: number }[]>`
        SELECT
          COUNT(*) FILTER (WHERE extracted_at IS NOT NULL AND extraction_error IS NULL)::int as extracted,
          COUNT(*) FILTER (WHERE status = 'uploaded' AND extracted_at IS NULL)::int as pending,
          COUNT(*) FILTER (WHERE extraction_error IS NOT NULL)::int as errors
        FROM documents
      `;
      const [stats] = result;
      if (!stats) throw new Error("Extraction stats query returned no row");
      return stats;
    },

    async getDownloadAccounts(days) {
      return sql<DownloadAccount[]>`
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
      `;
    },

    async close() {
      await sql.close();
    },
  };
}

import { isLostConnection, NEVER_STORED } from "@docx-corpus/shared";
import { STORED } from "@docx-corpus/shared/document-sets";
import { crawlIdOf } from "@docx-corpus/shared/document-source";
import { isFailureReason } from "@docx-corpus/shared/failure-reasons";
import { type Column, integer, nullable, oneOf, rows, text } from "@docx-corpus/shared/rows";
import { VISIBILITIES } from "@docx-corpus/shared/storage/keys";
import { SQL } from "bun";
import {
  better,
  CAPTURE_OUTCOMES,
  type CaptureOutcome,
  type CaptureStore,
  type CaptureWrite,
  type DocumentPromotions,
  isRetryableFailure,
  isSettled,
  type PriorCapture,
  type PromotionResult,
  type Removal,
  replaces,
  storedPublicly,
} from "./capture-store";

export interface PostgresCaptureStore extends CaptureStore, DocumentPromotions {
  missingTables(): Promise<string[]>;
  close(): Promise<void>;
}

const TABLES = [
  "captures.item_key",
  "captures.unlisted",
  "removals.match",
  "source_collections.cursor",
  "pending_publications.source",
  "upstream_deletions.item_key",
];

interface ExistingCapture {
  id: string;
  key: string;
  outcome: CaptureOutcome;
  documentId: string | null;
}

interface CapturePlan {
  inserts: { write: CaptureWrite; attempted: boolean }[];
  replacements: { id: string; write: CaptureWrite; attempted: boolean }[];
  attempts: string[];
}

const DRAIN_SECONDS = 30;
const PUBLICATION_READ_MS = 20_000;
const QUERY_MS = 300_000;
const SEARCH_MS = 900_000;

class QueryTimeout extends Error {
  override name = "QueryTimeout";
  readonly code = "ERR_POSTGRES_CONNECTION_TIMEOUT";
}

const CDX_TIMESTAMP = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/;

const date: Column<Date> = {
  expected: "a timestamp",
  is: (value): value is Date => value instanceof Date,
};

const itemKeyOf = (write: CaptureWrite) =>
  JSON.stringify([write.source, write.collection, write.itemKey]);

function planCaptureWrites(
  existing: readonly ExistingCapture[],
  writes: readonly CaptureWrite[],
): CapturePlan {
  const byItem = new Map<string, ExistingCapture[]>();
  for (const row of existing) byItem.set(row.key, [...(byItem.get(row.key) ?? []), row]);
  const plan: CapturePlan = { inserts: [], replacements: [], attempts: [] };
  for (const write of writes) {
    const attempted = write.outcome !== "skipped";
    const here = byItem.get(itemKeyOf(write)) ?? [];
    const settled = here.some((row) => isSettled(row.outcome));
    const unfiled = here.find((row) => row.documentId === null);
    const count = (row: ExistingCapture | undefined) => {
      if (row && attempted) plan.attempts.push(row.id);
    };
    if (write.documentId !== undefined) {
      const same = here.find((row) => row.documentId === write.documentId);
      if (same) count(same);
      else if (unfiled && !settled) plan.replacements.push({ id: unfiled.id, write, attempted });
      else plan.inserts.push({ write, attempted });
      continue;
    }
    if (here.length === 0) plan.inserts.push({ write, attempted });
    else if (unfiled && !settled && replaces(write.outcome, unfiled.outcome)) {
      plan.replacements.push({ id: unfiled.id, write, attempted });
    } else count(unfiled ?? here[0]);
  }
  return plan;
}

function cdxTime(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const parts = CDX_TIMESTAMP.exec(value);
  if (!parts) return undefined;
  const [, y, mo, d, h, mi, s] = parts;
  return `${y}-${mo}-${d}T${h}:${mi}:${s}Z`;
}

function capturedAtOf(write: CaptureWrite): string | undefined {
  if (write.capturedAt !== undefined) return write.capturedAt;
  return write.source === "commoncrawl" ? cdxTime(write.locator["timestamp"]) : undefined;
}

function captureRow({ write, attempted }: { write: CaptureWrite; attempted: boolean }) {
  return {
    source: write.source,
    collection: write.collection,
    item_key: write.itemKey,
    outcome: write.outcome,
    failure_reason: write.failureReason ?? null,
    error_detail: write.detail ?? null,
    document_id: write.documentId ?? null,
    sha256: write.sha256 ?? null,
    source_url: write.sourceUrl ?? null,
    provenance_url: write.provenanceUrl ?? null,
    original_filename: write.filename ?? null,
    file_size_bytes: write.sizeBytes ?? null,
    repair: write.repair?.kind ?? null,
    repair_bytes: write.repair?.bytes ?? null,
    fetched_sha256: write.repair?.fetchedSha256 ?? null,
    expected: write.expected ?? null,
    license: write.license ?? null,
    publishable: write.publishable,
    locator: write.locator,
    captured_at: capturedAtOf(write) ?? null,
    attempted,
  };
}

const RECORDSET = `jsonb_to_recordset($1::text::jsonb) AS w(
  id bigint, source text, collection text, item_key text, outcome text, failure_reason text,
  error_detail text, document_id text, sha256 text, source_url text, provenance_url text,
  original_filename text, file_size_bytes bigint, repair text, repair_bytes bigint,
  fetched_sha256 text,
  expected jsonb, license jsonb, publishable boolean, locator jsonb, captured_at timestamptz,
  attempted boolean
)`;

const INSERT_CAPTURES = `
INSERT INTO captures (
  source, collection, item_key, outcome, failure_reason, error_detail, document_id, sha256,
  source_url, provenance_url, original_filename, file_size_bytes, repair, repair_bytes,
  fetched_sha256, expected, license, publishable, locator, captured_at, first_attempted_at, last_attempted_at,
  attempts
)
SELECT source, collection, item_key, outcome, failure_reason, error_detail, document_id, sha256,
       source_url, provenance_url, original_filename, file_size_bytes, repair,
       repair_bytes, fetched_sha256, expected, license, publishable, locator, captured_at,
       CASE WHEN attempted THEN NOW() END, CASE WHEN attempted THEN NOW() END,
       CASE WHEN attempted THEN 1 ELSE 0 END
FROM ${RECORDSET}
`;

const REPLACE_CAPTURES = `
UPDATE captures c SET
  outcome = w.outcome, failure_reason = w.failure_reason, error_detail = w.error_detail,
  document_id = w.document_id, sha256 = w.sha256, source_url = w.source_url,
  provenance_url = w.provenance_url, original_filename = w.original_filename,
  file_size_bytes = w.file_size_bytes, repair = w.repair,
  repair_bytes = w.repair_bytes,
  fetched_sha256 = w.fetched_sha256, expected = w.expected, license = w.license,
  publishable = w.publishable, locator = w.locator, captured_at = w.captured_at,
  first_attempted_at = CASE WHEN w.attempted THEN COALESCE(c.first_attempted_at, NOW())
                            ELSE c.first_attempted_at END,
  last_attempted_at = CASE WHEN w.attempted THEN NOW() ELSE c.last_attempted_at END,
  attempts = c.attempts + CASE WHEN w.attempted THEN 1 ELSE 0 END, unlisted = false
FROM ${RECORDSET}
WHERE c.id = w.id
`;

export function postgresCaptureStore(
  databaseUrl: string,
  owner: string,
  {
    max = 4,
    publicationReadMs = PUBLICATION_READ_MS,
    queryMs = QUERY_MS,
    searchMs = SEARCH_MS,
  }: { max?: number; publicationReadMs?: number; queryMs?: number; searchMs?: number } = {},
): PostgresCaptureStore {
  let sql = new SQL({ url: databaseUrl, max });
  let closed = false;
  const draining = new Set<Promise<void>>();

  const drain = (pool: SQL, seconds: number) => {
    const drained = pool
      .close({ timeout: seconds })
      .catch(() => {})
      .finally(() => draining.delete(drained));
    draining.add(drained);
  };

  const within = async <T>(limitMs: number, run: (db: SQL) => Promise<T>): Promise<T> => {
    const used = sql;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new QueryTimeout(`The database did not answer within ${limitMs} ms`)),
        limitMs,
      );
    });
    try {
      return await Promise.race([run(used), deadline]);
    } catch (err) {
      const silent = err instanceof QueryTimeout;
      const replace = !closed && used === sql && isLostConnection(err);
      if (replace) sql = new SQL({ url: databaseUrl, max });
      if (replace || silent) drain(used, silent ? 0 : DRAIN_SECONDS);
      throw err;
    } finally {
      clearTimeout(timer);
    }
  };

  const onPool = <T>(run: (db: SQL) => Promise<T>) => within(queryMs, run);
  const publicationRead = <T>(run: (db: SQL) => Promise<T>) => within(publicationReadMs, run);

  const unsettledCount = async (source: string, collection: string, unlisted: boolean) => {
    const [row] = rows(
      "interrupted count",
      { n: integer },
      await onPool(
        (db) => db`
          SELECT count(*)::int AS n FROM captures c
          WHERE c.source = ${source} AND c.collection = ${collection}
            AND c.outcome = 'interrupted' AND c.unlisted = ${unlisted}
            AND NOT EXISTS (
              SELECT FROM captures s
              WHERE s.source = c.source AND s.collection = c.collection
                AND s.item_key = c.item_key AND s.outcome IN ('stored', 'duplicate', 'removed')
            )
        `,
      ),
    );
    return row?.n ?? 0;
  };

  const saveCollection = (
    source: string,
    collection: string,
    version: number,
    cursor: string | null,
    completed: boolean,
  ) =>
    onPool(async (db) => {
      await db`
        INSERT INTO source_collections (source, collection, version, cursor, completed_at)
        VALUES (${source}, ${collection}, ${version}, ${cursor},
                CASE WHEN ${completed}::boolean THEN NOW() END)
        ON CONFLICT (source, collection) DO UPDATE SET
          version = EXCLUDED.version, cursor = EXCLUDED.cursor,
          completed_at = EXCLUDED.completed_at, updated_at = NOW()
      `;
    });

  const recordRound = async (db: SQL, writes: readonly CaptureWrite[]) => {
    const existing = rows(
      "captures of the items written",
      {
        id: text,
        source: text,
        collection: text,
        item_key: text,
        outcome: oneOf(CAPTURE_OUTCOMES),
        document_id: nullable(text),
      },
      await db.unsafe(
        `SELECT c.id::text AS id, c.source, c.collection, c.item_key, c.outcome, c.document_id
         FROM jsonb_to_recordset($1::text::jsonb) AS w(source text, collection text, item_key text)
         JOIN captures c ON c.source = w.source AND c.collection = w.collection
                        AND c.item_key = w.item_key
         ORDER BY c.id`,
        [
          JSON.stringify(
            writes.map((w) => ({
              source: w.source,
              collection: w.collection,
              item_key: w.itemKey,
            })),
          ),
        ],
      ),
    ).map((row) => ({
      id: row.id,
      key: JSON.stringify([row.source, row.collection, row.item_key]),
      outcome: row.outcome,
      documentId: row.document_id,
    }));
    const plan = planCaptureWrites(existing, writes);
    if (plan.inserts.length > 0) {
      await db.unsafe(INSERT_CAPTURES, [JSON.stringify(plan.inserts.map(captureRow))]);
    }
    if (plan.replacements.length > 0) {
      const replaced = plan.replacements.map((r) => ({ ...captureRow(r), id: r.id }));
      await db.unsafe(REPLACE_CAPTURES, [JSON.stringify(replaced)]);
    }
    if (plan.attempts.length > 0) {
      await db`
        UPDATE captures SET attempts = attempts + 1, last_attempted_at = NOW(),
          first_attempted_at = COALESCE(first_attempted_at, NOW())
        WHERE id = ANY(${db.array(plan.attempts, "TEXT")}::bigint[])
      `;
    }
  };

  return {
    async collectionState(source, collection) {
      const [row] = rows(
        "collection state",
        { version: integer, cursor: nullable(text), completed_at: nullable(date) },
        await onPool(
          (db) => db`
            SELECT version, cursor, completed_at FROM source_collections
            WHERE source = ${source} AND collection = ${collection}
          `,
        ),
      );
      if (!row) return null;
      return {
        version: row.version,
        cursor: row.cursor,
        completedAt: row.completed_at?.toISOString() ?? null,
      };
    },

    saveCursor: (source, collection, version, cursor) =>
      saveCollection(source, collection, version, cursor, false),

    completeCollection: (source, collection, version) =>
      saveCollection(source, collection, version, null, true),

    async priorCaptures(source, collection, itemKeys) {
      const found = rows(
        "prior captures",
        {
          collection: text,
          item_key: text,
          outcome: oneOf(CAPTURE_OUTCOMES),
          failure_reason: nullable(text),
        },
        await onPool(
          (db) => db`
            SELECT collection, item_key, outcome, failure_reason FROM captures
            WHERE source = ${source} AND item_key = ANY(${db.array([...itemKeys], "TEXT")})
            ORDER BY id
          `,
        ),
      );
      const here = new Map<string, PriorCapture>();
      const elsewhere = new Map<string, PriorCapture>();
      for (const row of found) {
        const reason = row.failure_reason;
        const prior: PriorCapture = {
          outcome: row.outcome,
          retryable: reason !== null && isFailureReason(reason) && isRetryableFailure(reason),
        };
        const into = row.collection === collection ? here : elsewhere;
        into.set(row.item_key, better(into.get(row.item_key), prior));
      }
      return { here, elsewhere };
    },

    async removedItems(source, probes) {
      if (probes.length === 0) return new Map();
      const keys = probes.map((p) => p.itemKey);
      const urls = [...new Set(probes.flatMap((p) => p.urls))];
      const found = rows(
        "removed items",
        { match: oneOf(["item", "url"]), value: text, reason: text },
        await onPool(
          (db) => db`
            SELECT match, value, reason FROM removals
            WHERE (match = 'item' AND source = ${source}
                   AND value = ANY(${db.array(keys, "TEXT")}))
               OR (match = 'url' AND source IS NULL AND value = ANY(${db.array(urls, "TEXT")}))
            UNION ALL
            SELECT DISTINCT ON (source_url) 'url', source_url, removal_reason FROM documents
            WHERE source_url = ANY(${db.array(urls, "TEXT")}) AND status = 'removed'
          `,
        ),
      );
      const items = new Map<string, Removal>();
      const byUrl = new Map<string, Removal>();
      for (const { match, value, reason } of found) {
        const into = match === "item" ? items : byUrl;
        if (!into.has(value)) into.set(value, { match, reason });
      }
      const removed = new Map<string, Removal>();
      for (const { itemKey, urls: probeUrls } of probes) {
        const removal =
          items.get(itemKey) ?? probeUrls.map((url) => byUrl.get(url)).find((r) => r !== undefined);
        if (removal) removed.set(itemKey, removal);
      }
      return removed;
    },

    async removedContent(sha256) {
      const [row] = rows(
        "removed content",
        { reason: text },
        await onPool(
          (db) => db`
            SELECT reason FROM (
              SELECT reason, 0 AS rank FROM removals
              WHERE match = 'content' AND source IS NULL AND value = ${sha256}
              UNION ALL
              SELECT removal_reason, 1 FROM documents
              WHERE (id = ${sha256} OR served_sha256 = ${sha256}) AND status = 'removed'
            ) found
            ORDER BY rank
            LIMIT 1
          `,
        ),
      );
      return row ? { match: "content", reason: row.reason } : null;
    },

    async findDocument(sha256) {
      const [row] = rows(
        "stored document",
        { id: text },
        await onPool((db) =>
          db.unsafe(
            `SELECT id FROM (
               SELECT id, 0 AS rank FROM documents
               WHERE served_sha256 = $1 AND id <> $1 AND ${STORED}
               UNION ALL
               SELECT id, 1 FROM documents WHERE id = $1 AND NOT ${NEVER_STORED}
             ) found
             ORDER BY rank, id
             LIMIT 1`,
            [sha256],
          ),
        ),
      );
      return row ? { id: row.id } : null;
    },

    async insertDocument(document) {
      if (document.sourceUrl === undefined) {
        throw new Error(`documents needs a source URL, and ${document.id} has none`);
      }
      const written: unknown = await onPool((db) =>
        db.unsafe(
          `INSERT INTO documents (
             id, source_url, crawl_id, original_filename, file_size_bytes, status, is_valid_docx,
             downloaded_at, uploaded_at, served_sha256, visibility
           ) VALUES ($1, $2, $3, $4, $5, 'uploaded', true, NOW(), NOW(), $1, 'private')
           ON CONFLICT (id) DO UPDATE SET
             source_url = EXCLUDED.source_url, crawl_id = EXCLUDED.crawl_id,
             original_filename = EXCLUDED.original_filename,
             file_size_bytes = EXCLUDED.file_size_bytes, status = 'uploaded', error_message = NULL,
             is_valid_docx = true, downloaded_at = NOW(), uploaded_at = NOW(),
             served_sha256 = EXCLUDED.served_sha256, visibility = EXCLUDED.visibility
           WHERE ${NEVER_STORED}
           RETURNING id`,
          [
            document.id,
            document.sourceUrl,
            crawlIdOf(document.source, document.collection),
            document.filename ?? null,
            document.sizeBytes,
          ],
        ),
      );
      return rows("inserted document", { id: text }, written).length > 0;
    },

    async recordCaptures(writes) {
      if (writes.length === 0) return;
      const scopes = [
        ...new Set(writes.map((w) => JSON.stringify([w.source, w.collection]))),
      ].sort();
      const rounds: CaptureWrite[][] = [];
      for (const write of writes) {
        const key = itemKeyOf(write);
        const round = rounds.find((r) => !r.some((w) => itemKeyOf(w) === key));
        if (round) round.push(write);
        else rounds.push([write]);
      }
      await onPool((db) =>
        db.begin(async (tx) => {
          for (const scope of scopes) {
            await tx`SELECT pg_advisory_xact_lock(hashtext(${scope}))`;
          }
          for (const round of rounds) await recordRound(tx, round);
          const published = storedPublicly(writes);
          if (published.length > 0) {
            const ids = tx.array(published, "TEXT");
            await tx`
              WITH published AS (
                UPDATE documents SET visibility = 'public'
                WHERE id = ANY(${ids}) AND visibility = 'private'
                  AND id IN (SELECT id FROM publishable_documents WHERE id = ANY(${ids}))
                RETURNING id
              )
              INSERT INTO pending_publications (source, document_id)
              SELECT ${owner}, id FROM published
              ON CONFLICT DO NOTHING
            `;
          }
        }),
      );
    },

    async pendingPromotions(limit, after = "") {
      const pending = rows(
        "pending promotions",
        { id: text },
        await within(
          searchMs,
          (db) => db`
            WITH pending AS MATERIALIZED (
              SELECT id FROM publishable_documents
              WHERE id > ${after}
                AND id IN (SELECT id FROM documents WHERE visibility = 'private')
            )
            SELECT id FROM pending ORDER BY id LIMIT ${limit}
          `,
        ),
      );
      return pending.map((row) => row.id);
    },

    async pendingAmong(ids) {
      if (ids.length === 0) return [];
      const pending = rows(
        "pending promotions among documents",
        { id: text },
        await onPool(
          (db) => db`
            SELECT id FROM publishable_documents
            WHERE id IN (
              SELECT id FROM documents
              WHERE id = ANY(${db.array([...ids], "TEXT")}) AND visibility = 'private'
            )
            ORDER BY id
          `,
        ),
      );
      return pending.map((row) => row.id);
    },

    async promoteDocument(id) {
      return onPool((db) =>
        db.begin(async (tx): Promise<PromotionResult> => {
          const [document] = rows(
            "document to promote",
            { status: text, visibility: oneOf(VISIBILITIES) },
            await tx`SELECT status, visibility FROM documents WHERE id = ${id} FOR NO KEY UPDATE`,
          );
          if (document?.status !== "uploaded") return "gone";
          if (document.visibility === "public") return "public";
          const publishable = rows(
            "publishable document",
            {},
            await tx`SELECT FROM publishable_documents WHERE id = ${id}`,
          );
          if (publishable.length === 0) return "unpublishable";
          await tx`UPDATE documents SET visibility = 'public' WHERE id = ${id}`;
          await tx`
            INSERT INTO pending_publications (source, document_id) VALUES (${owner}, ${id})
            ON CONFLICT DO NOTHING
          `;
          return "promoted";
        }),
      );
    },

    async owedPublications(limit) {
      const owed = rows(
        "owed publications",
        { document_id: text },
        await onPool(
          (db) => db`
            SELECT document_id FROM pending_publications
            WHERE source = ${owner} ORDER BY document_id LIMIT ${limit}
          `,
        ),
      );
      return owed.map((row) => row.document_id);
    },

    async owedAmong(ids) {
      if (ids.length === 0) return [];
      const owed = rows(
        "owed publications among documents",
        { document_id: text },
        await onPool(
          (db) => db`
            SELECT document_id FROM pending_publications
            WHERE source = ${owner} AND document_id = ANY(${db.array([...ids], "TEXT")})
            ORDER BY document_id
          `,
        ),
      );
      return owed.map((row) => row.document_id);
    },

    async settlePublications(ids) {
      if (ids.length === 0) return;
      await onPool(async (db) => {
        await db`
          DELETE FROM pending_publications
          WHERE source = ${owner} AND document_id = ANY(${db.array([...ids], "TEXT")})
        `;
      });
    },

    async isPublic(id) {
      return publicationRead((db) =>
        db.begin(async (tx) => {
          await tx`SET LOCAL lock_timeout = '10s'`;
          const [document] = rows(
            "document to confirm",
            { status: text, visibility: oneOf(VISIBILITIES) },
            await tx`SELECT status, visibility FROM documents WHERE id = ${id} FOR SHARE`,
          );
          return document?.status === "uploaded" && document.visibility === "public";
        }),
      );
    },

    async committedPublication(id) {
      return publicationRead((db) =>
        db.begin(async (tx) => {
          await tx`SET LOCAL lock_timeout = '10s'`;
          const [document] = rows(
            "publication to confirm",
            {
              status: text,
              visibility: oneOf(VISIBILITIES),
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
            isPublic: document?.status === "uploaded" && document.visibility === "public",
            extraction:
              document?.text_sha256 && document.json_sha256
                ? { text: document.text_sha256, json: document.json_sha256 }
                : null,
          };
        }),
      );
    },

    async committedExtraction(id) {
      const [document] = rows(
        "committed extraction",
        { text_sha256: nullable(text), json_sha256: nullable(text) },
        await publicationRead(
          (db) => db`
            SELECT extracted_text_sha256 AS text_sha256, extracted_json_sha256 AS json_sha256
            FROM documents WHERE id = ${id}
          `,
        ),
      );
      if (!document?.text_sha256 || !document.json_sha256) return null;
      return { text: document.text_sha256, json: document.json_sha256 };
    },

    async startListing(source, collection) {
      await onPool(async (db) => {
        await db`
          UPDATE captures SET unlisted = true
          WHERE source = ${source} AND collection = ${collection}
            AND outcome = 'interrupted' AND NOT unlisted
        `;
      });
    },

    interruptedCount: (source, collection) => unsettledCount(source, collection, false),

    unlistedCount: (source, collection) => unsettledCount(source, collection, true),

    async heldItems(source, collection, limit, after = "") {
      const held = rows(
        "held items",
        { item_key: text },
        await onPool(
          (db) => db`
            SELECT DISTINCT c.item_key
            FROM captures c JOIN documents d ON d.id = c.document_id
            WHERE c.source = ${source} AND c.collection = ${collection} AND c.item_key > ${after}
              AND c.outcome IN ('stored', 'duplicate') AND d.status <> 'removed'
              AND NOT EXISTS (
                SELECT FROM removals r
                WHERE (r.match = 'item' AND r.source = c.source AND r.value = c.item_key)
                   OR (r.match = 'content' AND r.source IS NULL AND r.value = c.document_id)
              )
            ORDER BY c.item_key LIMIT ${limit}
          `,
        ),
      );
      return held.map((row) => row.item_key);
    },

    async recordDeletionChecks(source, checks) {
      if (checks.length === 0) return;
      await onPool((db) =>
        db.begin(async (tx) => {
          const listed = tx`
            SELECT item_key, reason FROM jsonb_to_recordset(${JSON.stringify(
              checks.map(({ itemKey, reason }) => ({ item_key: itemKey, reason })),
            )}::text::jsonb) AS checked(item_key text, reason text)
          `;
          await tx`
            DELETE FROM upstream_deletions u USING (${listed}) checked
            WHERE u.source = ${source} AND u.item_key = checked.item_key AND checked.reason IS NULL
          `;
          await tx`
            INSERT INTO upstream_deletions (source, item_key, reason)
            SELECT ${source}, item_key, reason FROM (${listed}) checked WHERE reason IS NOT NULL
            ON CONFLICT (source, item_key) DO UPDATE SET reason = EXCLUDED.reason
            WHERE upstream_deletions.reason <> EXCLUDED.reason
          `;
        }),
      );
    },

    async missingTables() {
      const found = rows(
        "capture tables",
        { name: text },
        await onPool(
          (db) => db`
            SELECT CASE WHEN to_regclass(split_part(wanted, '.', 1)) IS NULL
                        THEN split_part(wanted, '.', 1) ELSE wanted END AS name
            FROM unnest(${db.array(TABLES, "TEXT")}::text[]) wanted
            WHERE NOT EXISTS (
              SELECT FROM pg_attribute
              WHERE attrelid = to_regclass(split_part(wanted, '.', 1))
                AND attname = split_part(wanted, '.', 2) AND NOT attisdropped
            )
          `,
        ),
      );
      return [...new Set(found.map((row) => row.name))];
    },

    async close() {
      closed = true;
      await Promise.all([...draining, sql.close()]);
    },
  };
}

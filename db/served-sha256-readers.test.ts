import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { backfillServedSha256 } from "../apps/cli/commands/served-sha256";
import { createDb, type DbClient, type TakedownPlan } from "../packages/shared/db";
import { testDatabaseUrl } from "../packages/shared/test-database";

const url = testDatabaseUrl();
const hex = (c: string) => c.repeat(64);

const RAW = hex("1");
const COPY = hex("2");
const SHARED_A = hex("3");
const SHARED_B = hex("4");
const SHARED_COPY = hex("5");
const CLEAN = hex("6");
const SKIPPED = hex("7");
const AFTER_FIX = hex("8");
const REMOVED = hex("9");
const REMOVED_COPY = hex("a");
const QUARANTINED = hex("b");
const QUARANTINED_COPY = hex("c");
const UNKNOWN = hex("d");
const LISTED_RAW = hex("e");
const LISTED_COPY = hex("0");
const TAKEN_DOWN = hex("f");
const TAKEN_DOWN_COPY = `${"f".repeat(63)}0`;

const DOCUMENTS: [string, string, string, string | null][] = [
  [RAW, "https://a.example/raw.docx", "uploaded", null],
  [COPY, "https://a.example/copy.docx", "duplicate", `duplicate content of ${RAW}`],
  ["dup-raw", "https://a.example/again.docx", "duplicate", `duplicate content of ${RAW}`],
  [SHARED_A, "https://b.example/a.docx", "uploaded", null],
  [SHARED_B, "https://b.example/b.docx", "uploaded", null],
  [SHARED_COPY, "https://b.example/copy.docx", "duplicate", `duplicate content of ${SHARED_A}`],
  ["dup-shared", "https://b.example/again.docx", "duplicate", `duplicate content of ${SHARED_B}`],
  [CLEAN, "https://c.example/clean.docx", "uploaded", null],
  [
    SKIPPED,
    "https://d.example/skipped.docx",
    "failed",
    "stored file is corrupt: zip integrity check failed",
  ],
  [AFTER_FIX, "https://e.example/new.docx", "uploaded", null],
  ["dup-new", "https://e.example/again.docx", "duplicate", `duplicate content of ${AFTER_FIX}`],
  [REMOVED, "https://f.example/removed.docx", "removed", null],
  ["removed-1", "https://f.example/again.docx", "removed", `duplicate content of ${REMOVED}`],
  [
    QUARANTINED,
    "https://g.example/raw.docx",
    "failed",
    "stored file is truncated: no end of central directory",
  ],
  [QUARANTINED_COPY, "https://g.example/copy.docx", "uploaded", null],
  ["failed-1", "https://h.example/x.docx", "failed", "WARC fetch HTTP 403"],
  ["dup-crawl", "https://a.example/raw.docx", "duplicate", "cross-crawl duplicate"],
  [LISTED_RAW, "https://i.example/raw.docx", "uploaded", null],
  [LISTED_COPY, "https://i.example/copy.docx", "uploaded", null],
  [TAKEN_DOWN, "https://j.example/raw.docx", "removed", null],
  [TAKEN_DOWN_COPY, "https://j.example/copy.docx", "removed", null],
];

const CORRECTIONS: [string, string | null, string][] = [
  [RAW, COPY, "corrected"],
  [SHARED_A, SHARED_COPY, "corrected"],
  [SHARED_B, SHARED_COPY, "corrected"],
  [CLEAN, null, "already_clean"],
  [SKIPPED, null, "skipped"],
  [REMOVED, REMOVED_COPY, "corrected"],
  [QUARANTINED, QUARANTINED_COPY, "corrected"],
  [LISTED_RAW, LISTED_COPY, "corrected"],
  [TAKEN_DOWN, TAKEN_DOWN_COPY, "corrected"],
];

const HASHES = [...new Set([...DOCUMENTS.map(([id]) => id), REMOVED_COPY, UNKNOWN])].sort();
const URLS = [...new Set(DOCUMENTS.map(([, sourceUrl]) => sourceUrl))].sort();

async function getDocumentBefore(sql: SQL, sha256: string) {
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
}

async function findRemovedBefore(sql: SQL, sha256: string, sourceUrl: string) {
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
      WHERE source_url = ${sourceUrl} AND status = 'removed'
    ) matches
    ORDER BY rank, id
    LIMIT 1
  `;
  return rows[0] || null;
}

async function takedownPlanBefore(sql: SQL, ids: string[], urls: string[]): Promise<TakedownPlan> {
  const idList = sql.array(ids, "TEXT");
  const urlList = sql.array(urls, "TEXT");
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
  const rows = await sql<TakedownPlan["rows"]>`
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
}

describe.skipIf(!url)("readers of served_sha256 match the document_corrections joins", () => {
  let sql: SQL;
  let db: DbClient;

  beforeAll(async () => {
    if (!url) throw new Error("TEST_DATABASE_URL is not set");
    sql = new SQL({ url, max: 1 });
    db = await createDb(url);
    await sql`DELETE FROM documents`;
    await sql`DELETE FROM document_corrections`;
    for (const [id, sourceUrl, status, error] of DOCUMENTS) {
      const removed = status === "removed";
      await sql`
        INSERT INTO documents (id, source_url, crawl_id, status, error_message, removed_at,
                               removal_reason, served_sha256)
        VALUES (${id}, ${sourceUrl}, 'C1', ${status}, ${error}, ${removed ? new Date() : null},
                ${removed ? "Owner request" : null}, ${/^[0-9a-f]{64}$/.test(id) ? id : null})
      `;
    }
    await sql`UPDATE documents SET document_type = 'legal' WHERE id = ${LISTED_COPY}`;
    for (const [rawId, correctedId, status] of CORRECTIONS) {
      await sql`
        INSERT INTO document_corrections (raw_id, corrected_id, status, served_at)
        VALUES (${rawId}, ${correctedId}, ${status}, ${correctedId ? new Date() : null})
      `;
    }
    await backfillServedSha256(sql, { apply: true, batchSize: 3, log: () => {} });
  });

  afterAll(async () => {
    await sql`DELETE FROM documents`;
    await sql`DELETE FROM document_corrections`;
    await db.close();
    await sql.close();
  });

  test("the backfill sets the corrected bytes' hash on every served correction", async () => {
    const rows = await sql<{ id: string; served_sha256: string }[]>`
      SELECT id, served_sha256 FROM documents WHERE served_sha256 <> id ORDER BY id
    `;
    expect(rows.map((r) => [r.id[0], r.served_sha256[0]])).toEqual([
      ["1", "2"],
      ["3", "5"],
      ["4", "5"],
      ["9", "a"],
      ["b", "c"],
      ["e", "0"],
      ["f", "f"],
    ]);
  });

  test("the scraper finds the same kept document for every hash", async () => {
    for (const hash of HASHES) {
      expect({ hash, found: await db.getDocument(hash) }).toEqual({
        hash,
        found: await getDocumentBefore(sql, hash),
      });
    }
    expect(await db.getDocument(SHARED_COPY)).toMatchObject({ id: SHARED_A });
    expect(await db.getDocument(LISTED_COPY)).toMatchObject({ id: LISTED_RAW });
  });

  test("the scraper finds the same removed document for every hash and URL", async () => {
    for (const hash of HASHES) {
      for (const sourceUrl of [URLS[0] ?? "", "https://f.example/removed.docx"]) {
        expect({ hash, sourceUrl, found: await db.findRemoved(hash, sourceUrl) }).toEqual({
          hash,
          sourceUrl,
          found: await findRemovedBefore(sql, hash, sourceUrl),
        });
      }
    }
    expect(await db.findRemoved(REMOVED_COPY, "https://x.example/")).toMatchObject({
      id: REMOVED,
      match: "content",
    });
    expect(await db.findRemoved(TAKEN_DOWN_COPY, "https://x.example/")).toMatchObject({
      id: TAKEN_DOWN,
      match: "content",
    });
  });

  test("a takedown plans the same rows and files for every id and URL", async () => {
    const targets = [
      ...HASHES.map((id) => ({ ids: [id], urls: [] })),
      ...URLS.map((u) => ({ ids: [], urls: [u] })),
      { ids: [COPY, SHARED_B], urls: ["https://e.example/again.docx"] },
    ];
    for (const target of targets) {
      expect({ target, plan: await db.getTakedownPlan(target) }).toEqual({
        target,
        plan: await takedownPlanBefore(sql, target.ids, target.urls),
      });
    }
    expect((await db.getTakedownPlan({ ids: [SHARED_B], urls: [] })).fileIds).toEqual([
      SHARED_A,
      SHARED_B,
      SHARED_COPY,
    ]);
  });

  test("the API gives the same sha256 for every listed document", async () => {
    const before = await sql<{ id: string; sha256: string }[]>`
      SELECT id, COALESCE((
        SELECT c.corrected_id FROM document_corrections c
        WHERE c.raw_id = documents.id AND c.status = 'corrected' AND c.served_at IS NOT NULL
      ), documents.id) AS sha256
      FROM documents WHERE status = 'uploaded' ORDER BY id
    `;
    const after = await sql<{ id: string; sha256: string }[]>`
      SELECT id, served_sha256 AS sha256 FROM documents WHERE status = 'uploaded' ORDER BY id
    `;
    expect(after).toEqual(before);
    expect(after.filter((r) => r.sha256 !== r.id).map((r) => r.id)).toEqual(
      [SHARED_A, SHARED_B, RAW, LISTED_RAW].sort(),
    );
  });
});

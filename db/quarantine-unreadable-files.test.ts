import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { createDb, type DbClient, QUARANTINE_MESSAGES } from "../packages/shared/db";
import { SQL } from "bun";

// Needs a database with db/schema.sql applied. Deletes every row in `documents` and
// `document_corrections`, so never point TEST_DATABASE_URL at real data. Skips when it is unset.
const url = process.env.TEST_DATABASE_URL;

function databaseUrl(): string {
  if (!url) throw new Error("TEST_DATABASE_URL is not set");
  return url;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function firstRow(rows: unknown): Record<string, unknown> {
  if (!Array.isArray(rows)) throw new Error("Expected query rows");
  const row: unknown = rows[0];
  if (!isRecord(row)) throw new Error("Expected at least one row");
  return row;
}
const migration = await Bun.file(
  new URL("./migrations/014_quarantine_unreadable_files.sql", import.meta.url),
).text();
const [, undoBlock = ""] = migration.split("-- Undo:\n");
const [undoLines = ""] = undoBlock.split("\n--\n");
const undo = undoLines
  .split("\n")
  .map((line) => line.replace(/^--\s?/, ""))
  .join("\n");

const notValid = (id: string) => `Input document ${id}.docx is not valid.`;
const [TRUNCATED, CORRUPT, EXCESS] = QUARANTINE_MESSAGES;

test("migration 014 writes and undoes exactly the messages db.ts keeps failed", () => {
  const quoted = (sql: string) => [...sql.matchAll(/'(stored file [^']*)'/g)].map((m) => m[1]);
  expect(quoted(migration.split("BEGIN;")[1] ?? "")).toEqual([...QUARANTINE_MESSAGES]);
  expect(quoted(undo)).toEqual([...QUARANTINE_MESSAGES]);
});

describe.skipIf(!url)("migration 014", () => {
  let sql: SQL;
  let db: DbClient;

  beforeEach(async () => {
    sql ??= new SQL({ url: databaseUrl(), max: 1 });
    db ??= await createDb(databaseUrl());
    await sql`DELETE FROM documents`;
    await sql`DELETE FROM document_corrections`;
    const docs: [string, string, string | null, string | null][] = [
      ["truncated", "uploaded", notValid("truncated"), null],
      ["corrupt", "uploaded", notValid("corrupt"), null],
      ["excess", "uploaded", notValid("excess"), null],
      ["excess-readable", "uploaded", null, null],
      ["truncated-extracted", "uploaded", null, null],
      ["truncated-crashed", "uploaded", "Python process closed unexpectedly", null],
      ["truncated-has-message", "uploaded", notValid("truncated-has-message"), "kept"],
      ["truncated-duplicate", "duplicate", notValid("truncated-duplicate"), null],
      ["not-valid-unflagged", "uploaded", notValid("not-valid-unflagged"), null],
      ["corrected", "uploaded", notValid("corrected"), null],
    ];
    for (const [id, status, extractionError, errorMessage] of docs) {
      await sql`
        INSERT INTO documents (id, source_url, crawl_id, status, extraction_error, error_message)
        VALUES (${id}, ${`https://example.com/${id}.docx`}, 'C1', ${status}, ${extractionError},
                ${errorMessage})
      `;
    }
    await sql`
      INSERT INTO document_corrections (raw_id, corrected_id, status, reason) VALUES
        ('truncated', NULL, 'skipped', 'no-eocd'),
        ('corrupt', NULL, 'skipped', 'testzip-failed'),
        ('excess', NULL, 'skipped', 'excess-differs'),
        ('excess-readable', NULL, 'skipped', 'excess-differs'),
        ('truncated-extracted', NULL, 'skipped', 'no-eocd'),
        ('truncated-crashed', NULL, 'skipped', 'no-eocd'),
        ('truncated-has-message', NULL, 'skipped', 'no-eocd'),
        ('truncated-duplicate', NULL, 'skipped', 'no-eocd'),
        ('corrected', 'corrected-clean', 'corrected', NULL)
    `;
  });

  afterAll(async () => {
    await db?.close();
    await sql?.close();
  });

  async function outcomes() {
    const rows = await sql<{ id: string; status: string; error_message: string | null }[]>`
      SELECT id, status, error_message FROM documents ORDER BY id
    `;
    return rows.map((r) => `${r.id} ${r.status} ${r.error_message ?? ""}`.trim());
  }

  const before = [
    "corrected uploaded",
    "corrupt uploaded",
    "excess uploaded",
    "excess-readable uploaded",
    "not-valid-unflagged uploaded",
    "truncated uploaded",
    "truncated-crashed uploaded",
    "truncated-duplicate duplicate",
    "truncated-extracted uploaded",
    "truncated-has-message uploaded kept",
  ];
  const after = [
    "corrected uploaded",
    `corrupt failed ${CORRUPT}`,
    `excess failed ${EXCESS}`,
    "excess-readable uploaded",
    "not-valid-unflagged uploaded",
    `truncated failed ${TRUNCATED}`,
    "truncated-crashed uploaded",
    "truncated-duplicate duplicate",
    "truncated-extracted uploaded",
    "truncated-has-message uploaded kept",
  ];

  test("fails only uploaded documents whose flagged stored file extraction also rejected", async () => {
    expect(await outcomes()).toEqual(before);
    await sql.unsafe(migration);
    expect(await outcomes()).toEqual(after);
  });

  test("rerunning it changes nothing", async () => {
    await sql.unsafe(migration);
    await sql.unsafe(migration);
    expect(await outcomes()).toEqual(after);
  });

  test("the undo in its header restores every row", async () => {
    await sql.unsafe(migration);
    await sql.unsafe(undo);
    expect(await outcomes()).toEqual(before);
  });

  test("scraping the same bytes again leaves the document failed", async () => {
    await sql.unsafe(migration);
    await db.recordOutcome({
      id: "truncated",
      source_url: "https://example.com/truncated.docx",
      crawl_id: "C2",
      status: "uploaded",
    });
    const row = firstRow(await sql`SELECT status, crawl_id FROM documents WHERE id = 'truncated'`);
    expect(row).toEqual({ status: "failed", crawl_id: "C1" });
  });

  test("a failed download of the same capture keeps the document and adds no failure", async () => {
    await sql.unsafe(migration);
    await db.recordOutcome({
      id: "failed-truncated-c1",
      source_url: "https://example.com/truncated.docx",
      crawl_id: "C1",
      status: "failed",
      error_message: "Request timeout",
    });
    expect(await outcomes()).toEqual(after);
  });

  test("storing the same bytes again recovers a failed document the migration did not fail", async () => {
    await sql`
      INSERT INTO documents (id, source_url, crawl_id, status, error_message) VALUES
        ('backfilled', 'https://example.com/backfilled.docx', 'C1', 'failed',
         'backfill: valid docx but not uploaded to R2')
    `;
    await sql.unsafe(migration);
    await db.recordOutcome({
      id: "backfilled",
      source_url: "https://example.com/backfilled.docx",
      crawl_id: "C2",
      status: "uploaded",
    });
    const row = firstRow(await sql`SELECT status, crawl_id FROM documents WHERE id = 'backfilled'`);
    expect(row).toEqual({ status: "uploaded", crawl_id: "C2" });
  });

  test("retrying failed URLs skips the documents it failed", async () => {
    await sql`
      INSERT INTO documents (id, source_url, crawl_id, status, error_message) VALUES
        ('failed-fetch', 'https://example.com/fetch.docx', 'C1', 'failed', 'Request timeout')
    `;
    await sql.unsafe(migration);
    const md5 = (s: string) => new Bun.CryptoHasher("md5").update(s).digest("hex");
    const skipped = await db.getProcessedUrlHashes({ excludeFailed: true });
    expect(skipped.has(md5("https://example.com/truncated.docx"))).toBe(true);
    expect(skipped.has(md5("https://example.com/fetch.docx"))).toBe(false);
  });

  test("a takedown still deletes the stored file", async () => {
    await sql.unsafe(migration);
    const plan = await db.getTakedownPlan({
      ids: [],
      urls: ["https://example.com/truncated.docx"],
    });
    expect(plan).toEqual({
      rows: [
        { id: "truncated", source_url: "https://example.com/truncated.docx", status: "failed" },
      ],
      fileIds: ["truncated"],
    });
  });
});

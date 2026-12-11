import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { SQL } from "bun";

// Needs a database with db/schema.sql applied. Deletes every row in `documents` and
// `document_corrections`, so never point TEST_DATABASE_URL at real data. Skips when it is unset.
const url = process.env.TEST_DATABASE_URL;
const migration = await Bun.file(
  new URL("./migrations/010_mark_corrected_copies_duplicate.sql", import.meta.url),
).text();

describe.skipIf(!url)("migration 010", () => {
  let sql: SQL;

  beforeEach(async () => {
    sql ??= new SQL({ url: url as string, max: 1 });
    await sql`DELETE FROM documents`;
    await sql`DELETE FROM document_corrections`;
    await sql`
      INSERT INTO documents (id, source_url, crawl_id, status, document_type) VALUES
        ('raw-1', 'https://a.example/1.docx', 'C1', 'uploaded', NULL),
        ('raw-2', 'https://b.example/2.docx', 'C1', 'uploaded', NULL),
        ('raw-3', 'https://c.example/3.docx', 'C1', 'uploaded', NULL),
        ('clean-1', 'https://d.example/1.docx', 'C2', 'uploaded', NULL),
        ('clean-2', 'https://e.example/2.docx', 'C2', 'uploaded', NULL),
        ('clean-3', 'https://f.example/3.docx', 'C2', 'uploaded', NULL),
        ('raw-4', 'https://g.example/4.docx', 'C1', 'failed', NULL),
        ('clean-4', 'https://h.example/4.docx', 'C2', 'uploaded', NULL),
        ('raw-5', 'https://i.example/5.docx', 'C1', 'uploaded', NULL),
        ('clean-5', 'https://j.example/5.docx', 'C2', 'uploaded', NULL),
        ('raw-6', 'https://k.example/6.docx', 'C1', 'uploaded', NULL),
        ('clean-6', 'https://l.example/6.docx', 'C2', 'uploaded', 'legal'),
        ('raw-7', 'https://m.example/7.docx', 'C1', 'uploaded', 'legal'),
        ('clean-7', 'https://n.example/7.docx', 'C2', 'uploaded', 'legal')
    `;
    await sql`
      INSERT INTO document_corrections (raw_id, corrected_id, status, served_at) VALUES
        ('raw-1', 'clean-1', 'corrected', NOW()),
        ('raw-2', 'clean-2', 'corrected', NOW()),
        ('raw-0', 'clean-2', 'corrected', NOW()),
        ('raw-3', 'clean-3', 'skipped', NULL),
        ('raw-4', 'clean-4', 'corrected', NOW()),
        ('raw-5', 'clean-5', 'corrected', NULL),
        ('raw-6', 'clean-6', 'corrected', NOW()),
        ('raw-7', 'clean-7', 'corrected', NOW())
    `;
  });

  afterAll(async () => {
    await sql?.close();
  });

  async function outcomes() {
    const rows = await sql<{ id: string; status: string; error_message: string | null }[]>`
      SELECT id, status, error_message FROM documents ORDER BY id
    `;
    return rows.map((r) => `${r.id} ${r.status} ${r.error_message ?? ""}`.trim());
  }

  const expected = [
    "clean-1 duplicate duplicate content of raw-1",
    "clean-2 duplicate duplicate content of raw-2",
    "clean-3 uploaded",
    "clean-4 uploaded",
    "clean-5 uploaded",
    "clean-6 uploaded",
    "clean-7 duplicate duplicate content of raw-7",
    "raw-1 uploaded",
    "raw-2 uploaded",
    "raw-3 uploaded",
    "raw-4 failed",
    "raw-5 uploaded",
    "raw-6 uploaded",
    "raw-7 uploaded",
  ];

  test("keeps the raw document and marks its later clean copy a duplicate of it", async () => {
    await sql.unsafe(migration);
    expect(await outcomes()).toEqual(expected);
  });

  test("changes nothing when run again", async () => {
    await sql.unsafe(migration);
    await sql.unsafe(migration);
    expect(await outcomes()).toEqual(expected);
  });

  test("marks a copy once its correction is served and its raw document is classified", async () => {
    await sql.unsafe(migration);
    await sql`UPDATE document_corrections SET served_at = NOW() WHERE raw_id = 'raw-5'`;
    await sql`UPDATE documents SET document_type = 'legal' WHERE id = 'raw-6'`;
    await sql.unsafe(migration);
    const rows = await sql<{ id: string; status: string }[]>`
      SELECT id, status FROM documents WHERE id IN ('clean-5', 'clean-6') ORDER BY id
    `;
    expect(rows.map((r) => `${r.id} ${r.status}`)).toEqual([
      "clean-5 duplicate",
      "clean-6 duplicate",
    ]);
  });
});

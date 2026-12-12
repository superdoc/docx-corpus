import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { SQL } from "bun";

// Exercise the original cleanup and the upgrade in a scratch schema.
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
  new URL("./migrations/010_mark_corrected_copies_duplicate.sql", import.meta.url),
).text();

const automate = await Bun.file(
  new URL("./migrations/015_reconcile_corrected_copies.sql", import.meta.url),
).text();

describe.skipIf(!url)("corrected copies", () => {
  let sql: SQL;

  const schema = `corrected_copies_${process.pid}`;
  beforeAll(async () => {
    sql = new SQL({ url: databaseUrl(), max: 1 });
    await sql.unsafe(`CREATE SCHEMA ${schema}`);
    await sql.unsafe(`SET search_path TO ${schema}`);
    await sql.unsafe(await Bun.file(new URL("./schema.sql", import.meta.url)).text());
  });

  beforeEach(async () => {
    // Seed the pre-015 state so triggers cannot hide a broken backfill.
    await sql`DROP TRIGGER IF EXISTS reconcile_after_classification ON documents`;
    await sql`DROP TRIGGER IF EXISTS reconcile_after_serving ON document_corrections`;
    await sql`DROP FUNCTION IF EXISTS check_corrected_copy()`;
    await sql`DROP FUNCTION IF EXISTS reconcile_corrected_copy(text)`;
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
    await sql.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await sql.close();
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

  test("015 catches up existing copies and reconciles later changes automatically", async () => {
    await sql.unsafe(automate);
    expect(await outcomes()).toEqual(expected);
    await sql`UPDATE documents SET document_type = 'legal' WHERE id IN ('raw-5', 'clean-5')`;
    expect(await outcomes()).toContain("clean-5 uploaded");
    await sql`UPDATE document_corrections SET served_at = NOW() WHERE raw_id = 'raw-5'`;
    expect(await outcomes()).toContain("clean-5 duplicate duplicate content of raw-5");
    await sql`UPDATE documents SET document_type = 'legal' WHERE id = 'raw-6'`;
    expect(await outcomes()).toContain("clean-6 duplicate duplicate content of raw-6");
    const reconciled = await outcomes();
    await sql.unsafe(automate);
    expect(await outcomes()).toEqual(reconciled);
  });

  test("reconciles clean uploads that arrive after serving, including status changes", async () => {
    await sql.unsafe(automate);
    await sql`DELETE FROM documents WHERE id = 'clean-1'`;
    await sql`
      INSERT INTO documents (id, source_url, crawl_id, status)
      VALUES ('clean-1', 'https://example.org/new.docx', 'C3', 'uploaded')
    `;
    expect(await outcomes()).toContain("clean-1 duplicate duplicate content of raw-1");
    await sql`UPDATE documents SET status = 'uploaded', error_message = NULL WHERE id = 'clean-1'`;
    expect(await outcomes()).toContain("clean-1 duplicate duplicate content of raw-1");
  });

  test.each(["raw classification", "copy-first batch", "copy insert"])(
    "serving waits for an overlapping %s",
    async (scenario) => {
      await sql.unsafe(automate);
      if (scenario === "copy insert") {
        await sql`DELETE FROM documents WHERE id = 'clean-5'`;
      } else if (scenario === "raw classification") {
        await sql`UPDATE documents SET document_type = 'legal' WHERE id = 'clean-5'`;
      }
      const serving = new SQL({ url: databaseUrl(), max: 1 });
      try {
        await serving.unsafe(`SET search_path TO ${schema}`);
        const writer = firstRow(await serving`SELECT pg_backend_pid() AS pid`);
        const { correction } = await sql.begin(async (tx) => {
          if (scenario === "copy insert") {
            await tx`
            INSERT INTO documents (id, source_url, crawl_id, status)
            VALUES ('clean-5', 'https://example.org/copy.docx', 'C3', 'uploaded')
          `;
          } else {
            const id = scenario === "copy-first batch" ? "clean-5" : "raw-5";
            await tx`UPDATE documents SET document_type = 'legal' WHERE id = ${id}`;
          }
          const correction = serving`
          UPDATE document_corrections SET served_at = NOW() WHERE raw_id = 'raw-5'
        `.execute();

          // Wait until serving reaches the lock before allowing this writer to finish.
          const deadline = Date.now() + 2000;
          while (true) {
            const row = firstRow(
              await tx`
            SELECT pg_backend_pid() = ANY(pg_blocking_pids(${writer.pid})) AS blocked
          `,
            );
            if (row.blocked) break;
            if (Date.now() >= deadline) throw new Error("Serving never waited for the writer");
            await Bun.sleep(5);
          }
          if (scenario === "copy-first batch") {
            // Taking the raw row first in the serving transaction deadlocks here.
            await tx`UPDATE documents SET document_type = 'legal' WHERE id = 'raw-5'`;
          }
          return { correction };
        });
        await correction;
        expect(await outcomes()).toContain("clean-5 duplicate duplicate content of raw-5");
      } finally {
        await serving.close();
      }
    },
  );

  test("inserting served corrections picks the lowest uploaded raw ID", async () => {
    await sql.unsafe(automate);
    await sql`DELETE FROM document_corrections WHERE raw_id IN ('raw-3', 'raw-5')`;
    await sql`
      INSERT INTO document_corrections (raw_id, corrected_id, status, served_at)
      VALUES ('raw-5', 'clean-3', 'corrected', NOW()), ('raw-3', 'clean-3', 'corrected', NOW())
    `;
    expect(await outcomes()).toContain("clean-3 duplicate duplicate content of raw-3");
  });
});

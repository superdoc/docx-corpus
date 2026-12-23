import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { testDatabaseUrl } from "@docx-corpus/shared/test-database";
import { runMigration } from "./run-migration";

const url = testDatabaseUrl();
const MIGRATION = "022_extraction_outcome_check.sql";
const REJECTED = 'violates check constraint "extracted_or_failed"';

describe.skipIf(!url)("extracted_or_failed", () => {
  let sql: SQL;
  const schema = `extraction_outcome_${process.pid}`;

  beforeAll(async () => {
    sql = new SQL({ url: databaseUrl(), max: 1 });
    await sql.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await sql.unsafe(`CREATE SCHEMA ${schema}`);
    await sql.unsafe(`SET search_path TO ${schema}`);
    await sql.unsafe(await Bun.file(new URL("../schema.sql", import.meta.url)).text());
  });

  beforeEach(async () => {
    await sql`DELETE FROM documents`;
    await sql`ALTER TABLE documents DROP CONSTRAINT IF EXISTS extracted_or_failed`;
    await sql`
      INSERT INTO documents (id, source_url, crawl_id, status, extracted_at, extraction_error)
      VALUES
        ('extracted', 'https://a.example/1.docx', 'C1', 'uploaded', now(), NULL),
        ('failed', 'https://b.example/1.docx', 'C1', 'uploaded', NULL, 'Input document is not valid.'),
        ('pending', 'https://c.example/1.docx', 'C1', 'uploaded', NULL, NULL)
    `;
  });

  afterAll(async () => {
    await sql.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await sql.close();
  });

  const validated = async () => {
    const [row] = await sql<{ convalidated: boolean }[]>`
      SELECT convalidated FROM pg_constraint
      WHERE conrelid = 'documents'::regclass AND conname = 'extracted_or_failed'
    `;
    return row?.convalidated ?? null;
  };

  test("adds and validates the check, and a rerun changes nothing", async () => {
    await runMigration(databaseUrl(), schema, MIGRATION);
    expect(await validated()).toBe(true);
    await runMigration(databaseUrl(), schema, MIGRATION);
    expect(await validated()).toBe(true);
  });

  test("rejects a document that has both extracted_at and extraction_error", async () => {
    await runMigration(databaseUrl(), schema, MIGRATION);
    await expect(sql`
      INSERT INTO documents (id, source_url, crawl_id, status, extracted_at, extraction_error)
      VALUES ('both', 'https://d.example/1.docx', 'C1', 'uploaded', now(), 'Timeout')
    `).rejects.toThrow(REJECTED);
    await expect(
      sql`UPDATE documents SET extraction_error = 'Timeout' WHERE id = 'extracted'`,
    ).rejects.toThrow(REJECTED);
    await expect(
      sql`UPDATE documents SET extracted_at = now() WHERE id = 'failed'`,
    ).rejects.toThrow(REJECTED);
  });

  test("fails to validate while a row has both, and still rejects new ones", async () => {
    await sql`UPDATE documents SET extraction_error = 'Timeout' WHERE id = 'extracted'`;
    await expect(runMigration(databaseUrl(), schema, MIGRATION)).rejects.toThrow(
      'check constraint "extracted_or_failed" of relation "documents" is violated by some row',
    );
    expect(await validated()).toBe(false);
    await expect(
      sql`UPDATE documents SET extracted_at = now() WHERE id = 'failed'`,
    ).rejects.toThrow(REJECTED);

    await sql`UPDATE documents SET extraction_error = NULL WHERE id = 'extracted'`;
    await runMigration(databaseUrl(), schema, MIGRATION);
    expect(await validated()).toBe(true);
  });
});

function databaseUrl(): string {
  if (!url) throw new Error("TEST_DATABASE_URL is not set");
  return url;
}

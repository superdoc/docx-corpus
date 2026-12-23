import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { testDatabaseUrl } from "@docx-corpus/shared/test-database";
import { runMigration } from "./run-migration";

const url = testDatabaseUrl();
const hex = (c: string) => c.repeat(64);
const MIGRATION = "021_d_drop_document_corrections.sql";

describe.skipIf(!url)("021_d", () => {
  let sql: SQL;
  const schema = `drop_corrections_${process.pid}`;

  beforeAll(async () => {
    sql = new SQL({ url: databaseUrl(), max: 1 });
    await sql.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await sql.unsafe(`CREATE SCHEMA ${schema}`);
    await sql.unsafe(`SET search_path TO ${schema}`);
    await sql.unsafe(await Bun.file(new URL("../schema.sql", import.meta.url)).text());
  });

  beforeEach(async () => {
    await sql`DROP TABLE IF EXISTS document_corrections`;
    await sql`DELETE FROM documents`;
    await sql`
      CREATE TABLE document_corrections (
        raw_id TEXT PRIMARY KEY,
        corrected_id TEXT,
        status TEXT NOT NULL,
        served_at TIMESTAMPTZ
      )
    `;
    await sql`
      INSERT INTO documents (id, source_url, crawl_id, status, served_sha256) VALUES
        (${hex("1")}, 'https://a.example/1.docx', 'C1', 'uploaded', ${hex("2")}),
        (${hex("3")}, 'https://b.example/1.docx', 'C1', 'uploaded', ${hex("3")}),
        (${hex("4")}, 'https://c.example/1.docx', 'C1', 'uploaded', ${hex("4")}),
        ('dup-1', 'https://d.example/1.docx', 'C1', 'duplicate', NULL)
    `;
    await sql`
      INSERT INTO document_corrections (raw_id, corrected_id, status, served_at) VALUES
        (${hex("1")}, ${hex("2")}, 'corrected', NOW()),
        (${hex("3")}, NULL, 'already_clean', NULL)
    `;
  });

  afterAll(async () => {
    await sql.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await sql.close();
  });

  const table = async () => {
    const [row] = await sql<{ name: string | null }[]>`
      SELECT to_regclass('document_corrections')::text AS name
    `;
    return row?.name ?? null;
  };

  test("refuses, keeping the table, while a correction is stored but not served", async () => {
    await sql`
      INSERT INTO document_corrections (raw_id, corrected_id, status) VALUES
        (${hex("4")}, ${hex("5")}, 'corrected')
    `;
    await expect(runMigration(databaseUrl(), schema, MIGRATION)).rejects.toThrow(
      "1 corrections are stored but not served",
    );
    expect(await table()).toBe("document_corrections");
  });

  test("refuses, keeping the table, while a served_sha256 disagrees with it", async () => {
    await sql`UPDATE documents SET served_sha256 = id WHERE id = ${hex("1")}`;
    await expect(runMigration(databaseUrl(), schema, MIGRATION)).rejects.toThrow(
      "1 documents have a served_sha256 that disagrees with document_corrections",
    );
    expect(await table()).toBe("document_corrections");
  });

  test("drops the table when they agree, and a rerun changes nothing", async () => {
    await runMigration(databaseUrl(), schema, MIGRATION);
    expect(await table()).toBeNull();
    await runMigration(databaseUrl(), schema, MIGRATION);
    expect(await table()).toBeNull();
  });
});

function databaseUrl(): string {
  if (!url) throw new Error("TEST_DATABASE_URL is not set");
  return url;
}

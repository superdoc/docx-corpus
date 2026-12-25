import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { testDatabaseUrl } from "@docx-corpus/shared/test-database";
import { runMigration } from "./run-migration";

const url = testDatabaseUrl();
const MIGRATION = "039_retry_misread_common_crawl.sql";
const NOT_ZIP = "Not a valid ZIP file (wrong magic bytes)";
const LABELLED = "File is truncated: Common Crawl cut the record short (WARC-Truncated: length)";

describe.skipIf(!url)("039", () => {
  let sql: SQL;
  const schema = `retry_misread_common_crawl_${process.pid}`;

  beforeAll(async () => {
    sql = new SQL({ url: databaseUrl(), max: 1 });
    await sql.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await sql.unsafe(`CREATE SCHEMA ${schema}`);
    await sql.unsafe(`SET search_path TO ${schema}`);
    await sql.unsafe(await Bun.file(new URL("../schema.sql", import.meta.url)).text());
  });

  afterAll(async () => {
    await sql.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await sql.close();
  });

  test("makes only the misread rejections retryable, and a rerun changes nothing", async () => {
    const rejected: [id: string, crawl: string, error: string][] = [
      ["failed-crlf", "CC-MAIN-2018-34", NOT_ZIP],
      ["failed-label-2017", "CC-MAIN-2017-39", LABELLED],
      ["failed-label-2018", "CC-MAIN-2018-05", LABELLED],
      ["failed-label-2021", "CC-MAIN-2021-43", LABELLED],
      ["failed-not-zip-elsewhere", "CC-MAIN-2018-30", NOT_ZIP],
      ["failed-other-reason", "CC-MAIN-2018-34", "File too small to be valid docx"],
      ["f".repeat(64), "CC-MAIN-2018-34", NOT_ZIP],
    ];
    for (const [id, crawl, error] of rejected) {
      await sql`
        INSERT INTO documents (id, source_url, crawl_id, status, error_message, is_valid_docx, served_sha256)
        VALUES (${id}, ${`https://a.example/${id}.docx`}, ${crawl}, 'failed', ${error}, false,
                ${id.startsWith("failed-") ? null : id})`;
    }
    const retryable = async () => {
      const found = await sql<{ id: string }[]>`
        SELECT id FROM documents WHERE is_valid_docx IS NULL ORDER BY id`;
      return found.map(({ id }) => id);
    };

    await runMigration(databaseUrl(), schema, MIGRATION);
    expect(await retryable()).toEqual(["failed-crlf", "failed-label-2017", "failed-label-2018"]);

    await runMigration(databaseUrl(), schema, MIGRATION);
    expect(await retryable()).toEqual(["failed-crlf", "failed-label-2017", "failed-label-2018"]);
  });
});

function databaseUrl(): string {
  if (!url) throw new Error("TEST_DATABASE_URL is not set");
  return url;
}

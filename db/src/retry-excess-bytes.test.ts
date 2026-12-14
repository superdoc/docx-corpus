import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { testDatabaseUrl } from "@docx-corpus/shared/test-database";
import { runMigration } from "./run-migration";

const url = testDatabaseUrl();
const MIGRATION = "036_retry_excess_bytes.sql";
const hex = (c: string) => c.repeat(64);
const EXCESS = "File is corrupt: unexpected bytes after the zip archive";
const QUARANTINED = "stored file is corrupt: unexpected bytes after the zip archive";

describe.skipIf(!url)("036", () => {
  let sql: SQL;
  const schema = `retry_excess_bytes_${process.pid}`;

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

  test("makes only rejections for bytes after the archive retryable, leaves backfilled captures to the backfill, and a rerun changes nothing", async () => {
    await sql`
      INSERT INTO documents (id, source_url, crawl_id, status, error_message, is_valid_docx, served_sha256)
      VALUES
        ('failed-excess', 'https://a.example/1.docx', 'CC-MAIN-2024-10', 'failed', ${EXCESS}, false, NULL),
        ('failed-legacy', 'https://a.example/2.docx', 'CC-MAIN-2024-10', 'failed',
         'Invalid docx: unexpected bytes after the zip archive', false, NULL),
        ('failed-crc', 'https://a.example/3.docx', 'CC-MAIN-2024-10', 'failed',
         'File is corrupt: zip integrity check failed', false, NULL),
        (${hex("1")}, 'https://a.example/4.docx', 'CC-MAIN-2024-10', 'failed', ${QUARANTINED}, false, ${hex("1")})
    `;
    await sql`
      INSERT INTO captures (source, collection, item_key, outcome, failure_reason, error_detail,
                            publishable, attempts, locator)
      VALUES
        ('eot', '2024', 'excess', 'failed', 'invalid_excess_bytes', ${EXCESS}, true, 1, '{"v": 1}'),
        ('commoncrawl', 'CC-MAIN-2024-10', 'backfilled', 'failed', 'invalid_excess_bytes',
         ${EXCESS}, true, 1, NULL),
        ('eot', '2024', 'crc', 'failed', 'invalid_integrity',
         'File is corrupt: zip integrity check failed', true, 1, '{"v": 1}')
    `;
    const documents = () =>
      sql<{ id: string; is_valid_docx: boolean | null }[]>`
        SELECT id, is_valid_docx FROM documents ORDER BY id`;
    const captures = () =>
      sql<{ item_key: string; failure_reason: string }[]>`
        SELECT item_key, failure_reason FROM captures ORDER BY item_key`;

    await runMigration(databaseUrl(), schema, MIGRATION);
    const after = { documents: await documents(), captures: await captures() };
    expect(after).toEqual({
      documents: [
        { id: hex("1"), is_valid_docx: false },
        { id: "failed-crc", is_valid_docx: false },
        { id: "failed-excess", is_valid_docx: null },
        { id: "failed-legacy", is_valid_docx: null },
      ],
      captures: [
        { item_key: "backfilled", failure_reason: "invalid_excess_bytes" },
        { item_key: "crc", failure_reason: "invalid_integrity" },
        { item_key: "excess", failure_reason: "legacy_unclassified_valid" },
      ],
    });

    await runMigration(databaseUrl(), schema, MIGRATION);
    expect({ documents: await documents(), captures: await captures() }).toEqual(after);
  });
});

function databaseUrl(): string {
  if (!url) throw new Error("TEST_DATABASE_URL is not set");
  return url;
}

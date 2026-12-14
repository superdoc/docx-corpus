import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { testDatabaseUrl } from "@docx-corpus/shared/test-database";
import { runMigration } from "./run-migration";

const url = testDatabaseUrl();
const MIGRATION = "028_access_guestbook_required.sql";
const hex = (c: string) => c.repeat(64);
const GUESTBOOK =
  "skipped: file 2968911 on dataverse.harvard.edu needs a guestbook response, which the corpus does not submit (You may not download this file without the required Guestbook response for guestbookID 193.)";

interface Row {
  item_key: string;
  failure_reason: string | null;
  attempts: number;
}

describe.skipIf(!url)("028", () => {
  let sql: SQL;
  const schema = `access_guestbook_required_${process.pid}`;

  beforeAll(async () => {
    sql = new SQL({ url: databaseUrl(), max: 1 });
    await sql.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await sql.unsafe(`CREATE SCHEMA ${schema}`);
    await sql.unsafe(`SET search_path TO ${schema}`);
    await sql.unsafe(await Bun.file(new URL("../schema.sql", import.meta.url)).text());
    await sql`DELETE FROM failure_reasons WHERE code = 'access_guestbook_required'`;
  });

  afterAll(async () => {
    await sql.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await sql.close();
  });

  test("relabels only Dataverse guestbook refusals, changes no document, and a rerun changes nothing", async () => {
    await sql`
      INSERT INTO documents (id, source_url, crawl_id, status, served_sha256, visibility)
      VALUES (${hex("1")}, 'https://a.example/1.docx', 'dataverse/h', 'uploaded', ${hex("1")}, 'public')
    `;
    await sql`
      INSERT INTO captures (source, collection, item_key, outcome, failure_reason, error_detail,
                            document_id, sha256, publishable, attempts)
      VALUES
        ('dataverse', 'h', 'guestbook', 'failed', 'warc_forbidden', ${GUESTBOOK}, NULL, NULL, true, 2),
        ('dataverse', 'h', 'forbidden', 'failed', 'warc_forbidden',
         'HTTP 403 for file 1 on dataverse.harvard.edu', NULL, NULL, true, 1),
        ('zenodo', 'h', 'elsewhere', 'failed', 'warc_forbidden', ${GUESTBOOK}, NULL, NULL, true, 1),
        ('dataverse', 'h', 'stored', 'stored', NULL, NULL, ${hex("1")}, ${hex("1")}, true, 1)
    `;
    const captures = () =>
      sql<Row[]>`SELECT item_key, failure_reason, attempts FROM captures ORDER BY item_key`;
    const before = await captures();

    await runMigration(databaseUrl(), schema, MIGRATION);
    const after = await captures();
    expect(after).toEqual(
      before.map((row) =>
        row.item_key === "guestbook"
          ? { ...row, failure_reason: "access_guestbook_required" }
          : row,
      ),
    );
    expect(
      await sql<
        { category: string; retryable: boolean }[]
      >`SELECT category, retryable FROM failure_reasons WHERE code = 'access_guestbook_required'`,
    ).toEqual([{ category: "fetch", retryable: false }]);
    expect(
      await sql<{ id: string; visibility: string }[]>`SELECT id, visibility FROM documents`,
    ).toEqual([{ id: hex("1"), visibility: "public" }]);

    await runMigration(databaseUrl(), schema, MIGRATION);
    expect(await captures()).toEqual(after);
  });
});

function databaseUrl(): string {
  if (!url) throw new Error("TEST_DATABASE_URL is not set");
  return url;
}

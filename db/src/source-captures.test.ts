import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { testDatabaseUrl } from "@docx-corpus/shared/test-database";
import { runMigration } from "./run-migration";

const url = testDatabaseUrl();
const hex = (c: string) => c.repeat(64);
const MIGRATION = "025_source_captures.sql";
const DIGEST = "A".repeat(32);
const NEW_TABLES = `
  DROP VIEW IF EXISTS publishable_documents, publishing_captures;
  DROP TABLE IF EXISTS captures, removals, source_collections, removed_urls;
`;

describe.skipIf(!url)("025", () => {
  let sql: SQL;
  const schema = `source_captures_${process.pid}`;
  const migrate = () => runMigration(databaseUrl(), schema, MIGRATION);
  const columns = async (table: string) =>
    (
      await sql<{ name: string }[]>`
        SELECT attname AS name FROM pg_attribute
        WHERE attrelid = to_regclass(${table}) AND attnum > 0 AND NOT attisdropped
        ORDER BY attnum
      `
    ).map((r) => r.name);
  const codes = async () =>
    (
      await sql<{ code: string }[]>`
        SELECT code FROM failure_reasons
        WHERE code IN ('invalid_too_large', 'invalid_inflate_limit', 'checksum_mismatch')
      `
    ).length;
  const at024 = async () => {
    await sql.unsafe(NEW_TABLES);
    await sql`DELETE FROM failure_reasons WHERE code IN ('invalid_too_large', 'invalid_inflate_limit', 'checksum_mismatch')`;
    await runMigration(databaseUrl(), schema, "024_captures.sql");
  };

  beforeAll(async () => {
    sql = new SQL({ url: databaseUrl(), max: 1 });
    await sql.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await sql.unsafe(`CREATE SCHEMA ${schema}`);
    await sql.unsafe(`SET search_path TO ${schema}`);
    await sql.unsafe(await Bun.file(new URL("../schema.sql", import.meta.url)).text());
  });

  beforeEach(async () => {
    await sql.unsafe(NEW_TABLES);
    await sql`DELETE FROM documents`;
    await migrate();
    await sql`
      INSERT INTO documents (id, source_url, crawl_id, status, served_sha256) VALUES
        (${hex("1")}, 'https://a.example/1.docx', 'C1', 'uploaded', ${hex("1")}),
        (${hex("2")}, 'https://a.example/1.docx', 'C1', 'uploaded', ${hex("2")}),
        (${hex("3")}, 'https://b.example/3.docx', 'C1', 'uploaded', ${hex("3")})
    `;
  });

  afterAll(async () => {
    await sql.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await sql.close();
  });

  test("replaces 024's empty tables, and adds the failure codes", async () => {
    await at024();
    expect(await columns("captures")).toContain("crawl_id");
    expect(await codes()).toBe(0);
    await migrate();
    expect(await columns("captures")).toContain("item_key");
    expect(await columns("removed_urls")).toEqual([]);
    expect(await columns("removals")).toContain("match");
    expect(await columns("source_collections")).toContain("cursor");
    expect(await codes()).toBe(3);
  });

  test("refuses, changing nothing, while 024's captures or removed_urls has a row", async () => {
    await at024();
    await sql`INSERT INTO captures (crawl_id, source_url, outcome) VALUES ('C1', 'https://a.example/1.docx', 'seen_url')`;
    await expect(migrate()).rejects.toThrow("captures has rows");
    expect(await columns("captures")).toContain("crawl_id");
    expect(await columns("removed_urls")).toContain("source_url");
    expect(await codes()).toBe(0);
    await sql`DELETE FROM captures`;
    await sql`INSERT INTO removed_urls (source_url, reason, removed_at) VALUES ('https://a.example/1.docx', 'Owner request', NOW())`;
    await expect(migrate()).rejects.toThrow("removed_urls has rows");
    expect(await columns("captures")).toContain("crawl_id");
  });

  test("stops, changing nothing, on a database without 024's documents columns", async () => {
    await sql.unsafe("ALTER TABLE documents RENAME COLUMN canonical_id TO canonical_gone");
    try {
      await sql.unsafe(NEW_TABLES);
      await expect(migrate()).rejects.toThrow("run migration 024 first");
      expect(await columns("captures")).toEqual([]);
    } finally {
      await sql.unsafe("ALTER TABLE documents RENAME COLUMN canonical_gone TO canonical_id");
    }
  });

  test("runs on a database without 024's tables, and a rerun keeps the rows written since", async () => {
    await sql.unsafe(NEW_TABLES);
    await migrate();
    await sql`
      INSERT INTO captures (source, collection, item_key, outcome, publishable)
      VALUES ('pmc', 'c1', 'k', 'skipped', false)
    `;
    await sql`INSERT INTO source_collections (source, collection, version) VALUES ('pmc', 'c1', 1)`;
    await migrate();
    expect(await sql`SELECT FROM captures`).toHaveLength(1);
    expect(await sql`SELECT FROM source_collections`).toHaveLength(1);
  });

  test("keeps each file stored under one item, and one row without a file", async () => {
    const stored = (id: string) => sql`
      INSERT INTO captures (source, collection, item_key, outcome, document_id, sha256, publishable)
      VALUES ('commoncrawl', 'C1', md5('https://a.example/1.docx'), 'stored', ${id}, ${id}, true)
    `;
    const failed = () => sql`
      INSERT INTO captures (source, collection, item_key, outcome, failure_reason, publishable)
      VALUES ('commoncrawl', 'C1', md5('https://a.example/1.docx'), 'failed', 'warc_network', true)
    `;
    await stored(hex("1"));
    await stored(hex("2"));
    await failed();
    await expect(failed()).rejects.toThrow("one_capture_per_document");
    expect(await sql`SELECT FROM captures`).toHaveLength(3);
  });

  test("names a stored capture's file by the SHA-256 of what it fetched", async () => {
    const stored = (documentId: string | null, sha256: string | null) => sql`
      INSERT INTO captures (source, collection, item_key, outcome, document_id, sha256, publishable)
      VALUES ('pmc', 'c1', ${crypto.randomUUID()}, 'stored', ${documentId}, ${sha256}, true)
    `;
    await stored(hex("1"), hex("1"));
    await expect(stored(hex("1"), null)).rejects.toThrow("stored_has_document");
    await expect(stored(null, hex("1"))).rejects.toThrow("stored_has_document");
    await expect(stored(hex("1"), hex("2"))).rejects.toThrow("stored_has_document");
  });

  test("checks a Common Crawl locator is a whole WARC record with a CDX digest", async () => {
    const capture = (locator: Record<string, unknown>) => sql`
      INSERT INTO captures (source, collection, item_key, outcome, publishable, locator)
      VALUES ('commoncrawl', 'C1', ${crypto.randomUUID()}, 'skipped', true, ${locator})
    `;
    const whole = { v: 1, filename: "f.warc.gz", offset: 10, length: 20, digest: DIGEST };
    await capture(whole);
    await capture({ ...whole, offset: Number.MAX_SAFE_INTEGER });
    await expect(capture({ ...whole, digest: "sha1:abc" })).rejects.toThrow("valid_cdx_digest");
    for (const broken of [
      { v: 1, filename: "f.warc.gz", digest: DIGEST },
      { ...whole, offset: -1 },
      { ...whole, length: 2.5 },
      { ...whole, offset: Number.MAX_SAFE_INTEGER + 1 },
      { ...whole, offset: "10" },
      { ...whole, filename: 3 },
    ]) {
      await expect(capture(broken)).rejects.toThrow("whole_warc_locator");
    }
    await expect(capture({ ...whole, v: "1" })).rejects.toThrow("valid_capture_locator");
    await expect(
      capture({ filename: "f.warc.gz", offset: 1, length: 2, digest: DIGEST }),
    ).rejects.toThrow("valid_capture_locator");
    const [row] = await sql<{ cdx_digest: string }[]>`
      SELECT cdx_digest FROM captures WHERE cdx_digest IS NOT NULL
    `;
    expect(row?.cdx_digest).toBe(DIGEST);
  });

  test("publishes a document with a publishable capture that was not taken down", async () => {
    const capture = (id: string, item: string, publishable: boolean, url: string) => sql`
      INSERT INTO captures (source, collection, item_key, outcome, document_id, sha256,
                            publishable, source_url)
      VALUES ('zenodo', 'records', ${item}, 'stored', ${id}, ${id}, ${publishable}, ${url})
    `;
    const published = async () =>
      (await sql<{ id: string }[]>`SELECT id FROM publishable_documents ORDER BY id`).map(
        (r) => r.id,
      );
    await capture(hex("1"), "a", false, "https://z.example/a");
    await capture(hex("2"), "b", true, "https://z.example/b");
    await capture(hex("3"), "c", true, "https://z.example/c");
    await sql`
      INSERT INTO documents (id, source_url, crawl_id, status, served_sha256)
      VALUES (${hex("4")}, 'https://z.example/d', 'C1', 'uploaded', ${hex("5")})
    `;
    await capture(hex("4"), "d", true, "https://z.example/d");
    await sql`
      INSERT INTO captures (source, collection, item_key, outcome, document_id, publishable, source_url)
      VALUES ('zenodo', 'records', 'a2', 'duplicate', ${hex("1")}, true, 'https://z.example/a2')
    `;
    expect(await published()).toEqual([hex("1"), hex("2"), hex("3"), hex("4")]);
    await sql`INSERT INTO removals (match, value, reason) VALUES ('url', 'https://z.example/a2', 'Author request')`;
    await sql`INSERT INTO removals (match, source, value, reason) VALUES ('item', 'zenodo', 'b', 'Owner request')`;
    await sql`INSERT INTO removals (match, value, reason) VALUES ('content', ${hex("3")}, 'Owner request')`;
    await sql`INSERT INTO removals (match, value, reason) VALUES ('content', ${hex("5")}, 'Owner request')`;
    expect(await published()).toEqual([]);
  });

  test("names each removal once, an item's with its source", async () => {
    const removal = (match: string, source: string | null, value: string) => sql`
      INSERT INTO removals (match, source, value, reason) VALUES (${match}, ${source}, ${value}, 'x')
    `;
    await removal("url", null, "https://a.example/1.docx");
    await expect(removal("url", null, "https://a.example/1.docx")).rejects.toThrow("one_removal");
    await expect(removal("item", null, "k")).rejects.toThrow("item_removal_names_its_source");
    await expect(removal("content", null, "not-a-hash")).rejects.toThrow(
      "content_removal_is_a_sha256",
    );
  });
});

function databaseUrl(): string {
  if (!url) throw new Error("TEST_DATABASE_URL is not set");
  return url;
}

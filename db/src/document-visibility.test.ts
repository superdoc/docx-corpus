import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { testDatabaseUrl } from "@docx-corpus/shared/test-database";
import { runMigration } from "./run-migration";

const url = testDatabaseUrl();
const hex = (c: string) => c.repeat(64);
const MIGRATION = "026_document_visibility.sql";
const AT_025 = `
  DELETE FROM removals;
  DELETE FROM captures;
  DROP TRIGGER IF EXISTS unpublish_removed_documents ON removals;
  DROP FUNCTION IF EXISTS unpublish_removed_documents();
  DROP INDEX IF EXISTS idx_documents_public_catalog;
  DROP INDEX IF EXISTS idx_documents_private;
  ALTER TABLE documents DROP COLUMN IF EXISTS visibility;
`;

describe.skipIf(!url)("026", () => {
  let sql: SQL;
  const schema = `document_visibility_${process.pid}`;
  const migrate = () => runMigration(databaseUrl(), schema, MIGRATION);
  const storage = async () => {
    const [row] = await sql<{ relfilenode: string }[]>`
      SELECT relfilenode::text FROM pg_class WHERE oid = to_regclass('documents')
    `;
    return row?.relfilenode;
  };
  const validIndexes = async () =>
    (
      await sql<{ name: string }[]>`
        SELECT c.relname AS name FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
        WHERE i.indrelid = to_regclass('documents') AND i.indisvalid
          AND c.relname IN ('idx_documents_public_catalog', 'idx_documents_private')
        ORDER BY c.relname
      `
    ).map((r) => r.name);

  beforeAll(async () => {
    sql = new SQL({ url: databaseUrl(), max: 1 });
    await sql.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await sql.unsafe(`CREATE SCHEMA ${schema}`);
    await sql.unsafe(`SET search_path TO ${schema}`);
    await sql.unsafe(await Bun.file(new URL("../schema.sql", import.meta.url)).text());
  });

  beforeEach(async () => {
    await sql.unsafe(AT_025);
    await sql`DELETE FROM documents`;
    await sql`
      INSERT INTO documents (
        id, source_url, crawl_id, status, served_sha256, document_type, removed_at, removal_reason
      ) VALUES
        (${hex("1")}, 'https://a.example/1.docx', 'C1', 'uploaded', ${hex("1")}, 'legal', NULL, NULL),
        (${hex("2")}, 'https://a.example/2.docx', 'C1', 'removed', ${hex("2")}, NULL, NOW(), 'x')
    `;
  });

  afterAll(async () => {
    await sql.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await sql.close();
  });

  test("makes every existing row public without rewriting the table", async () => {
    const before = await storage();
    await migrate();
    expect(await storage()).toBe(before);
    expect(
      await sql<
        { id: string; visibility: string }[]
      >`SELECT id, visibility FROM documents ORDER BY id`,
    ).toEqual([
      { id: hex("1"), visibility: "public" },
      { id: hex("2"), visibility: "public" },
    ]);
    expect(await validIndexes()).toEqual(["idx_documents_private", "idx_documents_public_catalog"]);
  });

  test("accepts public and private only, and validates the check", async () => {
    await migrate();
    const [check] = await sql<{ convalidated: boolean }[]>`
      SELECT convalidated FROM pg_constraint
      WHERE conrelid = to_regclass('documents') AND conname = 'valid_visibility'
    `;
    expect(check).toEqual({ convalidated: true });
    await sql`UPDATE documents SET visibility = 'private' WHERE id = ${hex("1")}`;
    await expect(
      sql`UPDATE documents SET visibility = 'hidden' WHERE id = ${hex("1")}`,
    ).rejects.toThrow("valid_visibility");
    await expect(
      sql`UPDATE documents SET visibility = NULL WHERE id = ${hex("1")}`,
    ).rejects.toThrow("visibility");
  });

  test("a rerun keeps the private rows written since and rebuilds a missing index", async () => {
    await migrate();
    await sql`UPDATE documents SET visibility = 'private' WHERE id = ${hex("1")}`;
    await sql`DROP INDEX idx_documents_private`;
    await migrate();
    expect(
      await sql<{ id: string }[]>`SELECT id FROM documents WHERE visibility = 'private'`,
    ).toEqual([{ id: hex("1") }]);
    expect(await validIndexes()).toEqual(["idx_documents_private", "idx_documents_public_catalog"]);
  });

  describe("a removal", () => {
    const visibility = async () =>
      Object.fromEntries(
        (
          await sql<{ id: string; visibility: string }[]>`
            SELECT id, visibility FROM documents WHERE status = 'uploaded' ORDER BY id
          `
        ).map((r) => [r.id, r.visibility]),
      );
    const capture = (id: string, item: string, publishable: boolean, url: string) => sql`
      INSERT INTO captures (source, collection, item_key, outcome, document_id, sha256,
                            publishable, source_url)
      VALUES ('pmc', 'c1', ${item}, ${item === "dup" ? "duplicate" : "stored"}, ${id},
              ${item === "dup" ? null : id}, ${publishable}, ${url})
    `;
    const removal = (match: string, source: string | null, value: string) => sql`
      INSERT INTO removals (match, source, value, reason) VALUES (${match}, ${source}, ${value}, 'x')
    `;

    beforeEach(async () => {
      await migrate();
      await sql`
        INSERT INTO documents (id, source_url, crawl_id, status, served_sha256) VALUES
          (${hex("3")}, 'https://p.example/3', 'pmc/c1', 'uploaded', ${hex("3")}),
          (${hex("4")}, 'https://p.example/4', 'pmc/c1', 'uploaded', ${hex("4")}),
          (${hex("5")}, 'https://p.example/5', 'pmc/c1', 'uploaded', ${hex("5")})
      `;
      await capture(hex("3"), "a", true, "https://p.example/3");
      await capture(hex("4"), "b", true, "https://p.example/4");
      await capture(hex("4"), "dup", true, "https://p.example/4-copy");
      await capture(hex("5"), "c", false, "https://p.example/5");
    });

    test("of an item makes its only publishable document private", async () => {
      await removal("item", "pmc", "a");
      expect(await visibility()).toMatchObject({ [hex("3")]: "private", [hex("4")]: "public" });
    });

    test("of a URL leaves public a document another capture still publishes", async () => {
      await removal("url", null, "https://p.example/4");
      expect(await visibility()).toMatchObject({ [hex("4")]: "public" });
      await removal("url", null, "https://p.example/4-copy");
      expect(await visibility()).toMatchObject({ [hex("4")]: "private" });
    });

    test("of content makes a document private even without captures", async () => {
      await removal("content", null, hex("1"));
      await removal("content", null, hex("4"));
      expect(await visibility()).toEqual({
        [hex("1")]: "private",
        [hex("3")]: "public",
        [hex("4")]: "private",
        [hex("5")]: "public",
      });
    });

    test("of something no document came from changes nothing", async () => {
      await removal("item", "zenodo", "a");
      await removal("url", null, "https://p.example/none");
      expect(Object.values(await visibility())).toEqual(["public", "public", "public", "public"]);
    });
  });
});

function databaseUrl(): string {
  if (!url) throw new Error("TEST_DATABASE_URL is not set");
  return url;
}

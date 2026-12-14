import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { testDatabaseUrl } from "@docx-corpus/shared/test-database";
import { runMigration } from "./run-migration";

const url = testDatabaseUrl();
const hex = (c: string) => c.repeat(64);
const MIGRATION = "033_publishing_sources.sql";
const BEFORE_033 = `
  DROP TRIGGER IF EXISTS refresh_inserted_capture_sources ON captures;
  DROP TRIGGER IF EXISTS refresh_updated_capture_sources ON captures;
  DROP TRIGGER IF EXISTS refresh_deleted_capture_sources ON captures;
  DROP TRIGGER IF EXISTS refresh_inserted_removal_sources ON removals;
  DROP TRIGGER IF EXISTS refresh_deleted_removal_sources ON removals;
  DROP FUNCTION IF EXISTS refresh_inserted_capture_sources(), refresh_updated_capture_sources(),
    refresh_deleted_capture_sources(), refresh_inserted_removal_sources(),
    refresh_deleted_removal_sources(), refresh_publishing_sources(TEXT[]);
  CREATE OR REPLACE VIEW publishable_documents AS
  SELECT d.id FROM documents d
  WHERE d.status = 'uploaded'
    AND NOT EXISTS (
      SELECT FROM removals r
      WHERE r.match = 'content' AND r.source IS NULL AND r.value IN (d.id, d.served_sha256)
    )
    AND EXISTS (
      SELECT FROM captures c
      WHERE c.document_id = d.id AND c.publishable AND c.outcome IN ('stored', 'duplicate')
        AND NOT EXISTS (
          SELECT FROM removals r
          WHERE (r.match = 'url' AND r.url_hash = c.url_hash AND r.value = c.source_url)
             OR (r.match = 'item' AND r.source = c.source AND r.value = c.item_key)
        )
    );
  DROP VIEW IF EXISTS publishing_captures;
  ALTER TABLE documents DROP COLUMN IF EXISTS publishing_sources;
`;

describe.skipIf(!url)("033", () => {
  let sql: SQL;
  const schema = `publishing_sources_${process.pid}`;
  const migrate = () => runMigration(databaseUrl(), schema, MIGRATION);
  const sources = async () =>
    Object.fromEntries(
      (
        await sql<{ id: string; publishing_sources: string[] | null }[]>`
          SELECT id, publishing_sources FROM documents ORDER BY id
        `
      ).map((r) => [r.id, r.publishing_sources]),
    );
  const document = (id: string, crawlId: string) => sql`
    INSERT INTO documents (id, source_url, crawl_id, status, served_sha256)
    VALUES (${id}, ${`https://d.example/${id.slice(0, 1)}`}, ${crawlId}, 'uploaded', ${id})
  `;
  const capture = (
    source: string,
    item: string,
    outcome: "stored" | "duplicate",
    id: string,
    publishable: boolean,
  ) => sql`
    INSERT INTO captures (source, collection, item_key, outcome, document_id, sha256, publishable,
                          source_url)
    VALUES (${source}, 'c1', ${item}, ${outcome}, ${id}, ${outcome === "stored" ? id : null},
            ${publishable}, ${`https://${source}.example/${item}`})
  `;
  const removal = (match: string, source: string | null, value: string) => sql`
    INSERT INTO removals (match, source, value, reason) VALUES (${match}, ${source}, ${value}, 'x')
  `;

  beforeAll(async () => {
    sql = new SQL({ url: databaseUrl(), max: 1 });
    await sql.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await sql.unsafe(`CREATE SCHEMA ${schema}`);
    await sql.unsafe(`SET search_path TO ${schema}`);
    await sql.unsafe(await Bun.file(new URL("../schema.sql", import.meta.url)).text());
  });

  beforeEach(async () => {
    await sql`DELETE FROM removals`;
    await sql`DELETE FROM captures`;
    await sql`DELETE FROM documents`;
    await sql.unsafe(BEFORE_033);
  });

  afterAll(async () => {
    await sql.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await sql.close();
  });

  test("sets the documents that already have captures, leaves the rest NULL, and reruns", async () => {
    await document(hex("1"), "CC-MAIN-2024-10");
    await document(hex("2"), "pmc/c1");
    await document(hex("3"), "zenodo/c1");
    await capture("pmc", "a", "stored", hex("2"), false);
    await capture("zenodo", "b", "duplicate", hex("2"), true);
    await capture("zenodo", "c", "stored", hex("3"), true);
    await document(hex("4"), "pmc/c1");
    await capture("pmc", "d", "duplicate", hex("4"), false);
    await capture("zenodo", "e", "duplicate", hex("4"), true);
    await migrate();
    const expected = {
      [hex("1")]: null,
      [hex("2")]: ["zenodo"],
      [hex("3")]: ["zenodo"],
      [hex("4")]: ["zenodo"],
    };
    expect(await sources()).toEqual(expected);
    await migrate();
    expect(await sources()).toEqual(expected);
  });

  describe("once migrated", () => {
    beforeEach(migrate);

    test("a private PubMed Central file is published by the Zenodo copy of it", async () => {
      await document(hex("2"), "pmc/c1");
      await capture("pmc", "a", "stored", hex("2"), false);
      expect(await sources()).toEqual({ [hex("2")]: [] });
      await capture("zenodo", "b", "duplicate", hex("2"), true);
      expect(await sources()).toEqual({ [hex("2")]: ["zenodo"] });
    });

    test("a row whose stored capture is not recorded keeps its crawl ID's source", async () => {
      await document(hex("1"), "CC-MAIN-2024-10");
      await capture("zenodo", "b", "duplicate", hex("1"), true);
      expect(await sources()).toEqual({ [hex("1")]: ["commoncrawl", "zenodo"] });
      await capture("commoncrawl", "u", "stored", hex("1"), true);
      expect(await sources()).toEqual({ [hex("1")]: ["commoncrawl", "zenodo"] });
    });

    test("a source-run row whose stored capture is not recorded never falls back to its source", async () => {
      await document(hex("4"), "pmc/c1");
      await capture("pmc", "d", "duplicate", hex("4"), false);
      expect(await sources()).toEqual({ [hex("4")]: [] });
      await capture("zenodo", "e", "duplicate", hex("4"), true);
      expect(await sources()).toEqual({ [hex("4")]: ["zenodo"] });
    });

    test("a URL or item removal drops its source until the removal is deleted", async () => {
      await document(hex("1"), "CC-MAIN-2024-10");
      await capture("commoncrawl", "u", "stored", hex("1"), true);
      await capture("zenodo", "b", "duplicate", hex("1"), true);
      await removal("url", null, "https://commoncrawl.example/u");
      expect(await sources()).toEqual({ [hex("1")]: ["zenodo"] });
      await removal("item", "zenodo", "b");
      expect(await sources()).toEqual({ [hex("1")]: [] });
      await sql`DELETE FROM removals WHERE match = 'url'`;
      expect(await sources()).toEqual({ [hex("1")]: ["commoncrawl"] });
    });

    test("a removal of something no capture came from changes nothing", async () => {
      await document(hex("1"), "CC-MAIN-2024-10");
      await removal("url", null, "https://d.example/1");
      await removal("content", null, hex("1"));
      expect(await sources()).toEqual({ [hex("1")]: null });
    });

    test("updating or deleting a capture refreshes its documents", async () => {
      await document(hex("2"), "pmc/c1");
      await document(hex("3"), "zenodo/c1");
      await capture("pmc", "a", "stored", hex("2"), true);
      await capture("zenodo", "b", "stored", hex("3"), true);
      await capture("zenodo", "x", "duplicate", hex("2"), true);
      expect(await sources()).toEqual({ [hex("2")]: ["pmc", "zenodo"], [hex("3")]: ["zenodo"] });
      await sql`UPDATE captures SET publishable = false WHERE item_key = 'a'`;
      expect(await sources()).toEqual({ [hex("2")]: ["zenodo"], [hex("3")]: ["zenodo"] });
      await sql`UPDATE captures SET document_id = ${hex("3")} WHERE item_key = 'x'`;
      expect(await sources()).toEqual({ [hex("2")]: [], [hex("3")]: ["zenodo"] });
      await sql`DELETE FROM captures WHERE item_key = 'b'`;
      expect(await sources()).toEqual({ [hex("2")]: [], [hex("3")]: ["zenodo"] });
      await sql`DELETE FROM captures WHERE item_key = 'x'`;
      expect(await sources()).toEqual({ [hex("2")]: [], [hex("3")]: [] });
    });
  });
});

function databaseUrl(): string {
  if (!url) throw new Error("TEST_DATABASE_URL is not set");
  return url;
}

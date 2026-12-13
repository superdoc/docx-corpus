import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { backfillServedSha256 } from "../apps/cli/commands/served-sha256";
import { testDatabaseUrl } from "../packages/shared/test-database";
import { runMigration } from "./run-migration";

const url = testDatabaseUrl();
const hex = (c: string) => c.repeat(64);

const FIXTURE = {
  corrected: hex("1"),
  correctedCopy: hex("2"),
  sharedA: hex("3"),
  sharedB: hex("4"),
  sharedCopy: hex("5"),
  alreadyClean: hex("6"),
  skipped: hex("7"),
  afterFix: hex("8"),
  removed: hex("9"),
  removedCopy: hex("a"),
  unserved: hex("b"),
  unservedCopy: hex("c"),
};

const F = FIXTURE;

const expected = [
  `${F.corrected} ${F.correctedCopy}`,
  `${F.correctedCopy} ${F.correctedCopy}`,
  `${F.sharedA} ${F.sharedCopy}`,
  `${F.sharedB} ${F.sharedCopy}`,
  `${F.alreadyClean} ${F.alreadyClean}`,
  `${F.skipped} ${F.skipped}`,
  `${F.afterFix} ${F.afterFix}`,
  `${F.removed} ${F.removedCopy}`,
  `${F.unserved} ${F.unserved}`,
  "dup-1 null",
  "failed-1 null",
  "removed-1 null",
].sort();

describe.skipIf(!url)("served_sha256", () => {
  let sql: SQL;
  const schema = `served_sha256_${process.pid}`;
  const logs: string[] = [];
  const log = (line: string) => logs.push(line);

  beforeAll(async () => {
    if (!url) throw new Error("TEST_DATABASE_URL is not set");
    sql = new SQL({ url, max: 1 });
    await sql.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await sql.unsafe(`CREATE SCHEMA ${schema}`);
    await sql.unsafe(`SET search_path TO ${schema}`);
    await sql.unsafe(await Bun.file(new URL("./schema.sql", import.meta.url)).text());
  });

  beforeEach(async () => {
    logs.length = 0;
    await sql`ALTER TABLE documents DROP CONSTRAINT IF EXISTS served_sha256_recorded`;
    await sql`DROP INDEX IF EXISTS idx_documents_served_sha256`;
    await sql`DELETE FROM documents`;
    await sql`DELETE FROM document_corrections`;
    await sql`
      INSERT INTO documents (id, source_url, crawl_id, status, error_message) VALUES
        (${F.corrected}, 'https://a.example/1.docx', 'C1', 'uploaded', NULL),
        (${F.correctedCopy}, 'https://b.example/1.docx', 'C2', 'duplicate', ${`duplicate content of ${F.corrected}`}),
        (${F.sharedA}, 'https://c.example/1.docx', 'C1', 'uploaded', NULL),
        (${F.sharedB}, 'https://d.example/1.docx', 'C1', 'uploaded', NULL),
        (${F.alreadyClean}, 'https://e.example/1.docx', 'C1', 'uploaded', NULL),
        (${F.skipped}, 'https://f.example/1.docx', 'C1', 'failed', 'stored file is truncated: no end of central directory'),
        (${F.afterFix}, 'https://g.example/1.docx', 'C3', 'uploaded', NULL),
        (${F.unserved}, 'https://i.example/1.docx', 'C1', 'uploaded', NULL),
        ('dup-1', 'https://j.example/1.docx', 'C2', 'duplicate', ${`duplicate content of ${F.afterFix}`}),
        ('failed-1', 'https://k.example/1.docx', 'C2', 'failed', 'WARC fetch HTTP 403')
    `;
    await sql`
      INSERT INTO documents (id, source_url, crawl_id, status, error_message, removed_at, removal_reason)
      VALUES
        (${F.removed}, 'https://h.example/1.docx', 'C1', 'removed', NULL, NOW(), 'Owner request'),
        ('removed-1', 'https://l.example/1.docx', 'C3', 'removed', ${`duplicate content of ${F.removed}`}, NOW(), 'Owner request')
    `;
    await sql`
      INSERT INTO document_corrections (raw_id, corrected_id, status, reason, served_at) VALUES
        (${F.corrected}, ${F.correctedCopy}, 'corrected', NULL, NOW()),
        (${F.sharedA}, ${F.sharedCopy}, 'corrected', NULL, NOW()),
        (${F.sharedB}, ${F.sharedCopy}, 'corrected', NULL, NOW()),
        (${F.alreadyClean}, NULL, 'already_clean', NULL, NULL),
        (${F.skipped}, NULL, 'skipped', 'no-eocd', NULL),
        (${F.removed}, ${F.removedCopy}, 'corrected', NULL, NOW()),
        (${F.unserved}, ${F.unservedCopy}, 'corrected', NULL, NULL)
    `;
  });

  afterAll(async () => {
    await sql.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await sql.close();
  });

  async function served() {
    const rows = await sql<{ id: string; served_sha256: string | null }[]>`
      SELECT id, served_sha256 FROM documents
    `;
    return rows.map((r) => `${r.id} ${r.served_sha256 ?? "null"}`).sort();
  }

  const backfill = (apply: boolean, batchSize = 2, after?: string) =>
    backfillServedSha256(sql, { apply, batchSize, after, log });

  test("a dry run counts the rows to set and changes nothing", async () => {
    const result = await backfill(false);
    expect(result).toMatchObject({ scanned: 12, wrong: 9, changed: 0 });
    expect(await served()).toEqual(expected.map((line) => `${line.split(" ")[0]} null`).sort());
    expect(logs.at(-1)).toBe(
      "Scanned 12 documents: 9 need served_sha256 set. Dry run; pass --apply to set them.",
    );
    expect(logs[0]).toContain("1 corrections are stored but not served");
  });

  test("sets the corrected bytes' hash where a served correction exists, else the id", async () => {
    expect((await backfill(true)).changed).toBe(9);
    expect(await served()).toEqual(expected);
  });

  test("a rerun changes nothing and a wrong value is put right", async () => {
    await backfill(true);
    expect((await backfill(true)).changed).toBe(0);
    await sql`UPDATE documents SET served_sha256 = ${F.afterFix} WHERE id = ${F.corrected}`;
    await sql`UPDATE documents SET served_sha256 = ${F.afterFix} WHERE id = 'dup-1'`;
    expect((await backfill(true)).changed).toBe(2);
    expect(await served()).toEqual(expected);
  });

  test("--after resumes a stopped run after the last id it reached", async () => {
    expect((await backfill(true, 2, F.sharedB)).changed).toBe(5);
    expect((await backfill(false)).wrong).toBe(4);
    expect((await backfill(true, 1000)).changed).toBe(4);
    expect(await served()).toEqual(expected);
  });

  test("021_b refuses while a correction is stored but not served", async () => {
    await backfill(true);
    await expect(
      runMigration(databaseUrl(), schema, "021_b_require_served_sha256.sql"),
    ).rejects.toThrow("1 corrections are stored but not served");
  });

  test("021_b refuses before the backfill, then requires and indexes served_sha256", async () => {
    await sql`UPDATE document_corrections SET status = 'skipped' WHERE raw_id = ${F.unserved}`;
    await sql`UPDATE documents SET served_sha256 = id WHERE id = ${F.afterFix}`;
    await expect(
      runMigration(databaseUrl(), schema, "021_b_require_served_sha256.sql"),
    ).rejects.toThrow("8 documents lack the right served_sha256");
    await backfill(true);
    await runMigration(databaseUrl(), schema, "021_b_require_served_sha256.sql");
    await runMigration(databaseUrl(), schema, "021_b_require_served_sha256.sql");
    const [index] = await sql<{ valid: boolean }[]>`
      SELECT indisvalid AS valid FROM pg_index
      WHERE indexrelid = to_regclass('idx_documents_served_sha256')
    `;
    expect(index).toEqual({ valid: true });
    await expect(
      sql`INSERT INTO documents (id, source_url, crawl_id, status) VALUES (${hex("d")}, 'u', 'C', 'uploaded')`,
    ).rejects.toThrow("served_sha256_recorded");
    await expect(
      sql`UPDATE documents SET served_sha256 = 'not-a-hash' WHERE id = ${F.afterFix}`,
    ).rejects.toThrow("valid_served_sha256");
  });

  test("021_c refuses while a correction is stored but not served, then drops the triggers", async () => {
    await runMigration(databaseUrl(), schema, "015_reconcile_corrected_copies.sql");
    const triggers = async () =>
      (
        await sql<{ name: string }[]>`
          SELECT t.tgname AS name FROM pg_trigger t
          JOIN pg_class c ON c.oid = t.tgrelid
          JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = ${schema} AND NOT t.tgisinternal
            AND c.relname IN ('documents', 'document_corrections')
          ORDER BY t.tgname
        `
      ).map((r) => r.name);
    expect(await triggers()).toEqual(["reconcile_after_classification", "reconcile_after_serving"]);
    await expect(
      runMigration(databaseUrl(), schema, "021_c_retire_correction_triggers.sql"),
    ).rejects.toThrow("1 corrections are stored but not served");
    expect(await triggers()).toHaveLength(2);
    await sql`UPDATE document_corrections SET status = 'skipped' WHERE raw_id = ${F.unserved}`;
    await runMigration(databaseUrl(), schema, "021_c_retire_correction_triggers.sql");
    await runMigration(databaseUrl(), schema, "021_c_retire_correction_triggers.sql");
    expect(await triggers()).toEqual([]);
  });

  test("021_c waits for a scraper write that reads document_corrections through the trigger", async () => {
    await runMigration(databaseUrl(), schema, "015_reconcile_corrected_copies.sql");
    await sql`UPDATE document_corrections SET status = 'skipped' WHERE raw_id = ${F.unserved}`;
    const scraper = new SQL({ url: databaseUrl(), max: 1 });
    let migration: Promise<void> | undefined;
    try {
      await scraper.begin(async (tx) => {
        await tx.unsafe(`SET LOCAL search_path TO ${schema}`);
        await tx`DELETE FROM documents WHERE false`;
        migration = runMigration(databaseUrl(), schema, "021_c_retire_correction_triggers.sql");
        const deadline = Date.now() + 4000;
        while (
          (
            await sql<{ waiting: number }[]>`
              SELECT 1 AS waiting FROM pg_locks
              WHERE NOT granted AND relation = to_regclass(${`${schema}.documents`})
            `
          ).length === 0
        ) {
          if (Date.now() > deadline) throw new Error("021_c did not wait for the scraper");
          await Bun.sleep(10);
        }
        await tx`
          INSERT INTO documents (id, source_url, crawl_id, status)
          VALUES ('scraped', 'https://m.example/1.docx', 'C4', 'uploaded')
        `;
      });
      await migration;
    } finally {
      await scraper.close();
    }
  });
});

function databaseUrl(): string {
  if (!url) throw new Error("TEST_DATABASE_URL is not set");
  return url;
}

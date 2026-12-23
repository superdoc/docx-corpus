import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { SQL } from "bun";
import { FAILURE_REASONS } from "@docx-corpus/shared/failure-reasons";
import { testDatabaseUrl } from "@docx-corpus/shared/test-database";
import { runMigration } from "./run-migration";

const url = testDatabaseUrl();
const migrationsDir = new URL("../migrations/", import.meta.url);
const seeding = readdirSync(migrationsDir)
  .filter((file) =>
    readFileSync(new URL(file, migrationsDir), "utf8").includes("INSERT INTO failure_reasons"),
  )
  .sort();

interface Row {
  code: string;
  category: string;
  retryable: boolean;
  description: string;
}

describe.skipIf(!url)("failure_reasons", () => {
  let sql: SQL;
  const schema = `failure_reasons_${process.pid}`;
  const rows = () =>
    sql<
      Row[]
    >`SELECT code, category, retryable, description FROM failure_reasons ORDER BY code COLLATE "C"`;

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

  test("db/schema.sql seeds every code in FAILURE_REASONS and no other", async () => {
    const seeded = (await rows()).map(({ code, category, retryable }) => [
      code,
      { category, retryable },
    ]);
    expect(Object.fromEntries(seeded)).toEqual(FAILURE_REASONS);
  });

  test("the migrations seed the same rows on a database without them, and a rerun changes nothing", async () => {
    const fromSchema = await rows();
    await sql`DROP TABLE failure_reasons CASCADE`;
    for (const file of [...seeding, ...seeding]) {
      await runMigration(databaseUrl(), schema, file);
    }
    expect(await rows()).toEqual(fromSchema);
  });

  test("rejects an unknown category", async () => {
    await expect(
      sql`INSERT INTO failure_reasons VALUES ('x', 'other', false, 'x')`,
    ).rejects.toThrow('violates check constraint "valid_failure_category"');
  });
});

function databaseUrl(): string {
  if (!url) throw new Error("TEST_DATABASE_URL is not set");
  return url;
}

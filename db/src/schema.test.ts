import { expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { SQL } from "bun";
import { testDatabaseUrl } from "@docx-corpus/shared/test-database";
import { runMigration } from "./run-migration";

const url = testDatabaseUrl();
const dbDir = new URL("../", import.meta.url);
const read = (path: string) => Bun.file(new URL(path, dbDir)).text();
const READ_A_DROPPED_TABLE = new Set([
  "010_mark_corrected_copies_duplicate.sql",
  "014_quarantine_unreadable_files.sql",
  "015_reconcile_corrected_copies.sql",
  "018_hygiene.sql",
]);
const migrations = readdirSync(new URL("migrations/", dbDir))
  .filter((f) => f.endsWith(".sql") && !READ_A_DROPPED_TABLE.has(f))
  .sort();

interface Snapshot {
  relations: unknown;
  columns: unknown;
  constraints: unknown;
  indexes: unknown;
  functions: unknown;
  triggers: unknown;
}

async function snapshot(sql: SQL, schema: string): Promise<Snapshot> {
  return {
    relations: await sql`
      SELECT c.relname, c.relkind, c.reloptions FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = ${schema} ORDER BY c.relname
    `,
    columns: await sql`
      SELECT c.relname, a.attnum, a.attname, format_type(a.atttypid, a.atttypmod) AS type,
             a.attnotnull, pg_get_expr(d.adbin, d.adrelid) AS default
      FROM pg_attribute a
      JOIN pg_class c ON c.oid = a.attrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
      WHERE n.nspname = ${schema} AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped
      ORDER BY c.relname, a.attnum
    `,
    constraints: await sql`
      SELECT c.relname, k.conname, pg_get_constraintdef(k.oid) AS definition, k.convalidated
      FROM pg_constraint k
      JOIN pg_class c ON c.oid = k.conrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = ${schema} ORDER BY c.relname, k.conname
    `,
    indexes: await sql`
      SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = ${schema} ORDER BY indexname
    `,
    functions: await sql`
      SELECT p.proname, pg_get_functiondef(p.oid) AS definition FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = ${schema} ORDER BY p.proname
    `,
    triggers: await sql`
      SELECT t.tgname, pg_get_triggerdef(t.oid) AS definition FROM pg_trigger t
      JOIN pg_class c ON c.oid = t.tgrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = ${schema} AND NOT t.tgisinternal ORDER BY t.tgname
    `,
  };
}

test.skipIf(!url)("db/schema.sql already contains every migration", async () => {
  if (!url) throw new Error("TEST_DATABASE_URL is not set");
  const sql = new SQL({ url, max: 1 });
  const schema = `schema_replay_${process.pid}`;
  try {
    await sql.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await sql.unsafe(`CREATE SCHEMA ${schema}`);
    await sql.unsafe(`SET search_path TO ${schema}`);
    await sql.unsafe(await read("schema.sql"));
    const fromSchema = await snapshot(sql, schema);
    expect(fromSchema.relations).toBeArray();
    expect(fromSchema.relations).not.toHaveLength(0);

    for (const file of migrations) {
      await runMigration(url, schema, file);
    }
    expect(await snapshot(sql, schema)).toEqual(fromSchema);
  } finally {
    await sql.unsafe("RESET search_path");
    await sql.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await sql.close();
  }
});

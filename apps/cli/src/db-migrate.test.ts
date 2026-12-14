import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { SQL } from "bun";
import { type DbDeps, runDb, runWithPsql } from "./commands/db";
import { testDatabaseUrl } from "@docx-corpus/shared/test-database";

const url = testDatabaseUrl() ?? "";
const repoDb = resolve(import.meta.dir, "../../../db");

describe.skipIf(!url)("corpus db migrate", () => {
  const scratchName = `corpus_migrate_test_${process.pid}`;
  const scratchUrl = (() => {
    const u = new URL(url || "postgres://localhost/x");
    u.pathname = `/${scratchName}`;
    return u.toString();
  })();
  let admin: SQL;
  let db: SQL;
  let dir: string;
  let output: string[];
  let ran: string[];

  const deps = (overrides: Partial<DbDeps> = {}): DbDeps => ({
    databaseUrl: () => scratchUrl,
    migrationsDir: dir,
    runFile: async (databaseUrl, path) => {
      ran.push(basename(path));
      await runWithPsql(databaseUrl, path);
    },
    log: (line) => output.push(line),
    ...overrides,
  });
  const migrate = (args: string[] = [], overrides: Partial<DbDeps> = {}) =>
    runDb(["migrate", ...args], deps(overrides));
  const write = (name: string, body: string) => Bun.write(join(dir, name), body);
  const recorded = async () =>
    (await db<{ name: string }[]>`SELECT name FROM schema_migrations ORDER BY name`).map(
      (r) => r.name,
    );
  const tables = async () =>
    (
      await db<{ tablename: string }[]>`
        SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename
      `
    ).map((r) => r.tablename);

  beforeEach(async () => {
    admin ??= new SQL({ url: url, max: 1 });
    await db?.close();
    await admin.unsafe(`DROP DATABASE IF EXISTS ${scratchName} WITH (FORCE)`);
    await admin.unsafe(`CREATE DATABASE ${scratchName}`);
    db = new SQL({ url: scratchUrl, max: 1 });
    if (dir) await rm(dir, { recursive: true });
    dir = await mkdtemp(join(tmpdir(), "corpus-migrate-"));
    output = [];
    ran = [];
  });

  afterAll(async () => {
    await db?.close();
    await admin?.unsafe(`DROP DATABASE IF EXISTS ${scratchName} WITH (FORCE)`);
    await admin?.close();
    if (dir) await rm(dir, { recursive: true });
  });

  test("a dry run lists pending files in order and writes nothing", async () => {
    await write("002_b.sql", "CREATE TABLE b (id int);");
    await write("001_a.sql", "CREATE TABLE a (id int);");
    await write("notes.txt", "not a migration");
    await migrate();
    expect(output).toEqual([
      "Pending migrations (2):",
      "  001_a.sql",
      "  002_b.sql",
      "Dry run; pass --apply to run them.",
    ]);
    expect(ran).toEqual([]);
    expect(await tables()).toEqual([]);
  });

  test("--apply runs pending files in order, records them, and a rerun finds nothing to do", async () => {
    await write("001_a.sql", "CREATE TABLE a (id int);");
    await write("002_b.sql", "INSERT INTO a VALUES (1);");
    await migrate(["--apply"]);
    expect(ran).toEqual(["001_a.sql", "002_b.sql"]);
    expect(await recorded()).toEqual(["001_a.sql", "002_b.sql"]);
    expect(await db<{ id: number }[]>`SELECT id FROM a`).toEqual([{ id: 1 }]);

    await write("003_c.sql", "INSERT INTO a VALUES (3);");
    ran = [];
    await migrate(["--apply"]);
    expect(ran).toEqual(["003_c.sql"]);

    output = [];
    await migrate();
    expect(output).toEqual(["Up to date: 3 migrations run."]);
  });

  test("--apply stops at the first failing statement and leaves that file and later ones pending", async () => {
    await write("001_a.sql", "CREATE TABLE a (id int);");
    await write(
      "002_b.sql",
      "INSERT INTO a VALUES (2);\nINSERT INTO missing VALUES (1);\nINSERT INTO a VALUES (3);",
    );
    await write("003_c.sql", "CREATE TABLE c (id int);");
    await expect(migrate(["--apply"])).rejects.toThrow("002_b.sql failed");
    expect(ran).toEqual(["001_a.sql", "002_b.sql"]);
    expect(await recorded()).toEqual(["001_a.sql"]);
    expect(await db<{ id: number }[]>`SELECT id FROM a`).toEqual([{ id: 2 }]);
    expect(await tables()).toEqual(["a", "schema_migrations"]);
  });

  test("refuses to run anything when a recorded file changed or is gone", async () => {
    await write("001_a.sql", "CREATE TABLE a (id int);");
    await migrate(["--apply"]);
    await write("001_a.sql", "CREATE TABLE a (id bigint);");
    await write("002_b.sql", "CREATE TABLE b (id int);");
    ran = [];
    await expect(migrate()).rejects.toThrow("001_a.sql changed after it was run");
    await expect(migrate(["--apply"])).rejects.toThrow("001_a.sql changed after it was run");
    await expect(migrate(["--baseline", "002_b.sql"])).rejects.toThrow("changed after it was run");
    expect(ran).toEqual([]);
    expect(await recorded()).toEqual(["001_a.sql"]);

    await rm(join(dir, "001_a.sql"));
    await expect(migrate()).rejects.toThrow("001_a.sql was run but is not in db/migrations/");
  });

  test("refuses a pending file that sorts before one already run", async () => {
    await write("002_b.sql", "CREATE TABLE b (id int);");
    await migrate(["--apply"]);
    await write("001_a.sql", "CREATE TABLE a (id int);");
    await expect(migrate(["--apply"])).rejects.toThrow("001_a.sql sorts before 002_b.sql");
  });

  test("--apply and --baseline refuse to run while another run holds the lock", async () => {
    await write("001_a.sql", "CREATE TABLE a (id int);");
    await db`SELECT pg_advisory_lock(hashtext('corpus db migrate'))`;
    await expect(migrate(["--apply"])).rejects.toThrow("another corpus db migrate is running");
    await expect(migrate(["--baseline", "001_a.sql"])).rejects.toThrow("another corpus db migrate");
    await migrate();
    expect(output.at(-1)).toBe("Dry run; pass --apply to run them.");
    await db`SELECT pg_advisory_unlock(hashtext('corpus db migrate'))`;
    await migrate(["--apply"]);
    expect(ran).toEqual(["001_a.sql"]);
  });

  test("--baseline records files up to the named one without running them", async () => {
    await write("001_a.sql", "CREATE TABLE a (id int);");
    await write("002_b.sql", "CREATE TABLE b (id int);");
    await write("003_c.sql", "CREATE TABLE c (id int);");
    await expect(migrate(["--baseline", "009_nope.sql"])).rejects.toThrow("no migration named");
    await migrate(["--baseline", "002_b.sql"]);
    expect(ran).toEqual([]);
    expect(await recorded()).toEqual(["001_a.sql", "002_b.sql"]);
    expect(await tables()).toEqual(["schema_migrations"]);

    await migrate(["--apply"]);
    expect(ran).toEqual(["003_c.sql"]);
    await expect(migrate(["--apply", "--baseline", "003_c.sql"])).rejects.toThrow("not both");
  });

  test("runs files that commit partway and then run statements outside a transaction", async () => {
    await write(
      "001_a.sql",
      `SET lock_timeout = '5s';
BEGIN;
CREATE TABLE a (n int);
INSERT INTO a VALUES (-1);
ALTER TABLE a ADD CONSTRAINT positive CHECK (n > 0) NOT VALID;
COMMIT;
CREATE INDEX CONCURRENTLY a_n ON a (n);
ALTER TABLE a VALIDATE CONSTRAINT positive;
RESET lock_timeout;`,
    );
    await expect(migrate(["--apply"])).rejects.toThrow("001_a.sql failed");
    const [constraint] = await db<{ convalidated: boolean }[]>`
      SELECT convalidated FROM pg_constraint WHERE conname = 'positive'
    `;
    expect(constraint?.convalidated).toBe(false);
    expect(await db`SELECT indexname FROM pg_indexes WHERE indexname = 'a_n'`).toHaveLength(1);
    expect(await recorded()).toEqual([]);

    await db`UPDATE a SET n = 1`;
    await write("001_a.sql", "ALTER TABLE a VALIDATE CONSTRAINT positive;");
    await migrate(["--apply"]);
    expect(await recorded()).toEqual(["001_a.sql"]);
  });

  test("a database created from schema.sql runs every migration after 018_hygiene as a no-op", async () => {
    await runWithPsql(scratchUrl, join(repoDb, "schema.sql"));
    const migrationsDir = join(repoDb, "migrations");
    await migrate(["--baseline", "018_hygiene.sql"], { migrationsDir });
    await migrate(["--apply"], { migrationsDir });
    const files = (await readdir(join(repoDb, "migrations")))
      .filter((f) => f.endsWith(".sql"))
      .sort();
    expect(await recorded()).toEqual(files);
  });

  test("a database that ran every migration through 032_retired_copies.sql applies 033_publishing_sources.sql", async () => {
    await runWithPsql(scratchUrl, join(repoDb, "schema.sql"));
    const migrationsDir = join(repoDb, "migrations");
    await migrate(["--baseline", "032_retired_copies.sql"], { migrationsDir });
    await migrate(["--apply"], { migrationsDir });
    expect(ran[0]).toBe("033_publishing_sources.sql");
    expect(await recorded()).toContain("033_publishing_sources.sql");
  });

  test("a database migrated through 032_retired_copies runs 034_committed_extraction_files", async () => {
    await runWithPsql(scratchUrl, join(repoDb, "schema.sql"));
    await db.unsafe(`
      ALTER TABLE documents DROP CONSTRAINT valid_extracted_files,
        DROP COLUMN extracted_text_sha256, DROP COLUMN extracted_json_sha256
    `);
    const id = "e".repeat(64);
    await db`
      INSERT INTO documents (id, source_url, crawl_id, status, served_sha256, extracted_at)
      VALUES (${id}, 'https://x.example/a.docx', 'pmc/oa', 'uploaded', ${id}, now())
    `;
    const migrationsDir = join(repoDb, "migrations");
    await migrate(["--baseline", "032_retired_copies.sql"], { migrationsDir });
    await migrate(["--apply"], { migrationsDir });

    const files = (await readdir(migrationsDir)).filter((f) => f.endsWith(".sql")).sort();
    expect(ran).toEqual(files.filter((f) => f > "032_retired_copies.sql"));
    expect(ran).toContain("034_committed_extraction_files.sql");
    expect(await recorded()).toEqual(files);
    expect(
      await db<
        {
          extracted_text_sha256: string | null;
          extracted_json_sha256: string | null;
          validated: boolean;
        }[]
      >`
        SELECT extracted_text_sha256, extracted_json_sha256,
          (SELECT convalidated FROM pg_constraint WHERE conname = 'valid_extracted_files') AS validated
        FROM documents WHERE id = ${id}
      `,
    ).toEqual([{ extracted_text_sha256: null, extracted_json_sha256: null, validated: true }]);
  });
});

import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { SQL } from "bun";
import { type DbDeps, psqlInvocation, runDb, runWithPsql } from "./commands/db";
import { testDatabaseUrl } from "@docx-corpus/shared/test-database";

const url = testDatabaseUrl() ?? "";
const repoDb = resolve(import.meta.dir, "../../db");

test("psql gets the password through PGPASSWORD, not its arguments", () => {
  const fromUserinfo = psqlInvocation(
    "postgres://u:p%40ss@db.test:5432/corpus?sslmode=require",
    "f.sql",
  );
  expect(fromUserinfo.cmd).toContain("postgres://u@db.test:5432/corpus?sslmode=require");
  expect(fromUserinfo.env).toEqual({ PGPASSWORD: "p@ss" });
  const fromQuery = psqlInvocation("postgres://u@db.test/corpus?password=secret", "f.sql");
  expect(fromQuery.cmd.join(" ")).not.toContain("secret");
  expect(fromQuery.env).toEqual({ PGPASSWORD: "secret" });
  expect(psqlInvocation("postgres://u@db.test/corpus", "f.sql").env).toEqual({});
  expect(() => psqlInvocation("postgres://u:50%off@db.test/corpus", "f.sql")).toThrow(
    "DATABASE_URL password is not valid percent-encoding",
  );
});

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

  test("a database created from schema.sql runs every migration after 015 as a no-op", async () => {
    await runWithPsql(scratchUrl, join(repoDb, "schema.sql"));
    const migrationsDir = join(repoDb, "migrations");
    await migrate(["--baseline", "015_reconcile_corrected_copies.sql"], { migrationsDir });
    await migrate(["--apply"], { migrationsDir });
    const files = (await readdir(join(repoDb, "migrations")))
      .filter((f) => f.endsWith(".sql"))
      .sort();
    expect(await recorded()).toEqual(files);
  });

  test("backfill-served-sha256 counts on a dry run, then sets the hashes and reports progress", async () => {
    await runWithPsql(scratchUrl, join(repoDb, "schema.sql"));
    await db`ALTER TABLE documents DROP CONSTRAINT served_sha256_recorded`;
    await db`
      INSERT INTO documents (id, source_url, crawl_id, status)
      SELECT lpad(to_hex(n), 64, '0'), 'https://example.org/' || n, 'C1', 'uploaded'
      FROM generate_series(1, 21) AS n
    `;
    await db`
      INSERT INTO document_corrections (raw_id, corrected_id, status, served_at) VALUES
        (${"1".padStart(64, "0")}, ${"f".repeat(64)}, 'corrected', NOW()),
        (${"2".padStart(64, "0")}, ${"e".repeat(64)}, 'corrected', NULL)
    `;
    const backfill = (args: string[]) => runDb(["backfill-served-sha256", ...args], deps());
    await backfill([]);
    expect(output.at(-1)).toBe(
      "Scanned 21 documents: 21 need served_sha256 set. Dry run; pass --apply to set them.",
    );
    expect(output[0]).toStartWith("Warning: 1 corrections are stored but not served");
    output = [];
    await backfill(["--apply", "--batch-size", "1"]);
    expect(output.slice(1)).toEqual([
      `  20 rows scanned, 20 set, up to id ${"14".padStart(64, "0")}`,
      "Scanned 21 documents and set served_sha256 on 21.",
    ]);
    const [corrected] = await db<{ served_sha256: string }[]>`
      SELECT served_sha256 FROM documents WHERE id = ${"1".padStart(64, "0")}
    `;
    expect(corrected).toEqual({ served_sha256: "f".repeat(64) });
    await expect(backfill(["--batch-size", "0"])).rejects.toThrow(
      "--batch-size must be a positive integer",
    );
  });
});

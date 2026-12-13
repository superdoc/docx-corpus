import { readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { ConfigError, loadDatabaseUrl, writeLine } from "@docx-corpus/shared";
import { boolean, type RowOf, rows, text } from "@docx-corpus/shared/rows";
import { SQL } from "bun";
import { parseFlags, positiveInt } from "../flags";
import { runRepairExtraction } from "./repair-extraction";
import { backfillServedSha256 } from "./served-sha256";

const HELP = `
corpus db migrate - Bring the database up to db/schema.sql

Usage
  corpus db migrate [--apply | --baseline <file>]
  corpus db backfill-served-sha256 [--apply] [--batch-size <n>] [--after <id>]

Lists the files in db/migrations/ that the database has not run, in order.
schema_migrations records each file run and its SHA-256. The command refuses to
do anything if a recorded file has changed or is gone, or if a pending file
sorts before one already run.

Each file runs with psql -v ON_ERROR_STOP=1, as one psql session, so a file's
statements run outside a transaction unless it opens one. The run stops at the
first file that fails, leaving that file and the rest pending. A file that fails
may be partly applied, so check the database before running it again.

Options
  --apply             Run the pending files and record each one
  --baseline <file>   Record every file up to and including <file> as run,
                      without running it, for a database migrated by hand
  --help, -h          Show this help

backfill-served-sha256 sets documents.served_sha256 for migration 021_a: the
corrected bytes' hash where a served correction exists, else the id, and NULL
for dup-/failed-/removed- ids. It walks documents in id order, one batch per
transaction, and only writes rows whose value is missing or wrong, so it can
be stopped and rerun. Without --apply it only counts them.

Options for backfill-served-sha256
  --apply             Write the values
  --batch-size <n>    Documents per batch (default 5000)
  --after <id>        Start after this id, to resume a stopped run

Environment Variables
  DATABASE_URL        PostgreSQL connection string (required)

Other commands
  corpus db repair-extraction   Clear extraction_error on documents that
                                were extracted (--help for details)

Examples
  corpus db migrate                                     # List pending files
  corpus db migrate --apply                             # Run them
  corpus db migrate --baseline 012_removed_status.sql   # Record 001-012 as run
  corpus db backfill-served-sha256 --apply              # Fill documents.served_sha256
`;

const USAGE =
  "usage: corpus db migrate [--apply | --baseline <file>] | corpus db backfill-served-sha256 [--apply] | corpus db repair-extraction [--apply]";
const DEFAULT_BATCH_SIZE = 5000;
const MIGRATION_FILE = /^\d+_.+\.sql$/;

export interface Migration {
  name: string;
  path: string;
  sha256: string;
}

const APPLIED = { name: text, sha256: text };
type Applied = RowOf<typeof APPLIED>;

export interface DbDeps {
  databaseUrl: () => string;
  migrationsDir: string;
  runFile: (databaseUrl: string, path: string) => Promise<void>;
  log: (line: string) => void;
}

export function psqlInvocation(
  databaseUrl: string,
  path: string,
): { cmd: string[]; env: Record<string, string> } {
  let url: URL;
  try {
    url = new URL(databaseUrl);
  } catch {
    throw new ConfigError("DATABASE_URL must be a postgres:// URL");
  }
  const env: Record<string, string> = {};
  if (url.password) {
    try {
      env.PGPASSWORD = decodeURIComponent(url.password);
    } catch {
      throw new ConfigError("DATABASE_URL password is not valid percent-encoding");
    }
    url.password = "";
  }
  const queryPassword = url.searchParams.get("password");
  if (queryPassword !== null) {
    env.PGPASSWORD = queryPassword;
    url.searchParams.delete("password");
  }
  return {
    cmd: [
      "psql",
      "--no-psqlrc",
      "--quiet",
      "-v",
      "ON_ERROR_STOP=1",
      "-d",
      url.toString(),
      "-f",
      path,
    ],
    env,
  };
}

export async function runWithPsql(databaseUrl: string, path: string): Promise<void> {
  const { cmd, env } = psqlInvocation(databaseUrl, path);
  let proc: Bun.Subprocess;
  try {
    proc = Bun.spawn(cmd, {
      env: { ...process.env, ...env },
      stdout: "inherit",
      stderr: "inherit",
    });
  } catch {
    throw new ConfigError("corpus db migrate needs psql, the PostgreSQL client, on the PATH");
  }
  const code = await proc.exited;
  if (code !== 0) throw new Error(`psql exited with code ${code}`);
}

const defaultDeps: DbDeps = {
  databaseUrl: loadDatabaseUrl,
  migrationsDir: resolve(import.meta.dir, "../../../db/migrations"),
  runFile: runWithPsql,
  log: (line) => writeLine(line),
};

export async function readMigrations(dir: string): Promise<Migration[]> {
  const names = (await readdir(dir)).filter((name) => MIGRATION_FILE.test(name)).sort();
  return Promise.all(
    names.map(async (name) => {
      const path = join(dir, name);
      const bytes = await Bun.file(path).bytes();
      return { name, path, sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex") };
    }),
  );
}

export function pendingMigrations(files: Migration[], applied: Applied[]): Migration[] {
  const byName = new Map(files.map((f) => [f.name, f]));
  const problems: string[] = [];
  for (const row of applied) {
    const file = byName.get(row.name);
    if (!file) problems.push(`${row.name} was run but is not in db/migrations/`);
    else if (file.sha256 !== row.sha256) problems.push(`${row.name} changed after it was run`);
  }
  if (problems.length > 0) {
    throw new ConfigError(`refusing to migrate:\n  ${problems.join("\n  ")}`);
  }
  const done = new Set(applied.map((r) => r.name));
  return files.filter((f) => !done.has(f.name));
}

async function readApplied(sql: SQL): Promise<Applied[]> {
  const [row] = rows(
    "schema_migrations exists",
    { exists: boolean },
    await sql`SELECT to_regclass('schema_migrations') IS NOT NULL AS exists`,
  );
  if (!row) throw new Error("SELECT to_regclass returned no row");
  if (!row.exists) return [];
  return rows(
    "schema_migrations",
    APPLIED,
    await sql`SELECT name, sha256 FROM schema_migrations ORDER BY name COLLATE "C"`,
  );
}

async function ensureTable(sql: SQL): Promise<void> {
  await sql`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      name TEXT PRIMARY KEY,
      sha256 TEXT NOT NULL,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `;
}

async function lock(sql: SQL): Promise<void> {
  const [row] = rows(
    "migrate lock",
    { locked: boolean },
    await sql`SELECT pg_try_advisory_lock(hashtext('corpus db migrate')) AS locked`,
  );
  if (!row) throw new Error("SELECT pg_try_advisory_lock returned no row");
  if (!row.locked)
    throw new ConfigError("another corpus db migrate is running against this database");
}

async function record(sql: SQL, file: Migration): Promise<void> {
  await sql`INSERT INTO schema_migrations (name, sha256) VALUES (${file.name}, ${file.sha256})`;
}

async function runBackfill(args: string[], deps: DbDeps) {
  const flags = parseFlags(args, HELP, {
    apply: { type: "boolean", default: false },
    "batch-size": { type: "string" },
    after: { type: "string" },
  });
  const sql = new SQL({ url: deps.databaseUrl(), max: 1 });
  try {
    await backfillServedSha256(sql, {
      apply: flags.apply,
      batchSize: positiveInt(flags["batch-size"], "--batch-size") ?? DEFAULT_BATCH_SIZE,
      after: flags.after,
      log: deps.log,
    });
  } finally {
    await sql.close();
  }
}

export async function runDb(args: string[], deps: DbDeps = defaultDeps) {
  if (args[0] === "backfill-served-sha256") return runBackfill(args.slice(1), deps);
  if (args[0] === "repair-extraction") {
    await runRepairExtraction(args.slice(1), { databaseUrl: deps.databaseUrl, log: deps.log });
    return;
  }
  if (args[0] !== "migrate") {
    if (args.length === 0 || args.includes("--help") || args.includes("-h")) {
      writeLine(HELP);
      return;
    }
    throw new ConfigError(USAGE);
  }
  const flags = parseFlags(args.slice(1), HELP, {
    apply: { type: "boolean", default: false },
    baseline: { type: "string" },
  });
  if (flags.apply && flags.baseline !== undefined) {
    throw new ConfigError("pass --apply or --baseline, not both");
  }

  const files = await readMigrations(deps.migrationsDir);
  const { log } = deps;
  const sql = new SQL({ url: deps.databaseUrl(), max: 1 });
  try {
    if (flags.apply || flags.baseline !== undefined) await lock(sql);
    const applied = await readApplied(sql);
    const pending = pendingMigrations(files, applied);

    if (flags.baseline !== undefined) {
      const target = flags.baseline;
      if (!files.some((f) => f.name === target)) {
        throw new ConfigError(`no migration named ${target} in db/migrations/`);
      }
      const recorded = pending.filter((f) => f.name <= target);
      await ensureTable(sql);
      for (const file of recorded) await record(sql, file);
      log(`Recorded ${recorded.length} migrations as run without running them:`);
      for (const file of recorded) log(`  ${file.name}`);
      return;
    }

    const lastApplied = applied.at(-1)?.name;
    const early = lastApplied ? pending.filter((f) => f.name < lastApplied) : [];
    if (early.length > 0) {
      throw new ConfigError(
        `refusing to migrate: ${early.map((f) => f.name).join(", ")} sorts before ${lastApplied}, which already ran`,
      );
    }

    if (pending.length === 0) {
      log(`Up to date: ${applied.length} migrations run.`);
      return;
    }
    log(`Pending migrations (${pending.length}):`);
    for (const file of pending) log(`  ${file.name}`);
    if (!flags.apply) {
      log("Dry run; pass --apply to run them.");
      return;
    }

    await ensureTable(sql);
    for (const file of pending) {
      log(`Running ${file.name}`);
      try {
        await deps.runFile(deps.databaseUrl(), file.path);
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        throw new ConfigError(
          `${file.name} failed (${reason}); it may be partly applied, so check the database before rerunning. It and later files stay pending`,
        );
      }
      await record(sql, file);
    }
    log(`Ran ${pending.length} migrations.`);
  } finally {
    await sql.close();
  }
}

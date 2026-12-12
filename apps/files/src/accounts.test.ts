import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import {
  type AccountAnswers,
  type CreateKeyResult,
  createAccountStore,
  createKeyDirectory,
  type QueryFn,
  type TransactionFn,
  writeKeyUsage,
} from "./accounts";

// Runs against TEST_DATABASE_URL loaded from db/schema.sql, as login members of the roles
// db/worker-roles.sql sets up. Deletes every row in the download key tables.
const url = process.env.TEST_DATABASE_URL;
const FILES_ROLE = `files_test_${process.pid}`;
const API_ROLE = `api_test_${process.pid}`;
const FILES_LOGIN = `${FILES_ROLE}_a`;
const API_LOGIN = `${API_ROLE}_a`;
const ANSWERS: AccountAnswers = {
  name: null,
  company: "Example Co",
  building: "research_or_ml",
  buildingNote: null,
  contactOptIn: false,
};
const hash = (n: number) => n.toString(16).padStart(64, "0");

describe.skipIf(!url)("download key tables", () => {
  let admin: SQL;
  let files: SQL;
  let api: SQL;
  let query: QueryFn;
  let transaction: TransactionFn;

  async function connectAs(role: string): Promise<SQL> {
    const sql = new SQL({ url: url as string, max: 1 });
    await sql.unsafe(`SET ROLE ${role}`);
    return sql;
  }

  async function runGrants(filesRole: string, apiRole: string): Promise<void> {
    const grants = await Bun.file(new URL("../../../db/worker-roles.sql", import.meta.url)).text();
    try {
      await admin.unsafe(
        grants
          .replaceAll(':"files_role"', filesRole)
          .replaceAll(":'files_role'", `'${filesRole}'`)
          .replaceAll(':"api_role"', apiRole)
          .replaceAll(":'api_role'", `'${apiRole}'`),
      );
    } catch (error) {
      await admin.unsafe("ROLLBACK");
      throw error;
    }
  }

  beforeAll(async () => {
    admin = new SQL({ url: url as string, max: 1 });
    // API_ROLE exists already; the script creates FILES_ROLE.
    await admin.unsafe(`CREATE ROLE ${API_ROLE}`);
    // As if ALTER DEFAULT PRIVILEGES had given the API role more than it needs.
    await admin.unsafe(
      `GRANT ALL ON download_accounts, download_keys, download_key_usage, documents TO ${API_ROLE}`,
    );
    await runGrants(FILES_ROLE, API_ROLE);
    await admin.unsafe(`CREATE ROLE ${FILES_LOGIN} LOGIN IN ROLE ${FILES_ROLE}`);
    await admin.unsafe(`CREATE ROLE ${API_LOGIN} LOGIN IN ROLE ${API_ROLE}`);
    // A rerun keeps the roles and their members, and checks the members inherit.
    await runGrants(FILES_ROLE, API_ROLE);
    files = await connectAs(FILES_LOGIN);
    api = await connectAs(API_LOGIN);
    query = (text, params) => files.unsafe(text, params as never[]);
    transaction = (statements) =>
      files.begin(async (tx) => {
        const results: Record<string, unknown>[][] = [];
        for (const { text, params } of statements) {
          results.push(await tx.unsafe(text, params as never[]));
        }
        return results;
      });
  });

  afterAll(async () => {
    await files?.close();
    await api?.close();
    for (const role of [FILES_LOGIN, API_LOGIN, FILES_ROLE, API_ROLE]) {
      await admin.unsafe(`DROP OWNED BY ${role}`);
      await admin.unsafe(`DROP ROLE ${role}`);
    }
    await admin.close();
  });

  beforeEach(async () => {
    await admin.unsafe("DELETE FROM download_key_usage");
    await admin.unsafe("DELETE FROM download_keys");
    await admin.unsafe("DELETE FROM download_accounts");
  });

  test("saves and updates an account; the opt-in keeps its first time until withdrawn", async () => {
    const store = createAccountStore(query, transaction);
    expect(await store.account("user_1")).toBeNull();
    const first = await store.saveAccount("user_1", "a@example.com", {
      ...ANSWERS,
      contactOptIn: true,
    });
    expect(first).toMatchObject({ email: "a@example.com", company: "Example Co" });
    expect(first.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    const [{ at }] = await admin`SELECT contact_opt_in_at AS at FROM download_accounts`;
    await store.saveAccount("user_1", "a@example.com", { ...ANSWERS, contactOptIn: true });
    const [{ at: kept }] = await admin`SELECT contact_opt_in_at AS at FROM download_accounts`;
    expect(kept).toEqual(at);
    const withdrawn = await store.saveAccount("user_1", "b@example.com", {
      ...ANSWERS,
      building: "other",
      buildingNote: "note",
    });
    expect(withdrawn).toMatchObject({
      email: "b@example.com",
      building: "other",
      buildingNote: "note",
      contactOptIn: false,
    });
  });

  test("the database rejects an unknown building", async () => {
    const store = createAccountStore(query, transaction);
    await expect(
      store.saveAccount("user_1", "a@example.com", { ...ANSWERS, building: "x" as "other" }),
    ).rejects.toThrow();
  });

  test("creates keys for an account, up to five active ones", async () => {
    const store = createAccountStore(query, transaction);
    expect(await store.createKey("user_1", "000000000001", hash(1))).toEqual({
      ok: false,
      reason: "no_account",
    });
    await store.saveAccount("user_1", "a@example.com", ANSWERS);
    for (let i = 1; i <= 5; i++) {
      const result = await store.createKey("user_1", `00000000000${i}`, hash(i));
      expect(result).toMatchObject({ ok: true, key: { prefix: `00000000000${i}` } });
    }
    expect(await store.createKey("user_1", "000000000006", hash(6))).toEqual({
      ok: false,
      reason: "too_many_keys",
    });
    await store.revokeKey("user_1", "000000000001");
    expect((await store.createKey("user_1", "000000000006", hash(6))).ok).toBe(true);
    const keys = await store.keys("user_1");
    expect(keys.map((key) => key.prefix)).toHaveLength(6);
    expect(keys.at(-1)).toMatchObject({ prefix: "000000000001", lastUsedOn: null });
    expect(keys.at(-1)?.revokedAt).toMatch(/Z$/);
  });

  test("waits for a create that holds the account, then counts the key it added", async () => {
    const store = createAccountStore(query, transaction);
    await store.saveAccount("user_1", "a@example.com", ANSWERS);
    for (let i = 1; i <= 4; i++) await store.createKey("user_1", `00000000000${i}`, hash(i));
    let waiting: Promise<CreateKeyResult> | undefined;
    await admin.begin(async (tx) => {
      await tx`SELECT 1 FROM download_accounts WHERE clerk_user_id = 'user_1' FOR NO KEY UPDATE`;
      await tx`INSERT INTO download_keys (prefix, key_hash, clerk_user_id)
               VALUES ('000000000005', ${hash(5)}, 'user_1')`;
      waiting = store.createKey("user_1", "000000000006", hash(6));
      await Bun.sleep(200);
    });
    expect(await waiting).toEqual({ ok: false, reason: "too_many_keys" });
    expect(await store.keys("user_1")).toHaveLength(5);
  });

  test("revokes only the owner's key, and the directory stops finding it", async () => {
    const store = createAccountStore(query, transaction);
    const directory = createKeyDirectory(query);
    await store.saveAccount("user_1", "a@example.com", ANSWERS);
    await store.createKey("user_1", "00000000000a", hash(10));
    expect(await directory.prefixForHash(hash(10))).toBe("00000000000a");
    expect(await directory.isActive("00000000000a")).toBe(true);
    expect(await store.revokeKey("user_2", "00000000000a")).toBeNull();
    expect(await store.revokeKey("user_1", "00000000000a")).toEqual({ keyHash: hash(10) });
    expect(await directory.prefixForHash(hash(10))).toBeNull();
    expect(await directory.isActive("00000000000a")).toBe(false);
    expect(await directory.isActive("ffffffffffff")).toBe(false);
  });

  test("writes daily totals idempotently, skips unknown keys and moves last_used_on forward", async () => {
    const store = createAccountStore(query, transaction);
    await store.saveAccount("user_1", "a@example.com", ANSWERS);
    await store.createKey("user_1", "00000000000a", hash(10));
    await store.createKey("user_1", "00000000000b", hash(11));
    await writeKeyUsage(query, [
      { prefix: "00000000000a", day: "2026-12-10", downloads: 5 },
      { prefix: "00000000000a", day: "2026-12-11", downloads: 2 },
      { prefix: "00000000000b", day: "2026-12-11", downloads: 7 },
    ]);
    await writeKeyUsage(query, [
      { prefix: "00000000000a", day: "2026-12-11", downloads: 9 },
      { prefix: "00000000000a", day: "2026-12-10", downloads: 3 },
    ]);
    await writeKeyUsage(query, []);
    await writeKeyUsage(query, [
      { prefix: "0000000000ff", day: "2026-12-11", downloads: 1 },
      { prefix: "00000000000b", day: "2026-12-11", downloads: 8 },
    ]);
    const rows: unknown[] = await admin`
      SELECT key_prefix, day::text, downloads FROM download_key_usage ORDER BY key_prefix, day`;
    expect(rows).toEqual([
      { key_prefix: "00000000000a", day: "2026-12-10", downloads: 5 },
      { key_prefix: "00000000000a", day: "2026-12-11", downloads: 9 },
      { key_prefix: "00000000000b", day: "2026-12-11", downloads: 8 },
    ]);
    expect((await store.keys("user_1")).map((key) => key.lastUsedOn)).toEqual([
      "2026-12-11",
      "2026-12-11",
    ]);
  });

  test("the files role can't read documents or delete keys", async () => {
    await expect(files`SELECT 1 FROM documents LIMIT 1`).rejects.toThrow(/permission denied/);
    await expect(files`DELETE FROM download_keys`).rejects.toThrow(/permission denied/);
    await expect(files`UPDATE download_keys SET key_hash = ''`).rejects.toThrow(
      /permission denied/,
    );
  });

  test("the group roles can't log in", async () => {
    const rows: { rolname: string; rolcanlogin: boolean }[] = await admin`
      SELECT rolname, rolcanlogin FROM pg_roles WHERE rolname IN (${FILES_ROLE}, ${API_ROLE})
      ORDER BY rolname`;
    expect(rows).toEqual([
      { rolname: API_ROLE, rolcanlogin: false },
      { rolname: FILES_ROLE, rolcanlogin: false },
    ]);
  });

  test("the API role reads documents and served corrections, and writes nothing", async () => {
    // Other database tests share these tables, so only the reads succeeding is checked.
    await api`SELECT id, source_url, removal_reason FROM documents LIMIT 1`;
    await api`SELECT raw_id, corrected_id, status, served_at FROM document_corrections LIMIT 1`;
    await expect(api`SELECT reason FROM document_corrections`).rejects.toThrow(/permission denied/);
    await expect(api`SELECT 1 FROM document_fonts`).rejects.toThrow(/permission denied/);
    await expect(api`DELETE FROM documents`).rejects.toThrow(/permission denied/);
    await expect(api`CREATE TABLE api_test_table (id int)`).rejects.toThrow(/permission denied/);
  });

  test("the API role reads only a key's prefix, hash and revocation", async () => {
    const rows: unknown[] = await api`SELECT prefix, key_hash, revoked_at FROM download_keys`;
    expect(rows).toEqual([]);
    await expect(api`SELECT clerk_user_id FROM download_keys`).rejects.toThrow(/permission denied/);
    await expect(api`SELECT email FROM download_accounts`).rejects.toThrow(/permission denied/);
    await expect(api`SELECT 1 FROM download_key_usage`).rejects.toThrow(/permission denied/);
  });

  test("the grants fail when the API role can read emails through another role", async () => {
    const reader = `reader_test_${process.pid}`;
    await admin.unsafe(`CREATE ROLE ${reader} IN ROLE pg_read_all_data`);
    try {
      await expect(runGrants(FILES_ROLE, reader)).rejects.toThrow(/can still read/);
    } finally {
      await admin.unsafe(`DROP OWNED BY ${reader}`);
      await admin.unsafe(`DROP ROLE ${reader}`);
    }
  });

  test.each([
    ["INSERT ON documents"],
    ["UPDATE (status) ON documents"],
  ])("the grants fail when the API role can write through another role (%s)", async (grant) => {
    const writer = `writer_test_${process.pid}`;
    await admin.unsafe(`CREATE ROLE ${writer}`);
    await admin.unsafe(`GRANT ${grant} TO ${writer}`);
    await admin.unsafe(`GRANT ${writer} TO ${API_ROLE}`);
    try {
      await expect(runGrants(FILES_ROLE, API_ROLE)).rejects.toThrow(/can still write documents/);
    } finally {
      await admin.unsafe(`DROP OWNED BY ${writer}`);
      await admin.unsafe(`DROP ROLE ${writer}`);
    }
  });

  test.each([
    ["pg_read_all_data", /can still read download_accounts\.email/],
    ["pg_write_all_data", /can still write/],
  ])("the grants fail when an API login member is also in %s", async (role, error) => {
    await admin.unsafe(`GRANT ${role} TO ${API_LOGIN}`);
    try {
      await expect(runGrants(FILES_ROLE, API_ROLE)).rejects.toThrow(error);
    } finally {
      await admin.unsafe(`REVOKE ${role} FROM ${API_LOGIN}`);
    }
  });

  test("the grants fail when a login member doesn't inherit its group", async () => {
    const member = `${FILES_ROLE}_b`;
    await admin.unsafe(`CREATE ROLE ${member} LOGIN NOINHERIT IN ROLE ${FILES_ROLE}`);
    try {
      await expect(runGrants(FILES_ROLE, API_ROLE)).rejects.toThrow(/does not inherit/);
    } finally {
      await admin.unsafe(`DROP ROLE ${member}`);
    }
  });

  test("the grants fail when a group role can log in", async () => {
    const group = `login_group_test_${process.pid}`;
    await admin.unsafe(`CREATE ROLE ${group} LOGIN`);
    try {
      await expect(runGrants(group, API_ROLE)).rejects.toThrow(/can log in/);
    } finally {
      await admin.unsafe(`DROP OWNED BY ${group}`);
      await admin.unsafe(`DROP ROLE ${group}`);
    }
  });
});

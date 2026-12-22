import { TERMS_VERSION } from "@docx-corpus/shared/api-contract";
import { isRecord } from "@docx-corpus/shared/is-record";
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
import { applyWorkerRoles, testDatabaseUrl } from "@docx-corpus/shared/test-database";

const url = testDatabaseUrl();
const FILES_ROLE = `files_test_${process.pid}`;
const API_ROLE = `api_test_${process.pid}`;
const FILES_LOGIN = `${FILES_ROLE}_a`;
const API_LOGIN = `${API_ROLE}_a`;
const TEAM_ROLE = `${API_ROLE}_team`;
const ANSWERS: AccountAnswers = {
  name: null,
  company: "Example Co",
  building: "research_or_ml",
  buildingNote: null,
  contactOptIn: false,
  termsAccepted: true,
};
const hash = (n: number) => n.toString(16).padStart(64, "0");

function databaseUrl(): string {
  if (!url) throw new Error("TEST_DATABASE_URL is not set");
  return url;
}

describe.skipIf(!url)("download key tables", () => {
  let admin: SQL;
  let files: SQL;
  let api: SQL;
  let query: QueryFn;
  let transaction: TransactionFn;

  async function connectAs(role: string): Promise<SQL> {
    const sql = new SQL({ url: databaseUrl(), max: 1 });
    await sql.unsafe(`SET ROLE ${role}`);
    return sql;
  }

  function runGrants(filesRole: string, apiRole: string): Promise<void> {
    return applyWorkerRoles(admin, { files: filesRole, api: apiRole, team: TEAM_ROLE });
  }

  beforeAll(async () => {
    admin = new SQL({ url: databaseUrl(), max: 1 });
    await admin.unsafe(`CREATE ROLE ${API_ROLE}`);
    await admin.unsafe(
      `GRANT ALL ON download_accounts, download_keys, download_key_usage, documents TO ${API_ROLE}`,
    );
    await runGrants(FILES_ROLE, API_ROLE);
    await admin.unsafe(`CREATE ROLE ${FILES_LOGIN} LOGIN IN ROLE ${FILES_ROLE}`);
    await admin.unsafe(`CREATE ROLE ${API_LOGIN} LOGIN IN ROLE ${API_ROLE}`);
    await runGrants(FILES_ROLE, API_ROLE);
    files = await connectAs(FILES_LOGIN);
    api = await connectAs(API_LOGIN);
    query = (text, params) => files.unsafe(text, params);
    transaction = (statements) =>
      files.begin(async (tx) => {
        const results: Record<string, unknown>[][] = [];
        for (const { text, params } of statements) {
          results.push(await tx.unsafe(text, params));
        }
        return results;
      });
  });

  afterAll(async () => {
    await files?.close();
    await api?.close();
    for (const role of [FILES_LOGIN, API_LOGIN, FILES_ROLE, API_ROLE, TEAM_ROLE]) {
      await admin.unsafe(`DROP OWNED BY ${role}`);
      await admin.unsafe(`DROP ROLE ${role}`);
    }
    await admin.close();
  });

  async function optInAt(): Promise<unknown> {
    const rows: unknown = await admin`SELECT contact_opt_in_at AS at FROM download_accounts`;
    if (!Array.isArray(rows)) throw new Error("Expected the account rows");
    const row: unknown = rows[0];
    if (!isRecord(row)) throw new Error("Expected an account row");
    return row.at;
  }

  async function acceptedTerms(): Promise<unknown> {
    const rows: unknown = await admin`
      SELECT terms_version AS version, terms_accepted_at::text AS at FROM download_accounts`;
    if (!Array.isArray(rows)) throw new Error("Expected the account rows");
    return rows[0];
  }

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
    const at = await optInAt();
    await store.saveAccount("user_1", "a@example.com", { ...ANSWERS, contactOptIn: true });
    const kept = await optInAt();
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

  test("an account that hasn't accepted the terms gets no new key and keeps its old ones", async () => {
    const store = createAccountStore(query, transaction);
    await store.saveAccount("user_1", "a@example.com", ANSWERS);
    await store.createKey("user_1", "000000000001", hash(1));
    await admin`UPDATE download_accounts SET terms_version = NULL, terms_accepted_at = NULL`;

    expect(await store.account("user_1")).toMatchObject({ termsAccepted: false });
    const declined = await store.saveAccount("user_1", "a@example.com", {
      ...ANSWERS,
      termsAccepted: false,
    });
    expect(declined.termsAccepted).toBe(false);
    expect(await acceptedTerms()).toEqual({ version: null, at: null });
    expect(await store.createKey("user_1", "000000000002", hash(2))).toEqual({
      ok: false,
      reason: "terms_not_accepted",
    });
    expect(await createKeyDirectory(query).findByPrefix("000000000001")).toMatchObject({
      prefix: "000000000001",
    });
    expect(await store.activeKey("user_1")).toBe("000000000001");

    const accepted = await store.saveAccount("user_1", "a@example.com", ANSWERS);
    expect(accepted.termsAccepted).toBe(true);
    expect(await acceptedTerms()).toMatchObject({ version: TERMS_VERSION });
    expect((await store.createKey("user_1", "000000000002", hash(2))).ok).toBe(true);
  });

  test("the first acceptance of a version keeps its time when answers are saved again", async () => {
    const store = createAccountStore(query, transaction);
    await store.saveAccount("user_1", "a@example.com", ANSWERS);
    await admin`UPDATE download_accounts SET terms_accepted_at = '2026-01-02T03:04:05Z'`;
    const first = await acceptedTerms();
    for (const termsAccepted of [true, false]) {
      const saved = await store.saveAccount("user_1", "a@example.com", {
        ...ANSWERS,
        termsAccepted,
      });
      expect(saved.termsAccepted).toBe(true);
      expect(await acceptedTerms()).toEqual(first);
    }
  });

  test("an older version blocks new keys until the current one is accepted", async () => {
    const store = createAccountStore(query, transaction);
    await store.saveAccount("user_1", "a@example.com", ANSWERS);
    await admin`
      UPDATE download_accounts
      SET terms_version = '2000-01-01', terms_accepted_at = '2000-01-01T00:00:00Z'`;
    const older = await acceptedTerms();
    expect(await store.account("user_1")).toMatchObject({ termsAccepted: false });
    expect(await store.createKey("user_1", "000000000001", hash(1))).toEqual({
      ok: false,
      reason: "terms_not_accepted",
    });
    await store.saveAccount("user_1", "a@example.com", { ...ANSWERS, termsAccepted: false });
    expect(await acceptedTerms()).toEqual(older);

    await store.saveAccount("user_1", "a@example.com", ANSWERS);
    const [row]: { version: string; recent: boolean }[] = await admin`
      SELECT terms_version AS version, terms_accepted_at > NOW() - interval '1 hour' AS recent
      FROM download_accounts`;
    expect(row).toEqual({ version: TERMS_VERSION, recent: true });
    expect((await store.createKey("user_1", "000000000001", hash(1))).ok).toBe(true);
  });

  test("the database rejects a terms version without its time, and a time without its version", async () => {
    await createAccountStore(query, transaction).saveAccount("user_1", "a@example.com", ANSWERS);
    for (const column of ["terms_version", "terms_accepted_at"]) {
      await expect(query(`UPDATE download_accounts SET ${column} = NULL`)).rejects.toThrow(
        "terms_acceptance_recorded",
      );
    }
  });

  test("the database rejects an unknown building", async () => {
    await expect(
      query(
        "INSERT INTO download_accounts (clerk_user_id, email, name, company, building) VALUES ($1, $2, $3, $4, $5)",
        ["user_1", "a@example.com", ANSWERS.name, ANSWERS.company, "x"],
      ),
    ).rejects.toThrow("valid_building");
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

  test("finds the owner's newest unrevoked key", async () => {
    const store = createAccountStore(query, transaction);
    expect(await store.activeKey("user_1")).toBeNull();
    await store.saveAccount("user_1", "a@example.com", ANSWERS);
    await store.saveAccount("user_2", "b@example.com", ANSWERS);
    await store.createKey("user_1", "000000000001", hash(1));
    await store.createKey("user_1", "000000000002", hash(2));
    await store.createKey("user_2", "000000000003", hash(3));
    expect(await store.activeKey("user_1")).toBe("000000000002");
    await store.revokeKey("user_1", "000000000002");
    expect(await store.activeKey("user_1")).toBe("000000000001");
    await store.revokeKey("user_1", "000000000001");
    expect(await store.activeKey("user_1")).toBeNull();
    expect(await store.activeKey("user_2")).toBe("000000000003");
  });

  test("revokes only the owner's key, and the directory stops finding it", async () => {
    const store = createAccountStore(query, transaction);
    const directory = createKeyDirectory(query);
    await store.saveAccount("user_1", "a@example.com", ANSWERS);
    await store.createKey("user_1", "00000000000a", hash(10));
    const found = { prefix: "00000000000a", accountDownloads: 0, downloadLimit: null };
    expect(await directory.findByHash(hash(10))).toEqual(found);
    expect(await directory.findByPrefix("00000000000a")).toEqual(found);
    expect(await store.revokeKey("user_2", "00000000000a")).toBeNull();
    expect(await store.revokeKey("user_1", "00000000000a")).toEqual({ keyHash: hash(10) });
    expect(await directory.findByHash(hash(10))).toBeNull();
    expect(await directory.findByPrefix("00000000000a")).toBeNull();
    expect(await directory.findByPrefix("ffffffffffff")).toBeNull();
  });

  async function addUsage(prefix: string, daysAgo: number, downloads: number): Promise<void> {
    await admin`INSERT INTO download_key_usage (key_prefix, day, downloads)
                VALUES (${prefix}, (NOW() AT TIME ZONE 'UTC')::date - ${daysAgo}::int, ${downloads})`;
  }

  test("sums the downloads of every key of the account, revoked ones too", async () => {
    const store = createAccountStore(query, transaction);
    const directory = createKeyDirectory(query);
    await store.saveAccount("user_1", "a@example.com", ANSWERS);
    await store.saveAccount("user_2", "b@example.com", ANSWERS);
    await store.createKey("user_1", "00000000000a", hash(10));
    await store.createKey("user_1", "00000000000b", hash(11));
    await store.createKey("user_2", "00000000000c", hash(12));
    await addUsage("00000000000a", 0, 5);
    await addUsage("00000000000a", 3, 70);
    await addUsage("00000000000b", 0, 200);
    await addUsage("00000000000c", 0, 4000);
    await store.revokeKey("user_1", "00000000000b");
    await store.createKey("user_1", "00000000000d", hash(13));
    expect((await directory.findByHash(hash(10)))?.accountDownloads).toBe(275);
    expect((await directory.findByPrefix("00000000000d"))?.accountDownloads).toBe(275);
    expect((await directory.findByPrefix("00000000000c"))?.accountDownloads).toBe(4000);
  });

  test("counts 30 UTC days, today and the 29 before it", async () => {
    const store = createAccountStore(query, transaction);
    const directory = createKeyDirectory(query);
    await store.saveAccount("user_1", "a@example.com", ANSWERS);
    await store.createKey("user_1", "00000000000a", hash(10));
    await addUsage("00000000000a", 30, 1000);
    expect((await directory.findByHash(hash(10)))?.accountDownloads).toBe(0);
    await addUsage("00000000000a", 29, 100);
    await addUsage("00000000000a", 0, 1);
    expect((await directory.findByHash(hash(10)))?.accountDownloads).toBe(101);
  });

  test("reads the account's own limit, which saving the account leaves alone", async () => {
    const store = createAccountStore(query, transaction);
    const directory = createKeyDirectory(query);
    await store.saveAccount("user_1", "a@example.com", ANSWERS);
    await store.createKey("user_1", "00000000000a", hash(10));
    for (const limit of [500_000, 0, null]) {
      await admin`UPDATE download_accounts SET download_limit = ${limit}`;
      await store.saveAccount("user_1", "a@example.com", { ...ANSWERS, company: "Another Co" });
      expect((await directory.findByHash(hash(10)))?.downloadLimit).toBe(limit);
      expect((await directory.findByPrefix("00000000000a"))?.downloadLimit).toBe(limit);
    }
    await expect(admin.unsafe("UPDATE download_accounts SET download_limit = -1")).rejects.toThrow(
      "valid_download_limit",
    );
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

  test("the API role reads documents, and writes nothing", async () => {
    await api`SELECT id, source_url, removal_reason, served_sha256 FROM documents LIMIT 1`;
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

  test("the API role reads no capture failure details or removal reasons", async () => {
    await api`SELECT license, provenance_url FROM publishing_captures LIMIT 1`;
    await api`SELECT source, first_attempted_at FROM captures LIMIT 1`;
    await expect(api`SELECT license FROM captures`).rejects.toThrow(/permission denied/);
    await expect(api`SELECT error_detail FROM captures`).rejects.toThrow(/permission denied/);
    await expect(api`SELECT locator FROM captures`).rejects.toThrow(/permission denied/);
    await expect(api`SELECT reason FROM removals`).rejects.toThrow(/permission denied/);
    await expect(files`SELECT 1 FROM captures LIMIT 1`).rejects.toThrow(/permission denied/);
    await expect(files`SELECT 1 FROM removals LIMIT 1`).rejects.toThrow(/permission denied/);
  });

  test("the grants fail when a group belongs to pg_read_all_data without inheriting it", async () => {
    const reader = `reader_test_${process.pid}`;
    await admin.unsafe(`CREATE ROLE ${reader} NOINHERIT IN ROLE pg_read_all_data`);
    try {
      await expect(runGrants(FILES_ROLE, reader)).rejects.toThrow(
        /is or belongs to pg_read_all_data/,
      );
    } finally {
      await admin.unsafe(`DROP OWNED BY ${reader}`);
      await admin.unsafe(`DROP ROLE ${reader}`);
    }
  });

  test.each([
    [API_LOGIN, "pg_read_all_data"],
    [API_LOGIN, "pg_write_all_data"],
    [FILES_LOGIN, "pg_read_all_data"],
    [FILES_LOGIN, "pg_write_all_data"],
  ])("the grants fail when %s is also in %s", async (login, role) => {
    await admin.unsafe(`GRANT ${role} TO ${login}`);
    try {
      await expect(runGrants(FILES_ROLE, API_ROLE)).rejects.toThrow(
        `role ${login} is or belongs to ${role}`,
      );
    } finally {
      await admin.unsafe(`REVOKE ${role} FROM ${login}`);
    }
  });

  test.each([
    [API_ROLE, "INSERT ON documents", "INSERT documents.id"],
    [API_ROLE, "UPDATE (status) ON documents", "UPDATE documents.status"],
    [API_ROLE, "SELECT (email) ON download_accounts", "SELECT download_accounts.email"],
    [API_ROLE, "SELECT (clerk_user_id) ON download_keys", "SELECT download_keys.clerk_user_id"],
    [API_ROLE, "SELECT ON download_key_usage", "SELECT download_key_usage.key_prefix"],
    [API_ROLE, "SELECT (error_detail) ON captures", "SELECT captures.error_detail"],
    [API_ROLE, "SELECT (reason) ON removals", "SELECT removals.reason"],
    [FILES_ROLE, "SELECT (id) ON documents", "SELECT documents.id"],
    [FILES_ROLE, "DELETE ON download_keys", "DELETE download_keys"],
    [FILES_ROLE, "UPDATE (key_hash) ON download_keys", "UPDATE download_keys.key_hash"],
  ])("the grants fail when %s gets another role with %s", async (group, grant, error) => {
    const extra = `extra_test_${process.pid}`;
    await admin.unsafe(`CREATE ROLE ${extra}`);
    await admin.unsafe(`GRANT ${grant} TO ${extra}`);
    await admin.unsafe(`GRANT ${extra} TO ${group}`);
    try {
      await expect(runGrants(FILES_ROLE, API_ROLE)).rejects.toThrow(
        `role ${group} can ${error} through role ${extra}`,
      );
    } finally {
      await admin.unsafe(`DROP OWNED BY ${extra}`);
      await admin.unsafe(`DROP ROLE ${extra}`);
    }
  });

  test.each([
    [API_LOGIN, "SELECT (email) ON download_accounts", "SELECT download_accounts.email"],
    [FILES_LOGIN, "SELECT ON documents", "SELECT documents.id"],
  ])(
    "the grants fail when %s can SET ROLE to, but not inherit, a role with %s",
    async (login, grant, error) => {
      const extra = `extra_test_${process.pid}`;
      await admin.unsafe(`CREATE ROLE ${extra}`);
      await admin.unsafe(`GRANT ${grant} TO ${extra}`);
      await admin.unsafe(`GRANT ${extra} TO ${login} WITH INHERIT FALSE`);
      try {
        await expect(runGrants(FILES_ROLE, API_ROLE)).rejects.toThrow(
          `role ${login} can ${error} through role ${extra}`,
        );
      } finally {
        await admin.unsafe(`DROP OWNED BY ${extra}`);
        await admin.unsafe(`DROP ROLE ${extra}`);
      }
    },
  );

  test.each([
    [API_LOGIN, "pg_read_all_data"],
    [FILES_LOGIN, "pg_write_all_data"],
  ])("the grants pass when %s belongs to %s with neither INHERIT nor SET", async (login, role) => {
    await admin.unsafe(`GRANT ${role} TO ${login} WITH INHERIT FALSE, SET FALSE`);
    try {
      await runGrants(FILES_ROLE, API_ROLE);
    } finally {
      await admin.unsafe(`REVOKE ${role} FROM ${login}`);
    }
  });

  test("the grants pass when a files login belongs to a reader with neither INHERIT nor SET", async () => {
    const extra = `extra_test_${process.pid}`;
    await admin.unsafe(`CREATE ROLE ${extra}`);
    await admin.unsafe(`GRANT SELECT ON documents TO ${extra}`);
    await admin.unsafe(`GRANT ${extra} TO ${FILES_LOGIN} WITH INHERIT FALSE, SET FALSE`);
    try {
      await runGrants(FILES_ROLE, API_ROLE);
      await expect(files`SELECT 1 FROM documents LIMIT 1`).rejects.toThrow(/permission denied/);
    } finally {
      await admin.unsafe(`DROP OWNED BY ${extra}`);
      await admin.unsafe(`DROP ROLE ${extra}`);
    }
  });

  test("the grants fail when a login can SET ROLE to a role that inherits a reader", async () => {
    const extra = `extra_test_${process.pid}`;
    const reader = `reader_test_${process.pid}`;
    await admin.unsafe(`CREATE ROLE ${reader}`);
    await admin.unsafe(`GRANT SELECT ON documents TO ${reader}`);
    await admin.unsafe(`CREATE ROLE ${extra}`);
    await admin.unsafe(`GRANT ${reader} TO ${extra} WITH INHERIT TRUE, SET FALSE`);
    await admin.unsafe(`GRANT ${extra} TO ${FILES_LOGIN} WITH INHERIT FALSE, SET TRUE`);
    try {
      await expect(runGrants(FILES_ROLE, API_ROLE)).rejects.toThrow(
        `role ${FILES_LOGIN} can SELECT documents.id through role ${extra}`,
      );
    } finally {
      for (const role of [extra, reader]) {
        await admin.unsafe(`DROP OWNED BY ${role}`);
        await admin.unsafe(`DROP ROLE ${role}`);
      }
    }
  });

  test("the grants fail when a login member has a grant of its own", async () => {
    await admin.unsafe(`GRANT TRUNCATE ON download_key_usage TO ${FILES_LOGIN}`);
    try {
      await expect(runGrants(FILES_ROLE, API_ROLE)).rejects.toThrow(
        `role ${FILES_LOGIN} can TRUNCATE download_key_usage through its own grants or PUBLIC`,
      );
    } finally {
      await admin.unsafe(`REVOKE TRUNCATE ON download_key_usage FROM ${FILES_LOGIN}`);
    }
  });

  test("the grants fail when PUBLIC can read a table", async () => {
    await admin.unsafe("GRANT SELECT ON document_fonts TO PUBLIC");
    try {
      await expect(runGrants(FILES_ROLE, API_ROLE)).rejects.toThrow(
        new RegExp(
          `role ${API_ROLE} can SELECT document_fonts\\.\\w+ through its own grants or PUBLIC`,
        ),
      );
    } finally {
      await admin.unsafe("REVOKE SELECT ON document_fonts FROM PUBLIC");
    }
  });

  test("the grants fail when a files login can create tables through another role", async () => {
    const extra = `extra_test_${process.pid}`;
    await admin.unsafe(`CREATE ROLE ${extra}`);
    await admin.unsafe(`GRANT CREATE ON SCHEMA public TO ${extra}`);
    await admin.unsafe(`GRANT ${extra} TO ${FILES_LOGIN}`);
    try {
      await expect(runGrants(FILES_ROLE, API_ROLE)).rejects.toThrow(
        `role ${FILES_LOGIN} can create tables in schema public through ${extra}`,
      );
    } finally {
      await admin.unsafe(`DROP OWNED BY ${extra}`);
      await admin.unsafe(`DROP ROLE ${extra}`);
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

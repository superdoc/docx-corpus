import { describe, expect, test } from "bun:test";
import { hashKey, keyPrefix } from "@docx-corpus/shared/download-keys";
import type { Account, AccountAnswers, AccountStore, KeySummary } from "./accounts";
import { handleKeysApi, type KeysApiDeps } from "./keys-api";

const USER = "user_123";
const SESSION = "session-token";

function fakeStore() {
  const accounts = new Map<string, Account>();
  const keys: (KeySummary & { userId: string; hash: string })[] = [];
  const store: AccountStore = {
    async account(userId) {
      return accounts.get(userId) ?? null;
    },
    async keys(userId) {
      return keys.filter((key) => key.userId === userId);
    },
    async saveAccount(userId, email, answers: AccountAnswers) {
      const account = { ...answers, email, createdAt: "2026-12-11T12:00:00Z" };
      accounts.set(userId, account);
      return account;
    },
    async createKey(userId, prefix, hash) {
      if (!accounts.has(userId)) return { ok: false, reason: "no_account" };
      const active = keys.filter((key) => key.userId === userId && !key.revokedAt);
      if (active.length >= 5) return { ok: false, reason: "too_many_keys" };
      const key = { prefix, createdAt: "2026-12-11T12:00:00Z", lastUsedOn: null, revokedAt: null };
      keys.push({ ...key, userId, hash });
      return { ok: true, key };
    },
    async revokeKey(userId, prefix) {
      const key = keys.find((row) => row.userId === userId && row.prefix === prefix);
      if (!key) return null;
      key.revokedAt ??= "2026-12-11T13:00:00Z";
      return { keyHash: key.hash };
    },
  };
  return { store, accounts, keys };
}

function setup(overrides: Partial<KeysApiDeps> = {}) {
  const { store, accounts, keys } = fakeStore();
  const forgotten: string[][] = [];
  const deps: KeysApiDeps = {
    authenticate: async (request) =>
      request.headers.get("Authorization") === `Bearer ${SESSION}` ? USER : null,
    lookupUser: async () => ({ email: "person@example.com" }),
    accounts: store,
    keyAccess: { forget: (prefix, hash) => forgotten.push([prefix, hash]) },
    ...overrides,
  };
  function call(method: string, path: string, body?: unknown, session = SESSION) {
    const headers = new Headers({ Authorization: `Bearer ${session}` });
    if (body !== undefined) headers.set("Content-Type", "application/json");
    const init: RequestInit = { method, headers };
    if (body !== undefined) init.body = typeof body === "string" ? body : JSON.stringify(body);
    return handleKeysApi(new Request(`https://docxcorp.us${path}`, init), deps);
  }
  return { call, deps, accounts, keys, forgotten };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function jsonBody(response: Response): Promise<Record<string, unknown>> {
  const body: unknown = await response.json();
  if (!isRecord(body)) throw new Error(`Expected a JSON object, got ${JSON.stringify(body)}`);
  return body;
}

async function createdKey(response: Response): Promise<{ key: string; prefix: string }> {
  const { key, prefix } = await jsonBody(response);
  if (typeof key !== "string" || typeof prefix !== "string") {
    throw new Error("Expected the created key and its prefix");
  }
  return { key, prefix };
}

const ANSWERS = {
  company: "  Example Co ",
  building: "document_ai_or_agent",
  building_note: "Contract review agent",
  contact_opt_in: false,
};

describe("keys API", () => {
  test("is 401 without a valid Clerk session", async () => {
    const { call } = setup();
    const response = await call("GET", "/keys/api/account", undefined, "wrong");
    expect(response.status).toBe(401);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  test("is 503 when Clerk or the database isn't configured", async () => {
    for (const missing of [{ authenticate: undefined }, { accounts: undefined }]) {
      const { call } = setup(missing);
      expect((await call("GET", "/keys/api/account")).status).toBe(503);
    }
  });

  test("a new user has no account and no keys", async () => {
    const { call } = setup();
    const response = await call("GET", "/keys/api/account");
    expect(await response.json()).toEqual({ account: null, keys: [], max_active_keys: 5 });
  });

  test("saving answers takes the email from Clerk and leaves a blank name blank", async () => {
    const { call } = setup();
    const response = await call("PUT", "/keys/api/account", ANSWERS);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      account: {
        email: "person@example.com",
        name: null,
        company: "Example Co",
        building: "document_ai_or_agent",
        building_note: "Contract review agent",
        contact_opt_in: false,
        created_at: "2026-12-11T12:00:00Z",
      },
    });
  });

  test("the email can't be set from the form", async () => {
    const { call, accounts } = setup();
    await call("PUT", "/keys/api/account", { ...ANSWERS, email: "someone@else.example" });
    expect(accounts.get(USER)?.email).toBe("person@example.com");
  });

  test("contact opt-in is off unless sent as true", async () => {
    const { call, accounts } = setup();
    await call("PUT", "/keys/api/account", { building: "other" });
    expect(accounts.get(USER)?.contactOptIn).toBe(false);
    await call("PUT", "/keys/api/account", { building: "other", contact_opt_in: true });
    expect(accounts.get(USER)?.contactOptIn).toBe(true);
  });

  const invalid: [string, unknown, number][] = [
    ["an unknown building", { building: "crypto" }, 400],
    ["no building", { company: "x" }, 400],
    ["a long note", { building: "other", building_note: "x".repeat(501) }, 400],
    ["a non-string company", { building: "other", company: 5 }, 400],
    ["a string opt-in", { building: "other", contact_opt_in: "yes" }, 400],
    ["an array", [], 400],
    ["broken JSON", "{", 400],
    ["a huge body", { building: "other", padding: "x".repeat(5000) }, 413],
    [
      "a body over 4096 bytes in fewer characters",
      { building: "other", padding: "é".repeat(2100) },
      413,
    ],
  ];
  for (const [name, body, status] of invalid) {
    test(`rejects ${name}`, async () => {
      const { call, accounts } = setup();
      const response = await call("PUT", "/keys/api/account", body);
      expect(response.status).toBe(status);
      expect(accounts.size).toBe(0);
    });
  }

  test("stops reading a streamed body once it passes the limit", async () => {
    const { deps, accounts } = setup();
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++;
        controller.enqueue(new Uint8Array(1024).fill(32));
      },
    });
    const response = await handleKeysApi(
      new Request("https://docxcorp.us/keys/api/account", {
        method: "PUT",
        headers: { Authorization: `Bearer ${SESSION}`, "Content-Type": "application/json" },
        body,
      }),
      deps,
    );
    expect(response.status).toBe(413);
    expect(pulled).toBeLessThan(10);
    expect(accounts.size).toBe(0);
  });

  test("rejects answers that aren't JSON", async () => {
    const { deps, accounts } = setup();
    const response = await handleKeysApi(
      new Request("https://docxcorp.us/keys/api/account", {
        method: "PUT",
        headers: { Authorization: `Bearer ${SESSION}`, "Content-Type": "text/plain" },
        body: "building=other",
      }),
      deps,
    );
    expect(response.status).toBe(415);
    expect(accounts.size).toBe(0);
  });

  test("a key needs the answers first", async () => {
    const { call } = setup();
    const response = await call("POST", "/keys/api/keys");
    expect(response.status).toBe(409);
  });

  test("creates a key, returns it once and stores only its hash", async () => {
    const { call, keys } = setup();
    await call("PUT", "/keys/api/account", ANSWERS);
    const response = await call("POST", "/keys/api/keys");
    expect(response.status).toBe(201);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = await createdKey(response);
    const prefix = keyPrefix(body.key);
    expect(prefix).not.toBeNull();
    expect(body.prefix).toBe(`dxc_${prefix}`);
    expect(keys[0]?.hash).toBe(await hashKey(body.key));
    expect(JSON.stringify(keys)).not.toContain(body.key);

    const listed = await jsonBody(await call("GET", "/keys/api/account"));
    expect(listed.keys).toEqual([
      {
        prefix: `dxc_${prefix}`,
        created_at: "2026-12-11T12:00:00Z",
        last_used_on: null,
        revoked_at: null,
      },
    ]);
    expect(JSON.stringify(listed)).not.toContain(body.key);
  });

  test("caps active keys", async () => {
    const { call } = setup();
    await call("PUT", "/keys/api/account", ANSWERS);
    for (let i = 0; i < 5; i++) expect((await call("POST", "/keys/api/keys")).status).toBe(201);
    expect((await call("POST", "/keys/api/keys")).status).toBe(409);
  });

  test("revokes a key and forgets it in this isolate", async () => {
    const { call, keys, forgotten } = setup();
    await call("PUT", "/keys/api/account", ANSWERS);
    const { prefix } = await createdKey(await call("POST", "/keys/api/keys"));
    const response = await call("DELETE", `/keys/api/keys/${prefix}`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ revoked: prefix });
    expect(keys[0]?.revokedAt).not.toBeNull();
    expect(forgotten).toEqual([[prefix.slice(4), keys[0]?.hash ?? ""]]);
  });

  test("can't revoke someone else's key", async () => {
    const { call, deps, keys } = setup();
    await call("PUT", "/keys/api/account", ANSWERS);
    const { prefix } = await createdKey(await call("POST", "/keys/api/keys"));
    const other = setup({ accounts: deps.accounts, authenticate: async () => "user_other" });
    expect((await other.call("DELETE", `/keys/api/keys/${prefix}`)).status).toBe(404);
    expect(keys[0]?.revokedAt).toBeNull();
    expect(other.forgotten).toEqual([]);
  });

  test("answers 405 and 404 for other methods and paths", async () => {
    const { call } = setup();
    expect((await call("POST", "/keys/api/account")).status).toBe(405);
    expect((await call("GET", "/keys/api/keys")).status).toBe(405);
    expect((await call("GET", "/keys/api/keys/0123456789ab")).status).toBe(405);
    expect((await call("GET", "/keys/api/other")).status).toBe(404);
  });
});

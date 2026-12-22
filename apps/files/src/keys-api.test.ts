import { TERMS_VERSION } from "@docx-corpus/shared/api-contract";
import { isRecord } from "@docx-corpus/shared/is-record";
import { describe, expect, test } from "bun:test";
import {
  hashKey,
  importSigningKey,
  keyPrefix,
  verifyDocumentQuery,
} from "@docx-corpus/shared/download-keys";
import { isAccountResponse, isCreatedKey, isErrorResponse } from "@docx-corpus/site/keys-api";
import type { Account, AccountAnswers, AccountStore, KeySummary } from "./accounts";
import { handleKeysApi, type KeysApiDeps, previewExpiry } from "./keys-api";

const USER = "user_123";
const SESSION = "session-token";
const SIGNING = importSigningKey("signing-secret");
const NOW = new Date("2026-12-11T12:00:00Z");
const DOC = "5078747afec134839ca5009f296730a89e0c877e9d00085186a7c6c307ce784c";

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
    async activeKey(userId) {
      return keys.findLast((key) => key.userId === userId && !key.revokedAt)?.prefix ?? null;
    },
    async saveAccount(userId, email, answers: AccountAnswers) {
      const termsAccepted = answers.termsAccepted || accounts.get(userId)?.termsAccepted === true;
      const account = { ...answers, termsAccepted, email, createdAt: "2026-12-11T12:00:00Z" };
      accounts.set(userId, account);
      return account;
    },
    async createKey(userId, prefix, hash) {
      const account = accounts.get(userId);
      if (!account) return { ok: false, reason: "no_account" };
      if (!account.termsAccepted) return { ok: false, reason: "terms_not_accepted" };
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
    signingKey: SIGNING,
    now: () => NOW,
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
  accept_terms: TERMS_VERSION,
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
        terms_accepted: true,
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

  test("the terms are accepted only when their current version is sent", async () => {
    const { call, accounts } = setup();
    for (const body of [{ building: "other" }, { building: "other", accept_terms: null }]) {
      const response = await call("PUT", "/keys/api/account", body);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ account: { terms_accepted: false } });
    }
    await call("PUT", "/keys/api/account", { building: "other", accept_terms: TERMS_VERSION });
    expect(accounts.get(USER)?.termsAccepted).toBe(true);
  });

  test("agreeing to another version of the terms saves nothing and asks for a reload", async () => {
    const { call, accounts } = setup();
    const response = await call("PUT", "/keys/api/account", {
      ...ANSWERS,
      accept_terms: "2000-01-01",
    });
    expect(response.status).toBe(409);
    expect(await jsonBody(response)).toEqual({
      error:
        "The download terms have changed. Reload https://docxcorp.us/keys, then agree to the new version.",
    });
    expect(accounts.size).toBe(0);
  });

  test("the terms version and acceptance time can't be set from the form", async () => {
    const saved: unknown[] = [];
    const { store } = fakeStore();
    const { call } = setup({
      accounts: {
        ...store,
        saveAccount: (userId, email, answers) => {
          saved.push(answers);
          return store.saveAccount(userId, email, answers);
        },
      },
    });
    const response = await call("PUT", "/keys/api/account", {
      building: "other",
      terms_accepted: true,
      terms_version: "2099-01-01",
      terms_accepted_at: "2099-01-01T00:00:00Z",
    });
    expect(await response.json()).toMatchObject({ account: { terms_accepted: false } });
    expect(saved).toEqual([
      {
        name: null,
        company: null,
        building: "other",
        buildingNote: null,
        contactOptIn: false,
        termsAccepted: false,
      },
    ]);
  });

  const invalid: [string, unknown, number][] = [
    ["an unknown building", { building: "crypto" }, 400],
    ["no building", { company: "x" }, 400],
    ["a long note", { building: "other", building_note: "x".repeat(501) }, 400],
    ["a non-string company", { building: "other", company: 5 }, 400],
    ["a string opt-in", { building: "other", contact_opt_in: "yes" }, 400],
    ["true for the terms", { building: "other", accept_terms: true }, 400],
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

  test("a key needs the current terms, and the refusal says where to accept them", async () => {
    const { call, keys } = setup();
    await call("PUT", "/keys/api/account", { ...ANSWERS, accept_terms: null });
    const refused = await call("POST", "/keys/api/keys");
    expect(refused.status).toBe(409);
    expect(await jsonBody(refused)).toEqual({
      error:
        "Agree to the download terms first. Reload https://docxcorp.us/keys, then create the key again.",
    });
    expect(keys).toEqual([]);
    await call("PUT", "/keys/api/account", ANSWERS);
    expect((await call("POST", "/keys/api/keys")).status).toBe(201);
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

  test("the site reads the account, key and error responses as the handler writes them", async () => {
    const { call } = setup();
    const empty: unknown = await (await call("GET", "/keys/api/account")).json();
    expect(isAccountResponse(empty)).toBe(true);
    const refused: unknown = await (await call("POST", "/keys/api/keys")).json();
    expect(isErrorResponse(refused)).toBe(true);
    await call("PUT", "/keys/api/account", ANSWERS);
    const created: unknown = await (await call("POST", "/keys/api/keys")).json();
    expect(isCreatedKey(created)).toBe(true);
    const { prefix } = await createdKey(await call("POST", "/keys/api/keys"));
    await call("DELETE", `/keys/api/keys/${prefix}`);
    const full: unknown = await (await call("GET", "/keys/api/account")).json();
    expect(isAccountResponse(full)).toBe(true);
    expect(full).toMatchObject({
      account: { email: "person@example.com" },
      keys: [{ revoked_at: null }, { revoked_at: "2026-12-11T13:00:00Z" }],
    });
  });

  test("the site still reads an account from a Worker deployed before the terms", () => {
    const account = {
      email: "person@example.com",
      name: null,
      company: null,
      building: "other",
      building_note: null,
      contact_opt_in: false,
    };
    const response = { account, keys: [], max_active_keys: 5 };
    expect(isAccountResponse(response)).toBe(true);
    expect(isAccountResponse({ ...response, account: { ...account, terms_accepted: "yes" } })).toBe(
      false,
    );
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

describe("preview links", () => {
  async function previewUrl(response: Response): Promise<URL> {
    const { url } = await jsonBody(response);
    if (typeof url !== "string") throw new Error("Expected a preview URL");
    return new URL(url);
  }

  async function withKey(overrides: Partial<KeysApiDeps> = {}) {
    const api = setup(overrides);
    await api.call("PUT", "/keys/api/account", ANSWERS);
    const created = await createdKey(await api.call("POST", "/keys/api/keys"));
    return { ...api, prefix: created.prefix.slice(4) };
  }

  test("need a Clerk session", async () => {
    const { call } = await withKey();
    const response = await call("GET", `/keys/api/preview/${DOC}`, undefined, "wrong");
    expect(response.status).toBe(401);
  });

  test("are 409 without an active key", async () => {
    const { call } = setup();
    expect((await call("GET", `/keys/api/preview/${DOC}`)).status).toBe(409);
    await call("PUT", "/keys/api/account", ANSWERS);
    const { prefix } = await createdKey(await call("POST", "/keys/api/keys"));
    await call("DELETE", `/keys/api/keys/${prefix}`);
    const response = await call("GET", `/keys/api/preview/${DOC}`);
    expect(response.status).toBe(409);
    expect(await jsonBody(response)).toEqual({
      error: "Create a key at https://docxcorp.us/keys first",
    });
  });

  test("sign the document URL with the newest active key", async () => {
    const { call } = await withKey();
    const newest = await createdKey(await call("POST", "/keys/api/keys"));
    const response = await call("GET", `/keys/api/preview/${DOC}`);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const url = await previewUrl(response);
    expect(`${url.origin}${url.pathname}`).toBe(`https://docxcorp.us/documents/${DOC}.docx`);
    expect(url.searchParams.get("kid")).toBe(newest.prefix.slice(4));
    expect(url.searchParams.get("exp")).toBe(String(previewExpiry(NOW)));
    const check = await verifyDocumentQuery(
      await SIGNING,
      DOC,
      url.searchParams,
      NOW.getTime() / 1000,
    );
    expect(check).toEqual({ ok: true, kid: newest.prefix.slice(4) });
  });

  test("keep the same URL through the UTC day, so the browser cache serves repeats", async () => {
    let now = new Date("2026-12-11T00:00:01Z");
    const { call } = await withKey({ now: () => now });
    const first = await previewUrl(await call("GET", `/keys/api/preview/${DOC}`));
    now = new Date("2026-12-11T23:59:59Z");
    const later = await previewUrl(await call("GET", `/keys/api/preview/${DOC}`));
    expect(later.href).toBe(first.href);
    now = new Date("2026-12-12T00:00:00Z");
    const nextDay = await previewUrl(await call("GET", `/keys/api/preview/${DOC}`));
    expect(nextDay.href).not.toBe(first.href);
  });

  const invalidIds = [
    DOC.toUpperCase(),
    DOC.slice(1),
    `${DOC}0`,
    `${DOC}.docx`,
    "g".repeat(64),
    `..%2F${DOC}`,
    "",
  ];
  for (const id of invalidIds) {
    test(`are 400 for the id ${JSON.stringify(id)}`, async () => {
      const { call } = await withKey();
      expect((await call("GET", `/keys/api/preview/${id}`)).status).toBe(400);
    });
  }

  test("only answer GET", async () => {
    const { call } = await withKey();
    const response = await call("POST", `/keys/api/preview/${DOC}`);
    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("GET");
  });

  test("are 503 without a signing secret", async () => {
    const { call } = await withKey({ signingKey: undefined });
    expect((await call("GET", `/keys/api/preview/${DOC}`)).status).toBe(503);
  });
});

describe("previewExpiry", () => {
  const cases: [string, string][] = [
    ["2026-12-11T00:00:00Z", "2026-12-13T00:00:00Z"],
    ["2026-12-11T12:00:00Z", "2026-12-13T00:00:00Z"],
    ["2026-12-11T23:59:59.999Z", "2026-12-13T00:00:00Z"],
  ];
  for (const [now, expires] of cases) {
    test(`a link made at ${now} works until ${expires}`, () => {
      expect(previewExpiry(new Date(now))).toBe(new Date(expires).getTime() / 1000);
    });
  }
});

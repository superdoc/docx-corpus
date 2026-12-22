import {
  type AccountDetails,
  type AccountResponse,
  type CreatedKeyResponse,
  type ErrorResponse,
  type KeyDetails,
  type PreviewUrlResponse,
  type RevokedKeyResponse,
  type SavedAccountResponse,
  TERMS_VERSION,
} from "@docx-corpus/shared/api-contract";
import { isRecord } from "@docx-corpus/shared/is-record";
import {
  displayPrefix,
  generateKey,
  hashKey,
  signDocumentQuery,
} from "@docx-corpus/shared/download-keys";
import { documentUrl } from "@docx-corpus/shared/storage/keys";
import {
  type Account,
  type AccountAnswers,
  type AccountStore,
  BUILDING_CHOICES,
  type CreateKeyResult,
  type KeySummary,
  MAX_ACTIVE_KEYS,
} from "./accounts";
import type { KeyAccess } from "./key-access";

export interface ClerkUser {
  email: string | null;
}

export interface KeysApiDeps {
  authenticate?: (request: Request) => Promise<string | null>;
  lookupUser: (userId: string) => Promise<ClerkUser>;
  accounts?: AccountStore;
  keyAccess: Pick<KeyAccess, "forget">;
  signingKey?: Promise<CryptoKey>;
  now: () => Date;
}

const MAX_BODY_BYTES = 4096;
const LIMITS = { name: 200, company: 200, building_note: 500 } as const;
const KEY_PATH = /^\/keys\/api\/keys\/(?:dxc_)?([0-9a-f]{12})$/;
const PREVIEW_PATH = /^\/keys\/api\/preview\/([^/]*)$/;
const DOCUMENT_ID = /^[0-9a-f]{64}$/;
const DAY_SECONDS = 24 * 60 * 60;

export function previewExpiry(now: Date): number {
  return (Math.floor(now.getTime() / 1000 / DAY_SECONDS) + 2) * DAY_SECONDS;
}

const KEY_REFUSALS: Record<Extract<CreateKeyResult, { ok: false }>["reason"], string> = {
  no_account: "Answer the questions on https://docxcorp.us/keys first",
  terms_not_accepted:
    "Agree to the download terms first. Reload https://docxcorp.us/keys, then create the key again.",
  too_many_keys: `You can have ${MAX_ACTIVE_KEYS} active keys. Revoke one first.`,
};

class BadRequest extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return Response.json(data, {
    status,
    headers: { "Cache-Control": "no-store", "X-Robots-Tag": "noindex", ...headers },
  });
}

function error(message: string, status: number, headers: Record<string, string> = {}): Response {
  return json({ error: message } satisfies ErrorResponse, status, headers);
}

function accountJson(account: Account): AccountDetails {
  return {
    email: account.email,
    name: account.name,
    company: account.company,
    building: account.building,
    building_note: account.buildingNote,
    contact_opt_in: account.contactOptIn,
    terms_accepted: account.termsAccepted,
    created_at: account.createdAt,
  };
}

function keyJson(key: KeySummary): KeyDetails {
  return {
    prefix: displayPrefix(key.prefix),
    created_at: key.createdAt,
    last_used_on: key.lastUsedOn,
    revoked_at: key.revokedAt,
  };
}

function optionalText(body: Record<string, unknown>, field: keyof typeof LIMITS): string | null {
  const value = body[field];
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new BadRequest(`"${field}" must be a string`);
  const text = value.trim();
  if (text.length > LIMITS[field]) {
    throw new BadRequest(`"${field}" must be at most ${LIMITS[field]} characters`);
  }
  return text || null;
}

async function readText(request: Request): Promise<string> {
  if (!request.body) return "";
  const reader: ReadableStreamDefaultReader<unknown> = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!(value instanceof Uint8Array)) throw new Error("The request body is not a byte stream");
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel();
      throw new BadRequest("The request body is too large", 413);
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

function acceptsTerms(version: unknown): boolean {
  if (version === undefined || version === null) return false;
  if (typeof version !== "string") {
    throw new BadRequest('"accept_terms" must be the version of the terms you accept');
  }
  if (version !== TERMS_VERSION) {
    throw new BadRequest(
      "The download terms have changed. Reload https://docxcorp.us/keys, then agree to the new version.",
      409,
    );
  }
  return true;
}

async function readAnswers(request: Request): Promise<AccountAnswers> {
  if (!request.headers.get("Content-Type")?.startsWith("application/json")) {
    throw new BadRequest("Send the answers as application/json", 415);
  }
  const text = await readText(request);
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new BadRequest("The request body isn't valid JSON");
  }
  if (!isRecord(body)) {
    throw new BadRequest("The request body must be a JSON object");
  }
  const fields = body;
  const building = BUILDING_CHOICES.find((choice) => choice === fields.building);
  if (!building) {
    throw new BadRequest(`"building" must be one of ${BUILDING_CHOICES.join(", ")}`);
  }
  if (fields.contact_opt_in !== undefined && typeof fields.contact_opt_in !== "boolean") {
    throw new BadRequest('"contact_opt_in" must be true or false');
  }
  return {
    name: optionalText(fields, "name"),
    company: optionalText(fields, "company"),
    building,
    buildingNote: optionalText(fields, "building_note"),
    contactOptIn: fields.contact_opt_in === true,
    termsAccepted: acceptsTerms(fields.accept_terms),
  };
}

export async function handleKeysApi(request: Request, deps: KeysApiDeps): Promise<Response> {
  const { authenticate, accounts } = deps;
  if (!authenticate || !accounts) return error("Keys aren't available right now", 503);
  const userId = await authenticate(request);
  if (!userId) {
    return error("Sign in at https://docxcorp.us/keys", 401, { "WWW-Authenticate": "Bearer" });
  }

  const { pathname } = new URL(request.url);
  const method = request.method;
  try {
    if (pathname === "/keys/api/account") {
      if (method === "GET") {
        const [account, keys] = await Promise.all([
          accounts.account(userId),
          accounts.keys(userId),
        ]);
        return json({
          account: account && accountJson(account),
          keys: keys.map(keyJson),
          max_active_keys: MAX_ACTIVE_KEYS,
        } satisfies AccountResponse);
      }
      if (method === "PUT") {
        const answers = await readAnswers(request);
        const user = await deps.lookupUser(userId);
        if (!user.email) return error("Your account has no email address", 400);
        const account = await accounts.saveAccount(userId, user.email, answers);
        return json({ account: accountJson(account) } satisfies SavedAccountResponse);
      }
      return error("Method not allowed", 405, { Allow: "GET, PUT" });
    }

    if (pathname === "/keys/api/keys") {
      if (method !== "POST") return error("Method not allowed", 405, { Allow: "POST" });
      const { key, prefix } = generateKey();
      const result = await accounts.createKey(userId, prefix, await hashKey(key));
      if (!result.ok) return error(KEY_REFUSALS[result.reason], 409);
      return json({ key, ...keyJson(result.key) } satisfies CreatedKeyResponse, 201);
    }

    const previewId = PREVIEW_PATH.exec(pathname)?.[1];
    if (previewId !== undefined) {
      if (method !== "GET") return error("Method not allowed", 405, { Allow: "GET" });
      if (!DOCUMENT_ID.test(previewId)) return error("Not a document id", 400);
      if (!deps.signingKey) return error("Previews with a key aren't available right now", 503);
      const kid = await accounts.activeKey(userId);
      if (!kid) return error("Create a key at https://docxcorp.us/keys first", 409);
      const query = await signDocumentQuery(
        await deps.signingKey,
        previewId,
        previewExpiry(deps.now()),
        kid,
      );
      return json({ url: `${documentUrl(previewId)}?${query}` } satisfies PreviewUrlResponse);
    }

    const prefix = KEY_PATH.exec(pathname)?.[1];
    if (prefix) {
      if (method !== "DELETE") return error("Method not allowed", 405, { Allow: "DELETE" });
      const revoked = await accounts.revokeKey(userId, prefix);
      if (!revoked) return error("No such key", 404);
      deps.keyAccess.forget(prefix, revoked.keyHash);
      return json({ revoked: displayPrefix(prefix) } satisfies RevokedKeyResponse);
    }
    return error("Not found", 404);
  } catch (err) {
    if (err instanceof BadRequest) return error(err.message, err.status);
    throw err;
  }
}

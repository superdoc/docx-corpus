/**
 * Download keys and signed document URLs, shared by the files Worker (apps/files), which
 * issues keys and verifies both, and the API Worker (apps/api), which signs manifests.
 *
 * A key is `dxc_<prefix>_<secret>`: a 12-hex-digit prefix that identifies it and 48 hex
 * digits of secret. Only its SHA-256 is stored. A signed URL carries the prefix as `kid`,
 * an expiry as `exp` (Unix seconds) and `sig`, a truncated HMAC-SHA256 of the document
 * path, expiry and prefix under a secret the two Workers share.
 */

export const KEY_PATTERN = /^dxc_([0-9a-f]{12})_[0-9a-f]{48}$/;
export const PREFIX_PATTERN = /^[0-9a-f]{12}$/;
export const SIGNED_URL_TTL_SECONDS = 7 * 24 * 60 * 60;
export const SIGNATURE_PATTERN = /^[A-Za-z0-9_-]{22}$/;
export const KEYS_PAGE_URL = "https://docxcorp.us/keys";

const SIGNATURE_BYTES = 16;
const encoder = new TextEncoder();

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

export function generateKey(): { key: string; prefix: string } {
  const bytes = crypto.getRandomValues(new Uint8Array(30));
  const prefix = hex(bytes.subarray(0, 6));
  return { key: `dxc_${prefix}_${hex(bytes.subarray(6))}`, prefix };
}

export function keyPrefix(key: string): string | null {
  return KEY_PATTERN.exec(key)?.[1] ?? null;
}

export function displayPrefix(prefix: string): string {
  return `dxc_${prefix}`;
}

export async function hashKey(key: string): Promise<string> {
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(key))));
}

/** The token from an `Authorization: Bearer <token>` header, or null for any other header. */
export function bearerToken(header: string | null): string | null {
  const match = header ? /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(header) : null;
  return match?.[1] ?? null;
}

export function importSigningKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
}

async function signature(key: CryptoKey, id: string, exp: number, kid: string): Promise<string> {
  const payload = `v1\n/documents/${id}.docx\n${exp}\n${kid}`;
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(payload)));
  return base64url(mac.subarray(0, SIGNATURE_BYTES));
}

export async function signDocumentQuery(
  key: CryptoKey,
  id: string,
  exp: number,
  kid: string,
): Promise<string> {
  return `exp=${exp}&kid=${kid}&sig=${await signature(key, id, exp, kid)}`;
}

export type SignedUrlCheck =
  | { ok: true; kid: string }
  | { ok: false; reason: "invalid" | "expired" };

/** Checks `exp`, `kid` and `sig` on a document URL. Doesn't check whether the key is revoked. */
export async function verifyDocumentQuery(
  key: CryptoKey,
  id: string,
  params: URLSearchParams,
  nowSeconds: number,
): Promise<SignedUrlCheck> {
  const exp = params.get("exp") ?? "";
  const kid = params.get("kid") ?? "";
  const sig = params.get("sig") ?? "";
  if (!/^\d{1,12}$/.test(exp) || !PREFIX_PATTERN.test(kid) || !SIGNATURE_PATTERN.test(sig)) {
    return { ok: false, reason: "invalid" };
  }
  const expected = await signature(key, id, Number(exp), kid);
  let difference = 0;
  for (let i = 0; i < expected.length; i++) {
    difference |= expected.charCodeAt(i) ^ sig.charCodeAt(i);
  }
  if (difference !== 0) return { ok: false, reason: "invalid" };
  const expires = Number(exp);
  if (expires <= nowSeconds) return { ok: false, reason: "expired" };
  if (expires > nowSeconds + SIGNED_URL_TTL_SECONDS + 300) return { ok: false, reason: "invalid" };
  return { ok: true, kid };
}

export function hasSignedParams(params: URLSearchParams): boolean {
  return params.has("exp") || params.has("kid") || params.has("sig");
}

export const INVALID_KEY_MESSAGE = `This docx-corpus key is invalid or has been revoked.

Get a new free key at ${KEYS_PAGE_URL}, then send it with each request:
  export DOCXCORPUS_KEY=<your key>
  curl -H "Authorization: Bearer $DOCXCORPUS_KEY" -fO <file URL>
`;

export const EXPIRED_LINK_MESSAGE = `This signed docx-corpus link has expired or is invalid. Links in a signed manifest work for 7 days.

Download a fresh manifest with your key:
  curl -H "Authorization: Bearer $DOCXCORPUS_KEY" "https://api.docxcorp.us/manifest" -o manifest.txt

Get a free key at ${KEYS_PAGE_URL}
`;

import type { ErrorResponse } from "@docx-corpus/shared/api-contract";
import {
  bearerToken,
  EXPIRED_LINK_MESSAGE,
  hasSignedParams,
  INVALID_KEY_MESSAGE,
  keyPrefix,
  verifyDocumentQuery,
} from "@docx-corpus/shared/download-keys";
import { documentKey, extractedJsonKey, extractedTextKey } from "@docx-corpus/shared/storage/keys";
import { logWorkerError } from "@docx-corpus/shared/worker-log";
import type { ActiveKey } from "./accounts";
import type { KeyAccess } from "./key-access";
import { clientKind, type Meter, utcDay } from "./metering";

export type ByteRange = { offset: number; length?: number } | { suffix: number };

export interface StoredObject {
  size: number;
  httpEtag: string;
  uploaded: Date;
  writeHttpMetadata(headers: Headers): void;
}

export interface StoredObjectBody extends StoredObject {
  body: ReadableStream;
}

export interface DocumentBucket {
  get(
    key: string,
    options: { onlyIf: Headers; range?: ByteRange },
  ): Promise<StoredObject | StoredObjectBody | null>;
}

export interface KeyUsage {
  record(prefix: string, day: string): Promise<void>;
}

export interface HandlerDeps {
  bucket: DocumentBucket;
  meter: Meter;
  keys: Pick<KeyAccess, "findByKey" | "findByPrefix">;
  keyUsage: KeyUsage;
  signingKey?: Promise<CryptoKey>;
  keysApi: (request: Request) => Promise<Response>;
  anonymousLimit: number;
  accountLimit: number;
  usageToken?: string;
  now: () => Date;
  waitUntil: (promise: Promise<unknown>) => void;
}

type Downloader = { prefix: string } | null;

interface PublicFile {
  id: string;
  key: string;
  cacheControl: string;
  filename?: string;
  contentType?: string;
}

const FILE_PATH = /^\/(documents|extracted)\/([0-9a-f]{64})\.(docx|txt|json)$/;
const ALLOWED_ORIGINS = new Set([
  "https://docxcorp.us",
  "https://www.docxcorp.us",
  "http://localhost:3000",
]);
const CACHE_CONTROL = "max-age=14400";
const IMMUTABLE = "private, max-age=604800, immutable";
const REVALIDATE_SOON = "private, max-age=300";

function publicFile(pathname: string): PublicFile | null {
  const [, folder, id, extension] = FILE_PATH.exec(pathname) ?? [];
  if (!id) return null;
  switch (`${folder}/${extension}`) {
    case "documents/docx":
      return { id, key: documentKey(id), cacheControl: IMMUTABLE, filename: `${id}.docx` };
    case "extracted/txt":
      return {
        id,
        key: extractedTextKey(id),
        cacheControl: REVALIDATE_SOON,
        contentType: "text/plain; charset=utf-8",
      };
    case "extracted/json":
      return {
        id,
        key: extractedJsonKey(id),
        cacheControl: REVALIDATE_SOON,
        contentType: "application/json",
      };
    default:
      return null;
  }
}

export async function handleRequest(request: Request, deps: HandlerDeps): Promise<Response> {
  const url = new URL(request.url);
  const { pathname } = url;
  if (pathname.startsWith("/keys/api/")) return keysApi(request, deps);
  if (pathname === "/documents/usage") return usage(request, deps);
  if (request.method === "OPTIONS") return preflight(request);
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response(null, { status: 405, headers: { Allow: "GET, HEAD, OPTIONS" } });
  }
  const file = publicFile(pathname);
  if (!file) return notFound(request);
  const downloader = await identify(request, url, file.id, deps);
  if (downloader instanceof Response) return downloader;
  return serveFile(request, file, deps, downloader);
}

async function keysApi(request: Request, deps: HandlerDeps): Promise<Response> {
  try {
    return await deps.keysApi(request);
  } catch (error) {
    logWorkerError("Keys API failed:", error instanceof Error ? error.message : error);
    return Response.json({ error: "Something went wrong. Try again." } satisfies ErrorResponse, {
      status: 500,
      headers: { "Cache-Control": "no-store" },
    });
  }
}

async function identify(
  request: Request,
  url: URL,
  id: string,
  deps: HandlerDeps,
): Promise<Downloader | Response> {
  const authorization = request.headers.get("Authorization");
  if (authorization !== null && /^bearer\b/i.test(authorization)) {
    const key = bearerToken(authorization);
    if (!key || !keyPrefix(key)) return unauthorized(request, INVALID_KEY_MESSAGE);
    return lookup(request, deps, () => deps.keys.findByKey(key));
  }
  if (!hasSignedParams(url.searchParams)) return null;
  if (!deps.signingKey) {
    logWorkerError("Signed URL ignored: URL_SIGNING_SECRET is not set");
    return null;
  }
  const nowSeconds = Math.floor(deps.now().getTime() / 1000);
  const check = await verifyDocumentQuery(await deps.signingKey, id, url.searchParams, nowSeconds);
  if (!check.ok) return unauthorized(request, EXPIRED_LINK_MESSAGE);
  return lookup(request, deps, () => deps.keys.findByPrefix(check.kid));
}

async function lookup(
  request: Request,
  deps: HandlerDeps,
  find: () => Promise<ActiveKey | null>,
): Promise<Downloader | Response> {
  let key: ActiveKey | null;
  try {
    key = await find();
  } catch (error) {
    logWorkerError("Key lookup failed:", error instanceof Error ? error.message : error);
    return null;
  }
  if (!key) return unauthorized(request, INVALID_KEY_MESSAGE);
  const limit = key.downloadLimit ?? deps.accountLimit;
  if (request.method !== "HEAD" && key.accountDownloads >= limit) {
    return limitReached(request, accountLimitMessage(limit), deps.now());
  }
  return { prefix: key.prefix };
}

function unauthorized(request: Request, message: string): Response {
  const headers = responseHeaders(request);
  headers.set("Cache-Control", "no-store");
  headers.set("Content-Type", "text/plain; charset=utf-8");
  headers.set("WWW-Authenticate", 'Bearer realm="docxcorp.us"');
  return new Response(request.method === "HEAD" ? null : message, { status: 401, headers });
}

async function serveFile(
  request: Request,
  file: PublicFile,
  deps: HandlerDeps,
  downloader: Downloader,
  metered = false,
): Promise<Response> {
  const isHead = request.method === "HEAD";
  const range = isHead ? undefined : parseRange(request.headers.get("Range"));
  if (!downloader && !metered && !isHead) {
    const refused = await meterAnonymous(request, deps);
    if (refused) return refused;
    metered = true;
  }
  const onlyIf = new Headers(request.headers);
  onlyIf.delete("If-Unmodified-Since");
  let object: StoredObject | StoredObjectBody | null;
  try {
    object = await deps.bucket.get(file.key, { onlyIf, range });
  } catch (error) {
    if (!range) throw error;
    const whole = await deps.bucket.get(file.key, { onlyIf });
    if (!whole) return notFound(request);
    if (!("body" in whole)) return notModified(request, whole, file);
    await whole.body.cancel();
    if (preconditionFailed(request.headers, whole)) return notModified(request, whole, file);
    if (resolveRange(range, whole.size)) throw error;
    if (!ifRangeMatches(request.headers.get("If-Range"), whole)) {
      return serveFile(withoutRange(request), file, deps, downloader, metered);
    }
    return rangeNotSatisfiable(request, whole);
  }
  if (!object) return notFound(request);
  if (!("body" in object)) return notModified(request, object, file);
  if (preconditionFailed(request.headers, object)) {
    await object.body.cancel();
    return notModified(request, object, file);
  }

  if (range && !ifRangeMatches(request.headers.get("If-Range"), object)) {
    await object.body.cancel();
    return serveFile(withoutRange(request), file, deps, downloader, metered);
  }

  const headers = objectHeaders(request, object);
  object.writeHttpMetadata(headers);
  headers.set("Cache-Control", file.cacheControl);
  if (file.filename) {
    headers.set("Content-Disposition", `attachment; filename="${file.filename}"`);
  }
  if (file.contentType) {
    headers.set("Content-Type", file.contentType);
    headers.set("X-Content-Type-Options", "nosniff");
  }
  const span = range ? resolveRange(range, object.size) : null;
  if (downloader && !isHead && (!span || span.start === 0)) meterKey(downloader, deps);
  if (span) {
    headers.set("Content-Range", `bytes ${span.start}-${span.end}/${object.size}`);
    return new Response(object.body, { status: 206, headers });
  }
  headers.set("Accept-Ranges", "bytes");
  if (isHead) {
    await object.body.cancel();
    headers.set("Content-Length", String(object.size));
    return new Response(null, { status: 200, headers });
  }
  return new Response(object.body, { status: 200, headers });
}

function meterKey(downloader: { prefix: string }, deps: HandlerDeps): void {
  deps.waitUntil(
    Promise.resolve()
      .then(() => deps.keyUsage.record(downloader.prefix, utcDay(deps.now())))
      .catch((error: unknown) => {
        logWorkerError("Key metering failed:", error instanceof Error ? error.message : error);
      }),
  );
}

async function meterAnonymous(request: Request, deps: HandlerDeps): Promise<Response | null> {
  const ip = request.headers.get("CF-Connecting-IP");
  if (!ip) return null;
  const now = deps.now();
  let count: number;
  try {
    count = await deps.meter.record({
      ip,
      kind: clientKind(request.headers.get("User-Agent")),
      day: utcDay(now),
    });
  } catch (error) {
    logWorkerError("Metering failed:", error instanceof Error ? error.message : error);
    return null;
  }
  if (count <= deps.anonymousLimit) return null;
  const { origin, pathname } = new URL(request.url);
  const message = anonymousLimitMessage(deps, `${origin}${pathname}`);
  return limitReached(request, message, now);
}

function anonymousLimitMessage({ anonymousLimit, accountLimit }: HandlerDeps, url: string): string {
  return `Downloads without a key are limited to ${anonymousLimit} a day per IP address, counting every GET request, and this address has reached the limit. It resets at 00:00 UTC.

A free key allows ${accountLimit.toLocaleString("en-US")} files per account over 30 days. Get one at https://docxcorp.us/keys, then send it with each request:
  export DOCXCORPUS_KEY=<your key>
  curl -H "Authorization: Bearer $DOCXCORPUS_KEY" -fO ${url}

For wget -i, download a signed manifest with the key; its URLs work for 7 days without the header:
  curl -H "Authorization: Bearer $DOCXCORPUS_KEY" "https://api.docxcorp.us/manifest" -o manifest.txt
  wget --content-disposition -i manifest.txt

docx-corpus is built by SuperDoc, the DOCX Editor and Agent SDK: https://superdoc.dev
`;
}

function accountLimitMessage(limit: number): string {
  if (limit === 0) {
    return `This account's downloads are paused.

Think this is a mistake? Email help@docxcorp.us.
`;
  }
  return `This account is limited to ${limit.toLocaleString("en-US")} files over 30 days, counted across all its keys, and has reached the limit. Downloads stop counting 30 days after they were made, so the limit frees up as older days drop out.

Need more? Email help@docxcorp.us and tell us what you are building.

docx-corpus is built by SuperDoc, the DOCX Editor and Agent SDK: https://superdoc.dev
`;
}

function limitReached(request: Request, message: string, now: Date): Response {
  const midnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  const headers = responseHeaders(request);
  headers.set("Cache-Control", "no-store");
  headers.set("Content-Type", "text/plain; charset=utf-8");
  headers.set("Retry-After", String(Math.max(1, Math.ceil((midnight - now.getTime()) / 1000))));
  return new Response(message, { status: 429, headers });
}

async function usage(request: Request, deps: HandlerDeps): Promise<Response> {
  const headers = { "Cache-Control": "no-store", "X-Robots-Tag": "noindex" };
  if (!(await bearerMatches(request.headers.get("Authorization"), deps.usageToken))) {
    return new Response("Unauthorized\n", {
      status: 401,
      headers: { ...headers, "WWW-Authenticate": "Bearer" },
    });
  }
  if (request.method !== "GET") {
    return new Response(null, { status: 405, headers: { ...headers, Allow: "GET" } });
  }
  return Response.json(await deps.meter.usage(), { headers });
}

async function bearerMatches(header: string | null, token: string | undefined): Promise<boolean> {
  const credentials = /^Bearer (.+)$/i.exec(header ?? "")?.[1];
  if (!token || !credentials) return false;
  const encoder = new TextEncoder();
  const digest = async (value: string) =>
    new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value)));
  const given = await digest(credentials);
  const expected = await digest(token);
  let difference = 0;
  for (let i = 0; i < expected.length; i++) difference |= (given[i] ?? 0) ^ (expected[i] ?? 0);
  return difference === 0;
}

function parseRange(header: string | null): ByteRange | undefined {
  const match = header ? /^bytes=(\d*)-(\d*)$/i.exec(header.trim()) : null;
  if (!match) return undefined;
  const [, first = "", last = ""] = match;
  if (first === "" && last === "") return undefined;
  if (first === "") return Number(last) > 0 ? { suffix: bytePosition(last) } : undefined;
  const offset = bytePosition(first);
  if (last === "") return { offset };
  const end = bytePosition(last);
  if (end < offset) return undefined;
  return { offset, length: Math.min(end - offset + 1, Number.MAX_SAFE_INTEGER) };
}

function bytePosition(digits: string): number {
  return Math.min(Number(digits), Number.MAX_SAFE_INTEGER);
}

function resolveRange(range: ByteRange, size: number): { start: number; end: number } | null {
  if ("suffix" in range) {
    return size === 0 ? null : { start: Math.max(size - range.suffix, 0), end: size - 1 };
  }
  if (range.offset >= size) return null;
  const end = range.length === undefined ? size : Math.min(range.offset + range.length, size);
  return { start: range.offset, end: end - 1 };
}

function ifRangeMatches(value: string | null, object: StoredObject): boolean {
  if (value === null) return true;
  if (value.startsWith('"') || value.startsWith("W/")) return value === object.httpEtag;
  return Date.parse(value) === lastModifiedSeconds(object);
}

function withoutRange(request: Request): Request {
  const headers = new Headers(request.headers);
  headers.delete("Range");
  headers.delete("If-Range");
  return new Request(request.url, { method: request.method, headers });
}

function notModified(request: Request, object: StoredObject, file: PublicFile): Response {
  const status = preconditionFailed(request.headers, object) ? 412 : 304;
  const headers = objectHeaders(request, object);
  if (status === 304) headers.set("Cache-Control", file.cacheControl);
  return new Response(null, { status, headers });
}

function preconditionFailed(headers: Headers, object: StoredObject): boolean {
  const ifMatch = headers.get("If-Match");
  if (ifMatch !== null) {
    const tags = ifMatch.split(",").map((tag) => tag.trim());
    return !tags.includes("*") && !tags.includes(object.httpEtag);
  }
  const ifUnmodifiedSince = Date.parse(headers.get("If-Unmodified-Since") ?? "");
  return !Number.isNaN(ifUnmodifiedSince) && lastModifiedSeconds(object) > ifUnmodifiedSince;
}

function rangeNotSatisfiable(request: Request, object: StoredObject): Response {
  const headers = objectHeaders(request, object);
  headers.set("Content-Range", `bytes */${object.size}`);
  headers.set("Content-Length", "0");
  return new Response(null, { status: 416, headers });
}

function notFound(request: Request): Response {
  const headers = responseHeaders(request);
  headers.set("Content-Type", "text/plain; charset=utf-8");
  return new Response("Not found\n", { status: 404, headers });
}

function preflight(request: Request): Response {
  const origin = request.headers.get("Origin");
  if (!origin) return new Response(null, { status: 400 });
  const method = request.headers.get("Access-Control-Request-Method");
  if (!ALLOWED_ORIGINS.has(origin) || (method !== null && method !== "GET" && method !== "HEAD")) {
    return new Response(null, { status: 403, headers: { Vary: "Origin" } });
  }
  const headers = new Headers({
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, HEAD",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
    "X-Robots-Tag": "noindex",
  });
  const requested = request.headers.get("Access-Control-Request-Headers");
  if (requested) headers.set("Access-Control-Allow-Headers", requested);
  return new Response(null, { status: 204, headers });
}

function objectHeaders(request: Request, object: StoredObject): Headers {
  const headers = responseHeaders(request);
  headers.set("ETag", object.httpEtag);
  headers.set("Last-Modified", object.uploaded.toUTCString());
  return headers;
}

function responseHeaders(request: Request): Headers {
  const headers = new Headers({
    "Cache-Control": CACHE_CONTROL,
    Vary: "Origin",
    "X-Robots-Tag": "noindex",
  });
  const origin = request.headers.get("Origin");
  if (origin && ALLOWED_ORIGINS.has(origin)) headers.set("Access-Control-Allow-Origin", origin);
  return headers;
}

function lastModifiedSeconds(object: StoredObject): number {
  return Math.floor(object.uploaded.getTime() / 1000) * 1000;
}

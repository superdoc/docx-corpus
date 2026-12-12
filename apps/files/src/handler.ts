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

export interface HandlerDeps {
  bucket: DocumentBucket;
  meter: Meter;
  usageToken?: string;
  now: () => Date;
  waitUntil: (promise: Promise<unknown>) => void;
}

const DOCUMENT_PATH = /^\/documents\/([0-9a-f]{64})\.docx$/;
const ALLOWED_ORIGINS = new Set([
  "https://docxcorp.us",
  "https://www.docxcorp.us",
  "http://localhost:3000",
]);
const CACHE_CONTROL = "max-age=14400";

export async function handleRequest(request: Request, deps: HandlerDeps): Promise<Response> {
  const { pathname } = new URL(request.url);
  if (pathname === "/documents/usage") return usage(request, deps);
  if (request.method === "OPTIONS") return preflight(request);
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response(null, { status: 405, headers: { Allow: "GET, HEAD, OPTIONS" } });
  }
  const id = DOCUMENT_PATH.exec(pathname)?.[1];
  if (!id) return notFound(request);
  return serveDocument(request, `documents/${id}.docx`, deps);
}

async function serveDocument(request: Request, key: string, deps: HandlerDeps): Promise<Response> {
  const isHead = request.method === "HEAD";
  const range = isHead ? undefined : parseRange(request.headers.get("Range"));
  const onlyIf = new Headers(request.headers);
  onlyIf.delete("If-Unmodified-Since");
  let object: StoredObject | StoredObjectBody | null;
  try {
    object = await deps.bucket.get(key, { onlyIf, range });
  } catch (error) {
    if (!range) throw error;
    const whole = await deps.bucket.get(key, { onlyIf });
    if (!whole) return notFound(request);
    if (!("body" in whole)) return notModified(request, whole);
    await whole.body.cancel();
    if (preconditionFailed(request.headers, whole)) return notModified(request, whole);
    if (resolveRange(range, whole.size)) throw error;
    if (!ifRangeMatches(request.headers.get("If-Range"), whole)) {
      return serveDocument(withoutRange(request), key, deps);
    }
    return rangeNotSatisfiable(request, whole);
  }
  if (!object) return notFound(request);
  if (!("body" in object)) return notModified(request, object);
  if (preconditionFailed(request.headers, object)) {
    await object.body.cancel();
    return notModified(request, object);
  }

  if (range && !ifRangeMatches(request.headers.get("If-Range"), object)) {
    await object.body.cancel();
    return serveDocument(withoutRange(request), key, deps);
  }

  const headers = objectHeaders(request, object);
  object.writeHttpMetadata(headers);
  const span = range ? resolveRange(range, object.size) : null;
  if (!isHead && (!span || span.start === 0)) meterDownload(request, deps);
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

function meterDownload(request: Request, deps: HandlerDeps): void {
  const ip = request.headers.get("CF-Connecting-IP");
  if (!ip) return;
  const download = {
    ip,
    kind: clientKind(request.headers.get("User-Agent")),
    day: utcDay(deps.now()),
  };
  deps.waitUntil(
    Promise.resolve()
      .then(() => deps.meter.record(download))
      .catch((error: unknown) => {
        console.error("Metering failed:", error instanceof Error ? error.message : error);
      }),
  );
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

export function parseRange(header: string | null): ByteRange | undefined {
  const match = header ? /^bytes=(\d*)-(\d*)$/i.exec(header.trim()) : null;
  if (!match) return undefined;
  const [, first, last] = match;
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

function notModified(request: Request, object: StoredObject): Response {
  const status = preconditionFailed(request.headers, object) ? 412 : 304;
  return new Response(null, { status, headers: objectHeaders(request, object) });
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

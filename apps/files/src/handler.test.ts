import { describe, expect, test } from "bun:test";
import { isRecord } from "@docx-corpus/shared/is-record";
import {
  ACCOUNT_30_DAY_LIMIT,
  EXPIRED_LINK_MESSAGE,
  generateKey,
  INVALID_KEY_MESSAGE,
  importSigningKey,
  SIGNED_URL_TTL_SECONDS,
  signDocumentQuery,
} from "@docx-corpus/shared/download-keys";
import {
  type ByteRange,
  type DocumentBucket,
  type HandlerDeps,
  handleRequest,
  type StoredObject,
  type StoredObjectBody,
} from "./handler";
import type { AccountStore, ActiveKey } from "./accounts";
import { handleKeysApi, previewExpiry } from "./keys-api";
import type { Download, Meter } from "./metering";

const ID = "5078747afec134839ca5009f296730a89e0c877e9d00085186a7c6c307ce784c";
const URL_PATH = `/documents/${ID}.docx`;
const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const ETAG = '"7fd8c7cd419ffdf57b6703bf4e542f72"';
const UPLOADED = new Date("2026-06-12T20:01:45.123Z");
const LAST_MODIFIED = "Fri, 12 Jun 2026 20:01:45 GMT";
const IMMUTABLE = "private, max-age=604800, immutable";
const SHORT = "max-age=14400";
const BYTES = Uint8Array.from({ length: 1000 }, (_, i) => i % 251);

function matchesAny(header: string, etag: string, weak: boolean): boolean {
  return header.split(",").some((raw) => {
    const tag = raw.trim();
    if (tag === "*") return true;
    return (weak ? tag.replace(/^W\//, "") : tag) === etag;
  });
}

function preconditionsPass(headers: Headers, uploaded: Date): boolean {
  const seconds = Math.floor(uploaded.getTime() / 1000) * 1000;
  const ifMatch = headers.get("If-Match");
  if (ifMatch !== null && !matchesAny(ifMatch, ETAG, false)) return false;
  const ifUnmodified = Date.parse(headers.get("If-Unmodified-Since") ?? "");
  if (ifMatch === null && !Number.isNaN(ifUnmodified) && seconds >= ifUnmodified) return false;
  const ifNoneMatch = headers.get("If-None-Match");
  if (ifNoneMatch !== null) return !matchesAny(ifNoneMatch, ETAG, true);
  const ifModified = Date.parse(headers.get("If-Modified-Since") ?? "");
  return Number.isNaN(ifModified) || seconds > ifModified;
}

function fakeBucket(
  objects: Record<string, Uint8Array> = { [`documents/${ID}.docx`]: BYTES },
  contentType: (key: string) => string = () => DOCX,
) {
  const calls: { method: string; key: string; range?: ByteRange }[] = [];
  const cancelled: string[] = [];

  function metadata(key: string, size: number): StoredObject {
    return {
      size,
      httpEtag: ETAG,
      uploaded: UPLOADED,
      writeHttpMetadata(headers) {
        headers.set("Content-Type", contentType(key));
      },
    };
  }

  const bucket: DocumentBucket = {
    async get(key, { onlyIf, range }) {
      calls.push({ method: "get", key, range });
      const bytes = objects[key];
      if (!bytes) return null;
      if (range && "offset" in range && range.offset >= bytes.length) {
        throw new Error("get: The requested range is not satisfiable (10039)");
      }
      const object = metadata(key, bytes.length);
      if (!preconditionsPass(onlyIf, object.uploaded)) return object;
      let slice = bytes;
      if (range && "suffix" in range) slice = bytes.slice(Math.max(bytes.length - range.suffix, 0));
      else if (range) {
        const end = range.length === undefined ? bytes.length : range.offset + range.length;
        slice = bytes.slice(range.offset, end);
      }
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(slice);
          controller.close();
        },
        cancel() {
          cancelled.push(key);
        },
      });
      const withBody: StoredObjectBody = { ...object, body };
      return withBody;
    },
  };
  return { bucket, calls, cancelled };
}

function request(path: string, init: RequestInit = {}): Request {
  return new Request(`https://docxcorp.us${path}`, init);
}

function fakeMeter() {
  const recorded: Download[] = [];
  const meter: Meter = {
    async record(download) {
      recorded.push(download);
      return recorded.length;
    },
    async usage() {
      return { retention_days: 30, days: [] };
    },
  };
  return { meter, recorded };
}

function deps(overrides: Partial<HandlerDeps> = {}): HandlerDeps {
  return {
    bucket: fakeBucket().bucket,
    meter: fakeMeter().meter,
    keys: { findByKey: async () => null, findByPrefix: async () => null },
    keyUsage: { record: async () => {} },
    keysApi: async () => new Response("keys api", { status: 418 }),
    anonymousLimit: 100,
    accountLimit: 100_000,
    now: () => new Date("2026-12-11T12:00:00Z"),
    waitUntil: () => {},
    ...overrides,
  };
}

function activeKey(prefix: string, account: Partial<ActiveKey> = {}): ActiveKey {
  return { prefix, accountDownloads: 0, downloadLimit: null, ...account };
}

async function bytesOf(response: Response): Promise<Uint8Array> {
  return new Uint8Array(await response.arrayBuffer());
}

describe("GET a document", () => {
  test("returns the stored bytes with the bucket's headers", async () => {
    const response = await handleRequest(request(URL_PATH), deps());
    expect(response.status).toBe(200);
    expect(await bytesOf(response)).toEqual(BYTES);
    expect(Object.fromEntries(response.headers)).toEqual({
      "accept-ranges": "bytes",
      "cache-control": IMMUTABLE,
      "content-disposition": `attachment; filename="${ID}.docx"`,
      "content-type": DOCX,
      etag: ETAG,
      "last-modified": LAST_MODIFIED,
      vary: "Origin",
      "x-robots-tag": "noindex",
    });
  });

  test("reads the object at documents/<id>.docx", async () => {
    const { bucket, calls } = fakeBucket();
    await handleRequest(request(URL_PATH), deps({ bucket }));
    expect(calls).toEqual([{ method: "get", key: `documents/${ID}.docx`, range: undefined }]);
  });

  test("ignores the query string", async () => {
    const response = await handleRequest(request(`${URL_PATH}?download=1`), deps());
    expect(response.status).toBe(200);
  });

  test("returns 404 for a well-formed id that isn't stored", async () => {
    const missing = "0".repeat(64);
    const response = await handleRequest(request(`/documents/${missing}.docx`), deps());
    expect(response.status).toBe(404);
    expect(response.headers.get("cache-control")).toBe(SHORT);
    expect(response.headers.get("vary")).toBe("Origin");
    expect(response.headers.get("x-robots-tag")).toBe("noindex");
  });
});

describe("GET extracted text", () => {
  const IP = "203.0.113.7";
  const KEY = generateKey();
  const NOW = new Date("2026-12-11T12:00:00Z");
  const TEXT = `/extracted/${ID}.txt`;
  const JSON_PATH = `/extracted/${ID}.json`;
  const SOON = "private, max-age=300";
  const TYPES: Record<string, string> = {
    [TEXT]: "text/plain; charset=utf-8",
    [JSON_PATH]: "application/json",
  };

  function extracted(count = 1, account: Partial<ActiveKey> = {}) {
    const { bucket, calls } = fakeBucket(
      {
        [`documents/${ID}.docx`]: BYTES,
        [`extracted/${ID}.txt`]: BYTES,
        [`extracted/${ID}.json`]: BYTES,
        [`private/extracted/${ID}.txt`]: BYTES,
        [`private/extracted/${ID}/${ID}.txt`]: BYTES,
      },
      () => "application/octet-stream",
    );
    const metered: Download[] = [];
    const recorded: { prefix: string; day: string }[] = [];
    const signing = importSigningKey("signing-secret");
    const overrides = deps({
      bucket,
      meter: {
        async record(download) {
          metered.push(download);
          return count;
        },
        usage: async () => ({ retention_days: 30, days: [] }),
      },
      keys: {
        findByKey: async () => activeKey(KEY.prefix, account),
        findByPrefix: async (prefix) => activeKey(prefix, account),
      },
      keyUsage: {
        async record(prefix, day) {
          recorded.push({ prefix, day });
        },
      },
      signingKey: signing,
      now: () => NOW,
    });
    async function get(path: string, init: RequestInit = {}) {
      const headers = new Headers(init.headers);
      headers.set("CF-Connecting-IP", IP);
      const response = await handleRequest(request(path, { ...init, headers }), overrides);
      await Promise.resolve();
      return response;
    }
    async function signed(path: string, id = ID) {
      const exp = NOW.getTime() / 1000 + 3600;
      return get(`${path}?${await signDocumentQuery(await signing, id, exp, KEY.prefix)}`);
    }
    return { get, signed, calls, metered, recorded };
  }

  const bearer = { headers: { Authorization: `Bearer ${KEY.key}` } };

  for (const path of [TEXT, JSON_PATH]) {
    test(`${path.slice(-4)} is served inline as its own type, whatever the bucket stored, with a short cache`, async () => {
      const { get, calls } = extracted();
      const response = await get(path);
      expect(response.status).toBe(200);
      expect(await bytesOf(response)).toEqual(BYTES);
      expect(calls.map((call) => call.key)).toEqual([path.slice(1)]);
      expect(Object.fromEntries(response.headers)).toEqual({
        "accept-ranges": "bytes",
        "cache-control": SOON,
        "content-type": TYPES[path] ?? "",
        etag: ETAG,
        "last-modified": LAST_MODIFIED,
        vary: "Origin",
        "x-content-type-options": "nosniff",
        "x-robots-tag": "noindex",
      });
    });

    test(`${path.slice(-4)} keeps its type and short cache on a range and on HEAD`, async () => {
      const { get } = extracted();
      const range = await get(path, { headers: { Range: "bytes=0-9" } });
      const head = await get(path, { method: "HEAD" });
      expect([range.status, head.status]).toEqual([206, 200]);
      for (const { headers } of [range, head]) {
        expect(headers.get("content-type")).toBe(TYPES[path] ?? "");
        expect(headers.get("x-content-type-options")).toBe("nosniff");
        expect(headers.get("cache-control")).toBe(SOON);
      }
    });

    test(`${path.slice(-4)} revalidates with its ETag`, async () => {
      const { get } = extracted();
      const response = await get(path, { headers: { "If-None-Match": ETAG } });
      expect(response.status).toBe(304);
      expect(response.headers.get("cache-control")).toBe(SOON);
    });

    test(`${path.slice(-4)} counts against the anonymous daily limit`, async () => {
      const allowed = extracted(100);
      expect((await allowed.get(path)).status).toBe(200);
      expect(allowed.metered).toHaveLength(1);
      const refused = extracted(101);
      const response = await refused.get(path);
      expect(response.status).toBe(429);
      expect(await response.text()).toContain(`-fO https://docxcorp.us${path}\n`);
      expect(refused.calls).toEqual([]);
      expect((await refused.get(path, { method: "HEAD" })).status).toBe(200);
      expect(refused.metered).toHaveLength(1);
    });

    test(`${path.slice(-4)} counts against the account of a key or a signed document link`, async () => {
      const allowed = extracted(1, { accountDownloads: 99_999 });
      expect((await allowed.get(path, bearer)).status).toBe(200);
      expect((await allowed.signed(path)).status).toBe(200);
      expect(allowed.metered).toEqual([]);
      expect(allowed.recorded).toEqual([
        { prefix: KEY.prefix, day: "2026-12-11" },
        { prefix: KEY.prefix, day: "2026-12-11" },
      ]);
      const refused = extracted(1, { accountDownloads: 100_000 });
      for (const response of [await refused.get(path, bearer), await refused.signed(path)]) {
        expect(response.status).toBe(429);
        expect(await response.text()).toStartWith("This account is limited to 100,000 files");
      }
      expect(refused.calls).toEqual([]);
      expect((await refused.get(path, { ...bearer, method: "HEAD" })).status).toBe(200);
    });
  }

  test("a link signed for another document is 401", async () => {
    const { signed, calls } = extracted();
    expect((await signed(TEXT, "b".repeat(64))).status).toBe(401);
    expect(calls).toEqual([]);
  });

  for (const path of [
    `/extracted/${ID}.docx`,
    `/extracted/${ID}`,
    `/extracted/${ID}.txt/`,
    `/extracted/${ID}.xml`,
    `/extracted/${ID.toUpperCase()}.txt`,
    `/extracted/${ID.slice(1)}.txt`,
    `/extracted/${ID}/${ID}.txt`,
    `/extracted/../private/extracted/${ID}.txt`,
    `/extracted/..%2Fprivate%2Fextracted%2F${ID}.txt`,
    `/private/extracted/${ID}.txt`,
    `/private/extracted/${ID}/${ID}.txt`,
    `/documents/${ID}.json`,
    "/extracted/",
  ]) {
    test(`404 without touching the bucket, even with a key: ${path}`, async () => {
      const { get, calls } = extracted();
      expect((await get(path, bearer)).status).toBe(404);
      expect(calls).toEqual([]);
    });
  }
});

describe("id validation", () => {
  const invalid = [
    `/documents/${ID.toUpperCase()}.docx`,
    `/documents/${ID.slice(1)}.docx`,
    `/documents/${ID}0.docx`,
    `/documents/${ID}`,
    `/documents/${ID}.txt`,
    `/documents/${ID}.docx/extra`,
    `/documents/${"g".repeat(64)}.docx`,
    `/documents/..%2F${ID}.docx`,
    `/documents/sub/${ID}.docx`,
    `/extracted/${ID}.docx`,
    `/private/documents/${ID}.docx`,
    `/documents/..%2Fprivate%2Fdocuments%2F${ID}.docx`,
    "/documents/",
  ];

  for (const path of invalid) {
    test(`404 without touching the bucket: ${path}`, async () => {
      const { bucket, calls } = fakeBucket();
      const response = await handleRequest(request(path), deps({ bucket }));
      expect(response.status).toBe(404);
      expect(calls).toEqual([]);
    });
  }
});

describe("HEAD a document", () => {
  test("returns the GET headers and the length without a body", async () => {
    const { bucket, cancelled } = fakeBucket();
    const response = await handleRequest(request(URL_PATH, { method: "HEAD" }), deps({ bucket }));
    expect(response.status).toBe(200);
    expect(response.body).toBeNull();
    expect(response.headers.get("content-length")).toBe(String(BYTES.length));
    expect(response.headers.get("content-type")).toBe(DOCX);
    expect(response.headers.get("etag")).toBe(ETAG);
    expect(response.headers.get("last-modified")).toBe(LAST_MODIFIED);
    expect(response.headers.get("accept-ranges")).toBe("bytes");
    expect(response.headers.get("cache-control")).toBe(IMMUTABLE);
    expect(cancelled).toEqual([`documents/${ID}.docx`]);
  });

  test("answers 304 to a matching If-None-Match", async () => {
    const init = { method: "HEAD", headers: { "If-None-Match": ETAG } };
    const response = await handleRequest(request(URL_PATH, init), deps());
    expect(response.status).toBe(304);
  });

  test("returns 404 for a missing document", async () => {
    const path = `/documents/${"a".repeat(64)}.docx`;
    const response = await handleRequest(request(path, { method: "HEAD" }), deps());
    expect(response.status).toBe(404);
  });
});

describe("range requests", () => {
  async function ranged(range: string, extra: Record<string, string> = {}) {
    return handleRequest(request(URL_PATH, { headers: { Range: range, ...extra } }), deps());
  }

  test("bytes=0-99 returns the first 100 bytes", async () => {
    const response = await ranged("bytes=0-99");
    expect(response.status).toBe(206);
    expect(response.headers.get("content-range")).toBe(`bytes 0-99/${BYTES.length}`);
    expect(response.headers.get("content-type")).toBe(DOCX);
    expect(response.headers.get("etag")).toBe(ETAG);
    expect(response.headers.get("accept-ranges")).toBeNull();
    expect(response.headers.get("cache-control")).toBe(IMMUTABLE);
    expect(await bytesOf(response)).toEqual(BYTES.slice(0, 100));
  });

  test("the range unit is case-insensitive", async () => {
    const response = await ranged("Bytes=0-9");
    expect(response.status).toBe(206);
    expect(response.headers.get("content-range")).toBe(`bytes 0-9/${BYTES.length}`);
  });

  test("an open range runs to the end", async () => {
    const response = await ranged("bytes=990-");
    expect(response.status).toBe(206);
    expect(response.headers.get("content-range")).toBe(`bytes 990-999/${BYTES.length}`);
    expect(await bytesOf(response)).toEqual(BYTES.slice(990));
  });

  test("a suffix range returns the last bytes", async () => {
    const response = await ranged("bytes=-10");
    expect(response.headers.get("content-range")).toBe(`bytes 990-999/${BYTES.length}`);
    expect(await bytesOf(response)).toEqual(BYTES.slice(990));
  });

  test("a range past the end is cut at the last byte", async () => {
    const response = await ranged("bytes=900-99999");
    expect(response.status).toBe(206);
    expect(response.headers.get("content-range")).toBe(`bytes 900-999/${BYTES.length}`);
    expect(await bytesOf(response)).toEqual(BYTES.slice(900));
  });

  test("a range starting past the end is 416", async () => {
    const response = await ranged("bytes=5000-");
    expect(response.status).toBe(416);
    expect(response.headers.get("content-range")).toBe(`bytes */${BYTES.length}`);
    expect(response.headers.get("etag")).toBe(ETAG);
    expect(response.headers.get("cache-control")).toBe(SHORT);
    expect(response.body).toBeNull();
  });

  const HUGE = "9".repeat(400);
  for (const [header, status, contentRange] of [
    [`bytes=-${HUGE}`, 206, `bytes 0-999/${BYTES.length}`],
    [`bytes=0-${HUGE}`, 206, `bytes 0-999/${BYTES.length}`],
    [`bytes=990-${HUGE}`, 206, `bytes 990-999/${BYTES.length}`],
    [`bytes=${HUGE}-`, 416, `bytes */${BYTES.length}`],
    [`bytes=${HUGE}-${HUGE}`, 416, `bytes */${BYTES.length}`],
  ] as const) {
    test(`${header.replaceAll(HUGE, "<400 nines>")} reads R2 with safe integers`, async () => {
      const { bucket, calls } = fakeBucket();
      const response = await handleRequest(
        request(URL_PATH, { headers: { Range: header } }),
        deps({ bucket }),
      );
      expect(response.status).toBe(status);
      expect(response.headers.get("content-range")).toBe(contentRange);
      const range = calls[0]?.range ?? {};
      expect(Object.values(range).every(Number.isSafeInteger)).toBe(true);
    });
  }

  for (const header of ["bytes=abc", "bytes=10-5", "bytes=0-1,5-6", "items=0-1", "bytes=-0"]) {
    test(`ignores ${header} and returns the whole file`, async () => {
      const response = await ranged(header);
      expect(response.status).toBe(200);
      expect(await bytesOf(response)).toEqual(BYTES);
    });
  }

  test("If-Range with the current ETag keeps the range", async () => {
    const response = await ranged("bytes=0-9", { "If-Range": ETAG });
    expect(response.status).toBe(206);
  });

  test("If-Range with the Last-Modified date keeps the range", async () => {
    const response = await ranged("bytes=0-9", { "If-Range": LAST_MODIFIED });
    expect(response.status).toBe(206);
  });

  test("If-Range with another ETag returns the whole file", async () => {
    const response = await ranged("bytes=0-9", { "If-Range": '"stale"' });
    expect(response.status).toBe(200);
    expect(await bytesOf(response)).toEqual(BYTES);
  });

  test("If-Range with another ETag ignores an unsatisfiable range", async () => {
    const response = await ranged("bytes=5000-", { "If-Range": '"stale"' });
    expect(response.status).toBe(200);
  });
});

describe("conditional requests", () => {
  async function conditional(headers: Record<string, string>) {
    return handleRequest(request(URL_PATH, { headers }), deps());
  }

  for (const value of [ETAG, `W/${ETAG}`, "*", `"other", ${ETAG}`]) {
    test(`If-None-Match: ${value} is 304`, async () => {
      const response = await conditional({ "If-None-Match": value });
      expect(response.status).toBe(304);
      expect(response.body).toBeNull();
      expect(Object.fromEntries(response.headers)).toEqual({
        "cache-control": IMMUTABLE,
        etag: ETAG,
        "last-modified": LAST_MODIFIED,
        vary: "Origin",
        "x-robots-tag": "noindex",
      });
    });
  }

  test("If-None-Match with another ETag returns the file", async () => {
    const response = await conditional({ "If-None-Match": '"other"' });
    expect(response.status).toBe(200);
  });

  test("If-Modified-Since at Last-Modified is 304", async () => {
    const response = await conditional({ "If-Modified-Since": LAST_MODIFIED });
    expect(response.status).toBe(304);
  });

  test("If-Modified-Since before Last-Modified returns the file", async () => {
    const response = await conditional({ "If-Modified-Since": "Thu, 01 Jan 2026 00:00:00 GMT" });
    expect(response.status).toBe(200);
  });

  test("a matching If-None-Match wins over a range", async () => {
    const response = await conditional({ "If-None-Match": ETAG, Range: "bytes=0-9" });
    expect(response.status).toBe(304);
  });

  test("a matching If-None-Match wins over an unsatisfiable range", async () => {
    const response = await conditional({ "If-None-Match": ETAG, Range: "bytes=5000-" });
    expect(response.status).toBe(304);
    expect(response.headers.get("etag")).toBe(ETAG);
  });

  test("a failed If-Match wins over an unsatisfiable range", async () => {
    const response = await conditional({ "If-Match": '"other"', Range: "bytes=5000-" });
    expect(response.status).toBe(412);
  });

  test("If-Match with another ETag is 412", async () => {
    const response = await conditional({ "If-Match": '"other"' });
    expect(response.status).toBe(412);
    expect(response.headers.get("cache-control")).toBe(SHORT);
  });

  test("If-Match with the current ETag returns the file", async () => {
    const response = await conditional({ "If-Match": ETAG });
    expect(response.status).toBe(200);
  });

  test("If-Unmodified-Since at Last-Modified returns the file", async () => {
    const response = await conditional({ "If-Unmodified-Since": LAST_MODIFIED });
    expect(response.status).toBe(200);
    expect(await bytesOf(response)).toEqual(BYTES);
  });

  test("If-Unmodified-Since at Last-Modified keeps a range", async () => {
    const response = await conditional({
      "If-Unmodified-Since": LAST_MODIFIED,
      Range: "bytes=0-9",
    });
    expect(response.status).toBe(206);
    expect(await bytesOf(response)).toEqual(BYTES.slice(0, 10));
  });

  test("a failed If-Unmodified-Since wins over an unsatisfiable range", async () => {
    const response = await conditional({
      "If-Unmodified-Since": "Thu, 01 Jan 2026 00:00:00 GMT",
      Range: "bytes=5000-",
    });
    expect(response.status).toBe(412);
  });

  test("If-Unmodified-Since before Last-Modified is 412", async () => {
    const response = await conditional({ "If-Unmodified-Since": "Thu, 01 Jan 2026 00:00:00 GMT" });
    expect(response.status).toBe(412);
  });
});

describe("CORS", () => {
  for (const origin of [
    "https://docxcorp.us",
    "https://www.docxcorp.us",
    "http://localhost:3000",
  ]) {
    test(`allows ${origin}`, async () => {
      const response = await handleRequest(
        request(URL_PATH, { headers: { Origin: origin } }),
        deps(),
      );
      expect(response.headers.get("access-control-allow-origin")).toBe(origin);
      expect(response.headers.get("vary")).toBe("Origin");
    });
  }

  test("leaves other origins without CORS headers", async () => {
    const headers = { Origin: "https://example.com" };
    const response = await handleRequest(request(URL_PATH, { headers }), deps());
    expect(response.status).toBe(200);
    expect(response.headers.get("access-control-allow-origin")).toBeNull();
  });

  test("answers a preflight from an allowed origin", async () => {
    const headers = {
      Origin: "https://docxcorp.us",
      "Access-Control-Request-Method": "GET",
      "Access-Control-Request-Headers": "range",
    };
    const response = await handleRequest(request(URL_PATH, { method: "OPTIONS", headers }), deps());
    expect(response.status).toBe(204);
    expect(Object.fromEntries(response.headers)).toEqual({
      "access-control-allow-headers": "range",
      "access-control-allow-methods": "GET, HEAD",
      "access-control-allow-origin": "https://docxcorp.us",
      "access-control-max-age": "86400",
      vary: "Origin",
      "x-robots-tag": "noindex",
    });
  });

  test("rejects a preflight from another origin", async () => {
    const headers = { Origin: "https://example.com", "Access-Control-Request-Method": "GET" };
    const response = await handleRequest(request(URL_PATH, { method: "OPTIONS", headers }), deps());
    expect(response.status).toBe(403);
  });

  test("rejects a preflight for another method", async () => {
    const headers = { Origin: "https://docxcorp.us", "Access-Control-Request-Method": "POST" };
    const response = await handleRequest(request(URL_PATH, { method: "OPTIONS", headers }), deps());
    expect(response.status).toBe(403);
  });

  test("rejects OPTIONS without an origin", async () => {
    const response = await handleRequest(request(URL_PATH, { method: "OPTIONS" }), deps());
    expect(response.status).toBe(400);
  });
});

test("other methods are 405", async () => {
  const response = await handleRequest(request(URL_PATH, { method: "POST" }), deps());
  expect(response.status).toBe(405);
  expect(response.headers.get("allow")).toBe("GET, HEAD, OPTIONS");
});

describe("download metering", () => {
  const IP = "203.0.113.7";

  async function download(init: RequestInit = {}, overrides: Partial<HandlerDeps> = {}) {
    const { meter, recorded } = fakeMeter();
    const pending: Promise<unknown>[] = [];
    const headers = new Headers(init.headers);
    if (!headers.has("CF-Connecting-IP")) headers.set("CF-Connecting-IP", IP);
    const response = await handleRequest(
      request(URL_PATH, { ...init, headers }),
      deps({ meter, waitUntil: (promise) => pending.push(promise), ...overrides }),
    );
    await Promise.all(pending);
    return { response, recorded, pending };
  }

  test("records a GET with the client's IP, kind and UTC day", async () => {
    const { recorded } = await download(
      { headers: { "User-Agent": "Wget/1.21.4" } },
      { now: () => new Date("2026-12-11T23:59:59.999-03:00") },
    );
    expect(recorded).toEqual([{ ip: IP, kind: "curl-wget", day: "2026-12-12" }]);
  });

  test("records before reading the bucket", async () => {
    const order: string[] = [];
    const { bucket } = fakeBucket();
    const meter: Meter = {
      async record() {
        order.push("record");
        return 1;
      },
      usage: async () => ({ retention_days: 30, days: [] }),
    };
    const traced: DocumentBucket = {
      get: (key, options) => {
        order.push("get");
        return bucket.get(key, options);
      },
    };
    await download({}, { meter, bucket: traced });
    expect(order).toEqual(["record", "get"]);
  });

  test("records a range that starts at byte 0 and a suffix range", async () => {
    expect((await download({ headers: { Range: "bytes=0-99" } })).recorded).toHaveLength(1);
    expect((await download({ headers: { Range: "bytes=-10" } })).recorded).toHaveLength(1);
  });

  test("records a stale If-Range once", async () => {
    for (const range of ["bytes=0-20", "bytes=10-20"]) {
      const { response, recorded } = await download({
        headers: { Range: range, "If-Range": '"stale"' },
      });
      expect(response.status).toBe(200);
      expect(recorded).toHaveLength(1);
    }
  });

  test("counts a GET that may return the whole file, whatever the outcome", async () => {
    const missing = `/documents/${"b".repeat(64)}.docx`;
    const { meter, recorded } = fakeMeter();
    const headers = { "CF-Connecting-IP": IP };
    await handleRequest(request(missing, { headers }), deps({ meter }));
    const statuses: number[] = [];
    const cases: Record<string, string>[] = [
      { "If-None-Match": ETAG },
      { "If-Match": '"other"' },
      { "If-Unmodified-Since": "Thu, 01 Jan 2026 00:00:00 GMT" },
      { "If-Unmodified-Since": "Thu, 01 Jan 2026 00:00:00 GMT", Range: "bytes=5000-" },
      { Range: "bytes=5000-" },
    ];
    for (const conditions of cases) {
      const response = await handleRequest(
        request(URL_PATH, { headers: { ...headers, ...conditions } }),
        deps({ meter }),
      );
      statuses.push(response.status);
    }
    expect(statuses).toEqual([304, 412, 412, 412, 416]);
    expect(recorded).toHaveLength(6);
  });

  test("counts every ranged GET, so a range from byte 1 can't skip the meter", async () => {
    for (const range of ["bytes=1-", "bytes=500-", "bytes=5000-"]) {
      expect((await download({ headers: { Range: range } })).recorded).toHaveLength(1);
    }
  });

  test("does not record HEAD", async () => {
    const { recorded } = await download({ method: "HEAD" });
    expect(recorded).toEqual([]);
  });

  test("does not record a request without CF-Connecting-IP", async () => {
    const { meter, recorded } = fakeMeter();
    await handleRequest(request(URL_PATH), deps({ meter }));
    expect(recorded).toEqual([]);
  });

  const failures: [string, Meter["record"]][] = [
    ["rejects", async () => Promise.reject(new Error("storage unavailable"))],
    [
      "throws",
      () => {
        throw new Error("METER_SECRET is not set");
      },
    ],
  ];

  for (const [name, record] of failures) {
    test(`still serves the file when metering ${name}`, async () => {
      const meter: Meter = { record, usage: async () => ({ retention_days: 30, days: [] }) };
      const { response } = await download({}, { meter });
      expect(response.status).toBe(200);
      expect(await bytesOf(response)).toEqual(BYTES);
    });
  }
});

describe("anonymous daily limit", () => {
  const IP = "203.0.113.7";
  const NOW = new Date("2026-12-11T22:00:00.250Z");

  async function attempt(count: number, init: RequestInit = {}, limit = 100) {
    const { bucket, calls } = fakeBucket();
    const meter: Meter = {
      record: async () => count,
      usage: async () => ({ retention_days: 30, days: [] }),
    };
    const headers = new Headers(init.headers);
    headers.set("CF-Connecting-IP", IP);
    const response = await handleRequest(
      request(URL_PATH, { ...init, headers }),
      deps({ meter, bucket, anonymousLimit: limit, now: () => NOW }),
    );
    return { response, calls };
  }

  test("serves the download that reaches the limit", async () => {
    const { response } = await attempt(100);
    expect(response.status).toBe(200);
  });

  test("refuses the next one with 429 and when to retry, without reading the bucket", async () => {
    const { response, calls } = await attempt(101, { headers: { Origin: "https://docxcorp.us" } });
    expect(response.status).toBe(429);
    expect(calls).toEqual([]);
    expect(Object.fromEntries(response.headers)).toEqual({
      "access-control-allow-origin": "https://docxcorp.us",
      "cache-control": "no-store",
      "content-type": "text/plain; charset=utf-8",
      "retry-after": "7200",
      vary: "Origin",
      "x-robots-tag": "noindex",
    });
  });

  test("the 429 body says what happened, how to get a key and how to send it", async () => {
    const { response } = await attempt(101);
    expect(await response.text()).toBe(
      [
        "Downloads without a key are limited to 100 a day per IP address, counting every GET request, and this address has reached the limit. It resets at 00:00 UTC.",
        "",
        "A free key allows 100,000 files per account over 30 days. Get one at https://docxcorp.us/keys, then send it with each request:",
        "  export DOCXCORPUS_KEY=<your key>",
        `  curl -H "Authorization: Bearer $DOCXCORPUS_KEY" -fO https://docxcorp.us${URL_PATH}`,
        "",
        "For wget -i, download a signed manifest with the key; its URLs work for 7 days without the header:",
        '  curl -H "Authorization: Bearer $DOCXCORPUS_KEY" "https://api.docxcorp.us/manifest" -o manifest.txt',
        "  wget --content-disposition -i manifest.txt",
        "",
        "docx-corpus is built by SuperDoc, the DOCX Editor and Agent SDK: https://superdoc.dev",
        "",
      ].join("\n"),
    );
  });

  test("Retry-After counts to the next UTC midnight and is never 0", async () => {
    const meter: Meter = {
      record: async () => 101,
      usage: async () => ({ retention_days: 30, days: [] }),
    };
    for (const [now, seconds] of [
      ["2026-12-11T00:00:00.000Z", "86400"],
      ["2026-12-11T23:59:59.999Z", "1"],
      ["2026-12-31T23:00:00.000Z", "3600"],
    ] as const) {
      const response = await handleRequest(
        request(URL_PATH, { headers: { "CF-Connecting-IP": IP } }),
        deps({ meter, now: () => new Date(now) }),
      );
      expect(response.headers.get("retry-after")).toBe(seconds);
    }
  });

  test("uses the configured limit", async () => {
    expect((await attempt(11, {}, 10)).response.status).toBe(429);
    expect((await attempt(10, {}, 10)).response.status).toBe(200);
  });

  test("a ranged GET over the limit is refused, HEAD never is", async () => {
    for (const range of ["bytes=1-", "bytes=500-", "bytes=-10"]) {
      expect((await attempt(101, { headers: { Range: range } })).response.status).toBe(429);
    }
    expect((await attempt(500, { method: "HEAD" })).response.status).toBe(200);
  });

  test("keyed and signed downloads skip the anonymous meter and limit", async () => {
    const key = generateKey();
    const signing = importSigningKey("signing-secret");
    const { meter, recorded } = fakeMeter();
    const keyed: Partial<HandlerDeps> = {
      meter,
      anonymousLimit: 0,
      keys: {
        findByKey: async () => activeKey(key.prefix),
        findByPrefix: async () => activeKey(key.prefix),
      },
      signingKey: signing,
    };
    const headers = { "CF-Connecting-IP": IP, Authorization: `Bearer ${key.key}` };
    const byKey = await handleRequest(request(URL_PATH, { headers }), deps(keyed));
    expect(byKey.status).toBe(200);
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const query = await signDocumentQuery(await signing, ID, exp, key.prefix);
    const signed = await handleRequest(
      request(`${URL_PATH}?${query}`, { headers: { "CF-Connecting-IP": IP } }),
      deps({ ...keyed, now: () => new Date() }),
    );
    expect(signed.status).toBe(200);
    expect(recorded).toEqual([]);
  });
});

describe("usage report", () => {
  const TOKEN = "usage-token";
  const REPORT = {
    retention_days: 30,
    days: [
      {
        day: "2026-12-11",
        downloads: 3,
        clients: 1,
        limits: [{ limit: 10, clients_over: 0, downloads_over: 0 }],
        client_kinds: [{ kind: "python" as const, downloads: 3, share: 1 }],
      },
    ],
  };
  const meter: Meter = { record: async () => 0, usage: async () => REPORT };

  function usageRequest(init: RequestInit = {}) {
    return handleRequest(request("/documents/usage", init), deps({ meter, usageToken: TOKEN }));
  }

  test("returns the aggregate report for the right bearer token", async () => {
    const response = await usageRequest({ headers: { Authorization: `Bearer ${TOKEN}` } });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual(REPORT);
  });

  test("accepts the auth scheme in any case", async () => {
    const response = await usageRequest({ headers: { Authorization: `bearer ${TOKEN}` } });
    expect(response.status).toBe(200);
  });

  for (const authorization of [null, "Bearer wrong", `Basic ${TOKEN}`, TOKEN, "Bearer "]) {
    test(`is 401 with Authorization: ${authorization}`, async () => {
      const headers = authorization === null ? undefined : { Authorization: authorization };
      const response = await usageRequest({ headers });
      expect(response.status).toBe(401);
      expect(response.headers.get("www-authenticate")).toBe("Bearer");
      expect(await response.text()).not.toContain("2026-12-11");
    });
  }

  test("is 401 for every token when no token is configured", async () => {
    const response = await handleRequest(
      request("/documents/usage", { headers: { Authorization: "Bearer " } }),
      deps({ meter }),
    );
    expect(response.status).toBe(401);
  });

  test("only answers GET", async () => {
    const response = await usageRequest({
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    expect(response.status).toBe(405);
  });
});

describe("downloads with a key", () => {
  const IP = "203.0.113.7";
  const KEY = generateKey();
  const NOW = new Date("2026-12-11T12:00:00Z");
  const NOW_SECONDS = NOW.getTime() / 1000;
  const SIGNING = importSigningKey("signing-secret");

  function keyed(active: Set<string> = new Set([KEY.prefix]), account: Partial<ActiveKey> = {}) {
    const recorded: { prefix: string; day: string }[] = [];
    const looked: string[] = [];
    const { meter, recorded: anonymous } = fakeMeter();
    const pending: Promise<unknown>[] = [];
    const overrides: Partial<HandlerDeps> = {
      meter,
      keys: {
        async findByKey(key) {
          looked.push(key);
          return key === KEY.key && active.has(KEY.prefix) ? activeKey(KEY.prefix, account) : null;
        },
        findByPrefix: async (prefix) => (active.has(prefix) ? activeKey(prefix, account) : null),
      },
      keyUsage: {
        async record(prefix, day) {
          recorded.push({ prefix, day });
        },
      },
      signingKey: SIGNING,
      now: () => NOW,
      waitUntil: (promise) => pending.push(promise),
    };
    async function get(path: string, init: RequestInit = {}, extra: Partial<HandlerDeps> = {}) {
      const headers = new Headers(init.headers);
      headers.set("CF-Connecting-IP", IP);
      const response = await handleRequest(
        request(path, { ...init, headers }),
        deps({ ...overrides, ...extra }),
      );
      await Promise.all(pending);
      return response;
    }
    return { get, recorded, anonymous, looked };
  }

  async function signedPath(exp = NOW_SECONDS + SIGNED_URL_TTL_SECONDS, kid = KEY.prefix) {
    return `${URL_PATH}?${await signDocumentQuery(await SIGNING, ID, exp, kid)}`;
  }

  const bearer = (key: string) => ({ headers: { Authorization: `Bearer ${key}` } });

  test("a valid key gets the file and counts against the key, not the anonymous meter", async () => {
    const { get, recorded, anonymous } = keyed();
    const response = await get(URL_PATH, bearer(KEY.key));
    expect(response.status).toBe(200);
    expect(await bytesOf(response)).toEqual(BYTES);
    expect(recorded).toEqual([{ prefix: KEY.prefix, day: "2026-12-11" }]);
    expect(anonymous).toEqual([]);
  });

  test("a keyed HEAD, 304 or resumed range isn't counted", async () => {
    const { get, recorded } = keyed();
    await get(URL_PATH, { method: "HEAD", ...bearer(KEY.key) });
    await get(URL_PATH, { headers: { ...bearer(KEY.key).headers, "If-None-Match": ETAG } });
    await get(URL_PATH, { headers: { ...bearer(KEY.key).headers, Range: "bytes=500-" } });
    expect(recorded).toEqual([]);
  });

  test("each keyed download is counted once", async () => {
    const { get, recorded } = keyed();
    for (let i = 0; i < 3; i++) await get(URL_PATH, bearer(KEY.key));
    expect(recorded).toHaveLength(3);
  });

  test("a revoked key is 401 with how to get a new one", async () => {
    const { get, recorded, anonymous } = keyed(new Set());
    const response = await get(URL_PATH, bearer(KEY.key));
    expect(response.status).toBe(401);
    expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("www-authenticate")).toBe('Bearer realm="docxcorp.us"');
    expect(await response.text()).toBe(INVALID_KEY_MESSAGE);
    expect(recorded).toEqual([]);
    expect(anonymous).toEqual([]);
  });

  for (const authorization of ["Bearer dxc_nope", "Bearer ", "bearer x y", `Bearer ${KEY.key}x`]) {
    test(`a malformed key is 401 without a lookup: ${authorization}`, async () => {
      const { get, looked } = keyed();
      const response = await get(URL_PATH, { headers: { Authorization: authorization } });
      expect(response.status).toBe(401);
      expect(await response.text()).toContain("https://docxcorp.us/keys");
      expect(looked).toEqual([]);
    });
  }

  test("a 401 says nothing about whether the document exists", async () => {
    const { get } = keyed(new Set());
    const response = await get(`/documents/${"b".repeat(64)}.docx`, bearer(KEY.key));
    expect(response.status).toBe(401);
  });

  test("other Authorization schemes download anonymously", async () => {
    const { get, recorded, anonymous } = keyed();
    const response = await get(URL_PATH, { headers: { Authorization: "Basic dXNlcjpwYXNz" } });
    expect(response.status).toBe(200);
    expect(recorded).toEqual([]);
    expect(anonymous).toHaveLength(1);
  });

  test("when the key lookup fails, the download is served and metered anonymously", async () => {
    const { get, recorded, anonymous } = keyed();
    const response = await get(URL_PATH, bearer(KEY.key), {
      keys: {
        findByKey: () => Promise.reject(new Error("database unavailable")),
        findByPrefix: () => Promise.reject(new Error("database unavailable")),
      },
    });
    expect(response.status).toBe(200);
    expect(recorded).toEqual([]);
    expect(anonymous).toHaveLength(1);
  });

  test("a failed key count still serves the file", async () => {
    const { get } = keyed();
    const response = await get(URL_PATH, bearer(KEY.key), {
      keyUsage: { record: () => Promise.reject(new Error("object unavailable")) },
    });
    expect(response.status).toBe(200);
    expect(await bytesOf(response)).toEqual(BYTES);
  });

  test("a valid signed URL gets the file and counts against its key", async () => {
    const { get, recorded, anonymous } = keyed();
    const response = await get(await signedPath());
    expect(response.status).toBe(200);
    expect(await bytesOf(response)).toEqual(BYTES);
    expect(recorded).toEqual([{ prefix: KEY.prefix, day: "2026-12-11" }]);
    expect(anonymous).toEqual([]);
  });

  test("an expired signed URL is 401 with how to get a fresh manifest", async () => {
    const { get, recorded } = keyed();
    const response = await get(await signedPath(NOW_SECONDS - 1));
    expect(response.status).toBe(401);
    expect(await response.text()).toBe(EXPIRED_LINK_MESSAGE);
    expect(recorded).toEqual([]);
  });

  test("a tampered signed URL is 401", async () => {
    const { get } = keyed();
    const valid = await signedPath();
    const tampered = [
      valid.replace(/exp=\d+/, `exp=${NOW_SECONDS + 60}`),
      valid.replace(/sig=[^&]+/, "sig=AAAAAAAAAAAAAAAAAAAAAA"),
      valid.replace(ID, "b".repeat(64)),
      valid.replace(/&sig=[^&]+/, ""),
    ];
    for (const path of tampered) {
      const response = await get(path);
      expect(response.status).toBe(401);
      expect(await response.text()).toBe(EXPIRED_LINK_MESSAGE);
    }
  });

  test("a signed URL for a revoked key is 401", async () => {
    const { get } = keyed(new Set());
    const response = await get(await signedPath());
    expect(response.status).toBe(401);
    expect(await response.text()).toBe(INVALID_KEY_MESSAGE);
  });

  test("a preview link from the keys API counts against its key until the next day ends", async () => {
    const unused = () => Promise.reject(new Error("unused"));
    const accounts: AccountStore = {
      account: unused,
      keys: unused,
      activeKey: async () => KEY.prefix,
      saveAccount: unused,
      createKey: unused,
      revokeKey: unused,
    };
    const preview = await handleKeysApi(
      request(`/keys/api/preview/${ID}`, { headers: { Authorization: "Bearer session" } }),
      {
        authenticate: async () => "user_1",
        lookupUser: unused,
        accounts,
        keyAccess: { forget: () => {} },
        signingKey: SIGNING,
        now: () => NOW,
      },
    );
    const body: unknown = await preview.json();
    if (!isRecord(body) || typeof body.url !== "string") throw new Error("Expected a URL");
    const link = new URL(body.url);
    const path = `${link.pathname}${link.search}`;
    const { get, recorded, anonymous } = keyed();
    const response = await get(path);
    expect(response.status).toBe(200);
    expect(await bytesOf(response)).toEqual(BYTES);
    expect(recorded).toEqual([{ prefix: KEY.prefix, day: "2026-12-11" }]);
    expect(anonymous).toEqual([]);
    const expires = previewExpiry(NOW) * 1000;
    expect((await get(path, {}, { now: () => new Date(expires - 1000) })).status).toBe(200);
    expect((await get(path, {}, { now: () => new Date(expires) })).status).toBe(401);
  });

  describe("account limit", () => {
    const LIMIT = 100_000;
    const requests = async (): Promise<[string, string, RequestInit][]> => [
      ["a key", URL_PATH, bearer(KEY.key)],
      ["a signed link", await signedPath(), {}],
    ];

    test("wrangler.toml sets the limit the site states", async () => {
      const config: unknown = Bun.TOML.parse(
        await Bun.file(new URL("../wrangler.toml", import.meta.url)).text(),
      );
      const vars = isRecord(config) && isRecord(config.vars) ? config.vars : {};
      expect(vars.ACCOUNT_30_DAY_LIMIT).toBe(String(ACCOUNT_30_DAY_LIMIT));
    });

    const cases: [string, Partial<ActiveKey>, number][] = [
      ["one under the default", { accountDownloads: LIMIT - 1 }, 200],
      ["at the default", { accountDownloads: LIMIT }, 429],
      ["over the default", { accountDownloads: LIMIT + 1 }, 429],
      ["over the default, under its own", { accountDownloads: LIMIT, downloadLimit: 500_000 }, 200],
      ["at its own higher limit", { accountDownloads: 500_000, downloadLimit: 500_000 }, 429],
      ["at its own lower limit", { accountDownloads: 10, downloadLimit: 10 }, 429],
      ["suspended", { accountDownloads: 0, downloadLimit: 0 }, 429],
    ];
    for (const [name, account, status] of cases) {
      test(`an account ${name} gets ${status} with a key or a signed link`, async () => {
        for (const [, path, init] of await requests()) {
          const { get, recorded, anonymous } = keyed(undefined, account);
          expect((await get(path, init)).status).toBe(status);
          expect(recorded).toHaveLength(status === 200 ? 1 : 0);
          expect(anonymous).toEqual([]);
        }
      });
    }

    test("the 429 says what the limit covers and how to get more, without reading the bucket", async () => {
      const { bucket, calls } = fakeBucket();
      const { get } = keyed(undefined, { accountDownloads: LIMIT });
      const response = await get(URL_PATH, bearer(KEY.key), { bucket });
      expect(calls).toEqual([]);
      expect(Object.fromEntries(response.headers)).toEqual({
        "cache-control": "no-store",
        "content-type": "text/plain; charset=utf-8",
        "retry-after": "43200",
        vary: "Origin",
        "x-robots-tag": "noindex",
      });
      expect(await response.text()).toBe(
        [
          "This account is limited to 100,000 files over 30 days, counted across all its keys, and has reached the limit. Downloads stop counting 30 days after they were made, so the limit frees up as older days drop out.",
          "",
          "Need more? Email help@docxcorp.us and tell us what you are building.",
          "",
          "docx-corpus is built by SuperDoc, the DOCX Editor and Agent SDK: https://superdoc.dev",
          "",
        ].join("\n"),
      );
    });

    test("states the account's own limit", async () => {
      const { get } = keyed(undefined, { accountDownloads: 2500, downloadLimit: 2500 });
      const response = await get(URL_PATH, bearer(KEY.key));
      expect(await response.text()).toStartWith("This account is limited to 2,500 files");
    });

    test("tells a suspended account its downloads are paused", async () => {
      const { get } = keyed(undefined, { accountDownloads: 0, downloadLimit: 0 });
      const response = await get(URL_PATH, bearer(KEY.key));
      expect(await response.text()).toStartWith("This account's downloads are paused.");
    });

    test("refuses a resumed range, never a HEAD", async () => {
      for (const [, path, init] of await requests()) {
        const { get, recorded } = keyed(undefined, { accountDownloads: LIMIT });
        const headers = new Headers(init.headers);
        headers.set("Range", "bytes=500-");
        expect((await get(path, { headers })).status).toBe(429);
        expect((await get(path, { ...init, method: "HEAD" })).status).toBe(200);
        expect(recorded).toEqual([]);
      }
    });
  });

  test("without a signing secret, signed parameters are ignored", async () => {
    const { get, recorded, anonymous } = keyed();
    const response = await get(await signedPath(), {}, { signingKey: undefined });
    expect(response.status).toBe(200);
    expect(recorded).toEqual([]);
    expect(anonymous).toHaveLength(1);
  });
});

describe("keys API route", () => {
  test("hands /keys/api/* to the keys API", async () => {
    const response = await handleRequest(request("/keys/api/account", { method: "PUT" }), deps());
    expect(response.status).toBe(418);
  });

  test("turns a keys API failure into a 500 without details", async () => {
    const response = await handleRequest(
      request("/keys/api/account"),
      deps({ keysApi: () => Promise.reject(new Error("connection string postgres://secret")) }),
    );
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("secret");
  });
});

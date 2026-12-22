import { isRecord } from "@docx-corpus/shared/is-record";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  EXPIRED_LINK_MESSAGE,
  generateKey,
  hashKey,
  INVALID_KEY_MESSAGE,
  importSigningKey,
  SIGNED_URL_TTL_SECONDS,
  verifyDocumentQuery,
} from "@docx-corpus/shared/download-keys";
import { parseDocumentsPage, parseStats } from "@docx-corpus/site/browse-api";
import { publishedBySql } from "@docx-corpus/shared/document-source";
import { SQL } from "bun";
import { type HandlerDeps, handleRequest, type ResponseCache, type Row } from "./handler";
import { applyWorkerRoles, testDatabaseUrl } from "@docx-corpus/shared/test-database";

const SITE = "https://docxcorp.us";

const SOURCE = {
  name: "docx-corpus",
  url: "https://docxcorp.us",
  publisher: "SuperDoc",
  publisher_url: "https://superdoc.dev",
  license: "ODC-By-1.0",
  license_url: "https://opendatacommons.org/licenses/by/1-0/",
  attribution: "docx-corpus by SuperDoc (https://docxcorp.us)",
};

const LINK =
  '<https://docxcorp.us/dataset>; rel="describedby", ' +
  '<https://docxcorp.us>; rel="cite-as", ' +
  '<https://superdoc.dev>; rel="author"; title="SuperDoc", ' +
  '<https://opendatacommons.org/licenses/by/1-0/>; rel="license"';

interface Call {
  text: string;
  params: unknown[];
}

function record(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`Expected an object, got ${JSON.stringify(value)}`);
  return value;
}

function records(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) throw new Error(`Expected an array, got ${JSON.stringify(value)}`);
  return value.map(record);
}

async function jsonBody(res: Response): Promise<Record<string, unknown>> {
  return record(await res.json());
}

function fakeQuery(respond: (text: string, params: unknown[]) => Row[] = () => []) {
  const calls: Call[] = [];
  const query = async (text: string, params: unknown[] = []) => {
    calls.push({ text, params });
    return respond(text, params);
  };
  return { query, calls };
}

function fakeCache() {
  const entries = new Map<string, Response>();
  const pending: Promise<unknown>[] = [];
  const store: ResponseCache = {
    async match(request) {
      return entries.get(request.url)?.clone();
    },
    async put(request, response) {
      entries.set(request.url, new Response(await response.arrayBuffer(), response));
    },
  };
  return {
    entries,
    settle: () => Promise.all(pending),
    cache: { store, waitUntil: (promise: Promise<unknown>) => pending.push(promise) },
  };
}

const isCount = (text: string) => text.includes("COUNT(*)");
const counted = (calls: Call[]) => calls.filter(({ text }) => isCount(text)).length;

function catalogQuery() {
  let total = 0;
  return fakeQuery((text) => (text.includes("AS total") ? [{ total: ++total }] : []));
}

function request(path: string, init: RequestInit & { origin?: string } = {}): Request {
  const headers = new Headers(init.headers);
  if (init.origin) headers.set("Origin", init.origin);
  return new Request(`https://api.docxcorp.us${path}`, { ...init, headers });
}

function deps(overrides: Partial<HandlerDeps> = {}): HandlerDeps {
  return { query: fakeQuery().query, corsOrigin: SITE, ...overrides };
}

describe("query parameter validation", () => {
  const invalid: [string, string][] = [
    ["/documents?page=abc", "page"],
    ["/documents?page=0", "page"],
    ["/documents?page=1.5", "page"],
    ["/documents?limit=abc", "limit"],
    ["/documents?limit=101", "limit"],
    ["/documents?limit=-1", "limit"],
    ["/documents?type=general", "type"],
    ["/documents?type=Legal", "type"],
    ["/documents?topic=sports", "topic"],
    ["/documents?lang=english", "lang"],
    ["/documents?lang=en%22", "lang"],
    ["/documents?min_confidence=abc", "min_confidence"],
    ["/documents?min_confidence=1.5", "min_confidence"],
    ["/manifest?type=legal%22%3B%20x%3D", "type"],
    ["/manifest?topic=__proto__", "topic"],
    ["/manifest?lang=EN", "lang"],
    ["/documents?source=Dataverse", "source"],
    ["/documents?source=common%20crawl", "source"],
    ["/documents?source=dataverse%2Fharvard", "source"],
    [`/documents?source=${"a".repeat(41)}`, "source"],
    ["/manifest?source=1dataverse", "source"],
  ];

  for (const [path, parameter] of invalid) {
    test(`GET ${path} is a 400 naming ${parameter}`, async () => {
      const { query, calls } = fakeQuery();
      const res = await handleRequest(request(path), deps({ query }));
      expect(res.status).toBe(400);
      const body = await jsonBody(res);
      expect(body.parameter).toBe(parameter);
      expect(body.error).toBeString();
      expect(String(body.error)).toContain(parameter);
      expect(calls).toHaveLength(0);
    });
  }

  test("HEAD /manifest and /documents validate like GET", async () => {
    const { query, calls } = fakeQuery();
    for (const path of ["/manifest?lang=xyz1", "/documents?page=abc"]) {
      const res = await handleRequest(request(path, { method: "HEAD" }), deps({ query }));
      expect(res.status).toBe(400);
      expect(await res.text()).toBe("");
    }
    expect(calls).toHaveLength(0);
  });

  test("HEAD /manifest with valid filters returns headers without querying", async () => {
    const { query, calls } = fakeQuery();
    const res = await handleRequest(
      request("/manifest?type=legal&lang=en", { method: "HEAD" }),
      deps({ query }),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Disposition")).toBe(
      'attachment; filename="docx-corpus-legal-en-manifest.txt"',
    );
    expect(calls).toHaveLength(0);
  });

  test("valid filters and pagination reach the query as typed parameters", async () => {
    const { query, calls } = fakeQuery();
    const res = await handleRequest(
      request(
        "/documents?type=legal&topic=general&lang=en&source=dataverse&min_confidence=0.8&page=3&limit=10",
      ),
      deps({ query }),
    );
    expect(res.status).toBe(200);
    const list = calls.find((c) => c.text.includes("OFFSET"));
    expect(list?.params).toEqual(["legal", "general", "en", "dataverse", 0.8, 10, 20]);
    expect(list?.text).toContain(publishedBySql("documents", "$4"));
  });

  test("the sources facet counts every source the other filters allow", async () => {
    const { query, calls } = fakeQuery((text) =>
      text.includes("unnest(publishing.sources)")
        ? [
            { id: "commoncrawl", count: 5 },
            { id: "dataverse", count: 2 },
          ]
        : [],
    );
    const res = await handleRequest(
      request("/documents?type=legal&source=dataverse"),
      deps({ query }),
    );
    const facet = calls.find((c) => c.text.includes("unnest(publishing.sources)"));
    expect(facet?.params).toEqual(["legal"]);
    expect(record((await jsonBody(res)).facets).sources).toEqual([
      { id: "commoncrawl", count: 5 },
      { id: "dataverse", count: 2 },
    ]);
  });
});

describe("CORS", () => {
  const cases: [string | undefined, string][] = [
    ["http://localhost:4321", "http://localhost:4321"],
    ["http://localhost", "http://localhost"],
    ["http://127.0.0.1:8787", "http://127.0.0.1:8787"],
    ["http://localhost.evil.com", SITE],
    ["http://localhost:4321.evil.com", SITE],
    ["http://evil.com?localhost", SITE],
    ["https://evil.com", SITE],
    ["not a url", SITE],
    [undefined, SITE],
  ];

  for (const [origin, allowed] of cases) {
    test(`Origin ${origin ?? "(none)"} gets ${allowed}`, async () => {
      const res = await handleRequest(request("/stats", { origin }), deps());
      expect(res.headers.get("Access-Control-Allow-Origin")).toBe(allowed);
      expect(res.headers.get("Vary")).toBe("Origin");
    });
  }

  test("preflight and errors carry CORS headers", async () => {
    const preflight = await handleRequest(request("/documents", { method: "OPTIONS" }), deps());
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("Access-Control-Allow-Methods")).toBe("GET, HEAD, OPTIONS");

    const bad = await handleRequest(request("/documents?page=x"), deps());
    expect(bad.headers.get("Access-Control-Allow-Origin")).toBe(SITE);
  });

  test("falls back to * when no origin is configured", async () => {
    const res = await handleRequest(request("/stats"), deps({ corsOrigin: "" }));
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
  });
});

describe("/manifest", () => {
  test("names the file after validated filters", async () => {
    const res = await handleRequest(
      request("/manifest?type=legal&topic=general&lang=en&source=dataverse&min_confidence=0.8"),
      deps(),
    );
    expect(res.headers.get("Content-Disposition")).toBe(
      'attachment; filename="docx-corpus-legal-general-en-dataverse-manifest.txt"',
    );
  });

  test("filters by source", async () => {
    const { query, calls } = fakeQuery();
    await (await handleRequest(request("/manifest?source=dataverse"), deps({ query }))).text();
    expect(calls[0]?.text).toContain(publishedBySql("documents", "$1"));
    expect(calls[0]?.params).toEqual(["dataverse", "", 50_000]);
  });

  test("streams every ID as an R2 URL line, paging past the driver's response limit", async () => {
    const ids = Array.from({ length: 120_001 }, (_, i) => i.toString(16).padStart(64, "0"));
    const { query, calls } = fakeQuery((_, params) => {
      const [after, size] = params.slice(-2);
      if (typeof after !== "string" || typeof size !== "number") {
        throw new Error("Expected the keyset cursor and page size as the last parameters");
      }
      return ids
        .filter((id) => id > after)
        .slice(0, size)
        .map((id) => ({ id }));
    });
    const res = await handleRequest(request("/manifest?type=legal"), deps({ query }));
    expect(res.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");

    const lines = (await res.text()).split("\n");
    expect(lines.pop()).toBe("");
    expect(lines).toHaveLength(ids.length);
    expect(lines[0]).toBe(`https://docxcorp.us/documents/${ids[0]}.docx`);
    expect(lines.at(-1)).toBe(`https://docxcorp.us/documents/${ids.at(-1)}.docx`);
    expect(calls).toHaveLength(3);
    expect(calls.every((c) => c.params[0] === "legal")).toBe(true);
  });

  test("a database failure before streaming is a 500", async () => {
    const query = async () => {
      throw new Error("boom");
    };
    const res = await handleRequest(request("/manifest"), deps({ query }));
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Internal server error" });
  });
});

describe("/manifest with a key", () => {
  const KEY = generateKey();
  const NOW = new Date("2026-12-11T12:00:00Z");
  const NOW_SECONDS = NOW.getTime() / 1000;
  const SIGNING = importSigningKey("signing-secret");
  const IDS = ["a".repeat(64), "b".repeat(64)];

  async function keyedDeps(active = true) {
    const hash = await hashKey(KEY.key);
    const { query, calls } = fakeQuery((text, params) => {
      if (text.includes("download_keys")) {
        return active && params[0] === hash ? [{ prefix: KEY.prefix }] : [];
      }
      return params.at(-2) === "" ? IDS.map((id) => ({ id })) : [];
    });
    return { deps: deps({ query, signingKey: SIGNING, now: () => NOW }), calls };
  }

  const withKey = (key: string, method = "GET") =>
    request("/manifest?type=legal", { method, headers: { Authorization: `Bearer ${key}` } });

  test("signs every URL for 7 days and names the key", async () => {
    const { deps: keyed } = await keyedDeps();
    const res = await handleRequest(withKey(KEY.key), keyed);
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    expect(res.headers.get("Vary")).toBe("Origin, Authorization");
    expect(res.headers.get("Content-Disposition")).toBe(
      'attachment; filename="docx-corpus-legal-manifest.txt"',
    );
    const lines = (await res.text()).trimEnd().split("\n");
    expect(lines).toHaveLength(2);
    for (const [i, line] of lines.entries()) {
      const url = new URL(line);
      expect(`${url.origin}${url.pathname}`).toBe(`https://docxcorp.us/documents/${IDS[i]}.docx`);
      expect(url.searchParams.get("exp")).toBe(String(NOW_SECONDS + SIGNED_URL_TTL_SECONDS));
      expect(url.searchParams.get("kid")).toBe(KEY.prefix);
      expect(
        await verifyDocumentQuery(await SIGNING, IDS[i] ?? "", url.searchParams, NOW_SECONDS),
      ).toEqual({ ok: true, kid: KEY.prefix });
    }
  });

  test("signed URLs stop working after 7 days", async () => {
    const { deps: keyed } = await keyedDeps();
    const [line] = (await (await handleRequest(withKey(KEY.key), keyed)).text()).split("\n");
    const url = new URL(line ?? "");
    const later = NOW_SECONDS + SIGNED_URL_TTL_SECONDS;
    expect(await verifyDocumentQuery(await SIGNING, IDS[0] ?? "", url.searchParams, later)).toEqual(
      { ok: false, reason: "expired" },
    );
    expect(EXPIRED_LINK_MESSAGE).toContain("7 days");
  });

  test("looks the key up by its hash only", async () => {
    const { deps: keyed, calls } = await keyedDeps();
    await (await handleRequest(withKey(KEY.key), keyed)).text();
    expect(calls[0]?.params).toEqual([await hashKey(KEY.key)]);
    expect(JSON.stringify(calls)).not.toContain(KEY.key);
  });

  test("a revoked or unknown key is 401 with how to get a new one", async () => {
    const { deps: keyed } = await keyedDeps(false);
    const res = await handleRequest(withKey(KEY.key), keyed);
    expect(res.status).toBe(401);
    expect(res.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
    expect(res.headers.get("WWW-Authenticate")).toBe('Bearer realm="docxcorp.us"');
    expect(await res.text()).toBe(INVALID_KEY_MESSAGE);
  });

  test("a malformed key is 401 without a database query", async () => {
    const { deps: keyed, calls } = await keyedDeps();
    const res = await handleRequest(withKey("not-a-key"), keyed);
    expect(res.status).toBe(401);
    expect(calls).toEqual([]);
  });

  test("HEAD with a key checks the key and sends no body", async () => {
    const good = await keyedDeps();
    const ok = await handleRequest(withKey(KEY.key, "HEAD"), good.deps);
    expect(ok.status).toBe(200);
    expect(ok.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await ok.text()).toBe("");
    const revoked = await keyedDeps(false);
    expect((await handleRequest(withKey(KEY.key, "HEAD"), revoked.deps)).status).toBe(401);
  });

  test("without a signing secret, a keyed manifest is 503", async () => {
    const { deps: keyed } = await keyedDeps();
    const res = await handleRequest(withKey(KEY.key), { ...keyed, signingKey: undefined });
    expect(res.status).toBe(503);
  });

  test("without a key, the manifest is unchanged and unsigned", async () => {
    const { deps: keyed, calls } = await keyedDeps();
    const res = await handleRequest(request("/manifest?type=legal"), keyed);
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=3600");
    expect(res.headers.get("Vary")).toBe("Origin, Authorization");
    expect(await res.text()).toBe(
      IDS.map((id) => `https://docxcorp.us/documents/${id}.docx\n`).join(""),
    );
    expect(calls.some((call) => call.text.includes("download_keys"))).toBe(false);
  });
});

describe("/stats", () => {
  test("empty tables produce zeros, not an exception", async () => {
    const res = await handleRequest(request("/stats"), deps());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      source: SOURCE,
      hero: { total_documents: 0, languages: 0, types: 0, topics: 0, avg_confidence: null },
      types: [],
      topics: [],
      languages: [],
    });
  });

  test("a zero denominator yields a 0 percentage", async () => {
    const { query } = fakeQuery((text) =>
      text.includes("document_topic AS id") ? [{ id: "general", count: 3 }] : [],
    );
    const res = await handleRequest(request("/stats"), deps({ query }));
    const [topic] = records((await jsonBody(res)).topics);
    expect(topic?.percentage).toBe(0);
  });

  test("a database failure is a 500 JSON error", async () => {
    const query = async () => {
      throw new Error("boom");
    };
    const res = await handleRequest(request("/stats"), deps({ query }));
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Internal server error" });
  });
});

describe("attribution", () => {
  for (const path of ["/stats", "/documents"]) {
    test(`${path} names its source, publisher, and license`, async () => {
      const res = await handleRequest(request(path), deps());
      const body = await jsonBody(res);
      expect(body.source).toEqual(SOURCE);
    });
  }

  for (const [path, method] of [
    ["/stats", "GET"],
    ["/documents", "GET"],
    ["/manifest", "GET"],
    ["/manifest", "HEAD"],
    ["/stats", "HEAD"],
    ["/documents", "OPTIONS"],
    ["/documents", "POST"],
    ["/documents?page=x", "GET"],
    ["/nowhere", "GET"],
  ] as const) {
    test(`${method} ${path} links the dataset, publisher, and license`, async () => {
      const res = await handleRequest(request(path, { method }), deps());
      expect(res.headers.get("Link")).toBe(LINK);
      expect(res.headers.get("Access-Control-Expose-Headers")).toBe("Link, Content-Disposition");
    });
  }

  test("a cached /stats response keeps its source and Link", async () => {
    const { cache, settle } = fakeCache();
    await handleRequest(request("/stats"), deps({ cache }));
    await settle();

    const unreachable = async () => {
      throw new Error("a cache hit must not query");
    };
    const hit = await handleRequest(request("/stats"), deps({ query: unreachable, cache }));
    expect(hit.status).toBe(200);
    expect(hit.headers.get("Link")).toBe(LINK);
    expect((await jsonBody(hit)).source).toEqual(SOURCE);
  });

  test("the manifest body stays one URL per line", async () => {
    const { query } = fakeQuery((_, params) =>
      params.at(-2) === "" ? [{ id: "a" }, { id: "b" }] : [],
    );
    const res = await handleRequest(request("/manifest"), deps({ query }));
    expect(await res.text()).toBe(
      "https://docxcorp.us/documents/a.docx\nhttps://docxcorp.us/documents/b.docx\n",
    );
  });
});

describe("caching", () => {
  for (const path of ["/stats", "/manifest"]) {
    test(`${path} is publicly cacheable`, async () => {
      const res = await handleRequest(request(path), deps());
      expect(res.headers.get("Cache-Control")).toBe("public, max-age=3600");
    });
  }

  test("/documents pages are not cacheable, so pages never mix catalog snapshots", async () => {
    const res = await handleRequest(request("/documents?page=2"), deps());
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBeNull();
  });

  test("errors are not cacheable", async () => {
    const res = await handleRequest(request("/documents?limit=x"), deps());
    expect(res.headers.get("Cache-Control")).toBeNull();
  });

  test("/stats shares one cache entry across query strings and skips the database", async () => {
    const { query, calls } = fakeQuery();
    const { cache, entries, settle } = fakeCache();

    const first = await handleRequest(
      request("/stats?utm=x", { origin: "http://localhost:4321" }),
      deps({ query, cache }),
    );
    expect(first.status).toBe(200);
    await settle();
    const queriesAfterFirst = calls.length;
    expect([...entries.keys()]).toEqual(["https://api.docxcorp.us/saved-counts/stats"]);

    const second = await handleRequest(request("/stats"), deps({ query, cache }));
    expect(second.status).toBe(200);
    expect(calls.length).toBe(queriesAfterFirst);
    expect(second.headers.get("Access-Control-Allow-Origin")).toBe(SITE);
    expect(await second.json()).toEqual(await first.json());
  });

  test("/documents saves its counts per filter and reads its page from the catalog every time", async () => {
    const { query, calls } = catalogQuery();
    const { cache, entries, settle } = fakeCache();
    const get = async (path: string) => {
      calls.length = 0;
      const body = await jsonBody(await handleRequest(request(path), deps({ query, cache })));
      await settle();
      return { total: body.total, counts: counted(calls), pages: calls.length - counted(calls) };
    };

    expect(await get("/documents?type=legal&lang=en")).toEqual({ total: 1, counts: 5, pages: 1 });
    expect(await get("/documents?lang=en&type=legal&page=2&limit=5&utm=x")).toEqual({
      total: 1,
      counts: 0,
      pages: 1,
    });
    expect(await get("/documents?type=legal")).toEqual({ total: 2, counts: 5, pages: 1 });
    expect([...entries.keys()]).toEqual([
      "https://api.docxcorp.us/saved-counts/documents?type=legal&lang=en",
      "https://api.docxcorp.us/saved-counts/documents?type=legal",
    ]);
  });

  test("every /documents filter has its own saved counts", async () => {
    const { query } = catalogQuery();
    const { cache, settle } = fakeCache();
    const total = async (path: string) => {
      const res = await handleRequest(request(path), deps({ query, cache }));
      await settle();
      return (await jsonBody(res)).total;
    };
    const paths = [
      "/documents",
      "/documents?type=legal",
      "/documents?topic=government",
      "/documents?lang=en",
      "/documents?source=zenodo",
      "/documents?min_confidence=0.8",
      "/documents?min_confidence=0.9",
    ];

    for (const [index, path] of paths.entries()) expect(await total(path)).toBe(index + 1);
    for (const [index, path] of paths.entries()) expect(await total(path)).toBe(index + 1);
  });

  test("counts older than an hour are served while one request recounts them", async () => {
    let now = new Date("2026-12-22T12:00:00Z");
    let database = Promise.resolve();
    const catalog = catalogQuery();
    const query = async (text: string, params?: unknown[]) => {
      const rows = await catalog.query(text, params);
      if (isCount(text)) await database;
      return rows;
    };
    const { cache, settle } = fakeCache();
    const total = async () => {
      const res = await handleRequest(
        request("/documents"),
        deps({ query, cache, now: () => now }),
      );
      return (await jsonBody(res)).total;
    };

    expect(await total()).toBe(1);
    await settle();
    now = new Date("2026-12-22T12:59:59Z");
    expect(await total()).toBe(1);
    await settle();
    expect(counted(catalog.calls)).toBe(5);

    now = new Date("2026-12-22T13:00:00Z");
    const slow = Promise.withResolvers<void>();
    database = slow.promise;
    expect(await total()).toBe(1);
    expect(await total()).toBe(1);
    slow.resolve();
    await settle();
    expect(counted(catalog.calls)).toBe(10);
    expect(await total()).toBe(2);
  });

  test("failed recounts keep the older counts for a day, trying again a minute apart", async () => {
    let now = new Date("2026-12-22T12:00:00Z");
    let failing = false;
    const catalog = catalogQuery();
    const query = async (text: string, params?: unknown[]) => {
      const rows = await catalog.query(text, params);
      if (failing && isCount(text)) throw new Error("boom");
      return rows;
    };
    const { cache, settle } = fakeCache();
    const total = async () => {
      const res = await handleRequest(
        request("/documents"),
        deps({ query, cache, now: () => now }),
      );
      await settle();
      return (await jsonBody(res)).total;
    };

    await total();
    failing = true;
    now = new Date("2026-12-22T13:00:00Z");
    expect(await total()).toBe(1);
    expect(await total()).toBe(1);
    expect(counted(catalog.calls)).toBe(10);
    now = new Date("2026-12-22T13:01:00Z");
    expect(await total()).toBe(1);
    expect(counted(catalog.calls)).toBe(15);
    now = new Date("2026-12-23T11:59:59Z");
    expect(await total()).toBe(1);
    failing = false;
    now = new Date("2026-12-23T12:00:00Z");
    expect(await total()).toBe(5);
  });

  test("/manifest bypasses the cache, so a cache write never buffers the stream for a slow client", async () => {
    const { query, calls } = fakeQuery();
    const { cache, entries, settle } = fakeCache();
    for (const queries of [1, 2]) {
      await (await handleRequest(request("/manifest?type=legal"), deps({ query, cache }))).text();
      await settle();
      expect(calls.length).toBe(queries);
    }
    expect(entries.size).toBe(0);
  });

  test("failed responses are not cached", async () => {
    const query = async () => {
      throw new Error("boom");
    };
    const { cache, entries, settle } = fakeCache();
    for (const path of ["/stats", "/documents"]) {
      const res = await handleRequest(request(path), deps({ query, cache }));
      expect(res.status).toBe(500);
    }
    await settle();
    expect(entries.size).toBe(0);
  });
});

describe.skipIf(!testDatabaseUrl())("published documents", () => {
  const CLEAN = "c".repeat(64);
  const OTHER = "0".repeat(64);
  let sql: SQL;
  let query: HandlerDeps["query"];

  beforeAll(async () => {
    const url = testDatabaseUrl();
    if (!url) throw new Error("TEST_DATABASE_URL is not set");
    sql = new SQL({ url });
    query = (text, params) => sql.unsafe(text, params);
    await sql`DELETE FROM documents`;
    await sql`
      INSERT INTO documents (id, source_url, crawl_id, status, document_type, document_topic,
                             language, classification_confidence, served_sha256) VALUES
        ('raw', 'https://a.example/1.docx', 'C1', 'uploaded', 'legal', 'finance', 'en', 0.9, ${CLEAN}),
        ('clean', 'https://b.example/1.docx', 'C2', 'duplicate', 'legal', 'finance', 'en', 0.8, ${CLEAN}),
        ('other', 'https://c.example/2.docx', 'C1', 'uploaded', 'forms', 'finance', 'en', 0.7, ${OTHER})
    `;
    await sql`
      INSERT INTO documents (id, source_url, crawl_id, status, document_type, document_topic,
                             language, classification_confidence, removed_at, removal_reason) VALUES
        ('gone', 'https://d.example/3.docx', 'C1', 'removed', 'reports', 'healthcare', 'de', 0.95,
         NOW(), 'Owner request')
    `;
  });

  afterAll(async () => {
    await sql?.close();
  });

  async function get(path: string) {
    return handleRequest(request(path), deps({ query }));
  }

  test("/documents lists only uploaded documents", async () => {
    const body = await jsonBody(await get("/documents"));
    expect(records(body.documents).map((d) => d.id)).toEqual(["raw", "other"]);
    expect(body.total).toBe(2);
    expect(records(record(body.facets).types).map((t) => [t.id, t.count])).toEqual([
      ["forms", 1],
      ["legal", 1],
    ]);
  });

  test("/documents breaks confidence ties by id across pages", async () => {
    await sql`
      INSERT INTO documents (id, source_url, crawl_id, status, document_type, classification_confidence,
                             served_sha256)
      SELECT 'tie-' || n, 'https://example.org/' || n || '.docx', 'ties', 'uploaded', 'reports', 0.9,
             repeat(n::text, 64)
      FROM generate_series(9, 1, -1) AS n
    `;
    try {
      const ids: unknown[] = [];
      for (let page = 1; page <= 5; page++) {
        const res = await get(`/documents?type=reports&limit=2&page=${page}`);
        const body = await jsonBody(res);
        ids.push(...records(body.documents).map((d) => d.id));
      }
      expect(ids).toEqual(Array.from({ length: 9 }, (_, i) => `tie-${i + 1}`));
    } finally {
      await sql`DELETE FROM documents WHERE crawl_id = 'ties'`;
    }
  });

  test("/documents gives the SHA-256 of the bytes each download serves", async () => {
    const body = await jsonBody(await get("/documents"));
    expect(body.documents).toMatchObject([
      { id: "raw", sha256: CLEAN },
      { id: "other", sha256: OTHER },
    ]);
  });

  test("/documents leaves documents without a topic out of the topic facet", async () => {
    await sql`
      INSERT INTO documents (id, source_url, crawl_id, status, document_type, language, served_sha256)
      VALUES ('no-topic', 'https://d.example/3.docx', 'C1', 'uploaded', 'forms', 'en', ${OTHER})
    `;
    try {
      const body = await jsonBody(await get("/documents"));
      expect(body.total).toBe(3);
      expect(record(body.facets).topics).toEqual([{ id: "finance", label: "Finance", count: 2 }]);
    } finally {
      await sql`DELETE FROM documents WHERE id = 'no-topic'`;
    }
  });

  test("/stats counts only uploaded documents", async () => {
    const body = await jsonBody(await get("/stats"));
    expect(body.hero).toMatchObject({ total_documents: 2, languages: 1 });
    expect(records(body.types).map((t) => [t.id, t.count])).toEqual([
      ["forms", 1],
      ["legal", 1],
    ]);
    expect(records(body.topics).map((t) => [t.id, t.count])).toEqual([["finance", 2]]);
    expect(records(body.languages).map((l) => [l.code, l.count])).toEqual([["en", 2]]);
  });

  test("the site reads /stats and /documents as the handler writes them", async () => {
    const stats: unknown = await (await get("/stats")).json();
    const page: unknown = await (await get("/documents")).json();
    const facets = parseStats(stats);
    const documents = parseDocumentsPage(page);
    for (const list of [facets.types, facets.topics, facets.languages, documents.documents]) {
      expect(list).not.toHaveLength(0);
    }
    expect(stats).toMatchObject(facets);
    expect(page).toMatchObject(documents);
  });

  test("/stats counts topics only for documents /documents lists", async () => {
    await sql`
      INSERT INTO documents (id, source_url, crawl_id, status, document_topic, language, served_sha256)
      VALUES ('no-type', 'https://d.example/4.docx', 'C1', 'uploaded', 'education', 'en', ${OTHER})
    `;
    try {
      const stats = await jsonBody(await get("/stats"));
      const facets = record((await jsonBody(await get("/documents"))).facets);
      const counts = (facet: unknown) => records(facet).map((t) => [t.id, t.count]);
      expect(counts(stats.topics)).toEqual([["finance", 2]]);
      expect(counts(stats.topics)).toEqual(counts(facets.topics));
    } finally {
      await sql`DELETE FROM documents WHERE id = 'no-type'`;
    }
  });

  test("selecting a facet gives as many documents and manifest URLs as the facet counts", async () => {
    await sql`
      INSERT INTO documents (id, source_url, crawl_id, status, document_type, document_topic,
                             language, classification_confidence, served_sha256) VALUES
        ('lang-null', 'https://e.example/1.docx', 'langs', 'uploaded', 'reports', 'finance', NULL, 0.5, ${OTHER}),
        ('lang-unknown', 'https://e.example/2.docx', 'langs', 'uploaded', 'reports', 'education', 'unknown', 0.5, ${OTHER}),
        ('lang-empty', 'https://e.example/3.docx', 'langs', 'uploaded', 'forms', NULL, '', 0.5, ${OTHER}),
        ('lang-en', 'https://e.example/4.docx', 'langs', 'uploaded', 'reports', 'finance', 'en', 0.5, ${OTHER}),
        ('lang-unclassified', 'https://e.example/5.docx', 'langs', 'uploaded', NULL, NULL, NULL, NULL, ${OTHER})
    `;
    try {
      const facets = record((await jsonBody(await get("/documents"))).facets);
      const select = (name: string, key: string) => (f: Record<string, unknown>) => ({
        name,
        value: String(f[key]),
        count: Number(f.count),
      });
      const languages = records(facets.languages).map(select("lang", "code"));
      expect(languages.map((l) => `${l.value}: ${l.count}`)).toEqual(["en: 3", "unknown: 3"]);
      const selections = [
        ...records(facets.types).map(select("type", "id")),
        ...records(facets.topics).map(select("topic", "id")),
        ...languages,
        ...records(facets.sources).map(select("source", "id")),
      ];
      for (const { name, value, count } of selections) {
        const query = `${name}=${value}&limit=100`;
        const body = await jsonBody(await get(`/documents?${query}`));
        const manifest = (await (await get(`/manifest?${query}`)).text()).split("\n");
        expect([name, value, body.total, records(body.documents).length]).toEqual([
          name,
          value,
          count,
          count,
        ]);
        expect([name, value, manifest.filter(Boolean).length]).toEqual([name, value, count]);
      }
      const unknown = await jsonBody(await get("/documents?lang=unknown"));
      expect(records(unknown.documents).map((d) => d.language)).toEqual([
        "unknown",
        "unknown",
        "unknown",
      ]);
      expect(record((await jsonBody(await get("/stats"))).hero).languages).toBe(1);
    } finally {
      await sql`DELETE FROM documents WHERE crawl_id = 'langs'`;
    }
  });

  test("a private document is listed nowhere and leaves every public response as it was", async () => {
    const paths = [
      "/documents",
      "/documents?type=legal",
      "/documents?lang=fr",
      "/stats",
      "/manifest",
      "/manifest?type=legal",
    ];
    const responses = async () =>
      Promise.all(paths.map(async (path) => [path, await (await get(path)).text()]));
    const before = await responses();
    await sql`
      INSERT INTO documents (id, source_url, crawl_id, status, document_type, document_topic,
                             language, classification_confidence, served_sha256, visibility) VALUES
        (${"a".repeat(64)}, 'https://pmc.example/1', 'pmc/c1', 'uploaded', 'legal', 'healthcare',
         'fr', 0.99, ${"a".repeat(64)}, 'private'),
        (${"b".repeat(64)}, 'https://pmc.example/2', 'pmc/c1', 'uploaded', NULL, NULL,
         'fr', NULL, ${"b".repeat(64)}, 'private')
    `;
    try {
      const after = await responses();
      expect(after).toEqual(before);
      for (const [, body] of after) {
        expect(body).not.toContain("a".repeat(64));
        expect(body).not.toContain("b".repeat(64));
      }
    } finally {
      await sql`DELETE FROM documents WHERE crawl_id = 'pmc/c1'`;
    }
  });

  test("/documents gives each document's source and the license its publishing capture declared", async () => {
    const legacy = "1".repeat(64);
    const dataverse = "2".repeat(64);
    const crawled = "3".repeat(64);
    await sql`
      INSERT INTO documents (id, source_url, crawl_id, status, document_type, language,
                             classification_confidence, served_sha256) VALUES
        (${legacy}, 'https://f.example/1.docx', 'CC-MAIN-2024-10', 'uploaded', 'reports', 'en', 0.4, ${legacy}),
        (${dataverse}, 'https://f.example/2.docx', 'dataverse/harvard', 'uploaded', 'reports', 'en', 0.3, ${dataverse}),
        (${crawled}, 'https://f.example/3.docx', 'CC-MAIN-2024-10', 'uploaded', 'reports', 'en', 0.2, ${crawled})
    `;
    await sql`
      INSERT INTO captures (source, collection, item_key, outcome, document_id, sha256,
                            provenance_url, license, publishable, captured_at) VALUES
        ('dataverse', 'harvard', 'doi:10.1/a', 'stored', ${dataverse}, ${dataverse},
         'https://dataverse.example/a',
         '{"id": "CC-BY-4.0", "url": "https://creativecommons.org/licenses/by/4.0/", "attribution": "A. Author"}',
         true, '2024-01-01'),
        ('dataverse', 'harvard', 'doi:10.1/b', 'duplicate', ${dataverse}, ${dataverse},
         'https://dataverse.example/b', '{"id": null}', true, '2025-01-01'),
        ('dataverse', 'harvard', 'doi:10.1/c', 'duplicate', ${dataverse}, ${dataverse},
         'https://dataverse.example/c', '{"id": "MIT"}', false, '2025-06-01'),
        ('commoncrawl', 'CC-MAIN-2024-10', 'item-3', 'stored', ${crawled}, ${crawled},
         'https://f.example/page', '{"id": null}', true, '2024-03-01')
    `;
    try {
      const body = await jsonBody(await get("/documents?type=reports"));
      const fields = records(body.documents).map((d) => [
        d.id,
        d.source,
        d.publication_source,
        d.publication_collection,
        d.provenance_url,
        d.license,
        d.license_url,
        d.attribution,
      ]);
      expect(fields).toEqual([
        [legacy, "commoncrawl", "commoncrawl", "CC-MAIN-2024-10", null, null, null, null],
        [
          dataverse,
          "dataverse",
          "dataverse",
          "harvard",
          "https://dataverse.example/a",
          "CC-BY-4.0",
          "https://creativecommons.org/licenses/by/4.0/",
          "A. Author",
        ],
        [crawled, "commoncrawl", "commoncrawl", "CC-MAIN-2024-10", null, null, null, null],
      ]);
      expect(record(body.facets).sources).toEqual([
        { id: "commoncrawl", count: 2 },
        { id: "dataverse", count: 1 },
      ]);
      const filtered = await jsonBody(await get("/documents?source=dataverse"));
      expect(records(filtered.documents).map((d) => d.id)).toEqual([dataverse]);
      expect(await (await get("/manifest?source=dataverse")).text()).toBe(
        `https://docxcorp.us/documents/${dataverse}.docx\n`,
      );

      await sql`
        INSERT INTO removals (match, source, value, reason)
        VALUES ('item', 'dataverse', 'doi:10.1/a', 'test')
      `;
      const afterTakedown = await jsonBody(await get("/documents?source=dataverse"));
      expect(
        records(afterTakedown.documents).map((d) => [d.id, d.provenance_url, d.license]),
      ).toEqual([[dataverse, "https://dataverse.example/b", null]]);
    } finally {
      await sql`DELETE FROM removals WHERE source = 'dataverse' AND value = 'doi:10.1/a'`;
      const ids = [legacy, dataverse, crawled];
      await sql`DELETE FROM captures WHERE document_id IN ${sql(ids)}`;
      await sql`DELETE FROM documents WHERE id IN ${sql(ids)}`;
    }
  });

  test("a document found privately in PubMed Central is published, licensed and found through Zenodo", async () => {
    const id = "5".repeat(64);
    await sql`
      INSERT INTO documents (id, source_url, crawl_id, status, document_type, language,
                             classification_confidence, served_sha256, visibility)
      VALUES (${id}, 'https://pmc.example/a.docx', 'pmc/oa', 'uploaded', 'reports', 'en', 0.35,
              ${id}, 'private')
    `;
    await sql`
      INSERT INTO captures (source, collection, item_key, outcome, document_id, sha256,
                            provenance_url, license, publishable, first_attempted_at) VALUES
        ('pmc', 'oa', 'PMC1', 'stored', ${id}, ${id}, 'https://pmc.example/PMC1',
         '{"id": null}', false, '2026-01-01'),
        ('dataverse', 'harvard', 'doi:10.1/early', 'duplicate', ${id}, NULL,
         'https://dataverse.example/early', '{"id": null}', true, '2026-01-02'),
        ('zenodo', 'records', '42', 'duplicate', ${id}, NULL, 'https://zenodo.example/42',
         '{"id": "CC-BY-4.0", "url": "https://creativecommons.org/licenses/by/4.0/"}', true,
         '2026-02-01'),
        ('archive-org', 'texts', 'late', 'duplicate', ${id}, NULL, 'https://archive.example/late',
         '{"id": "CC0-1.0"}', true, '2026-03-01')
    `;
    await sql`UPDATE documents SET visibility = 'public' WHERE id = ${id}`;
    const fields = async (path: string) =>
      records((await jsonBody(await get(path))).documents)
        .filter((d) => d.id === id)
        .map((d) => [d.source, d.publication_source, d.license, d.provenance_url]);
    try {
      expect(await fields("/documents?type=reports")).toEqual([
        ["pmc", "zenodo", "CC-BY-4.0", "https://zenodo.example/42"],
      ]);
      for (const source of ["zenodo", "dataverse", "archive-org"]) {
        expect(await fields(`/documents?source=${source}`)).toHaveLength(1);
        expect(await (await get(`/manifest?source=${source}`)).text()).toContain(id);
      }
      expect(await fields("/documents?source=pmc")).toEqual([]);
      expect(await (await get("/manifest?source=pmc")).text()).not.toContain(id);
      const facets = record((await jsonBody(await get("/documents?type=reports"))).facets);
      expect(facets.sources).toEqual(
        expect.arrayContaining([
          { id: "archive-org", count: 1 },
          { id: "dataverse", count: 1 },
          { id: "zenodo", count: 1 },
        ]),
      );
      expect(records(facets.sources).map((f) => f.id)).not.toContain("pmc");

      await sql`
        INSERT INTO removals (match, source, value, reason) VALUES ('item', 'zenodo', '42', 'test')
      `;
      expect(await fields("/documents?type=reports")).toEqual([
        ["pmc", "archive-org", "CC0-1.0", "https://archive.example/late"],
      ]);
      expect(await fields("/documents?source=zenodo")).toEqual([]);

      await sql`DELETE FROM captures WHERE document_id = ${id} AND source = 'archive-org'`;
      expect(await fields("/documents?type=reports")).toEqual([
        ["pmc", "dataverse", null, "https://dataverse.example/early"],
      ]);
    } finally {
      await sql`DELETE FROM removals WHERE source = 'zenodo' AND value = '42'`;
      await sql`DELETE FROM captures WHERE document_id = ${id}`;
      await sql`DELETE FROM documents WHERE id = ${id}`;
    }
  });

  test("a PubMed Central run stopped before recording its capture never names PubMed Central as a publisher", async () => {
    const id = "6".repeat(64);
    await sql`
      INSERT INTO documents (id, source_url, crawl_id, status, document_type, language,
                             classification_confidence, served_sha256, visibility, discovered_at)
      VALUES (${id}, 'https://pmc.example/b.docx', 'pmc/oa', 'uploaded', 'reports', 'en', 0.35,
              ${id}, 'private', '2026-01-01')
    `;
    await sql`
      INSERT INTO captures (source, collection, item_key, outcome, document_id, sha256,
                            provenance_url, license, publishable, first_attempted_at) VALUES
        ('pmc', 'oa', 'PMC2', 'duplicate', ${id}, NULL, 'https://pmc.example/PMC2',
         '{"id": null}', false, '2026-01-02'),
        ('zenodo', 'records', '43', 'duplicate', ${id}, NULL, 'https://zenodo.example/43',
         '{"id": "CC-BY-4.0", "url": "https://creativecommons.org/licenses/by/4.0/"}', true,
         '2026-01-03'),
        ('dataverse', 'harvard', 'doi:10.1/later', 'duplicate', ${id}, NULL,
         'https://dataverse.example/later', '{"id": null}', true, '2026-01-04')
    `;
    await sql`UPDATE documents SET visibility = 'public' WHERE id = ${id}`;
    const fields = async (path: string) =>
      records((await jsonBody(await get(path))).documents)
        .filter((d) => d.id === id)
        .map((d) => [d.source, d.publication_source, d.publication_collection, d.license]);
    try {
      const stored: unknown = await sql`SELECT publishing_sources FROM documents WHERE id = ${id}`;
      expect(stored).toEqual([{ publishing_sources: ["dataverse", "zenodo"] }]);
      expect(await fields("/documents?type=reports")).toEqual([
        ["pmc", "zenodo", "records", "CC-BY-4.0"],
      ]);
      expect(await fields("/documents?source=zenodo")).toHaveLength(1);
      expect(await fields("/documents?source=pmc")).toEqual([]);
      expect(await (await get("/manifest?source=pmc")).text()).not.toContain(id);
      const facets = record((await jsonBody(await get("/documents?type=reports"))).facets);
      expect(records(facets.sources).map((f) => f.id)).not.toContain("pmc");

      await sql`
        INSERT INTO removals (match, source, value, reason) VALUES ('item', 'zenodo', '43', 'test')
      `;
      expect(await fields("/documents?type=reports")).toEqual([
        ["pmc", "dataverse", "harvard", null],
      ]);
    } finally {
      await sql`DELETE FROM removals WHERE source = 'zenodo' AND value = '43'`;
      await sql`DELETE FROM captures WHERE document_id = ${id}`;
      await sql`DELETE FROM documents WHERE id = ${id}`;
    }
  });

  test("the API Worker's role can serve /stats, /documents and /manifest", async () => {
    const apiRole = `api_handler_test_${process.pid}`;
    const filesRole = `files_handler_test_${process.pid}`;
    const teamRole = `team_handler_test_${process.pid}`;
    const login = `${apiRole}_a`;
    const id = "4".repeat(64);
    const url = testDatabaseUrl();
    if (!url) throw new Error("TEST_DATABASE_URL is not set");
    const admin = new SQL({ url, max: 1 });
    await applyWorkerRoles(admin, { files: filesRole, api: apiRole, team: teamRole });
    await admin.unsafe(`CREATE ROLE ${login} LOGIN IN ROLE ${apiRole}`);
    const api = new SQL({ url, max: 1 });
    try {
      await api.unsafe(`SET ROLE ${login}`);
      await sql`
        INSERT INTO documents (id, source_url, crawl_id, status, document_type, language,
                               classification_confidence, served_sha256)
        VALUES (${id}, 'https://g.example/1.docx', 'dataverse/harvard', 'uploaded', 'reports',
                'en', 0.1, ${id})
      `;
      await sql`
        INSERT INTO captures (source, collection, item_key, outcome, document_id, sha256,
                              provenance_url, license, publishable) VALUES
          ('dataverse', 'harvard', 'doi:10.1/role', 'stored', ${id}, ${id},
           'https://dataverse.example/role', '{"id": "CC0-1.0"}', true)
      `;
      await sql`
        INSERT INTO removals (match, source, value, reason)
        VALUES ('item', 'dataverse', 'doi:10.1/other', 'test')
      `;
      const asApi = deps({ query: (text, params) => api.unsafe(text, params) });
      const serve = (path: string) => handleRequest(request(path), asApi);
      expect((await serve("/stats")).status).toBe(200);
      const res = await serve("/documents?source=dataverse");
      expect(res.status).toBe(200);
      const body = await jsonBody(res);
      expect(records(body.documents).map((d) => [d.id, d.provenance_url, d.license])).toEqual([
        [id, "https://dataverse.example/role", "CC0-1.0"],
      ]);
      const manifest = await serve("/manifest?source=dataverse");
      expect([manifest.status, await manifest.text()]).toEqual([
        200,
        `https://docxcorp.us/documents/${id}.docx\n`,
      ]);
    } finally {
      await api.close();
      await sql`DELETE FROM removals WHERE source = 'dataverse' AND value = 'doi:10.1/other'`;
      await sql`DELETE FROM captures WHERE document_id = ${id}`;
      await sql`DELETE FROM documents WHERE id = ${id}`;
      for (const role of [login, apiRole, filesRole, teamRole]) {
        await admin.unsafe(`DROP OWNED BY ${role}`);
        await admin.unsafe(`DROP ROLE ${role}`);
      }
      await admin.close();
    }
  });

  test("/manifest lists only uploaded documents", async () => {
    expect(await (await get("/manifest")).text()).toBe(
      "https://docxcorp.us/documents/other.docx\nhttps://docxcorp.us/documents/raw.docx\n",
    );
  });

  test("/manifest signs URLs for an active key and refuses a revoked one", async () => {
    const { key, prefix } = generateKey();
    await sql`DELETE FROM download_key_usage`;
    await sql`DELETE FROM download_keys`;
    await sql`DELETE FROM download_accounts`;
    await sql`
      INSERT INTO download_accounts (clerk_user_id, email, building)
      VALUES ('user_1', 'a@example.com', 'other')
    `;
    await sql`
      INSERT INTO download_keys (prefix, key_hash, clerk_user_id)
      VALUES (${prefix}, ${await hashKey(key)}, 'user_1')
    `;
    try {
      const keyed = deps({ query, signingKey: importSigningKey("secret") });
      const manifest = () =>
        handleRequest(request("/manifest", { headers: { Authorization: `Bearer ${key}` } }), keyed);
      const lines = (await (await manifest()).text()).trimEnd().split("\n");
      expect(lines.map((line) => new URL(line).pathname)).toEqual([
        "/documents/other.docx",
        "/documents/raw.docx",
      ]);
      expect(lines.every((line) => new URL(line).searchParams.get("kid") === prefix)).toBe(true);
      await sql`UPDATE download_keys SET revoked_at = NOW()`;
      expect((await manifest()).status).toBe(401);
    } finally {
      await sql`DELETE FROM download_keys`;
      await sql`DELETE FROM download_accounts`;
    }
  });
});

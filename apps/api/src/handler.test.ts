import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { type HandlerDeps, handleRequest, type ResponseCache, type Row } from "./handler";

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
  ];

  for (const [path, parameter] of invalid) {
    test(`GET ${path} is a 400 naming ${parameter}`, async () => {
      const { query, calls } = fakeQuery();
      const res = await handleRequest(request(path), deps({ query }));
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string; parameter: string };
      expect(body.parameter).toBe(parameter);
      expect(body.error).toContain(parameter);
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
        "/documents?type=legal&topic=general&lang=unknown&min_confidence=0.8&page=3&limit=10",
      ),
      deps({ query }),
    );
    expect(res.status).toBe(200);
    const list = calls.find((c) => c.text.includes("OFFSET"));
    expect(list?.params).toEqual(["legal", "general", "unknown", 0.8, 10, 20]);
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
      request("/manifest?type=legal&topic=general&lang=en&min_confidence=0.8"),
      deps(),
    );
    expect(res.headers.get("Content-Disposition")).toBe(
      'attachment; filename="docx-corpus-legal-general-en-manifest.txt"',
    );
  });

  test("streams every ID as an R2 URL line, paging past the driver's response limit", async () => {
    const ids = Array.from({ length: 120_001 }, (_, i) => i.toString(16).padStart(64, "0"));
    const { query, calls } = fakeQuery((_, params) => {
      const [after, size] = params.slice(-2) as [string, number];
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
    const body = (await res.json()) as { topics: { percentage: number }[] };
    expect(body.topics[0].percentage).toBe(0);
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
      const body = (await res.json()) as { source: unknown };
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
  ]) {
    test(`${method} ${path} links the dataset, publisher, and license`, async () => {
      const res = await handleRequest(request(path, { method }), deps());
      expect(res.headers.get("Link")).toBe(LINK);
      expect(res.headers.get("Access-Control-Expose-Headers")).toBe("Link");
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
    expect(((await hit.json()) as { source: unknown }).source).toEqual(SOURCE);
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

  test("/documents pages are not cacheable", async () => {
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
    expect([...entries.keys()]).toEqual(["https://api.docxcorp.us/stats"]);

    const second = await handleRequest(request("/stats"), deps({ query, cache }));
    expect(second.status).toBe(200);
    expect(calls.length).toBe(queriesAfterFirst);
    expect(second.headers.get("Access-Control-Allow-Origin")).toBe(SITE);
    expect(await second.json()).toEqual(await first.json());
  });

  for (const path of ["/documents?type=legal", "/manifest?type=legal"]) {
    test(`${path} bypasses the response cache`, async () => {
      const { query, calls } = fakeQuery();
      const { cache, entries, settle } = fakeCache();

      await (await handleRequest(request(path), deps({ query, cache }))).text();
      await settle();
      const queriesAfterFirst = calls.length;
      expect(entries.size).toBe(0);

      await (await handleRequest(request(path), deps({ query, cache }))).text();
      expect(calls.length).toBe(2 * queriesAfterFirst);
    });
  }

  test("failed responses are not cached", async () => {
    const query = async () => {
      throw new Error("boom");
    };
    const { cache, entries, settle } = fakeCache();
    await handleRequest(request("/stats"), deps({ query, cache }));
    await settle();
    expect(entries.size).toBe(0);
  });
});

// Runs the handler's SQL against a database with db/schema.sql applied. Deletes every row in
// `documents` and `document_corrections`, so never point TEST_DATABASE_URL at real data.
describe.skipIf(!process.env.TEST_DATABASE_URL)("published documents", () => {
  let sql: SQL;
  let query: HandlerDeps["query"];

  beforeAll(async () => {
    sql = new SQL({ url: process.env.TEST_DATABASE_URL as string });
    query = (text, params) => sql.unsafe(text, params);
    await sql`DELETE FROM documents`;
    await sql`DELETE FROM document_corrections`;
    await sql`
      INSERT INTO documents (id, source_url, crawl_id, status, document_type, document_topic,
                             language, classification_confidence) VALUES
        ('raw', 'https://a.example/1.docx', 'C1', 'uploaded', 'legal', 'finance', 'en', 0.9),
        ('clean', 'https://b.example/1.docx', 'C2', 'duplicate', 'legal', 'finance', 'en', 0.8),
        ('other', 'https://c.example/2.docx', 'C1', 'uploaded', 'forms', 'finance', 'en', 0.7)
    `;
    await sql`
      INSERT INTO documents (id, source_url, crawl_id, status, document_type, document_topic,
                             language, classification_confidence, removed_at, removal_reason) VALUES
        ('gone', 'https://d.example/3.docx', 'C1', 'removed', 'reports', 'healthcare', 'de', 0.95,
         NOW(), 'Owner request')
    `;
    await sql`
      INSERT INTO document_corrections (raw_id, corrected_id, status, served_at) VALUES
        ('raw', 'clean', 'corrected', NOW()),
        ('other', 'other-corrected', 'corrected', NULL)
    `;
  });

  afterAll(async () => {
    await sql?.close();
  });

  async function get(path: string) {
    return handleRequest(request(path), deps({ query }));
  }

  test("/documents lists only uploaded documents", async () => {
    const body = (await (await get("/documents")).json()) as {
      documents: { id: string }[];
      total: number;
      facets: { types: { id: string; count: number }[] };
    };
    expect(body.documents.map((d) => d.id)).toEqual(["raw", "other"]);
    expect(body.total).toBe(2);
    expect(body.facets.types.map((t) => [t.id, t.count]).sort()).toEqual([
      ["forms", 1],
      ["legal", 1],
    ]);
  });

  test("/documents breaks confidence ties by id across pages", async () => {
    await sql`
      INSERT INTO documents (id, source_url, crawl_id, status, document_type, classification_confidence)
      SELECT 'tie-' || n, 'https://example.org/' || n || '.docx', 'ties', 'uploaded', 'reports', 0.9
      FROM generate_series(9, 1, -1) AS n
    `;
    try {
      const ids: string[] = [];
      for (let page = 1; page <= 5; page++) {
        const res = await get(`/documents?type=reports&limit=2&page=${page}`);
        const body = (await res.json()) as { documents: { id: string }[] };
        ids.push(...body.documents.map((d) => d.id));
      }
      expect(ids).toEqual(Array.from({ length: 9 }, (_, i) => `tie-${i + 1}`));
    } finally {
      await sql`DELETE FROM documents WHERE crawl_id = 'ties'`;
    }
  });

  test("/documents gives the SHA-256 of the bytes each download serves", async () => {
    const body = (await (await get("/documents")).json()) as {
      documents: { id: string; sha256: string }[];
    };
    expect(body.documents).toMatchObject([
      { id: "raw", sha256: "clean" },
      { id: "other", sha256: "other" },
    ]);
  });

  test("/documents leaves documents without a topic out of the topic facet", async () => {
    await sql`
      INSERT INTO documents (id, source_url, crawl_id, status, document_type, language)
      VALUES ('no-topic', 'https://d.example/3.docx', 'C1', 'uploaded', 'forms', 'en')
    `;
    try {
      const body = (await (await get("/documents")).json()) as {
        total: number;
        facets: { topics: { id: string; label: string; count: number }[] };
      };
      expect(body.total).toBe(3);
      expect(body.facets.topics).toEqual([{ id: "finance", label: "Finance", count: 2 }]);
    } finally {
      await sql`DELETE FROM documents WHERE id = 'no-topic'`;
    }
  });

  test("/stats counts only uploaded documents", async () => {
    const body = (await (await get("/stats")).json()) as {
      hero: { total_documents: number; languages: number };
      types: { id: string; count: number }[];
      topics: { id: string; count: number }[];
      languages: { code: string; count: number }[];
    };
    expect(body.hero).toMatchObject({ total_documents: 2, languages: 1 });
    expect(body.types.map((t) => [t.id, t.count]).sort()).toEqual([
      ["forms", 1],
      ["legal", 1],
    ]);
    expect(body.topics.map((t) => [t.id, t.count])).toEqual([["finance", 2]]);
    expect(body.languages.map((l) => [l.code, l.count])).toEqual([["en", 2]]);
  });

  test("/manifest lists only uploaded documents", async () => {
    expect(await (await get("/manifest")).text()).toBe(
      "https://docxcorp.us/documents/other.docx\nhttps://docxcorp.us/documents/raw.docx\n",
    );
  });
});

import { afterEach, expect, test } from "bun:test";
import {
  apiBase,
  browseApi,
  documentsParams,
  type Filters,
  filterParams,
  filtersFromSearch,
  hasActiveFilters,
  isClearKey,
  manifestFilename,
  parseDocumentsPage,
  parseStats,
} from "./browse-api.ts";

const NONE: Filters = { type: "", topic: "", lang: "", source: "", minConf: 0 };

const FACETS = {
  types: [{ id: "legal", label: "Legal", count: 30, percentage: 25 }],
  topics: [{ id: "finance", label: "Finance", count: 4 }],
  languages: [{ code: "en", name: "English", count: 20, percentage: 66.7 }],
};

const DOCUMENTS = {
  source: { name: "docx-corpus" },
  documents: [
    {
      id: "a".repeat(64),
      sha256: "a".repeat(64),
      filename: null,
      type: "legal",
      topic: null,
      language: "unknown",
      word_count: null,
      confidence: null,
      source: "commoncrawl",
      publication_source: "commoncrawl",
      publication_collection: "CC-MAIN-2024-10",
      provenance_url: null,
      license: null,
      license_url: null,
      attribution: null,
    },
    {
      id: "b".repeat(64),
      sha256: "b".repeat(64),
      filename: "grant.docx",
      type: "legal",
      topic: "finance",
      language: "en",
      word_count: 900,
      confidence: 0.9,
      source: "pmc",
      publication_source: "dataverse",
      publication_collection: "harvard",
      provenance_url: "https://dataverse.example/record/1",
      license: "CC-BY-4.0",
      license_url: "https://creativecommons.org/licenses/by/4.0/",
      attribution: "A. Author, Example Dataverse",
    },
  ],
  total: 30,
  page: 2,
  pages: 2,
  facets: {
    ...FACETS,
    sources: [
      { id: "commoncrawl", count: 25 },
      { id: "dataverse", count: 5 },
    ],
  },
};

test("API base points at the local API only on localhost", () => {
  expect(apiBase("localhost")).toBe("http://localhost:8787");
  expect(apiBase("docxcorp.us")).toBe("https://api.docxcorp.us");
});

test("filters load from the page URL", () => {
  expect(filtersFromSearch("?type=legal&lang=en&source=dataverse&min_confidence=0.75")).toEqual({
    type: "legal",
    topic: "",
    lang: "en",
    source: "dataverse",
    minConf: 0.75,
  });
  expect(filtersFromSearch("")).toEqual(NONE);
  expect(filtersFromSearch("?min_confidence=high").minConf).toBe(0);
});

test("any type, topic, language or confidence filter counts as active", () => {
  expect(hasActiveFilters(NONE)).toBe(false);
  expect(hasActiveFilters({ ...NONE, topic: "finance" })).toBe(true);
  expect(hasActiveFilters({ ...NONE, minConf: 0.5 })).toBe(true);
  expect(hasActiveFilters({ ...NONE, source: "dataverse" })).toBe(true);
});

test("query strings carry only the active filters, plus paging for /documents", () => {
  expect(filterParams(NONE).toString()).toBe("");
  const filters = { ...NONE, type: "legal", minConf: 0.6 };
  expect(filterParams(filters).toString()).toBe("type=legal&min_confidence=0.6");
  expect(documentsParams(filters, 3).toString()).toBe(
    "type=legal&min_confidence=0.6&page=3&limit=25",
  );
  expect(filterParams({ ...filters, source: "dataverse" }).toString()).toBe(
    "type=legal&source=dataverse&min_confidence=0.6",
  );
});

test("clear keys are the four facets and the confidence floor", () => {
  expect(["type", "topic", "lang", "source", "minConf"].every(isClearKey)).toBe(true);
  expect(isClearKey("page")).toBe(false);
  expect(isClearKey(undefined)).toBe(false);
});

test("manifest downloads use the server's filename when it is readable", () => {
  expect(manifestFilename('attachment; filename="docx-legal.txt"')).toBe("docx-legal.txt");
  expect(manifestFilename(null)).toBe("manifest.txt");
});

test("a /documents response parses into typed documents and facets", () => {
  const page = parseDocumentsPage(DOCUMENTS);
  expect(page.total).toBe(30);
  expect(page.page).toBe(2);
  expect(page.documents[0]?.filename).toBeNull();
  expect(page.documents[1]).toMatchObject({
    source: "pmc",
    publication_source: "dataverse",
    provenance_url: "https://dataverse.example/record/1",
    license: "CC-BY-4.0",
    license_url: "https://creativecommons.org/licenses/by/4.0/",
    attribution: "A. Author, Example Dataverse",
  });
  expect(page.facets.topics).toEqual([{ id: "finance", label: "Finance", count: 4 }]);
  expect(page.facets.sources.map((s) => s.id)).toEqual(["commoncrawl", "dataverse"]);
});

test("a /documents row from an API without the publication fields has no publication source", () => {
  const older = DOCUMENTS.documents.map((document) =>
    Object.fromEntries(Object.entries(document).filter(([key]) => !key.startsWith("publication_"))),
  );
  const page = parseDocumentsPage({ ...DOCUMENTS, documents: older });
  expect(page.documents.map((d) => [d.source, d.publication_source])).toEqual([
    ["commoncrawl", null],
    ["pmc", null],
  ]);
});

test("a /stats response parses into facets", () => {
  const facets = parseStats({ hero: { total_documents: 1 }, ...FACETS });
  expect(facets.languages[0]?.name).toBe("English");
});

test("responses the page cannot read are rejected at the boundary", () => {
  expect(() => parseDocumentsPage({ ...DOCUMENTS, facets: undefined })).toThrow();
  expect(() => parseDocumentsPage({ ...DOCUMENTS, total: "30" })).toThrow();
  expect(() => parseDocumentsPage({ ...DOCUMENTS, documents: [{ id: 1 }] })).toThrow();
  const [unsourced] = DOCUMENTS.documents;
  expect(() =>
    parseDocumentsPage({ ...DOCUMENTS, documents: [{ ...unsourced, source: null }] }),
  ).toThrow();
  expect(() =>
    parseDocumentsPage({ ...DOCUMENTS, documents: [{ ...unsourced, license: 4 }] }),
  ).toThrow();
  expect(() =>
    parseDocumentsPage({ ...DOCUMENTS, documents: [{ ...unsourced, publication_source: 1 }] }),
  ).toThrow();
  expect(() =>
    parseDocumentsPage({
      ...DOCUMENTS,
      documents: [{ ...unsourced, publication_source: { id: "zenodo" } }],
    }),
  ).toThrow();
  expect(() => parseDocumentsPage({ ...DOCUMENTS, facets: FACETS })).toThrow();
  expect(() => parseStats({ ...FACETS, languages: [{ code: "en" }] })).toThrow();
  expect(() => parseStats(null)).toThrow();
});

const realFetch = globalThis.fetch;

afterEach(() => {
  Object.defineProperty(globalThis, "fetch", {
    value: realFetch,
    configurable: true,
    writable: true,
  });
});

function serve(respond: (url: string) => { ok: boolean; status: number; body: unknown }): string[] {
  const requests: string[] = [];
  Object.defineProperty(globalThis, "fetch", {
    value: async (url: string) => {
      requests.push(url);
      const { ok, status, body } = respond(url);
      return { ok, status, json: async () => body };
    },
    configurable: true,
    writable: true,
  });
  return requests;
}

test("the API client requests /stats and /documents with the filter and paging query", async () => {
  const requests = serve((url) => ({
    ok: true,
    status: 200,
    body: url.includes("/stats") ? FACETS : DOCUMENTS,
  }));
  const api = browseApi("https://api.example.test");
  expect((await api.stats())?.topics[0]?.id).toBe("finance");
  expect((await api.documents({ ...NONE, lang: "en" }, 2)).total).toBe(30);
  expect((await api.documents({ ...NONE, source: "dataverse" }, 1)).total).toBe(30);
  expect(requests).toEqual([
    "https://api.example.test/stats",
    "https://api.example.test/documents?lang=en&page=2&limit=25",
    "https://api.example.test/documents?source=dataverse&page=1&limit=25",
  ]);
});

test("a failed or unreadable /stats response yields no facets", async () => {
  serve(() => ({ ok: false, status: 500, body: FACETS }));
  expect(await browseApi("https://api.example.test").stats()).toBeNull();
  serve(() => ({ ok: true, status: 200, body: { types: "legal" } }));
  expect(await browseApi("https://api.example.test").stats()).toBeNull();
});

test("a failed /documents response rejects with its HTTP status", async () => {
  serve(() => ({ ok: false, status: 503, body: DOCUMENTS }));
  await expect(browseApi("https://api.example.test").documents(NONE, 1)).rejects.toThrow(
    "HTTP 503",
  );
});

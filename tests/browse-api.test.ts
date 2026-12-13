import { expect, test } from "bun:test";
import {
  apiBase,
  documentsParams,
  type Filters,
  filterParams,
  filtersFromSearch,
  hasActiveFilters,
  isClearKey,
  manifestFilename,
  parseDocumentsPage,
  parseStats,
} from "../apps/site/src/lib/browse-api.ts";

const NONE: Filters = { type: "", topic: "", lang: "", minConf: 0 };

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
      language: null,
      word_count: null,
      confidence: null,
    },
  ],
  total: 30,
  page: 2,
  pages: 2,
  facets: FACETS,
};

test("API base points at the local API only on localhost", () => {
  expect(apiBase("localhost")).toBe("http://localhost:8787");
  expect(apiBase("docxcorp.us")).toBe("https://api.docxcorp.us");
});

test("filters load from the page URL", () => {
  expect(filtersFromSearch("?type=legal&lang=en&min_confidence=0.75")).toEqual({
    type: "legal",
    topic: "",
    lang: "en",
    minConf: 0.75,
  });
  expect(filtersFromSearch("")).toEqual(NONE);
  expect(filtersFromSearch("?min_confidence=high").minConf).toBe(0);
});

test("any type, topic, language or confidence filter counts as active", () => {
  expect(hasActiveFilters(NONE)).toBe(false);
  expect(hasActiveFilters({ ...NONE, topic: "finance" })).toBe(true);
  expect(hasActiveFilters({ ...NONE, minConf: 0.5 })).toBe(true);
});

test("query strings carry only the active filters, plus paging for /documents", () => {
  expect(filterParams(NONE).toString()).toBe("");
  const filters = { ...NONE, type: "legal", minConf: 0.6 };
  expect(filterParams(filters).toString()).toBe("type=legal&min_confidence=0.6");
  expect(documentsParams(filters, 3).toString()).toBe(
    "type=legal&min_confidence=0.6&page=3&limit=25",
  );
});

test("clear keys are the three facets and the confidence floor", () => {
  expect(["type", "topic", "lang", "minConf"].every(isClearKey)).toBe(true);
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
  expect(page.facets.topics).toEqual([{ id: "finance", label: "Finance", count: 4 }]);
});

test("a /stats response parses into facets", () => {
  const facets = parseStats({ hero: { total_documents: 1 }, ...FACETS });
  expect(facets.languages[0]?.name).toBe("English");
});

test("responses the page cannot read are rejected at the boundary", () => {
  expect(() => parseDocumentsPage({ ...DOCUMENTS, facets: undefined })).toThrow();
  expect(() => parseDocumentsPage({ ...DOCUMENTS, total: "30" })).toThrow();
  expect(() => parseDocumentsPage({ ...DOCUMENTS, documents: [{ id: 1 }] })).toThrow();
  expect(() => parseStats({ ...FACETS, languages: [{ code: "en" }] })).toThrow();
  expect(() => parseStats(null)).toThrow();
});

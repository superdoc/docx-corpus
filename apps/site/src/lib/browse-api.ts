import { isRecord } from "@docx-corpus/shared/is-record";

export const PAGE_SIZE = 25;

export const FILTER_KEYS = ["type", "topic", "lang"] as const;
export type FilterKey = (typeof FILTER_KEYS)[number];
export type ClearKey = FilterKey | "minConf";

export function isFilterKey(value: unknown): value is FilterKey {
  return FILTER_KEYS.some((key) => key === value);
}

export function isClearKey(value: unknown): value is ClearKey {
  return value === "minConf" || isFilterKey(value);
}

export interface Filters {
  type: string;
  topic: string;
  lang: string;
  minConf: number;
}

export interface TaxonomyFacet {
  id: string;
  label: string;
  count: number;
}

export interface LanguageFacet {
  code: string;
  name: string;
  count: number;
  percentage: number;
}

export interface Facets {
  types: TaxonomyFacet[];
  topics: TaxonomyFacet[];
  languages: LanguageFacet[];
}

export interface BrowseDocument {
  id: string;
  filename: string | null;
  type: string;
  topic: string | null;
  language: string | null;
  confidence: number | null;
}

export interface DocumentsPage {
  documents: BrowseDocument[];
  total: number;
  page: number;
  facets: Facets;
}

export interface BrowseApi {
  stats(): Promise<Facets | null>;
  documents(filters: Filters, page: number): Promise<DocumentsPage>;
}

export function apiBase(hostname: string): string {
  return hostname === "localhost" ? "http://localhost:8787" : "https://api.docxcorp.us";
}

function minConfidence(value: string | null): number {
  const parsed = Number.parseFloat(value || "0");
  return Number.isNaN(parsed) ? 0 : parsed;
}

export function filtersFromSearch(search: string): Filters {
  const params = new URLSearchParams(search);
  return {
    type: params.get("type") || "",
    topic: params.get("topic") || "",
    lang: params.get("lang") || "",
    minConf: minConfidence(params.get("min_confidence")),
  };
}

export function hasActiveFilters(filters: Filters): boolean {
  return FILTER_KEYS.some((key) => filters[key] !== "") || filters.minConf > 0;
}

export function filterParams(filters: Filters): URLSearchParams {
  const params = new URLSearchParams();
  for (const key of FILTER_KEYS) {
    if (filters[key]) params.set(key, filters[key]);
  }
  if (filters.minConf > 0) params.set("min_confidence", String(filters.minConf));
  return params;
}

export function documentsParams(filters: Filters, page: number): URLSearchParams {
  const params = filterParams(filters);
  params.set("page", String(page));
  params.set("limit", String(PAGE_SIZE));
  return params;
}

export function manifestFilename(contentDisposition: string | null): string {
  const match = (contentDisposition || "").match(/filename="(.+)"/);
  return match?.[1] ?? "manifest.txt";
}

function isStringOrNull(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isNumberOrNull(value: unknown): value is number | null {
  return value === null || typeof value === "number";
}

function isTaxonomyFacet(value: unknown): value is TaxonomyFacet {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.label === "string" &&
    typeof value.count === "number"
  );
}

function isLanguageFacet(value: unknown): value is LanguageFacet {
  return (
    isRecord(value) &&
    typeof value.code === "string" &&
    typeof value.name === "string" &&
    typeof value.count === "number" &&
    typeof value.percentage === "number"
  );
}

function isBrowseDocument(value: unknown): value is BrowseDocument {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    isStringOrNull(value.filename) &&
    typeof value.type === "string" &&
    isStringOrNull(value.topic) &&
    isStringOrNull(value.language) &&
    isNumberOrNull(value.confidence)
  );
}

function listOf<T>(value: unknown, is: (item: unknown) => item is T, what: string): T[] {
  if (!Array.isArray(value) || !value.every(is)) {
    throw new Error(`The API sent ${what} this page does not understand`);
  }
  return value;
}

function facetsFrom(value: unknown, what: string): Facets {
  if (!isRecord(value)) throw new Error(`The API sent ${what} this page does not understand`);
  return {
    types: listOf(value.types, isTaxonomyFacet, `${what} types`),
    topics: listOf(value.topics, isTaxonomyFacet, `${what} topics`),
    languages: listOf(value.languages, isLanguageFacet, `${what} languages`),
  };
}

export function parseStats(value: unknown): Facets {
  return facetsFrom(value, "stats");
}

export function parseDocumentsPage(value: unknown): DocumentsPage {
  if (!isRecord(value) || typeof value.total !== "number" || typeof value.page !== "number") {
    throw new Error("The API sent documents this page does not understand");
  }
  return {
    documents: listOf(value.documents, isBrowseDocument, "documents"),
    total: value.total,
    page: value.page,
    facets: facetsFrom(value.facets, "document facets"),
  };
}

async function getJson(url: string): Promise<unknown> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const body: unknown = await response.json();
  return body;
}

export function browseApi(base: string): BrowseApi {
  return {
    async stats() {
      try {
        return parseStats(await getJson(`${base}/stats`));
      } catch {
        return null;
      }
    },
    async documents(filters, page) {
      return parseDocumentsPage(
        await getJson(`${base}/documents?${documentsParams(filters, page)}`),
      );
    },
  };
}

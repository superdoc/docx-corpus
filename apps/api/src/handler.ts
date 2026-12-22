import type {
  DocumentsResponse,
  ErrorResponse,
  StatsResponse,
} from "@docx-corpus/shared/api-contract";
import { isRecord } from "@docx-corpus/shared/is-record";
import { CATALOG, UPLOADED } from "@docx-corpus/shared/document-sets";
import {
  COMMON_CRAWL,
  discoverySourceSql,
  publicationJoinSql,
  publishedBySql,
  publishingSourcesSql,
} from "@docx-corpus/shared/document-source";
import {
  bearerToken,
  hashKey,
  INVALID_KEY_MESSAGE,
  keyPrefix,
  SIGNED_URL_TTL_SECONDS,
  signDocumentQuery,
} from "@docx-corpus/shared/download-keys";
import {
  KNOWN_LANGUAGE_SQL,
  LANGUAGE_CODE_SQL,
  languageCodeIsSql,
  UNKNOWN_LANGUAGE,
} from "@docx-corpus/shared/language";
import {
  DOCUMENT_TYPES,
  type DocumentType,
  isDocumentType,
  isTopic,
  TOPIC_LABELS,
  TOPICS,
  type Topic,
  TYPE_LABELS,
} from "@docx-corpus/shared/taxonomy";
import { documentUrl } from "@docx-corpus/shared/storage/keys";
import { logWorkerError } from "@docx-corpus/shared/worker-log";
import { handleTeamRequest, isTeamPath, type TeamDeps } from "./team";

export type Row = Record<string, unknown>;
export type QueryFn = (text: string, params?: unknown[]) => Promise<Row[]>;

export interface ResponseCache {
  match(request: Request): Promise<Response | undefined>;
  put(request: Request, response: Response): Promise<void>;
}

export interface HandlerDeps {
  query: QueryFn;
  corsOrigin: string;
  cache?: { store: ResponseCache; waitUntil: (promise: Promise<unknown>) => void };
  signingKey?: Promise<CryptoKey>;
  team?: TeamDeps;
  now?: () => Date;
}

interface Facet<Id extends string> {
  id: Id;
  count: number;
}

interface LanguageFacet {
  code: string;
  count: number;
}

interface DocumentRow {
  id: string;
  sha256: string;
  filename: string | null;
  document_type: DocumentType;
  document_topic: Topic | null;
  language: string;
  word_count: number | null;
  classification_confidence: number | null;
  source: string;
  publication_source: string | null;
  publication_collection: string | null;
  provenance_url: string | null;
  license: string | null;
  license_url: string | null;
  attribution: string | null;
}

interface HeroRow {
  total: number;
  languages: number;
  avg_confidence: number | null;
}

function isStringOrNull(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isNumberOrNull(value: unknown): value is number | null {
  return value === null || typeof value === "number";
}

function isFacet<Id extends string>(isId: (value: unknown) => value is Id) {
  return (value: unknown): value is Facet<Id> =>
    isRecord(value) && isId(value.id) && typeof value.count === "number";
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function isLanguageFacet(value: unknown): value is LanguageFacet {
  return isRecord(value) && typeof value.code === "string" && typeof value.count === "number";
}

function isHeroRow(value: unknown): value is HeroRow {
  return (
    isRecord(value) &&
    typeof value.total === "number" &&
    typeof value.languages === "number" &&
    isNumberOrNull(value.avg_confidence)
  );
}

function isTotalRow(value: unknown): value is { total: number } {
  return isRecord(value) && typeof value.total === "number";
}

function isDocumentRow(value: unknown): value is DocumentRow {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.sha256 === "string" &&
    isStringOrNull(value.filename) &&
    isDocumentType(value.document_type) &&
    (value.document_topic === null || isTopic(value.document_topic)) &&
    typeof value.language === "string" &&
    isNumberOrNull(value.word_count) &&
    isNumberOrNull(value.classification_confidence) &&
    typeof value.source === "string" &&
    isStringOrNull(value.publication_source) &&
    isStringOrNull(value.publication_collection) &&
    isStringOrNull(value.provenance_url) &&
    isStringOrNull(value.license) &&
    isStringOrNull(value.license_url) &&
    isStringOrNull(value.attribution)
  );
}

function isIdRow(value: unknown): value is { id: string } {
  return isRecord(value) && typeof value.id === "string";
}

function isPrefixRow(value: unknown): value is { prefix: string } {
  return isRecord(value) && typeof value.prefix === "string";
}

function checkRow<T>(row: Row, is: (value: unknown) => value is T, what: string): T {
  if (!is(row)) throw new Error(`Unexpected ${what} row from the database`);
  return row;
}

function checkRows<T>(rows: Row[], is: (value: unknown) => value is T, what: string): T[] {
  return rows.map((row) => checkRow(row, is, what));
}

const LANG_NAMES: Record<string, string> = {
  en: "English",
  ru: "Russian",
  cs: "Czech",
  pl: "Polish",
  es: "Spanish",
  zh: "Chinese",
  lt: "Lithuanian",
  sk: "Slovak",
  de: "German",
  id: "Indonesian",
  fr: "French",
  pt: "Portuguese",
  ar: "Arabic",
  ja: "Japanese",
  ko: "Korean",
  it: "Italian",
  sv: "Swedish",
  nl: "Dutch",
  bg: "Bulgarian",
  tr: "Turkish",
  vi: "Vietnamese",
  th: "Thai",
  uk: "Ukrainian",
  ro: "Romanian",
  hu: "Hungarian",
  hr: "Croatian",
  fi: "Finnish",
  da: "Danish",
  nb: "Norwegian",
  el: "Greek",
  he: "Hebrew",
  hi: "Hindi",
};

const CACHE_CONTROL = "public, max-age=3600";
const SAVED_COUNTS_URL = "https://api.docxcorp.us/saved-counts";
const COUNTS_FRESH_MS = 60 * 60 * 1000;
const COUNTS_KEPT_MS = 24 * 60 * 60 * 1000;
const COUNTS_REFRESH_RETRY_MS = 60 * 1000;
const LOCAL_HOSTNAMES = new Set(["localhost", "127.0.0.1"]);
const LANG_PATTERN = new RegExp(`^(?:[a-z]{2}|${UNKNOWN_LANGUAGE})$`);
const SOURCE_PATTERN = /^[a-z][a-z0-9-]{0,39}$/;
const MAX_PAGE = 100_000;
const MAX_LIMIT = 100;
const MANIFEST_MAX_URLS = 2_000_000;
const IDS_PER_QUERY_UNDER_NEON_64MB_RESPONSE_CAP = 50_000;

const SOURCE = {
  name: "docx-corpus",
  url: "https://docxcorp.us",
  publisher: "SuperDoc",
  publisher_url: "https://superdoc.dev",
  license: "ODC-By-1.0",
  license_url: "https://opendatacommons.org/licenses/by/1-0/",
  attribution: "docx-corpus by SuperDoc (https://docxcorp.us)",
} as const;

const LINK = [
  `<${SOURCE.url}/dataset>; rel="describedby"`,
  `<${SOURCE.url}>; rel="cite-as"`,
  `<${SOURCE.publisher_url}>; rel="author"; title="${SOURCE.publisher}"`,
  `<${SOURCE.license_url}>; rel="license"`,
].join(", ");

class InvalidParameter extends Error {
  constructor(
    readonly parameter: string,
    expected: string,
  ) {
    super(`Invalid "${parameter}": expected ${expected}`);
  }
}

interface Filters {
  type?: DocumentType;
  topic?: Topic;
  lang?: string;
  source?: string;
  minConfidence?: number;
}

interface Pagination {
  page: number;
  limit: number;
}

function parseInteger(
  params: URLSearchParams,
  name: string,
  fallback: number,
  max: number,
): number {
  const raw = params.get(name);
  if (raw === null || raw === "") return fallback;
  const value = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!(value >= 1 && value <= max))
    throw new InvalidParameter(name, `an integer from 1 to ${max}`);
  return value;
}

function parseEnum<T extends string>(
  params: URLSearchParams,
  name: string,
  values: readonly T[],
  isValue: (value: string) => value is T,
): T | undefined {
  const raw = params.get(name);
  if (raw === null || raw === "") return undefined;
  if (!isValue(raw)) throw new InvalidParameter(name, `one of ${values.join(", ")}`);
  return raw;
}

function parseFilters(params: URLSearchParams): Filters {
  const filters: Filters = {
    type: parseEnum(params, "type", DOCUMENT_TYPES, isDocumentType),
    topic: parseEnum(params, "topic", TOPICS, isTopic),
  };

  const lang = params.get("lang");
  if (lang) {
    if (!LANG_PATTERN.test(lang)) {
      throw new InvalidParameter("lang", `a two-letter ISO 639-1 code or "${UNKNOWN_LANGUAGE}"`);
    }
    filters.lang = lang;
  }

  const source = params.get("source");
  if (source) {
    if (!SOURCE_PATTERN.test(source)) {
      throw new InvalidParameter("source", `a source ID such as "${COMMON_CRAWL}"`);
    }
    filters.source = source;
  }

  const minConfidence = params.get("min_confidence");
  if (minConfidence) {
    const value = /^\d*\.?\d+$/.test(minConfidence) ? Number(minConfidence) : Number.NaN;
    if (!(value >= 0 && value <= 1)) {
      throw new InvalidParameter("min_confidence", "a number from 0 to 1");
    }
    if (value > 0) filters.minConfidence = value;
  }

  return filters;
}

function parsePagination(params: URLSearchParams): Pagination {
  return {
    page: parseInteger(params, "page", 1, MAX_PAGE),
    limit: parseInteger(params, "limit", 25, MAX_LIMIT),
  };
}

function allowedOrigin(requestOrigin: string | null, configured: string): string {
  return requestOrigin && isLocalOrigin(requestOrigin) ? requestOrigin : configured || "*";
}

function isLocalOrigin(origin: string): boolean {
  try {
    const { protocol, hostname } = new URL(origin);
    return (protocol === "http:" || protocol === "https:") && LOCAL_HOSTNAMES.has(hostname);
  } catch {
    return false;
  }
}

function withHeaders(response: Response, origin: string, isHead: boolean): Response {
  const headers = new Headers(response.headers);
  headers.set("Link", LINK);
  headers.set("Access-Control-Allow-Origin", origin);
  headers.set("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
  headers.set("Access-Control-Allow-Headers", "Content-Type");
  headers.set("Access-Control-Expose-Headers", "Link, Content-Disposition");
  const vary = response.headers.get("Vary");
  headers.set("Vary", vary ? `Origin, ${vary}` : "Origin");
  return new Response(isHead ? null : response.body, { status: response.status, headers });
}

function json(
  data: StatsResponse | DocumentsResponse | ErrorResponse | null,
  status: number,
  cacheable = false,
): Response {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (cacheable) headers["Cache-Control"] = CACHE_CONTROL;
  return new Response(JSON.stringify(data), { status, headers });
}

function percentage(count: number, total: number): number {
  return total > 0 ? Math.round((1000 * count) / total) / 10 : 0;
}

interface SavedCounts {
  countedAt: number;
  recountAt: number;
  rows: Row[][];
}

function isSavedCounts(value: unknown): value is SavedCounts {
  return (
    isRecord(value) &&
    typeof value.countedAt === "number" &&
    typeof value.recountAt === "number" &&
    Array.isArray(value.rows) &&
    value.rows.every((rows) => Array.isArray(rows) && rows.every(isRecord))
  );
}

async function savedCounts(
  deps: HandlerDeps,
  name: string,
  count: () => Promise<Row[][]>,
): Promise<Row[][]> {
  const { cache } = deps;
  if (!cache) return count();
  const key = new Request(`${SAVED_COUNTS_URL}/${name}`);
  const now = () => (deps.now?.() ?? new Date()).getTime();
  const save = (counts: SavedCounts) =>
    cache.store.put(
      key,
      new Response(JSON.stringify(counts), {
        headers: { "Cache-Control": `public, max-age=${COUNTS_KEPT_MS / 1000}` },
      }),
    );
  const saveNew = (rows: Row[][]) =>
    save({ countedAt: now(), recountAt: now() + COUNTS_FRESH_MS, rows });
  const inBackground = (work: Promise<unknown>) =>
    cache.waitUntil(
      work.catch((err: unknown) =>
        logWorkerError(`saving ${name} counts:`, err instanceof Error ? err.message : err),
      ),
    );

  const saved: unknown = await (await cache.store.match(key))?.json();
  if (isSavedCounts(saved) && now() < saved.countedAt + COUNTS_KEPT_MS) {
    if (saved.recountAt <= now()) {
      inBackground(
        save({ ...saved, recountAt: now() + COUNTS_REFRESH_RETRY_MS })
          .then(count)
          .then(saveNew),
      );
    }
    return saved.rows;
  }
  const counting = count();
  inBackground(counting.then(saveNew));
  return counting;
}

export async function handleRequest(request: Request, deps: HandlerDeps): Promise<Response> {
  const origin = allowedOrigin(request.headers.get("Origin"), deps.corsOrigin);
  const isHead = request.method === "HEAD";

  if (deps.team && isTeamPath(new URL(request.url).pathname)) {
    return handleTeamRequest(request, deps.team);
  }
  if (request.method === "OPTIONS") {
    return withHeaders(new Response(null, { status: 204 }), origin, false);
  }
  if (request.method !== "GET" && !isHead) {
    return withHeaders(json({ error: "Method not allowed" }, 405), origin, false);
  }

  try {
    return withHeaders(await route(request, deps, isHead), origin, isHead);
  } catch (err) {
    if (err instanceof InvalidParameter) {
      return withHeaders(
        json({ error: err.message, parameter: err.parameter }, 400),
        origin,
        isHead,
      );
    }
    logWorkerError(
      `${new URL(request.url).pathname} error:`,
      err instanceof Error ? err.message : err,
    );
    return withHeaders(json({ error: "Internal server error" }, 500), origin, isHead);
  }
}

async function route(request: Request, deps: HandlerDeps, isHead: boolean): Promise<Response> {
  const url = new URL(request.url);
  switch (url.pathname) {
    case "/stats":
      if (isHead) return json(null, 200, true);
      return handleStats(deps);
    case "/documents": {
      const filters = parseFilters(url.searchParams);
      const pagination = parsePagination(url.searchParams);
      if (isHead) return json(null, 200);
      return handleDocuments(deps, filters, pagination);
    }
    case "/manifest": {
      const filters = parseFilters(url.searchParams);
      const authorization = request.headers.get("Authorization");
      if (authorization !== null && /^bearer\b/i.test(authorization)) {
        return handleSignedManifest(authorization, deps, filters, isHead);
      }
      if (isHead) return new Response(null, { status: 200, headers: manifestHeaders(filters) });
      return streamManifestInKeysetPages(deps.query, filters, async (id) => `${documentUrl(id)}\n`);
    }
    default:
      return json({ error: "Not found" }, 404);
  }
}

async function handleStats(deps: HandlerDeps): Promise<Response> {
  const [heroRows = [], typeRows = [], topicRows = [], langRows = []] = await savedCounts(
    deps,
    "stats",
    () => countStats(deps.query),
  );

  const [heroRow] = heroRows;
  const hero: HeroRow =
    heroRow === undefined
      ? { total: 0, languages: 0, avg_confidence: null }
      : checkRow(heroRow, isHeroRow, "stats");
  const types = checkRows(typeRows, isFacet(isDocumentType), "type facet");
  const topics = checkRows(topicRows, isFacet(isTopic), "topic facet");
  const languages = checkRows(langRows, isLanguageFacet, "language facet");
  const totalClassified = types.reduce((s, t) => s + t.count, 0);

  return json(
    {
      source: SOURCE,
      hero: {
        total_documents: hero.total,
        languages: hero.languages,
        types: types.length,
        topics: topics.length,
        avg_confidence: hero.avg_confidence,
      },
      types: types.map((t) => ({
        id: t.id,
        label: TYPE_LABELS[t.id],
        count: t.count,
        percentage: percentage(t.count, totalClassified),
      })),
      topics: topics.map((t) => ({
        id: t.id,
        label: TOPIC_LABELS[t.id],
        count: t.count,
        percentage: percentage(t.count, totalClassified),
      })),
      languages: languages.map((l) => ({
        code: l.code,
        name: LANG_NAMES[l.code] || l.code,
        count: l.count,
        percentage: percentage(l.count, hero.total),
      })),
    },
    200,
    true,
  );
}

async function countStats(query: QueryFn): Promise<Row[][]> {
  return Promise.all([
    query(`
      SELECT
        COUNT(*)::int AS total,
        COUNT(DISTINCT language) FILTER (WHERE ${KNOWN_LANGUAGE_SQL})::int AS languages,
        ROUND(AVG(classification_confidence)::numeric, 2)::float AS avg_confidence
      FROM documents
      WHERE ${UPLOADED}
    `),
    query(`
      SELECT document_type AS id, COUNT(*)::int AS count
      FROM documents WHERE ${CATALOG}
      GROUP BY document_type ORDER BY count DESC, id
    `),
    query(`
      SELECT document_topic AS id, COUNT(*)::int AS count
      FROM documents WHERE ${CATALOG} AND document_topic IS NOT NULL
      GROUP BY document_topic ORDER BY count DESC, id
    `),
    query(`
      SELECT ${LANGUAGE_CODE_SQL} AS code, COUNT(*)::int AS count
      FROM documents WHERE ${UPLOADED}
      GROUP BY 1 ORDER BY count DESC, code LIMIT 20
    `),
  ]);
}

function buildFilters(
  filters: Filters,
  exclude?: "type" | "topic" | "lang" | "source",
): { where: string; params: unknown[]; paramIndex: number } {
  const conditions: string[] = [CATALOG];
  const params: unknown[] = [];
  const bind = (value: unknown) => `$${params.push(value)}`;

  if (filters.type && exclude !== "type") conditions.push(`document_type = ${bind(filters.type)}`);
  if (filters.topic && exclude !== "topic") {
    conditions.push(`document_topic = ${bind(filters.topic)}`);
  }
  if (filters.lang && exclude !== "lang") conditions.push(languageCodeIsSql(filters.lang, bind));
  if (filters.source && exclude !== "source") {
    conditions.push(publishedBySql("documents", bind(filters.source)));
  }
  if (filters.minConfidence) {
    conditions.push(`classification_confidence >= ${bind(filters.minConfidence)}`);
  }

  return { where: conditions.join(" AND "), params, paramIndex: params.length + 1 };
}

async function handleDocuments(
  deps: HandlerDeps,
  filters: Filters,
  { page, limit }: Pagination,
): Promise<Response> {
  const offset = (page - 1) * limit;
  const { where, params, paramIndex } = buildFilters(filters);

  const [counts, rows] = await Promise.all([
    savedCounts(deps, `documents?${filterParams(filters)}`, () =>
      countDocuments(deps.query, filters),
    ),
    deps.query(
      `SELECT d.id, d.sha256, d.filename, d.document_type, d.document_topic, d.language,
              d.word_count, d.classification_confidence, ${discoverySourceSql("d")} AS source,
              p.source AS publication_source, p.collection AS publication_collection,
              CASE WHEN p.source = '${COMMON_CRAWL}' THEN NULL ELSE p.provenance_url END
                AS provenance_url,
              p.license ->> 'id' AS license, p.license ->> 'url' AS license_url,
              p.license ->> 'attribution' AS attribution
       FROM (
         SELECT id, served_sha256 AS sha256, original_filename AS filename, document_type,
                document_topic, ${LANGUAGE_CODE_SQL} AS language, word_count,
                classification_confidence, crawl_id, discovered_at
         FROM documents WHERE ${where}
         ORDER BY classification_confidence DESC NULLS LAST, id
         LIMIT $${paramIndex} OFFSET $${paramIndex + 1}
       ) AS d
       ${publicationJoinSql("d", "p")}
       ORDER BY d.classification_confidence DESC NULLS LAST, d.id`,
      [...params, limit, offset],
    ),
  ]);
  const [countResult = [], typeCounts = [], topicCounts = [], langCounts = [], sourceCounts = []] =
    counts;

  const [countRow] = countResult;
  const total = countRow === undefined ? 0 : checkRow(countRow, isTotalRow, "count").total;
  const documents = checkRows(rows, isDocumentRow, "document").map((r) => ({
    id: r.id,
    sha256: r.sha256,
    filename: r.filename,
    type: r.document_type,
    topic: r.document_topic,
    language: r.language,
    word_count: r.word_count,
    confidence: r.classification_confidence,
    source: r.source,
    publication_source: r.publication_source,
    publication_collection: r.publication_collection,
    provenance_url: r.provenance_url,
    license: r.license,
    license_url: r.license_url,
    attribution: r.attribution,
  }));

  const languages = checkRows(langCounts, isLanguageFacet, "language facet");
  const langTotal = languages.reduce((s, l) => s + l.count, 0);
  const facets = {
    types: checkRows(typeCounts, isFacet(isDocumentType), "type facet").map((t) => ({
      id: t.id,
      label: TYPE_LABELS[t.id],
      count: t.count,
    })),
    topics: checkRows(topicCounts, isFacet(isTopic), "topic facet").map((t) => ({
      id: t.id,
      label: TOPIC_LABELS[t.id],
      count: t.count,
    })),
    languages: languages.map((l) => ({
      code: l.code,
      name: LANG_NAMES[l.code] || l.code,
      count: l.count,
      percentage: percentage(l.count, langTotal),
    })),
    sources: checkRows(sourceCounts, isFacet(isString), "source facet").map((s) => ({
      id: s.id,
      count: s.count,
    })),
  };

  return json(
    { source: SOURCE, documents, total, page, pages: Math.ceil(total / limit), facets },
    200,
  );
}

function filterParams(filters: Filters): string {
  const params = new URLSearchParams();
  if (filters.type) params.set("type", filters.type);
  if (filters.topic) params.set("topic", filters.topic);
  if (filters.lang) params.set("lang", filters.lang);
  if (filters.source) params.set("source", filters.source);
  if (filters.minConfidence) params.set("min_confidence", String(filters.minConfidence));
  return params.toString();
}

async function countDocuments(query: QueryFn, filters: Filters): Promise<Row[][]> {
  const { where, params } = buildFilters(filters);
  const typeFacet = buildFilters(filters, "type");
  const topicFacet = buildFilters(filters, "topic");
  const langFacet = buildFilters(filters, "lang");
  const sourceFacet = buildFilters(filters, "source");

  return Promise.all([
    query(`SELECT COUNT(*)::int AS total FROM documents WHERE ${where}`, params),
    query(
      `SELECT document_type AS id, COUNT(*)::int AS count
       FROM documents WHERE ${typeFacet.where}
       GROUP BY document_type ORDER BY count DESC, id`,
      typeFacet.params,
    ),
    query(
      `SELECT document_topic AS id, COUNT(*)::int AS count
       FROM documents WHERE ${topicFacet.where} AND document_topic IS NOT NULL
       GROUP BY document_topic ORDER BY count DESC, id`,
      topicFacet.params,
    ),
    query(
      `SELECT ${LANGUAGE_CODE_SQL} AS code, COUNT(*)::int AS count
       FROM documents WHERE ${langFacet.where}
       GROUP BY 1 ORDER BY count DESC, code LIMIT 20`,
      langFacet.params,
    ),
    query(
      `SELECT source AS id, SUM(documents)::int AS count
       FROM (
         SELECT ${publishingSourcesSql("documents")} AS sources, COUNT(*) AS documents
         FROM documents WHERE ${sourceFacet.where}
         GROUP BY 1
       ) AS publishing
       CROSS JOIN LATERAL unnest(publishing.sources) AS source
       GROUP BY 1 ORDER BY count DESC, id`,
      sourceFacet.params,
    ),
  ]);
}

function manifestFilename(filters: Filters): string {
  const parts = ["docx-corpus"];
  if (filters.type) parts.push(filters.type);
  if (filters.topic) parts.push(filters.topic);
  if (filters.lang) parts.push(filters.lang);
  if (filters.source) parts.push(filters.source);
  return `${parts.join("-")}-manifest.txt`;
}

function manifestHeaders(filters: Filters, cacheControl = CACHE_CONTROL): HeadersInit {
  return {
    "Content-Type": "text/plain; charset=utf-8",
    "Content-Disposition": `attachment; filename="${manifestFilename(filters)}"`,
    "Cache-Control": cacheControl,
    Vary: "Authorization",
  };
}

function plainText(body: string, status: number, headers: Record<string, string> = {}): Response {
  return new Response(body, {
    status,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
      ...headers,
    },
  });
}

async function handleSignedManifest(
  authorization: string,
  deps: HandlerDeps,
  filters: Filters,
  isHead: boolean,
): Promise<Response> {
  const key = bearerToken(authorization);
  const unauthorized = () =>
    plainText(INVALID_KEY_MESSAGE, 401, { "WWW-Authenticate": 'Bearer realm="docxcorp.us"' });
  if (!key || !keyPrefix(key)) return unauthorized();
  if (!deps.signingKey) {
    return plainText("Signed manifests aren't available right now. Try again later.\n", 503);
  }
  const [row] = await deps.query(
    "SELECT prefix FROM download_keys WHERE key_hash = $1 AND revoked_at IS NULL",
    [await hashKey(key)],
  );
  if (!row) return unauthorized();
  const headers = manifestHeaders(filters, "private, no-store");
  if (isHead) return new Response(null, { status: 200, headers });
  const signingKey = await deps.signingKey;
  const kid = checkRow(row, isPrefixRow, "download key").prefix;
  const exp = Math.floor((deps.now?.() ?? new Date()).getTime() / 1000) + SIGNED_URL_TTL_SECONDS;
  return streamManifestInKeysetPages(
    deps.query,
    filters,
    async (id) => `${documentUrl(id)}?${await signDocumentQuery(signingKey, id, exp, kid)}\n`,
    headers,
  );
}

async function streamManifestInKeysetPages(
  query: QueryFn,
  filters: Filters,
  line: (id: string) => Promise<string>,
  headers = manifestHeaders(filters),
): Promise<Response> {
  const { where, params, paramIndex } = buildFilters(filters);
  const text = `SELECT id FROM documents WHERE ${where} AND id > $${paramIndex}
                ORDER BY id LIMIT $${paramIndex + 1}`;
  const fetchPage = async (after: string, size: number) =>
    checkRows(await query(text, [...params, after, size]), isIdRow, "manifest");

  const encoder = new TextEncoder();
  let emitted = 0;
  let requested = Math.min(IDS_PER_QUERY_UNDER_NEON_64MB_RESPONSE_CAP, MANIFEST_MAX_URLS);
  let rows = await fetchPage("", requested);

  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (rows.length === 0) {
        controller.close();
        return;
      }
      const lines = await Promise.all(rows.map((r) => line(r.id)));
      controller.enqueue(encoder.encode(lines.join("")));
      emitted += rows.length;
      const remaining = MANIFEST_MAX_URLS - emitted;
      if (rows.length < requested || remaining === 0) {
        rows = [];
        return;
      }
      requested = Math.min(IDS_PER_QUERY_UNDER_NEON_64MB_RESPONSE_CAP, remaining);
      const last = rows.at(-1);
      if (last === undefined) throw new Error("Manifest page is unexpectedly empty");
      rows = await fetchPage(last.id, requested);
    },
  });

  return new Response(body, { status: 200, headers });
}

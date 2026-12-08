export type Row = Record<string, any>;
export type QueryFn = (text: string, params?: unknown[]) => Promise<Row[]>;

export interface ResponseCache {
  match(request: Request): Promise<Response | undefined>;
  put(request: Request, response: Response): Promise<void>;
}

export interface HandlerDeps {
  query: QueryFn;
  corsOrigin: string;
  cache?: { store: ResponseCache; waitUntil: (promise: Promise<unknown>) => void };
}

interface Facet {
  id: string;
  count: number;
}

interface LanguageFacet {
  code: string;
  count: number;
}

interface DocumentRow {
  id: string;
  filename: string | null;
  document_type: string;
  document_topic: string;
  language: string | null;
  word_count: number | null;
  classification_confidence: number | null;
}

const TYPE_LABELS: Record<string, string> = {
  legal: "Legal",
  forms: "Forms",
  reports: "Reports",
  policies: "Policies",
  educational: "Educational",
  correspondence: "Correspondence",
  technical: "Technical",
  administrative: "Administrative",
  creative: "Creative",
  reference: "Reference",
};

const TOPIC_LABELS: Record<string, string> = {
  government: "Government",
  education: "Education",
  healthcare: "Healthcare",
  finance: "Finance",
  legal_judicial: "Legal / Judicial",
  technology: "Technology",
  environment: "Environment",
  nonprofit: "Nonprofit",
  general: "General",
};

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
const LOCAL_HOSTNAMES = new Set(["localhost", "127.0.0.1"]);
const LANG_PATTERN = /^(?:[a-z]{2}|unknown)$/;
const MAX_PAGE = 100_000;
const MAX_LIMIT = 100;
const R2_BASE = "https://docxcorp.us/documents/";
const MANIFEST_MAX_URLS = 2_000_000;
const MANIFEST_PAGE_SIZE = 50_000;

// ---------- query parameters ----------

class InvalidParameter extends Error {
  constructor(
    readonly parameter: string,
    expected: string,
  ) {
    super(`Invalid "${parameter}": expected ${expected}`);
  }
}

interface Filters {
  type?: string;
  topic?: string;
  lang?: string;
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

function parseEnum(
  params: URLSearchParams,
  name: string,
  labels: Record<string, string>,
): string | undefined {
  const raw = params.get(name);
  if (raw === null || raw === "") return undefined;
  if (!Object.hasOwn(labels, raw)) {
    throw new InvalidParameter(name, `one of ${Object.keys(labels).join(", ")}`);
  }
  return raw;
}

function parseFilters(params: URLSearchParams): Filters {
  const filters: Filters = {
    type: parseEnum(params, "type", TYPE_LABELS),
    topic: parseEnum(params, "topic", TOPIC_LABELS),
  };

  const lang = params.get("lang");
  if (lang) {
    if (!LANG_PATTERN.test(lang)) {
      throw new InvalidParameter("lang", 'a two-letter ISO 639-1 code or "unknown"');
    }
    filters.lang = lang;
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

function normalizedQuery(filters: Filters, pagination?: Pagination): string {
  const params = new URLSearchParams();
  if (filters.type) params.set("type", filters.type);
  if (filters.topic) params.set("topic", filters.topic);
  if (filters.lang) params.set("lang", filters.lang);
  if (filters.minConfidence) params.set("min_confidence", String(filters.minConfidence));
  if (pagination) {
    params.set("page", String(pagination.page));
    params.set("limit", String(pagination.limit));
  }
  return params.toString();
}

// ---------- responses ----------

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

function withCors(response: Response, origin: string, isHead: boolean): Response {
  const headers = new Headers(response.headers);
  headers.set("Access-Control-Allow-Origin", origin);
  headers.set("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
  headers.set("Access-Control-Allow-Headers", "Content-Type");
  headers.set("Vary", "Origin");
  return new Response(isHead ? null : response.body, { status: response.status, headers });
}

function json(data: unknown, status: number, cacheable = false): Response {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (cacheable) headers["Cache-Control"] = CACHE_CONTROL;
  return new Response(JSON.stringify(data), { status, headers });
}

function percentage(count: number, total: number): number {
  return total > 0 ? Math.round((1000 * count) / total) / 10 : 0;
}

async function cached(
  request: Request,
  query: string,
  deps: HandlerDeps,
  build: () => Promise<Response>,
): Promise<Response> {
  if (!deps.cache) return build();
  const url = new URL(request.url);
  const key = new Request(`${url.origin}${url.pathname}${query ? `?${query}` : ""}`);
  const hit = await deps.cache.store.match(key);
  if (hit) return hit;
  const response = await build();
  if (response.status === 200) {
    deps.cache.waitUntil(deps.cache.store.put(key, response.clone()));
  }
  return response;
}

export async function handleRequest(request: Request, deps: HandlerDeps): Promise<Response> {
  const origin = allowedOrigin(request.headers.get("Origin"), deps.corsOrigin);
  const isHead = request.method === "HEAD";

  if (request.method === "OPTIONS") {
    return withCors(new Response(null, { status: 204 }), origin, false);
  }
  if (request.method !== "GET" && !isHead) {
    return withCors(json({ error: "Method not allowed" }, 405), origin, false);
  }

  try {
    return withCors(await route(request, deps, isHead), origin, isHead);
  } catch (err) {
    if (err instanceof InvalidParameter) {
      return withCors(json({ error: err.message, parameter: err.parameter }, 400), origin, isHead);
    }
    console.error(
      `${new URL(request.url).pathname} error:`,
      err instanceof Error ? err.message : err,
    );
    return withCors(json({ error: "Internal server error" }, 500), origin, isHead);
  }
}

async function route(request: Request, deps: HandlerDeps, isHead: boolean): Promise<Response> {
  const url = new URL(request.url);
  switch (url.pathname) {
    case "/stats":
      if (isHead) return json(null, 200, true);
      return cached(request, "", deps, () => handleStats(deps.query));
    case "/documents": {
      const filters = parseFilters(url.searchParams);
      const pagination = parsePagination(url.searchParams);
      if (isHead) return json(null, 200, true);
      return cached(request, normalizedQuery(filters, pagination), deps, () =>
        handleDocuments(deps.query, filters, pagination),
      );
    }
    case "/manifest": {
      const filters = parseFilters(url.searchParams);
      if (isHead) return new Response(null, { status: 200, headers: manifestHeaders(filters) });
      return cached(request, normalizedQuery(filters), deps, () =>
        handleManifest(deps.query, filters),
      );
    }
    default:
      return json({ error: "Not found" }, 404);
  }
}

// ---------- /stats ----------

async function handleStats(query: QueryFn): Promise<Response> {
  const [heroRows, typeRows, topicRows, langRows] = await Promise.all([
    query(`
      SELECT
        COUNT(*)::int AS total,
        COUNT(DISTINCT language) FILTER (WHERE language IS NOT NULL)::int AS languages,
        ROUND(AVG(classification_confidence)::numeric, 2)::float AS avg_confidence,
        COUNT(*) FILTER (WHERE document_type IS NOT NULL)::int AS classified
      FROM documents
      WHERE status = 'uploaded'
    `),
    query(`
      SELECT document_type AS id, COUNT(*)::int AS count
      FROM documents WHERE document_type IS NOT NULL
      GROUP BY document_type ORDER BY count DESC
    `),
    query(`
      SELECT document_topic AS id, COUNT(*)::int AS count
      FROM documents WHERE document_topic IS NOT NULL
      GROUP BY document_topic ORDER BY count DESC
    `),
    query(`
      SELECT
        COALESCE(NULLIF(language, 'unknown'), 'unknown') AS code,
        SUM(count)::int AS count
      FROM (
        SELECT COALESCE(language, 'unknown') AS language, COUNT(*) AS count
        FROM documents WHERE status = 'uploaded'
        GROUP BY language
      ) sub
      GROUP BY COALESCE(NULLIF(language, 'unknown'), 'unknown')
      ORDER BY count DESC
      LIMIT 20
    `),
  ]);

  const hero = heroRows[0] ?? { total: 0, languages: 0, avg_confidence: null };
  const types = typeRows as Facet[];
  const topics = topicRows as Facet[];
  const languages = langRows as LanguageFacet[];
  const totalClassified = types.reduce((s, t) => s + t.count, 0);

  return json(
    {
      hero: {
        total_documents: hero.total,
        languages: hero.languages,
        types: types.length,
        topics: topics.length,
        avg_confidence: hero.avg_confidence,
      },
      types: types.map((t) => ({
        id: t.id,
        label: TYPE_LABELS[t.id] || t.id,
        count: t.count,
        percentage: percentage(t.count, totalClassified),
      })),
      topics: topics.map((t) => ({
        id: t.id,
        label: TOPIC_LABELS[t.id] || t.id,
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

// ---------- shared filter builder ----------

const FILTER_COLUMNS = {
  type: "document_type",
  topic: "document_topic",
  lang: "language",
} as const;

// `exclude` drops one dimension so its facet counts stay visible for every option.
function buildFilters(
  filters: Filters,
  exclude?: keyof typeof FILTER_COLUMNS,
): { where: string; params: unknown[]; paramIndex: number } {
  const conditions: string[] = ["document_type IS NOT NULL"];
  const params: unknown[] = [];

  for (const [key, column] of Object.entries(FILTER_COLUMNS)) {
    const value = key === exclude ? undefined : filters[key as keyof typeof FILTER_COLUMNS];
    if (value) {
      params.push(value);
      conditions.push(`${column} = $${params.length}`);
    }
  }
  if (filters.minConfidence) {
    params.push(filters.minConfidence);
    conditions.push(`classification_confidence >= $${params.length}`);
  }

  return { where: conditions.join(" AND "), params, paramIndex: params.length + 1 };
}

// ---------- /documents ----------

async function handleDocuments(
  query: QueryFn,
  filters: Filters,
  { page, limit }: Pagination,
): Promise<Response> {
  const offset = (page - 1) * limit;
  const { where, params, paramIndex } = buildFilters(filters);
  const typeFacet = buildFilters(filters, "type");
  const topicFacet = buildFilters(filters, "topic");
  const langFacet = buildFilters(filters, "lang");

  const [countResult, rows, typeCounts, topicCounts, langCounts] = await Promise.all([
    query(`SELECT COUNT(*)::int AS total FROM documents WHERE ${where}`, params),
    query(
      `SELECT id, original_filename AS filename, document_type, document_topic,
              language, word_count, classification_confidence
       FROM documents WHERE ${where}
       ORDER BY classification_confidence DESC NULLS LAST
       LIMIT $${paramIndex} OFFSET $${paramIndex + 1}`,
      [...params, limit, offset],
    ),
    query(
      `SELECT document_type AS id, COUNT(*)::int AS count
       FROM documents WHERE ${typeFacet.where}
       GROUP BY document_type ORDER BY count DESC`,
      typeFacet.params,
    ),
    query(
      `SELECT document_topic AS id, COUNT(*)::int AS count
       FROM documents WHERE ${topicFacet.where}
       GROUP BY document_topic ORDER BY count DESC`,
      topicFacet.params,
    ),
    query(
      `SELECT COALESCE(NULLIF(language, 'unknown'), 'unknown') AS code, COUNT(*)::int AS count
       FROM documents WHERE ${langFacet.where}
       GROUP BY COALESCE(NULLIF(language, 'unknown'), 'unknown')
       ORDER BY count DESC LIMIT 20`,
      langFacet.params,
    ),
  ]);

  const total = (countResult[0]?.total as number | undefined) ?? 0;
  const documents = (rows as DocumentRow[]).map((r) => ({
    id: r.id,
    filename: r.filename,
    type: r.document_type,
    topic: r.document_topic,
    language: r.language,
    word_count: r.word_count,
    confidence: r.classification_confidence,
  }));

  const languages = langCounts as LanguageFacet[];
  const langTotal = languages.reduce((s, l) => s + l.count, 0);
  const facets = {
    types: (typeCounts as Facet[]).map((t) => ({
      id: t.id,
      label: TYPE_LABELS[t.id] || t.id,
      count: t.count,
    })),
    topics: (topicCounts as Facet[]).map((t) => ({
      id: t.id,
      label: TOPIC_LABELS[t.id] || t.id,
      count: t.count,
    })),
    languages: languages.map((l) => ({
      code: l.code,
      name: LANG_NAMES[l.code] || l.code,
      count: l.count,
      percentage: percentage(l.count, langTotal),
    })),
  };

  return json({ documents, total, page, pages: Math.ceil(total / limit), facets }, 200, true);
}

// ---------- /manifest ----------

function manifestFilename(filters: Filters): string {
  const parts = ["docx-corpus"];
  if (filters.type) parts.push(filters.type);
  if (filters.topic) parts.push(filters.topic);
  if (filters.lang) parts.push(filters.lang);
  return `${parts.join("-")}-manifest.txt`;
}

function manifestHeaders(filters: Filters): HeadersInit {
  return {
    "Content-Type": "text/plain; charset=utf-8",
    "Content-Disposition": `attachment; filename="${manifestFilename(filters)}"`,
    "Cache-Control": CACHE_CONTROL,
  };
}

// Neon's HTTP driver caps a response at 64 MB, so IDs are read in keyset pages and streamed.
async function handleManifest(query: QueryFn, filters: Filters): Promise<Response> {
  const { where, params, paramIndex } = buildFilters(filters);
  const text = `SELECT id FROM documents WHERE ${where} AND id > $${paramIndex}
                ORDER BY id LIMIT $${paramIndex + 1}`;
  const fetchPage = async (after: string, size: number) =>
    (await query(text, [...params, after, size])) as { id: string }[];

  const encoder = new TextEncoder();
  let emitted = 0;
  let requested = Math.min(MANIFEST_PAGE_SIZE, MANIFEST_MAX_URLS);
  let rows = await fetchPage("", requested);

  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (rows.length === 0) {
        controller.close();
        return;
      }
      controller.enqueue(encoder.encode(rows.map((r) => `${R2_BASE}${r.id}.docx\n`).join("")));
      emitted += rows.length;
      const remaining = MANIFEST_MAX_URLS - emitted;
      if (rows.length < requested || remaining === 0) {
        rows = [];
        return;
      }
      requested = Math.min(MANIFEST_PAGE_SIZE, remaining);
      rows = await fetchPage(rows[rows.length - 1].id, requested);
    },
  });

  return new Response(body, { status: 200, headers: manifestHeaders(filters) });
}

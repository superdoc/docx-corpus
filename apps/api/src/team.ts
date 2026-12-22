import { UPLOADED } from "@docx-corpus/shared/document-sets";
import { discoverySourceSql, publishedBySql } from "@docx-corpus/shared/document-source";
import { bearerToken, hashKey, keyPrefix } from "@docx-corpus/shared/download-keys";
import { isRecord } from "@docx-corpus/shared/is-record";
import { documentUrl } from "@docx-corpus/shared/storage/keys";
import { DOCUMENT_TYPES, TOPICS } from "@docx-corpus/shared/taxonomy";
import { logWorkerError } from "@docx-corpus/shared/worker-log";

export interface TeamDeps {
  query: (text: string, params?: unknown[]) => Promise<Record<string, unknown>[]>;
}

const FEATURES = {
  tracked_changes: "has_tracked_changes",
  comments: "has_comments",
  nested_tables: "has_nested_tables",
  merged_cells: "has_merged_cells",
  content_controls: "has_content_controls",
  fields: "has_fields",
  text_boxes: "has_text_boxes",
  footnotes: "has_footnotes",
  rtl: "has_rtl",
  equations: "has_equations",
  protected: "is_protected",
} as const;

const COUNTS = {
  words: "e.word_count",
  pages: "e.page_count",
  tables: "e.table_count",
  images: "e.image_count",
  bytes: "d.file_size_bytes",
} as const;

const MAX_LISTED = 1000;
const MAX_SET = 50_000;
const SET_NAME = /^[a-z0-9][a-z0-9-]{0,79}$/;
const DOCUMENT_ID = /^[0-9a-f]{64}$/;
const SHUFFLE_DIGITS = 16;
const SHUFFLED = `right(d.id, ${SHUFFLE_DIGITS})`;

const HELP = `docx-corpus for the team. Send "Authorization: Bearer <your download key>" with every request.
The same header downloads files from url and text_url. Without it those stop at 100 a day.

GET /team/documents   search every public file by what is inside it
  has, without        features, separated by commas: ${Object.keys(FEATURES).join(", ")}
  min_words, max_words, and the same for pages, tables, images and bytes
  type, topic, lang, source   as on /documents. Most files have no type or topic yet
  limit               up to ${MAX_LISTED}, 25 by default
  after               a file ID, to list the files after it. The order is random but always the same
The features are found anywhere in a file, so has=comments,merged_cells does not mean a comment in a
merged cell. type and topic are a model's guesses. site is the website the file came from.

GET /team/sets        list the saved sets
POST /team/sets       save a fixed set, as JSON
  name, purpose       a set never changes, so a different selection needs a new name
  search, size        a random sample of what matches, such as "has=comments&lang=en", up to ${MAX_SET}
                      The name picks the sample, so two sets of the same search hold different files
  test_share          optional, such as 0.2: marks that share of the files test and the rest train.
                      With one share, a file is on the same side in every set. Near-copies aren't detected
  documents           instead of search: [{"id": "..."}], each with an optional split, train or test
GET /team/sets/NAME   its files, each with where to download the Word file and its text
  labeler             also give each file's latest label by this model or person
`;

class BadRequest extends Error {}

export function isTeamPath(pathname: string): boolean {
  return pathname === "/team" || pathname.startsWith("/team/");
}

function reply(data: unknown, status = 200): Response {
  return Response.json(data, { status, headers: { "Cache-Control": "no-store" } });
}

export async function handleTeamRequest(request: Request, deps: TeamDeps): Promise<Response> {
  try {
    if (!(await isTeamKey(request, deps.query))) {
      return reply({ error: "Send the download key of an account that is on the team" }, 401);
    }
    return await route(request, deps);
  } catch (err) {
    if (err instanceof BadRequest) return reply({ error: err.message }, 400);
    logWorkerError("team error:", err instanceof Error ? err.message : err);
    return reply({ error: "Internal server error" }, 500);
  }
}

async function isTeamKey(request: Request, query: TeamDeps["query"]): Promise<boolean> {
  const key = bearerToken(request.headers.get("Authorization"));
  if (!key || !keyPrefix(key)) return false;
  const found = await query(
    `SELECT k.prefix FROM download_keys k JOIN download_accounts a USING (clerk_user_id)
     WHERE k.key_hash = $1 AND k.revoked_at IS NULL AND a.team`,
    [await hashKey(key)],
  );
  return found.length > 0;
}

async function route(request: Request, { query }: TeamDeps): Promise<Response> {
  const { pathname, searchParams } = new URL(request.url);
  const name = /^\/team\/sets\/([^/]+)$/.exec(pathname)?.[1];
  switch (`${request.method} ${name ? "/team/sets/NAME" : pathname}`) {
    case "GET /team":
      return new Response(HELP);
    case "GET /team/documents":
      return listDocuments(query, searchParams);
    case "GET /team/sets":
      return reply({
        sets: await query(
          "SELECT name, purpose, search, size, created_at FROM document_sets ORDER BY created_at DESC",
        ),
      });
    case "POST /team/sets":
      return saveSet(query, await request.json().catch(() => null));
    case "GET /team/sets/NAME":
      return loadSet(query, name ?? "", searchParams.get("labeler"));
    default:
      return reply({ error: "Not found. GET /team lists what there is" }, 404);
  }
}

function wholeNumber(name: string, value: string, max: number): number {
  const number = /^\d+$/.test(value) ? Number(value) : Number.NaN;
  if (!(number <= max)) throw new BadRequest(`"${name}" must be a whole number up to ${max}`);
  return number;
}

function matching(params: URLSearchParams): { where: string; values: unknown[] } {
  const conditions = [UPLOADED.replaceAll(/\b(status|visibility)\b/g, "d.$1"), "e.status = 'ok'"];
  const values: unknown[] = [];
  const bind = (value: unknown) => `$${values.push(value)}`;
  const features = new Map<string, string>(Object.entries(FEATURES));
  const counts = new Map<string, string>(Object.entries(COUNTS));
  const oneOf = (name: string, value: string, allowed: readonly string[]) => {
    if (allowed.includes(value)) return value;
    throw new BadRequest(`"${name}" must be one of ${allowed.join(", ")}`);
  };

  for (const [name, value] of params) {
    const [, bound, count = ""] = /^(min|max)_(\w+)$/.exec(name) ?? [];
    const column = counts.get(count);
    if (value === "" || name === "limit") continue;
    if (name === "has" || name === "without") {
      for (const feature of value.split(",")) {
        const known = features.get(oneOf(name, feature, [...features.keys()]));
        conditions.push(`e.${known} IS ${name === "has" ? "TRUE" : "FALSE"}`);
      }
    } else if (bound && column) {
      const limit = wholeNumber(name, value, 2_147_483_647);
      conditions.push(`${column} ${bound === "min" ? ">=" : "<="} ${bind(limit)}`);
    } else if (name === "type") {
      conditions.push(`d.document_type = ${bind(oneOf(name, value, DOCUMENT_TYPES))}`);
    } else if (name === "topic") {
      conditions.push(`d.document_topic = ${bind(oneOf(name, value, TOPICS))}`);
    } else if (name === "lang") {
      conditions.push(`d.language = ${bind(value)}`);
    } else if (name === "source") {
      conditions.push(publishedBySql("d", bind(value)));
    } else if (name === "after") {
      if (!DOCUMENT_ID.test(value)) throw new BadRequest('"after" must be a file ID');
      conditions.push(`${SHUFFLED} > ${bind(value.slice(-SHUFFLE_DIGITS))}`);
    } else {
      throw new BadRequest(`Unknown parameter "${name}". GET /team lists them`);
    }
  }
  return { where: conditions.join(" AND "), values };
}

const FROM = "FROM extractions e JOIN documents d ON d.id = e.document_id";
const FACTS = `d.id, d.original_filename AS filename, d.document_type AS type, d.document_topic AS topic,
  d.language, ${discoverySourceSql("d")} AS source,
  substring(d.source_url FROM '^[a-z]+://(?:www[.])?([^/:?#]+)') AS site,
  ${Object.entries(COUNTS)
    .map(([name, column]) => `${column} AS ${name}`)
    .join(", ")},
  array_remove(ARRAY[${Object.entries(FEATURES)
    .map(([name, column]) => `CASE WHEN e.${column} THEN '${name}' END`)
    .join(", ")}], NULL) AS has`;

function withUrls(row: Record<string, unknown>): Record<string, unknown> {
  const url = documentUrl(String(row.id));
  return {
    ...row,
    url,
    text_url: url.replace("/documents/", "/extracted/").replace(/\.docx$/, ".txt"),
  };
}

async function listDocuments(query: TeamDeps["query"], params: URLSearchParams): Promise<Response> {
  const { where, values } = matching(params);
  const limit = wholeNumber("limit", params.get("limit") || "25", MAX_LISTED);
  const [totals, rows] = await Promise.all([
    query(`SELECT COUNT(*)::int AS total ${FROM} WHERE ${where}`, values),
    query(
      `SELECT ${FACTS} ${FROM} WHERE ${where} ORDER BY ${SHUFFLED} LIMIT $${values.length + 1}`,
      [...values, limit],
    ),
  ]);
  return reply({ total: totals[0]?.total, documents: rows.map(withUrls) });
}

const SAVE = `, made AS (
  INSERT INTO document_sets (name, purpose, search, size)
  SELECT $1, $2, $3, COUNT(*) FROM chosen HAVING COUNT(*) > 0
  ON CONFLICT (name) DO NOTHING RETURNING name, size
), members AS (
  INSERT INTO document_set_members (set_name, document_id, split)
  SELECT made.name, chosen.id, chosen.split FROM made CROSS JOIN chosen RETURNING split
)
SELECT (SELECT size FROM made) AS size, COUNT(*) FILTER (WHERE split = 'train')::int AS train,
       COUNT(*) FILTER (WHERE split = 'test')::int AS test FROM members`;

function setDocuments(value: unknown): { ids: string[]; splits: (string | null)[] } {
  if (!Array.isArray(value)) throw new BadRequest('Send "search" and "size", or "documents"');
  const splits = new Map<string, string | null>();
  for (const item of value) {
    const { id, split = null } = isRecord(item) ? item : {};
    if (typeof id !== "string" || !DOCUMENT_ID.test(id)) {
      throw new BadRequest('Each of "documents" needs an "id" of 64 hex characters');
    }
    if (split !== null && split !== "train" && split !== "test") {
      throw new BadRequest('"split" must be train or test');
    }
    splits.set(id, split);
  }
  if (splits.size > MAX_SET) throw new BadRequest(`A set holds up to ${MAX_SET} files`);
  return { ids: [...splits.keys()], splits: [...splits.values()] };
}

async function saveSet(query: TeamDeps["query"], body: unknown): Promise<Response> {
  if (!isRecord(body)) throw new BadRequest("Send a JSON object");
  const { name, purpose, search, size, test_share: share, documents } = body;
  if (typeof name !== "string" || !SET_NAME.test(name)) {
    throw new BadRequest('"name" must be lowercase letters, digits and hyphens, up to 80');
  }
  if (typeof purpose !== "string" || !purpose.trim() || purpose.length > 500) {
    throw new BadRequest('"purpose" must say what the set is for, in up to 500 characters');
  }

  let rows: Record<string, unknown>[];
  let asked: number;
  if (typeof search === "string") {
    if (typeof size !== "number") throw new BadRequest('"size" must be a number');
    asked = wholeNumber("size", String(size), MAX_SET);
    if (share !== undefined && !(typeof share === "number" && share > 0 && share < 1)) {
      throw new BadRequest('"test_share" must be between 0 and 1');
    }
    const { where, values } = matching(new URLSearchParams(search));
    const shifted = where.replaceAll(/\$(\d+)/g, (_, n: string) => `$${Number(n) + 5}`);
    rows = await query(
      `WITH chosen AS (
         SELECT d.id, CASE WHEN $5::float8 IS NULL THEN NULL
           WHEN ('x' || right(d.id, 8))::bit(32)::bigint < $5::float8 * 4294967296 THEN 'test'
           ELSE 'train' END AS split
         ${FROM} WHERE ${shifted} ORDER BY md5($1 || d.id) LIMIT $4
       )${SAVE}`,
      [name, purpose, search, asked, share ?? null, ...values],
    );
  } else {
    const { ids, splits } = setDocuments(documents);
    asked = ids.length;
    rows = await query(
      `WITH chosen AS (
         SELECT d.id, wanted.split FROM unnest($4::text[], $5::text[]) AS wanted(id, split)
         JOIN documents d ON d.id = wanted.id WHERE ${UPLOADED}
       )${SAVE}`,
      [name, purpose, null, ids, splits],
    );
  }

  const [saved] = rows;
  if (typeof saved?.size !== "number") {
    const [taken] = await query("SELECT name FROM document_sets WHERE name = $1", [name]);
    return taken
      ? reply({ error: `"${name}" already exists, and a set never changes. Pick a new name` }, 409)
      : reply({ error: "No file matches, so nothing was saved" }, 400);
  }
  return reply({ name, asked, ...saved }, 201);
}

async function loadSet(
  query: TeamDeps["query"],
  name: string,
  labeler: string | null,
): Promise<Response> {
  const [set] = await query(
    "SELECT name, purpose, search, size, created_at FROM document_sets WHERE name = $1",
    [name],
  );
  if (!set) return reply({ error: `No set is called "${name}"` }, 404);
  const label = labeler
    ? `, (SELECT jsonb_build_object('type', l.type, 'topic', l.topic, 'confidence', l.confidence)
         FROM labels l WHERE l.document_id = d.id AND l.labeler = $2
         ORDER BY l.id DESC LIMIT 1) AS label`
    : "";
  const rows = await query(
    `SELECT m.split, ${FACTS}${label}
     FROM document_set_members m JOIN documents d ON d.id = m.document_id
     LEFT JOIN extractions e ON e.document_id = d.id AND e.status = 'ok'
     WHERE m.set_name = $1 AND ${UPLOADED.replaceAll(/\b(status|visibility)\b/g, "d.$1")}
     ORDER BY ${SHUFFLED}`,
    labeler ? [name, labeler] : [name],
  );
  return reply({
    ...set,
    missing: Number(set.size) - rows.length,
    documents: rows.map(withUrls),
  });
}

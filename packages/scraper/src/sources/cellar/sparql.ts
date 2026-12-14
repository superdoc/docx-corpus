import { isRecord } from "@docx-corpus/shared/is-record";
import { parseRetryAfter } from "../../pacing";
import { readResponseCapped } from "../../read-capped";
import { jitteredBackoff } from "../../retry";
import type { SourceContext } from "../types";

export const SPARQL_ENDPOINT = "https://publications.europa.eu/webapi/rdf/sparql";
export const CELLAR_RESOURCE = "http://publications.europa.eu/resource/cellar/";

const DOCX_MIME =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml";
const MAX_RESULT_BYTES = 64 * 1024 * 1024;
const BACKOFF = { baseMs: 2000, maxMs: 60_000 };

export interface Partition {
  name: string;
  from: string | null;
  to: string | null;
}

export type Row = Readonly<Record<string, string>>;

export interface SparqlOptions {
  timeoutMs: number;
  attempts: number;
  minLimit: number;
  sleep: (ms: number) => Promise<void>;
}

const literal = (value: string) =>
  `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("\n", "\\n").replaceAll("\r", "\\r")}"`;

export function enumerationQuery(partition: Partition, after: string, limit: number): string {
  const bounds = [
    partition.from === null ? null : `?date0 >= ${literal(partition.from)}^^xsd:date`,
    partition.to === null ? null : `?date0 < ${literal(partition.to)}^^xsd:date`,
  ].filter((bound) => bound !== null);
  return `PREFIX cdm: <http://publications.europa.eu/ontology/cdm#>
PREFIX cmr: <http://publications.europa.eu/ontology/cdm/cmr#>
PREFIX tdm: <http://publications.europa.eu/ontology/tdm#>
PREFIX xsd: <http://www.w3.org/2001/XMLSchema#>
SELECT ?item (SAMPLE(?work0) AS ?work) (SAMPLE(?lang0) AS ?lang) (SAMPLE(?date0) AS ?date)
       (SAMPLE(?celex0) AS ?celex)
       (GROUP_CONCAT(DISTINCT STRAFTER(STR(?rt), "resource-type/"); separator=" ") AS ?rtypes)
       (GROUP_CONCAT(DISTINCT STRAFTER(STR(?ag), "corporate-body/"); separator=" ") AS ?agents)
       (SAMPLE(?size0) AS ?size) (SAMPLE(?sha10) AS ?sha1) (SAMPLE(?name0) AS ?name)
       (MAX(?modified0) AS ?modified)
WHERE {
  ?work0 cdm:work_date_document ?date0 .
${bounds.length === 0 ? "" : `  FILTER(${bounds.join(" && ")})\n`}  ?expr0 cdm:expression_belongs_to_work ?work0 ; cdm:expression_uses_language ?lang0 .
  ?manif0 cdm:manifestation_manifests_expression ?expr0 ; cdm:manifestation_type ?t .
  FILTER(STR(?t) = "docx")
  ?item cdm:item_belongs_to_manifestation ?manif0 ; cmr:manifestationMimeType ?mime .
  FILTER(STR(?mime) = ${literal(DOCX_MIME)})
  FILTER(STRSTARTS(STR(?item), ${literal(CELLAR_RESOURCE)}) && STR(?item) > ${literal(after)})
  OPTIONAL { ?item tdm:stream_size ?size0 }
  OPTIONAL { ?item tdm:stream_name ?name0 }
  OPTIONAL { ?item tdm:stream_fixity/tdm:fixity_message_digest ?sha10 }
  OPTIONAL { ?manif0 cmr:lastModificationDate ?modified0 }
  OPTIONAL { ?work0 cdm:resource_legal_id_celex ?celex0 }
  OPTIONAL { ?work0 cdm:work_has_resource-type ?rt }
  OPTIONAL {
    ?work0 cdm:work_created_by_agent ?ag .
    FILTER(STRSTARTS(STR(?ag), "http://publications.europa.eu/resource/authority/corporate-body/"))
  }
}
GROUP BY ?item
ORDER BY STR(?item)
LIMIT ${limit}
`;
}

export function rowsOf(results: unknown): Row[] | null {
  if (!isRecord(results) || !isRecord(results["results"])) return null;
  const bindings = results["results"]["bindings"];
  if (!Array.isArray(bindings)) return null;
  const rows: Row[] = [];
  for (const binding of bindings) {
    if (!isRecord(binding)) return null;
    const row: Record<string, string> = {};
    for (const [name, term] of Object.entries(binding)) {
      if (!isRecord(term) || typeof term["value"] !== "string") return null;
      row[name] = term["value"];
    }
    rows.push(row);
  }
  return rows;
}

type Reply =
  | { kind: "rows"; rows: Row[] }
  | { kind: "slow"; detail: string }
  | { kind: "retry"; detail: string };

async function ask(query: string, ctx: SourceContext, timeoutMs: number): Promise<Reply> {
  const limiter = ctx.pacer.limiter(SPARQL_ENDPOINT);
  await limiter.acquire();
  ctx.signal.throwIfAborted();
  let response: Response;
  try {
    response = await ctx.http(SPARQL_ENDPOINT, {
      method: "POST",
      headers: {
        Accept: "application/sparql-results+json",
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": ctx.userAgent,
      },
      body: new URLSearchParams({ query }).toString(),
      signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(timeoutMs)]),
    });
  } catch (err) {
    if (ctx.signal.aborted) throw err;
    if (err instanceof Error && err.name === "TimeoutError") {
      return { kind: "retry", detail: `the query took over ${timeoutMs} ms` };
    }
    return { kind: "retry", detail: err instanceof Error ? err.message : String(err) };
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    const status = response.status;
    const wait = parseRetryAfter(response.headers.get("retry-after"));
    if (wait !== undefined && (status === 429 || status === 503)) limiter.retryAfter(wait);
    limiter.reportError(status);
    if (status === 429 || status === 503) return { kind: "retry", detail: `HTTP ${status}` };
    if (status === 500 || status === 502 || status === 504) {
      return { kind: "slow", detail: `HTTP ${status}` };
    }
    throw new Error(`the Cellar SPARQL endpoint answered HTTP ${status}`);
  }
  limiter.reportSuccess();
  const partial = response.headers.get("x-sql-state");
  if (partial !== null) {
    await response.body?.cancel().catch(() => {});
    return { kind: "slow", detail: `partial results (X-SQL-State ${partial})` };
  }
  try {
    const read = await readResponseCapped(response, MAX_RESULT_BYTES);
    if ("tooLarge" in read) return { kind: "slow", detail: `over ${MAX_RESULT_BYTES} bytes` };
    const parsed: unknown = JSON.parse(new TextDecoder().decode(read.bytes));
    const rows = rowsOf(parsed);
    if (rows === null) return { kind: "retry", detail: "the reply is not SPARQL JSON results" };
    return rows.every((row) => row["item"] !== undefined)
      ? { kind: "rows", rows }
      : { kind: "retry", detail: "a row in the reply has no item" };
  } catch (err) {
    if (ctx.signal.aborted) throw err;
    if (err instanceof Error && err.name === "TimeoutError") {
      return { kind: "retry", detail: `the query took over ${timeoutMs} ms` };
    }
    return { kind: "retry", detail: err instanceof Error ? err.message : String(err) };
  }
}

export async function selectPage(
  partition: Partition,
  after: string,
  limit: number,
  ctx: SourceContext,
  { timeoutMs, attempts, minLimit, sleep }: SparqlOptions,
): Promise<{ rows: Row[]; limit: number }> {
  let size = limit;
  let failures = 0;
  for (;;) {
    const reply = await ask(enumerationQuery(partition, after, size), ctx, timeoutMs);
    if (reply.kind === "rows") return { rows: reply.rows, limit: size };
    if (reply.kind === "slow" && size > minLimit) {
      size = Math.max(minLimit, Math.floor(size / 2));
      continue;
    }
    failures++;
    if (failures >= attempts) {
      throw new Error(
        `Cellar SPARQL failed ${attempts} times for ${partition.name} after "${after}" (${reply.detail})`,
      );
    }
    await sleep(jitteredBackoff(failures - 1, BACKOFF));
  }
}

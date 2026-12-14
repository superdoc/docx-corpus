import { isRecord } from "@docx-corpus/shared/is-record";
import { parseRetryAfter } from "../../pacing";
import { readResponseCapped } from "../../read-capped";
import { jitteredBackoff } from "../../retry";
import type { SourceContext } from "../types";
import { DOCX_MIME, phrase } from "./catalog";

const MAX_RESULT_BYTES = 64 * 1024 * 1024;
const BACKOFF = { baseMs: 2000, maxMs: 60_000 };
const RETRIED = new Set([429, 500, 502, 503, 504]);

export interface SearchQuery {
  host: string;
  metadataSource: string;
  filter: string;
  start: number;
  perPage: number;
}

export interface SearchOptions {
  timeoutMs: number;
  attempts: number;
  sleep: (ms: number) => Promise<void>;
}

export interface SearchPage {
  total: number;
  items: readonly unknown[];
}

export function searchUrl({ host, metadataSource, filter, start, perPage }: SearchQuery): string {
  const params = new URLSearchParams([
    ["q", "*"],
    ["type", "file"],
    ["fq", `fileContentType:${phrase(DOCX_MIME)}`],
    ["fq", `metadataSource:${phrase(metadataSource)}`],
    ["fq", 'fileAccess:"Public"'],
    ["fq", filter],
    ["sort", "date"],
    ["order", "asc"],
    ["per_page", String(perPage)],
    ["start", String(start)],
  ]);
  return `https://${host}/api/search?${params.toString()}`;
}

export function pageOf(body: unknown): SearchPage | null {
  if (!isRecord(body) || body["status"] !== "OK" || !isRecord(body["data"])) return null;
  const { total_count: total, items } = body["data"];
  if (typeof total !== "number" || !Number.isSafeInteger(total) || total < 0) return null;
  return Array.isArray(items) ? { total, items } : null;
}

type Reply = { kind: "page"; page: SearchPage } | { kind: "retry"; detail: string };

function failure(err: unknown, ctx: SourceContext, timeoutMs: number): Reply {
  if (ctx.signal.aborted) throw err;
  if (err instanceof Error && err.name === "TimeoutError") {
    return { kind: "retry", detail: `the search took over ${timeoutMs} ms` };
  }
  return { kind: "retry", detail: err instanceof Error ? err.message : String(err) };
}

async function ask(url: string, ctx: SourceContext, timeoutMs: number): Promise<Reply> {
  const limiter = ctx.pacer.limiter(url);
  await limiter.acquire();
  ctx.signal.throwIfAborted();
  let response: Response;
  try {
    response = await ctx.http(url, {
      headers: { Accept: "application/json", "User-Agent": ctx.userAgent },
      signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(timeoutMs)]),
    });
  } catch (err) {
    return failure(err, ctx, timeoutMs);
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    const status = response.status;
    const wait = parseRetryAfter(response.headers.get("retry-after"));
    if (wait !== undefined && (status === 429 || status === 503)) limiter.retryAfter(wait);
    limiter.reportError(status);
    if (RETRIED.has(status)) return { kind: "retry", detail: `HTTP ${status}` };
    throw new Error(`the Dataverse search API answered HTTP ${status} for ${url}`);
  }
  limiter.reportSuccess();
  try {
    const read = await readResponseCapped(response, MAX_RESULT_BYTES);
    if ("tooLarge" in read) return { kind: "retry", detail: `over ${MAX_RESULT_BYTES} bytes` };
    const page = pageOf(JSON.parse(new TextDecoder().decode(read.bytes)));
    return page === null
      ? { kind: "retry", detail: "the reply is not a Dataverse search result" }
      : { kind: "page", page };
  } catch (err) {
    return failure(err, ctx, timeoutMs);
  }
}

export async function searchPage(
  query: SearchQuery,
  ctx: SourceContext,
  { timeoutMs, attempts, sleep }: SearchOptions,
): Promise<SearchPage> {
  const url = searchUrl(query);
  for (let failures = 1; ; failures++) {
    const asked = await ask(url, ctx, timeoutMs);
    const reply: Reply =
      asked.kind === "page" && asked.page.items.length === 0 && query.start < asked.page.total
        ? {
            kind: "retry",
            detail: `an empty page at ${query.start} of ${asked.page.total} results`,
          }
        : asked;
    if (reply.kind === "page") return reply.page;
    if (failures >= attempts) {
      throw new Error(`Dataverse search failed ${attempts} times for ${url} (${reply.detail})`);
    }
    await sleep(jitteredBackoff(failures - 1, BACKOFF));
  }
}

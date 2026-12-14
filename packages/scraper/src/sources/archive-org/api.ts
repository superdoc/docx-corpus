import { isRecord } from "@docx-corpus/shared/is-record";
import { type HostPacer, parseRetryAfter } from "../../pacing";
import { readResponseCapped } from "../../read-capped";
import { jitteredBackoff } from "../../retry";
import type { Http, SourceContext } from "../types";
import { HOST, metadataUrl, ORIGIN, type ScrapeItem, scrapeItemOf } from "./catalog";

const MAX_REPLY_BYTES = 64 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const BACKOFF = { baseMs: 2000, maxMs: 60_000 };
const RETRIED = new Set([429, 500, 502, 503, 504]);
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const SCRAPE_FIELDS = "identifier,licenseurl,publicdate";

export interface ApiOptions {
  timeoutMs: number;
  attempts: number;
  sleep: (ms: number) => Promise<void>;
}

export interface ScrapeQuery {
  query: string;
  count: number;
  cursor: string | null;
}

export interface ScrapePage {
  items: ScrapeItem[];
  cursor: string | null;
}

export const isArchiveHost = (host: string): boolean => {
  const name = host.toLowerCase();
  return name === HOST || name.endsWith(`.${HOST}`);
};

function sharedPacer(pacer: HostPacer): HostPacer {
  const bucket = `${ORIGIN}/`;
  return {
    limiter(url) {
      const host = URL.parse(url)?.hostname ?? "";
      return pacer.limiter(isArchiveHost(host) ? bucket : url);
    },
    hosts: () => pacer.hosts(),
  };
}

export function archiveContext(ctx: SourceContext): SourceContext {
  const pacer = sharedPacer(ctx.pacer);
  const follow = async (url: string, init: RequestInit, hops: number): Promise<Response> => {
    const response = await ctx.http(url, { ...init, redirect: "manual" });
    const location = response.headers.get("location");
    if (!REDIRECTS.has(response.status) || location === null || hops >= MAX_REDIRECTS) {
      return response;
    }
    const next = URL.parse(location, url);
    if (next === null || next.protocol !== "https:" || !isArchiveHost(next.hostname)) {
      return response;
    }
    await response.body?.cancel().catch(() => {});
    await pacer.limiter(next.href).acquire();
    ctx.signal.throwIfAborted();
    return follow(next.href, init, hops + 1);
  };
  const http: Http = (url, init) => follow(url, init, 0);
  return { ...ctx, pacer, http };
}

export function scrapeUrl({ query, count, cursor }: ScrapeQuery): string {
  const params = new URLSearchParams([
    ["q", query],
    ["fields", SCRAPE_FIELDS],
    ["count", String(count)],
  ]);
  if (cursor !== null) params.set("cursor", cursor);
  return `${ORIGIN}/services/search/v1/scrape?${params.toString()}`;
}

export function scrapePageOf(body: unknown): ScrapePage | null {
  if (!isRecord(body) || !Array.isArray(body["items"])) return null;
  const { cursor = null } = body;
  if (cursor !== null && typeof cursor !== "string") return null;
  return {
    items: body["items"].flatMap((item) => scrapeItemOf(item) ?? []),
    cursor: cursor === "" ? null : cursor,
  };
}

type Reply =
  | { kind: "json"; body: unknown }
  | { kind: "too_large" }
  | { kind: "retry"; detail: string };

function failure(err: unknown, ctx: SourceContext, timeoutMs: number): Reply {
  if (ctx.signal.aborted) throw err;
  if (err instanceof Error && err.name === "TimeoutError") {
    return { kind: "retry", detail: `the request took over ${timeoutMs} ms` };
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
    throw new Error(`archive.org answered HTTP ${status} for ${url}`);
  }
  limiter.reportSuccess();
  try {
    const read = await readResponseCapped(response, MAX_REPLY_BYTES);
    if ("tooLarge" in read) return { kind: "too_large" };
    const body: unknown = JSON.parse(new TextDecoder().decode(read.bytes));
    return { kind: "json", body };
  } catch (err) {
    return failure(err, ctx, timeoutMs);
  }
}

async function askUntil<T>(
  url: string,
  ctx: SourceContext,
  { timeoutMs, attempts, sleep }: ApiOptions,
  accept: (reply: Reply) => { value: T } | { retry: string },
): Promise<T> {
  for (let failures = 1; ; failures++) {
    const verdict = accept(await ask(url, ctx, timeoutMs));
    if ("value" in verdict) return verdict.value;
    if (failures >= attempts) {
      throw new Error(`archive.org failed ${attempts} times for ${url} (${verdict.retry})`);
    }
    await sleep(jitteredBackoff(failures - 1, BACKOFF));
  }
}

export function scrapePage(
  query: ScrapeQuery,
  ctx: SourceContext,
  options: ApiOptions,
): Promise<ScrapePage> {
  return askUntil<ScrapePage>(scrapeUrl(query), ctx, options, (reply) => {
    if (reply.kind === "retry") return { retry: reply.detail };
    if (reply.kind === "too_large") return { retry: `a reply over ${MAX_REPLY_BYTES} bytes` };
    const page = scrapePageOf(reply.body);
    return page === null ? { retry: "the reply is not a scrape result" } : { value: page };
  });
}

export function itemMetadata(
  identifier: string,
  ctx: SourceContext,
  options: ApiOptions,
): Promise<unknown> {
  return askUntil<unknown>(metadataUrl(identifier), ctx, options, (reply) => {
    if (reply.kind === "retry") return { retry: reply.detail };
    if (reply.kind === "too_large") return { value: null };
    if (!isRecord(reply.body)) return { retry: "the reply is not an item's metadata" };
    const { error } = reply.body;
    return error === undefined
      ? { value: reply.body }
      : { retry: `archive.org reported an error: ${JSON.stringify(error).slice(0, 200)}` };
  });
}

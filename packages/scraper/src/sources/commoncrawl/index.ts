import { GetObjectCommand } from "@aws-sdk/client-s3";
import { ConfigError, createR2Client, type R2Config } from "@docx-corpus/shared";
import { failureReasonOf, reasonForHttpStatus } from "@docx-corpus/shared/failure-reasons";
import { documentKey } from "@docx-corpus/shared/storage/keys";
import {
  CDX_FILTERED_PREFIX,
  type CdxRecord,
  parseCdxLine,
} from "../../commoncrawl/cdx-filter-protocol";
import {
  type CrawlCompleteness,
  getCrawlCompleteness,
  r2CrawlDeps,
} from "../../commoncrawl/crawls";
import { getAllCrawlIds } from "../../commoncrawl/index";
import { type FetchOptions, fetchWarcRecord, HttpError } from "../../commoncrawl/warc";
import { createRateLimiter } from "../../rate-limiter";
import { type FetchedRecord, httpsSource, SourceError } from "../../source";
import { WarcTooLarge } from "../../warc/range";
import {
  type Candidate,
  defineSource,
  type FetchOutcome,
  type Json,
  type SourceAdapter,
  type SourceContext,
  SourceHalt,
} from "../types";

export interface CcCapture {
  readonly filename: string;
  readonly offset: number;
  readonly length: number;
  readonly digest: string;
  readonly mime: string;
  readonly status: string;
  readonly [field: string]: Json;
}

export interface CcLocator extends CcCapture {
  readonly v: 1;
}

export interface CommonCrawlDeps {
  crawlIds(): Promise<string[]>;
  completeness(r2: R2Config, crawlId: string): Promise<CrawlCompleteness>;
  listShards(r2: R2Config, crawlId: string): Promise<string[]>;
  readShard(r2: R2Config, key: string): Promise<string>;
}

export const COMMON_CRAWL_DEPS: CommonCrawlDeps = {
  crawlIds: getAllCrawlIds,
  completeness: (r2, crawlId) => getCrawlCompleteness(crawlId, r2CrawlDeps(r2)),
  async listShards(r2, crawlId) {
    const objects = await r2CrawlDeps(r2).listObjects(`${CDX_FILTERED_PREFIX}${crawlId}/`);
    return objects.map((o) => o.key).filter((key) => key.endsWith(".jsonl"));
  },
  async readShard(r2, key) {
    const response = await createR2Client(r2).send(
      new GetObjectCommand({ Bucket: r2.bucket, Key: key }),
    );
    return (await response.Body?.transformToString()) ?? "";
  },
};

const md5 = (value: string) => new Bun.CryptoHasher("md5").update(value).digest("hex");

function requireR2(ctx: SourceContext): R2Config {
  if (ctx.r2) return ctx.r2;
  throw new ConfigError(
    "Common Crawl's filtered CDX shards are in R2, so this needs R2 credentials.",
  );
}

function isCapture(value: unknown): value is CcCapture {
  if (typeof value !== "object" || value === null) return false;
  const field = (name: string): unknown => Reflect.get(value, name);
  const text = (name: string) => typeof field(name) === "string";
  const count = (name: string) => {
    const n = field(name);
    return typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
  };
  return (
    text("filename") &&
    count("offset") &&
    count("length") &&
    text("digest") &&
    text("mime") &&
    text("status")
  );
}

const listOf = (value: unknown): unknown[] => (Array.isArray(value) ? Array.from(value) : []);

function isCcLocator(value: unknown): value is CcLocator {
  if (!isCapture(value) || value["v"] !== 1) return false;
  const others = value["alternates"];
  return others === undefined || (Array.isArray(others) && listOf(others).every(isCapture));
}

function captureOf(record: CdxRecord): CcCapture {
  return {
    filename: record.filename,
    offset: record.offset,
    length: record.length,
    digest: record.digest,
    mime: record.mime,
    status: record.status,
    ...(record.timestamp === undefined ? {} : { timestamp: record.timestamp }),
    ...(record["mime-detected"] === undefined ? {} : { mimeDetected: record["mime-detected"] }),
    ...(record.truncated === undefined ? {} : { truncated: record.truncated }),
  };
}

export function candidateOf(
  crawlId: string,
  record: CdxRecord,
  others: readonly CdxRecord[] = [],
): Candidate<CcLocator> {
  return {
    collection: crawlId,
    itemKey: md5(record.url),
    sourceUrl: record.url,
    locator: {
      v: 1,
      ...captureOf(record),
      ...(others.length === 0 ? {} : { alternates: others.map(captureOf) }),
    },
  };
}

function recordOf(url: string, capture: CcCapture): CdxRecord {
  const optional = (name: string) => {
    const value = capture[name];
    return typeof value === "string" ? value : undefined;
  };
  const timestamp = optional("timestamp");
  const mimeDetected = optional("mimeDetected");
  const truncated = optional("truncated");
  return {
    url,
    mime: capture.mime,
    status: capture.status,
    digest: capture.digest,
    offset: capture.offset,
    length: capture.length,
    filename: capture.filename,
    ...(timestamp === undefined ? {} : { timestamp }),
    ...(mimeDetected === undefined ? {} : { "mime-detected": mimeDetected }),
    ...(truncated === undefined ? {} : { truncated }),
  };
}

const sameLocation = (a: CdxRecord, b: CdxRecord) =>
  a.filename === b.filename && a.offset === b.offset;

function capturesOf({ sourceUrl = "", locator }: Candidate<CcLocator>): {
  first: CdxRecord;
  others: CdxRecord[];
} {
  return {
    first: recordOf(sourceUrl, locator),
    others: listOf(locator["alternates"])
      .filter(isCapture)
      .map((capture) => recordOf(sourceUrl, capture)),
  };
}

function failureOf(err: unknown, signal: AbortSignal): FetchOutcome {
  const detail = err instanceof Error ? err.message : String(err);
  if (err instanceof SourceError) throw new SourceHalt(detail, { cause: err });
  if (signal.aborted && err === signal.reason) {
    return { kind: "interrupted", reason: "source_unavailable", detail };
  }
  if (err instanceof WarcTooLarge) {
    return { kind: "invalid", reason: "invalid_too_large", detail, sizeBytes: err.sizeBytes };
  }
  if (err instanceof HttpError) {
    return { kind: "failed", reason: reasonForHttpStatus(err.status), detail };
  }
  const reason = failureReasonOf(detail, null);
  return {
    kind: "failed",
    reason: reason === "legacy_unclassified_valid" ? "warc_network" : reason,
    detail,
  };
}

function outcomeOf(fetched: FetchedRecord): FetchOutcome {
  const disposition =
    fetched.contentDisposition === undefined
      ? {}
      : { contentDisposition: fetched.contentDisposition };
  if (fetched.kind === "docx") {
    return {
      kind: "docx",
      sha256: fetched.sha256,
      sizeBytes: fetched.sizeBytes,
      ...disposition,
      save: async (key) => {
        if (key !== documentKey(fetched.sha256)) {
          throw new Error(
            `Common Crawl stores ${fetched.sha256} only at its public key, not ${key}`,
          );
        }
        return fetched.save();
      },
      discard: () => fetched.discard(),
    };
  }
  return {
    kind: "invalid",
    reason: failureReasonOf(fetched.error, false),
    detail: fetched.error,
    sizeBytes: fetched.sizeBytes,
    ...disposition,
  };
}

export interface CommonCrawlOptions {
  deps?: CommonCrawlDeps;
  concurrency?: number;
  rps?: { initial: number; min: number; max: number };
  warc?: Pick<FetchOptions, "maxRetries" | "slowDownBudgetMs" | "sleep">;
}

export function commonCrawlAdapter({
  deps = COMMON_CRAWL_DEPS,
  concurrency = 1,
  rps = { initial: 2, min: 1, max: 5 },
  warc = {},
}: CommonCrawlOptions = {}): SourceAdapter<CcLocator> {
  return {
    id: "commoncrawl",
    name: "Common Crawl",
    enumeratorVersion: 1,
    urlSkip: "source",
    limits: { timeoutMs: 45_000 },
    publishable: () => true,
    parseLocator: (value) => (isCcLocator(value) ? value : null),
    collections: () => deps.crawlIds(),
    async prepare(crawlId, ctx) {
      const { status, expected, missing } = await deps.completeness(requireR2(ctx), crawlId);
      if (status === "complete") return { ready: true };
      return {
        ready: false,
        reason:
          status === "unfiltered"
            ? `${crawlId} has not been filtered. Run \`corpus cdx-filter --crawl ${crawlId}\` first.`
            : `${crawlId} is missing ${missing.length} of ${expected.length} filtered CDX shards.`,
      };
    },
    async *enumerate(crawlId, cursor, ctx) {
      const r2 = requireR2(ctx);
      const shards = (await deps.listShards(r2, crawlId)).sort();
      const start = cursor === null ? 0 : shards.findIndex((key) => key >= cursor);
      for (let at = start === -1 ? shards.length : start; at < shards.length; at++) {
        const key = shards[at];
        if (key === undefined) break;
        const byUrl = new Map<string, { first: CdxRecord; others: CdxRecord[] }>();
        for (const line of (await deps.readShard(r2, key)).split("\n")) {
          const record = line.trim() === "" ? null : parseCdxLine(line);
          if (record === null) continue;
          const group = byUrl.get(record.url);
          if (group === undefined) byUrl.set(record.url, { first: record, others: [] });
          else if (![group.first, ...group.others].some((r) => sameLocation(r, record))) {
            group.others.push(record);
          }
        }
        const candidates = [...byUrl.values()].map(({ first, others }) =>
          candidateOf(crawlId, first, others),
        );
        yield { candidates, cursor: shards[at + 1] ?? null };
      }
    },
    open(ctx) {
      const rateLimiter = createRateLimiter({
        initialRps: rps.initial,
        minRps: rps.min,
        maxRps: rps.max,
      });
      const { maxDownloadBytes, maxInflatedBytes, timeoutMs } = ctx.limits;
      const sourceFor = (signal: AbortSignal) =>
        httpsSource(ctx.storage, concurrency, (record, options) =>
          fetchWarcRecord(record, {
            ...warc,
            ...options,
            fetch: ctx.http,
            userAgent: ctx.userAgent,
            signal,
            maxBytes: maxDownloadBytes,
            maxInflatedBytes,
          }),
        );
      return {
        concurrency,
        async fetch(candidate, signal) {
          const source = sourceFor(signal);
          const attempt = async (record: CdxRecord): Promise<FetchOutcome> => {
            try {
              return outcomeOf(
                await source.fetch(record, {
                  crawlId: candidate.collection,
                  timeoutMs,
                  rateLimiter,
                }),
              );
            } catch (err) {
              return failureOf(err, signal);
            }
          };
          const final = (outcome: FetchOutcome) =>
            outcome.kind === "docx" || outcome.kind === "interrupted";
          const { first, others } = capturesOf(candidate);
          let kept = await attempt(first);
          if (final(kept)) return kept;
          const invalidDigests = new Set(kept.kind === "invalid" ? [first.digest] : []);
          for (const record of others) {
            if (invalidDigests.has(record.digest)) continue;
            const next = await attempt(record);
            if (final(next)) return next;
            if (next.kind === "invalid") invalidDigests.add(record.digest);
            if (kept.kind === "invalid" && next.kind === "failed") kept = next;
          }
          return kept;
        },
      };
    },
  };
}

export const commonCrawl = defineSource(commonCrawlAdapter());

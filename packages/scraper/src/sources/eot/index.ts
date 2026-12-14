import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { GetObjectCommand, ListObjectsV2Command, NoSuchKey } from "@aws-sdk/client-s3";
import { ConfigError, createR2Client, type R2Config } from "@docx-corpus/shared";
import { isRecord } from "@docx-corpus/shared/is-record";
import { type CdxRecord, cdxCandidate, parseCdxLine } from "../../commoncrawl/cdx-filter-protocol";
import { fetchDocxFromWarc, type WarcDocxOptions } from "../../fetchers/warc";
import type { ArchiveProfile } from "../../validation";
import {
  type Candidate,
  defineSource,
  type FetchOutcome,
  type Json,
  type SourceAdapter,
  type SourceContext,
  SourceHalt,
} from "../types";
import { isFederalWork, licenseFor, US_GOV_PUBLIC_DOMAIN } from "./license";

export const EOT_BUCKET = "eotarchive";
export const EOT_HOST = `${EOT_BUCKET}.s3.amazonaws.com`;
export const EOT_COLLECTIONS = ["EOT-2012", "EOT-2016", "EOT-2020", "EOT-2024"] as const;
export const INDEX_PREFIX = "eot-index/v1/";
export const SHARD_FORMAT = 1;
export const MANIFEST = "manifest.json";
export const PREPARE_SCRIPT = "packages/scraper/src/sources/eot/prepare.py";
export const MAX_ALTERNATES = 3;
export const END_OF_TERM: ArchiveProfile = { name: "the End of Term archive" };

export interface EotCapture {
  readonly key: string;
  readonly offset: number;
  readonly length: number;
  readonly url: string;
  readonly timestamp: string | null;
  readonly [field: string]: Json;
}

export interface EotLocator extends EotCapture {
  readonly v: 1;
  readonly bucket: string;
  readonly format: "warc";
  readonly digest: string;
  readonly mime: string;
  readonly mime_detected: string | null;
}

export type Chunks = AsyncIterable<Uint8Array> | Iterable<Uint8Array>;

export interface EotIndex {
  list(crawl: string): Promise<string[]>;
  read(crawl: string, name: string): Promise<string | null>;
  chunks(crawl: string, name: string): Promise<Chunks | null>;
}

export interface Manifest {
  crawl: string;
  preparedAt: string;
  shards: string[];
}

export function r2Index(r2: R2Config): EotIndex {
  const client = createR2Client(r2);
  const get = async (crawl: string, name: string) => {
    try {
      const response = await client.send(
        new GetObjectCommand({ Bucket: r2.bucket, Key: `${INDEX_PREFIX}${crawl}/${name}` }),
      );
      return response.Body;
    } catch (err) {
      if (err instanceof NoSuchKey) return null;
      throw err;
    }
  };
  return {
    async list(crawl) {
      const prefix = `${INDEX_PREFIX}${crawl}/`;
      const names: string[] = [];
      let token: string | undefined;
      do {
        const page = await client.send(
          new ListObjectsV2Command({ Bucket: r2.bucket, Prefix: prefix, ContinuationToken: token }),
        );
        for (const { Key } of page.Contents ?? []) {
          if (Key?.startsWith(prefix)) names.push(Key.slice(prefix.length));
        }
        token = page.NextContinuationToken;
      } while (token);
      return names;
    },
    async read(crawl, name) {
      const body = await get(crawl, name);
      return body === null ? null : ((await body?.transformToString()) ?? "");
    },
    async chunks(crawl, name) {
      const body = await get(crawl, name);
      return body === null ? null : (body?.transformToWebStream() ?? []);
    },
  };
}

export function localIndex(root: string): EotIndex {
  const dirOf = (crawl: string) => join(root, crawl, "shards");
  return {
    list: (crawl) => readdir(dirOf(crawl)).catch(() => []),
    async read(crawl, name) {
      const file = Bun.file(join(dirOf(crawl), name));
      return (await file.exists()) ? file.text() : null;
    },
    async chunks(crawl, name) {
      const file = Bun.file(join(dirOf(crawl), name));
      return (await file.exists()) ? file.stream() : null;
    },
  };
}

export function defaultIndex(ctx: SourceContext): EotIndex {
  const dir = ctx.env["EOT_INDEX_DIR"];
  if (dir !== undefined && dir !== "") return localIndex(dir);
  if (ctx.r2) return r2Index(ctx.r2);
  throw new ConfigError(
    "End of Term's index shards are in R2, so this needs R2 credentials, " +
      "or EOT_INDEX_DIR set to the directory the prepare script wrote.",
  );
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const SHARD = /^shard-\d{5}\.jsonl$/;

export function parseManifest(text: string, crawl: string): Manifest | string {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return "its manifest is not JSON";
  }
  if (!isRecord(value)) return "its manifest is not a JSON object";
  const { crawl: named, format, prepared_at: preparedAt, complete, shards } = value;
  if (named !== crawl) return `its manifest is for ${String(named)}`;
  if (format !== SHARD_FORMAT) {
    return `its manifest has format ${String(format)}, not ${SHARD_FORMAT}`;
  }
  if (complete !== true) {
    return `its shards cover part of the index. Run \`uv run --script ${PREPARE_SCRIPT} ${crawl}\` without --files or --row-groups`;
  }
  if (typeof preparedAt !== "string" || !DATE.test(preparedAt)) {
    return "its manifest has no prepared_at date";
  }
  if (!Array.isArray(shards)) return "its manifest lists no shards";
  const names = listOf(shards).filter(
    (name): name is string => typeof name === "string" && SHARD.test(name),
  );
  if (names.length !== shards.length) return "its manifest lists a shard with a bad name";
  return { crawl, preparedAt, shards: names.sort() };
}

const PMC_HOSTS = new Set([
  "pmc.ncbi.nlm.nih.gov",
  "pubmedcentral.nih.gov",
  "www.pubmedcentral.nih.gov",
]);
const NCBI_HOSTS = new Set(["www.ncbi.nlm.nih.gov", "ncbi.nlm.nih.gov"]);

export function isExcluded(url: string): boolean {
  const parsed = URL.parse(url);
  if (parsed === null) return false;
  const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
  if (PMC_HOSTS.has(host)) return true;
  if (host === "ftp.ncbi.nlm.nih.gov") return /^\/pub\/pmc(?:\/|$)/i.test(parsed.pathname);
  return NCBI_HOSTS.has(host) && /^\/pmc(?:\/|$)/i.test(parsed.pathname);
}

export function digestKey(digest: string): string {
  const value = digest.trim().replace(/^sha1:/i, "");
  return value.includes(":") ? value : value.toUpperCase();
}

const count = (value: unknown, min: number): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= min;

const textOrNull = (value: unknown): value is string | null =>
  value === null || typeof value === "string";

function listOf(value: unknown): unknown[] {
  return Array.isArray(value) ? Array.from(value) : [];
}

function isCapture(value: unknown): value is EotCapture {
  if (!isRecord(value)) return false;
  return (
    typeof value["key"] === "string" &&
    value["key"] !== "" &&
    count(value["offset"], 0) &&
    count(value["length"], 1) &&
    typeof value["url"] === "string" &&
    textOrNull(value["timestamp"])
  );
}

export function isEotLocator(value: unknown): value is EotLocator {
  if (!isCapture(value)) return false;
  const alternates = value["alternates"];
  return (
    value["v"] === 1 &&
    value["bucket"] === EOT_BUCKET &&
    value["format"] === "warc" &&
    typeof value["digest"] === "string" &&
    typeof value["mime"] === "string" &&
    textOrNull(value["mime_detected"]) &&
    (alternates === undefined || (Array.isArray(alternates) && listOf(alternates).every(isCapture)))
  );
}

const captureOf = (record: CdxRecord): EotCapture => ({
  key: record.filename,
  offset: record.offset,
  length: record.length,
  url: record.url,
  timestamp: record.timestamp ?? null,
});

function capturedAt(timestamp: string | undefined): string | undefined {
  const parts = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(timestamp ?? "");
  if (parts === null) return undefined;
  const [, year, month, day, hour, minute, second] = parts;
  return `${year}-${month}-${day}T${hour}:${minute}:${second}Z`;
}

export function candidateOf(
  crawl: string,
  preparedAt: string,
  record: CdxRecord,
  others: readonly CdxRecord[] = [],
  copies: readonly string[] = [],
): Candidate<EotLocator> {
  const at = capturedAt(record.timestamp);
  return {
    collection: crawl,
    itemKey: `${record.filename}:${record.offset}`,
    sourceUrl: record.url,
    provenanceUrl: record.url,
    license: licenseFor(record.url, preparedAt, copies),
    ...(at === undefined ? {} : { capturedAt: at }),
    locator: {
      v: 1,
      bucket: EOT_BUCKET,
      format: "warc",
      ...captureOf(record),
      digest: record.digest,
      mime: record.mime,
      mime_detected: record["mime-detected"] ?? null,
      ...(others.length === 0 ? {} : { alternates: others.map(captureOf) }),
    },
  };
}

export async function* linesOf(chunks: Chunks): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let rest: string[] = [];
  for await (const chunk of chunks) {
    const text = decoder.decode(chunk, { stream: true });
    if (!text.includes("\n")) {
      rest.push(text);
      continue;
    }
    const lines = (rest.join("") + text).split("\n");
    rest = [lines.pop() ?? ""];
    yield* lines;
  }
  yield rest.join("") + decoder.decode();
}

class Groups {
  private readonly groups = new Map<string, CdxRecord[]>();

  add(line: string): void {
    const record = line.trim() === "" ? null : parseCdxLine(line);
    if (record === null || cdxCandidate(record) === null || isExcluded(record.url)) return;
    const key = digestKey(record.digest);
    const group = this.groups.get(key);
    if (group === undefined) this.groups.set(key, [record]);
    else group.push(record);
  }

  candidates(crawl: string, preparedAt: string): Candidate<EotLocator>[] {
    const federal = (record: CdxRecord) => (isFederalWork(record.url) ? 0 : 1);
    return [...this.groups.values()].flatMap((records) => {
      const [first, ...others] = [...records].sort((a, b) => federal(a) - federal(b));
      return first === undefined
        ? []
        : [
            candidateOf(
              crawl,
              preparedAt,
              first,
              others.slice(0, MAX_ALTERNATES),
              others.map((record) => record.url),
            ),
          ];
    });
  }
}

export function candidatesOf(
  crawl: string,
  preparedAt: string,
  shard: string,
): Candidate<EotLocator>[] {
  const groups = new Groups();
  for (const line of shard.split("\n")) groups.add(line);
  return groups.candidates(crawl, preparedAt);
}

export async function candidatesIn(
  crawl: string,
  preparedAt: string,
  shard: Chunks,
): Promise<Candidate<EotLocator>[]> {
  const groups = new Groups();
  for await (const line of linesOf(shard)) groups.add(line);
  return groups.candidates(crawl, preparedAt);
}

const isCollection = (name: string) => EOT_COLLECTIONS.some((c) => c === name);

async function manifestOf(index: EotIndex, crawl: string): Promise<Manifest | string> {
  const text = await index.read(crawl, MANIFEST);
  if (text === null) {
    return `it has no index shards yet. Run \`uv run --script ${PREPARE_SCRIPT} ${crawl} --upload\` first`;
  }
  return parseManifest(text, crawl);
}

export const objectUrl = (key: string): string =>
  `https://${EOT_HOST}/${key.split("/").map(encodeURIComponent).join("/")}`;

export type EotWarcOptions = Pick<
  WarcDocxOptions,
  | "maxRetries"
  | "maxSlowDownRetries"
  | "slowDownBudgetMs"
  | "maxBackoffMs"
  | "sleep"
  | "rateLimiter"
>;

async function fetchCapture(
  capture: EotCapture,
  candidate: Candidate<EotLocator>,
  ctx: SourceContext,
  warc: EotWarcOptions,
): Promise<FetchOutcome> {
  const { maxDownloadBytes } = ctx.limits;
  if (capture.length > maxDownloadBytes) {
    return {
      kind: "invalid",
      reason: "invalid_too_large",
      detail: `the WARC record is ${capture.length} bytes, over the ${maxDownloadBytes} byte limit`,
      sizeBytes: capture.length,
    };
  }
  const location = {
    url: objectUrl(capture.key),
    offset: capture.offset,
    length: capture.length,
    itemUrl: capture.url,
  };
  try {
    return await fetchDocxFromWarc(location, candidate, ctx, { ...warc, archive: END_OF_TERM });
  } catch (err) {
    if (err instanceof SourceHalt || !ctx.signal.aborted) throw err;
    const detail = err instanceof Error ? err.message : String(err);
    return { kind: "interrupted", reason: "source_unavailable", detail };
  }
}

export interface EndOfTermOptions {
  index?: (ctx: SourceContext) => EotIndex;
  concurrency?: number;
  warc?: EotWarcOptions;
}

export function endOfTermAdapter({
  index: indexFor = defaultIndex,
  concurrency = 16,
  warc = {},
}: EndOfTermOptions = {}): SourceAdapter<EotLocator> {
  return {
    id: "eot",
    name: "End of Term Web Archive",
    enumeratorVersion: 1,
    urlSkip: "collection",
    limits: { maxDownloadBytes: 100 * 1024 * 1024, timeoutMs: 120_000 },
    pacing: { [EOT_HOST]: { rps: 10, minRps: 1, maxRps: 20 } },
    publishable: (candidate) => candidate.license?.id === US_GOV_PUBLIC_DOMAIN,
    parseLocator: (value) => (isEotLocator(value) ? value : null),
    collections: async () => [...EOT_COLLECTIONS],
    async prepare(crawl, ctx) {
      if (!isCollection(crawl)) {
        return { ready: false, reason: `End of Term reads only ${EOT_COLLECTIONS.join(", ")}` };
      }
      const index = indexFor(ctx);
      const manifest = await manifestOf(index, crawl);
      if (typeof manifest === "string") return { ready: false, reason: manifest };
      const present = new Set(await index.list(crawl));
      const missing = manifest.shards.filter((name) => !present.has(name));
      if (missing.length === 0) return { ready: true };
      return {
        ready: false,
        reason: `it is missing ${missing.length} of ${manifest.shards.length} index shards`,
      };
    },
    async *enumerate(crawl, cursor, ctx) {
      const index = indexFor(ctx);
      const manifest = await manifestOf(index, crawl);
      if (typeof manifest === "string") throw new ConfigError(`${crawl} is not ready: ${manifest}`);
      const { shards, preparedAt } = manifest;
      const start = cursor === null ? 0 : shards.findIndex((name) => name >= cursor);
      for (let at = start === -1 ? shards.length : start; at < shards.length; at++) {
        const name = shards[at];
        if (name === undefined) break;
        const chunks = await index.chunks(crawl, name);
        if (chunks === null) throw new ConfigError(`${crawl} lost its index shard ${name}`);
        const candidates = await candidatesIn(crawl, preparedAt, chunks);
        yield { candidates, cursor: shards[at + 1] ?? null };
      }
    },
    open(ctx) {
      return {
        concurrency,
        async fetch(candidate, signal) {
          const scoped =
            signal === ctx.signal ? ctx : { ...ctx, signal: AbortSignal.any([ctx.signal, signal]) };
          const { locator } = candidate;
          let outcome = await fetchCapture(locator, candidate, scoped, warc);
          for (const alternate of listOf(locator["alternates"]).filter(isCapture)) {
            if (outcome.kind !== "failed") break;
            outcome = await fetchCapture(alternate, candidate, scoped, warc);
          }
          return outcome;
        },
      };
    },
  };
}

export const endOfTerm = defineSource(endOfTermAdapter());

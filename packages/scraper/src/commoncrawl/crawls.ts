import { mkdir, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { ListObjectsV2Command } from "@aws-sdk/client-s3";
import { createR2Client, type R2Config } from "@docx-corpus/shared";
import { isAuthError, r2ListingAuthError } from "../fatal-errors";
import { isSlowDown } from "../rate-limiter";
import { backoffDelay, sleep } from "../retry";
import { cdxShardName, isCrawlId, READABLE_CDX_FILTERED_PREFIXES } from "./cdx-filter-protocol";

export interface R2Object {
  key: string;
  size: number;
}

export interface ShardPathsCache {
  read(crawlId: string): Promise<string[] | undefined>;
  write(crawlId: string, paths: string[]): Promise<void>;
}

export interface CrawlDeps {
  listObjects: (prefix: string) => Promise<R2Object[]>;
  fetch: (url: string) => Promise<Response>;
  sleep?: (ms: number) => Promise<void>;
  shardPathsCache?: ShardPathsCache;
}

export function defaultShardPathsCacheDir(): string {
  const xdg = process.env.XDG_CACHE_HOME;
  const base = xdg && isAbsolute(xdg) ? xdg : join(homedir(), ".cache");
  return join(base, "docx-corpus", "cc-index-paths");
}

export function fileShardPathsCache(dir: string): ShardPathsCache {
  const fileFor = (crawlId: string) => join(dir, `${crawlId}.txt`);
  return {
    async read(crawlId) {
      if (!isCrawlId(crawlId)) return undefined;
      const file = Bun.file(fileFor(crawlId));
      if (!(await file.exists())) return undefined;
      const [count, ...lines] = (await file.text()).split("\n");
      if (lines.pop() !== "" || lines.length === 0 || count !== String(lines.length)) {
        return undefined;
      }
      return lines.every((l) => cdxShardName(l) !== null) ? lines : undefined;
    },
    async write(crawlId, paths) {
      if (!isCrawlId(crawlId)) return;
      const target = fileFor(crawlId);
      const partial = `${target}.${process.pid}.partial`;
      await mkdir(dir, { recursive: true });
      try {
        await Bun.write(partial, `${paths.length}\n${paths.join("\n")}\n`);
        await rename(partial, target);
      } catch (err) {
        await rm(partial, { force: true });
        throw err;
      }
    },
  };
}

export function r2CrawlDeps(r2: R2Config): CrawlDeps {
  const client = createR2Client(r2);
  return {
    fetch: (url) => fetch(url),
    shardPathsCache: fileShardPathsCache(defaultShardPathsCacheDir()),
    async listObjects(prefix) {
      const objects: R2Object[] = [];
      let continuationToken: string | undefined;
      do {
        const response = await client
          .send(
            new ListObjectsV2Command({
              Bucket: r2.bucket,
              Prefix: prefix,
              ContinuationToken: continuationToken,
            }),
          )
          .catch((err: unknown) => {
            throw isAuthError(err) ? r2ListingAuthError(err, prefix) : err;
          });
        for (const obj of response.Contents || []) {
          if (obj.Key) objects.push({ key: obj.Key, size: obj.Size || 0 });
        }
        continuationToken = response.NextContinuationToken;
      } while (continuationToken);
      return objects;
    },
  };
}

const cdxPathsUrl = (crawlId: string) =>
  `https://data.commoncrawl.org/crawl-data/${crawlId}/cc-index.paths.gz`;

const FILTERED_SHARD_KEY = /^([^/]+)\/(cdx-\d+)\.jsonl$/;

function filteredShard(key: string): { crawlId: string; shard: string } | null {
  const prefix = READABLE_CDX_FILTERED_PREFIXES.find((p) => key.startsWith(p));
  if (prefix === undefined) return null;
  const match = FILTERED_SHARD_KEY.exec(key.slice(prefix.length));
  const crawlId = match?.[1];
  const shard = match?.[2];
  return crawlId === undefined || shard === undefined ? null : { crawlId, shard };
}

const byKey = (a: R2Object, b: R2Object) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

function newestShards(listings: R2Object[][]): R2Object[] {
  const chosen = new Map<string, R2Object>();
  for (const object of listings.flat()) {
    const found = filteredShard(object.key);
    const id = found === null ? undefined : `${found.crawlId}/${found.shard}`;
    if (id !== undefined && !chosen.has(id)) chosen.set(id, object);
  }
  return [...chosen.values()].sort(byKey);
}

const listReadable = async (deps: Pick<CrawlDeps, "listObjects">, path: string) =>
  newestShards(
    await Promise.all(READABLE_CDX_FILTERED_PREFIXES.map((p) => deps.listObjects(`${p}${path}`))),
  );

export const listFilteredShards = (crawlId: string, deps: Pick<CrawlDeps, "listObjects">) =>
  listReadable(deps, `${crawlId}/`);

const PATHS_MAX_RETRIES = 8;
const PATHS_MAX_BACKOFF_MS = 60_000;

function shardPathsIn(text: string): string[] {
  return text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => cdxShardName(l) !== null);
}

async function fetchBodyWithRetry(
  url: string,
  deps: Pick<CrawlDeps, "fetch" | "sleep">,
): Promise<{ status: number; body: ArrayBuffer | null }> {
  for (let attempt = 0; ; attempt++) {
    const final = attempt === PATHS_MAX_RETRIES;
    try {
      const res = await deps.fetch(url);
      if (res.ok) return { status: res.status, body: await res.arrayBuffer() };
      await res.body?.cancel();
      if (final || !(isSlowDown(res.status) || res.status >= 500)) {
        return { status: res.status, body: null };
      }
    } catch (err) {
      if (final) throw err;
    }
    await (deps.sleep ?? sleep)(backoffDelay(attempt, PATHS_MAX_BACKOFF_MS));
  }
}

export async function fetchCdxShardPaths(
  crawlId: string,
  deps: Pick<CrawlDeps, "fetch" | "sleep" | "shardPathsCache">,
): Promise<string[]> {
  const cached = await deps.shardPathsCache?.read(crawlId).catch(() => undefined);
  if (cached) return cached;

  const url = cdxPathsUrl(crawlId);
  const { status, body } = await fetchBodyWithRetry(url, deps);
  if (!body) throw new Error(`Failed to fetch CDX paths for ${crawlId}: ${status}`);

  const paths = shardPathsIn(new TextDecoder().decode(Bun.gunzipSync(new Uint8Array(body))));
  if (paths.length === 0) throw new Error(`No CDX shards listed in ${url}`);
  await deps.shardPathsCache?.write(crawlId, paths).catch(() => {});
  return paths;
}

export type CrawlStatus = "complete" | "partial" | "unfiltered";

export interface CrawlCompleteness {
  crawlId: string;
  status: CrawlStatus;
  expected: string[];
  present: string[];
  missing: string[];
}

function shardName(path: string): string {
  return cdxShardName(path) ?? path;
}

function computeCompleteness(
  crawlId: string,
  shardPaths: string[],
  keys: string[],
): CrawlCompleteness {
  const found = new Set(
    keys.map(filteredShard).flatMap((s) => (s?.crawlId === crawlId ? [s.shard] : [])),
  );
  const expected = shardPaths.map(shardName);
  const present = expected.filter((name) => found.has(name));
  const missing = expected.filter((name) => !found.has(name));
  const status: CrawlStatus =
    missing.length === 0 ? "complete" : present.length === 0 ? "unfiltered" : "partial";
  return { crawlId, status, expected, present, missing };
}

export interface CdxFilterPlan {
  completeness: CrawlCompleteness;
  shardPaths: string[];
}

export async function planCdxFilter(crawlId: string, deps: CrawlDeps): Promise<CdxFilterPlan> {
  const [shardPaths, objects] = await Promise.all([
    fetchCdxShardPaths(crawlId, deps),
    listFilteredShards(crawlId, deps),
  ]);
  const completeness = computeCompleteness(
    crawlId,
    shardPaths,
    objects.map((o) => o.key),
  );
  const missing = new Set(completeness.missing);
  return { completeness, shardPaths: shardPaths.filter((p) => missing.has(shardName(p))) };
}

export async function getCrawlCompleteness(
  crawlId: string,
  deps: CrawlDeps,
): Promise<CrawlCompleteness> {
  return (await planCdxFilter(crawlId, deps)).completeness;
}

export interface FilteredCrawl {
  id: string;
  files: number;
  totalSize: number;
  completeness: CrawlCompleteness;
}

export async function listFilteredCrawls(deps: CrawlDeps): Promise<FilteredCrawl[]> {
  const byCrawl = new Map<string, R2Object[]>();
  for (const obj of await listReadable(deps, "")) {
    const crawlId = filteredShard(obj.key)?.crawlId;
    if (crawlId === undefined) continue;
    const objects = byCrawl.get(crawlId) ?? [];
    objects.push(obj);
    byCrawl.set(crawlId, objects);
  }

  const crawls: FilteredCrawl[] = [];
  for (const [id, objects] of byCrawl) {
    crawls.push({
      id,
      files: objects.length,
      totalSize: objects.reduce((sum, o) => sum + o.size, 0),
      completeness: computeCompleteness(
        id,
        await fetchCdxShardPaths(id, deps),
        objects.map((o) => o.key),
      ),
    });
  }
  return crawls.sort((a, b) => b.id.localeCompare(a.id));
}

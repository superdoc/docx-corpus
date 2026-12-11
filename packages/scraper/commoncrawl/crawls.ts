import { ListObjectsV2Command } from "@aws-sdk/client-s3";
import { createR2Client, type R2Config } from "@docx-corpus/shared";
import pLimit from "p-limit";
import { backoffDelay, sleep } from "../retry";

export interface R2Object {
  key: string;
  size: number;
}

export interface CrawlDeps {
  listObjects: (prefix: string) => Promise<R2Object[]>;
  fetch: (url: string) => Promise<Response>;
  sleep?: (ms: number) => Promise<void>;
}

export function r2CrawlDeps(r2: R2Config): CrawlDeps {
  const client = createR2Client(r2);
  return {
    fetch: (url) => fetch(url),
    async listObjects(prefix) {
      const objects: R2Object[] = [];
      let continuationToken: string | undefined;
      do {
        const response = await client.send(
          new ListObjectsV2Command({
            Bucket: r2.bucket,
            Prefix: prefix,
            ContinuationToken: continuationToken,
          }),
        );
        for (const obj of response.Contents || []) {
          if (obj.Key) objects.push({ key: obj.Key, size: obj.Size || 0 });
        }
        continuationToken = response.NextContinuationToken;
      } while (continuationToken);
      return objects;
    },
  };
}

const FILTERED_PREFIX = "cdx-filtered/";

const cdxPathsUrl = (crawlId: string) =>
  `https://data.commoncrawl.org/crawl-data/${crawlId}/cc-index.paths.gz`;

// cc-index.paths.gz also lists cluster.idx and metadata.yaml, which are not CDX shards.
const CDX_SHARD_PATH = /(?:^|\/)(cdx-\d+)\.gz$/;
const FILTERED_SHARD_KEY = /^cdx-filtered\/[^/]+\/(cdx-\d+)\.jsonl$/;

const PATHS_MAX_RETRIES = 5;
const PATHS_MAX_BACKOFF_MS = 30_000;

/**
 * Fetches a URL's body, retrying network errors, failed body reads, 429 and 5xx; returns the
 * final status, with no body, once retries run out or on any other error status.
 */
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
      if (final || (res.status !== 429 && res.status < 500)) {
        return { status: res.status, body: null };
      }
    } catch (err) {
      if (final) throw err;
    }
    await (deps.sleep ?? sleep)(backoffDelay(attempt, PATHS_MAX_BACKOFF_MS));
  }
}

/** The S3 keys of a crawl's CDX shards, e.g. "cc-index/collections/<id>/indexes/cdx-00000.gz". */
export async function fetchCdxShardPaths(
  crawlId: string,
  deps: Pick<CrawlDeps, "fetch" | "sleep">,
): Promise<string[]> {
  const url = cdxPathsUrl(crawlId);
  const { status, body } = await fetchBodyWithRetry(url, deps);
  if (!body) throw new Error(`Failed to fetch CDX paths for ${crawlId}: ${status}`);

  const text = new TextDecoder().decode(Bun.gunzipSync(new Uint8Array(body)));
  const paths = text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => CDX_SHARD_PATH.test(l));
  if (paths.length === 0) throw new Error(`No CDX shards listed in ${url}`);
  return paths;
}

export type CrawlStatus = "complete" | "partial" | "unfiltered";

export interface CrawlCompleteness {
  crawlId: string;
  status: CrawlStatus;
  /** Shard names, e.g. "cdx-00000". */
  expected: string[];
  present: string[];
  missing: string[];
}

function shardName(path: string): string {
  return CDX_SHARD_PATH.exec(path)?.[1] ?? path;
}

function computeCompleteness(
  crawlId: string,
  shardPaths: string[],
  keys: string[],
): CrawlCompleteness {
  const found = new Set(keys.map((k) => FILTERED_SHARD_KEY.exec(k)?.[1]).filter(Boolean));
  const expected = shardPaths.map(shardName);
  const present = expected.filter((name) => found.has(name));
  const missing = expected.filter((name) => !found.has(name));
  const status: CrawlStatus =
    missing.length === 0 ? "complete" : present.length === 0 ? "unfiltered" : "partial";
  return { crawlId, status, expected, present, missing };
}

export interface CdxFilterPlan {
  completeness: CrawlCompleteness;
  /** CDX shard paths still to filter: every shard of an unfiltered crawl, the missing ones of a partial crawl. */
  shardPaths: string[];
}

export async function planCdxFilter(crawlId: string, deps: CrawlDeps): Promise<CdxFilterPlan> {
  const [shardPaths, objects] = await Promise.all([
    fetchCdxShardPaths(crawlId, deps),
    deps.listObjects(`${FILTERED_PREFIX}${crawlId}/`),
  ]);
  const completeness = computeCompleteness(
    crawlId,
    shardPaths,
    objects.map((o) => o.key),
  );
  const missing = new Set(completeness.missing);
  return { completeness, shardPaths: shardPaths.filter((p) => missing.has(shardName(p))) };
}

/** Compares a crawl's filtered shards in R2 against the shards Common Crawl lists for it. */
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

/**
 * List every crawl with at least one filtered shard in R2, with its completeness.
 * Returns crawls sorted newest-first.
 */
export async function listFilteredCrawls(deps: CrawlDeps): Promise<FilteredCrawl[]> {
  const byCrawl = new Map<string, R2Object[]>();
  for (const obj of await deps.listObjects(FILTERED_PREFIX)) {
    const crawlId = obj.key.split("/")[1];
    if (!crawlId) continue;
    const objects = byCrawl.get(crawlId) ?? [];
    objects.push(obj);
    byCrawl.set(crawlId, objects);
  }

  const limit = pLimit(8);
  const crawls = await Promise.all(
    [...byCrawl].map(([id, objects]) =>
      limit(async () => ({
        id,
        files: objects.length,
        totalSize: objects.reduce((sum, o) => sum + o.size, 0),
        completeness: computeCompleteness(
          id,
          await fetchCdxShardPaths(id, deps),
          objects.map((o) => o.key),
        ),
      })),
    ),
  );
  return crawls.sort((a, b) => b.id.localeCompare(a.id));
}

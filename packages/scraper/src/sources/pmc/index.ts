import { fetchDocxObject, fetchObject, type ObjectFetchOptions } from "../../fetchers/object";
import { defineSource, type FetchOutcome, type SourceAdapter, type SourceContext } from "../types";
import {
  type ArticleVersions,
  decodeShard,
  defaultIndex,
  formatCursor,
  headDate,
  INDEX_HELP,
  latestVersion,
  loadRemovals,
  parseCursor,
  type PmcIndex,
  prepareSnapshot,
  requireIndex,
  shardName,
  snapshotOf,
} from "./snapshot";
import {
  candidateFor,
  COLLECTION,
  locatorsOf,
  parseLocator,
  type PmcLocator,
  readArticle,
} from "./articles";
import { HOST, InventoryError, metadataKey, objectUrl, readSmallObject } from "./bucket";
import { possibleSupplements } from "./listings";
import { reasonOf, versionOfKey } from "./removals";
import { accessDateOf, licenseUrlIn, needsLicenseUrl } from "./license";

export type { PmcLocator } from "./articles";

export const XML_HEAD_BYTES = 64 * 1024;
const XML_RESPONSE_CAP = 4 * 1024 * 1024;

export interface PmcOptions {
  index?: (ctx: SourceContext) => PmcIndex | null;
  shardSize?: number;
  concurrency?: number;
  metadataConcurrency?: number;
  maxAgeDays?: number;
  now?: () => number;
  fetch?: Pick<ObjectFetchOptions, "attempts" | "sleep">;
}

async function inOrder<T, R>(
  items: readonly T[],
  size: number,
  work: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  const errors: unknown[] = [];
  let next = 0;
  const lane = async () => {
    while (errors.length === 0 && next < items.length) {
      const at = next++;
      const item = items[at];
      if (item === undefined) continue;
      try {
        results[at] = await work(item);
      } catch (err) {
        errors.push(err);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(size, items.length)) }, lane));
  if (errors.length > 0) throw errors[0];
  return results;
}

export async function readXmlHead(
  key: string,
  ctx: SourceContext,
  options: ObjectFetchOptions,
): Promise<string | null> {
  const capped = { ...ctx, limits: { ...ctx.limits, maxDownloadBytes: XML_RESPONSE_CAP } };
  const response = await fetchObject(objectUrl(key), capped, {
    ...options,
    headers: { Range: `bytes=0-${XML_HEAD_BYTES - 1}` },
  });
  switch (response.kind) {
    case "bytes":
      return new TextDecoder().decode(response.bytes.subarray(0, XML_HEAD_BYTES));
    case "too_large":
      return null;
    case "failed":
      if (response.reason === "warc_not_found") return null;
      throw new InventoryError(`could not read ${key}: ${response.detail}`);
  }
}

async function locatorsFor(
  { pmcid, versions }: ArticleVersions,
  date: string,
  ctx: SourceContext,
  options: ObjectFetchOptions,
): Promise<PmcLocator[]> {
  const version = latestVersion({ pmcid, versions });
  const bytes = await readSmallObject(metadataKey(pmcid, version), ctx, options);
  if (bytes === null) return [];
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return [];
  }
  const reading = readArticle(value, pmcid, version);
  if (reading.kind === "skip") return [];
  const { article } = reading;
  const head =
    needsLicenseUrl(article.licenseCode) && article.xmlKey !== null
      ? await readXmlHead(article.xmlKey, ctx, options)
      : null;
  return locatorsOf(article, head === null ? null : licenseUrlIn(article.licenseCode, head), date);
}

export function pmcAdapter({
  index: indexOf = defaultIndex,
  shardSize = 1000,
  concurrency = 16,
  metadataConcurrency = 16,
  maxAgeDays = 7,
  now = Date.now,
  fetch: fetchOptions = {},
}: PmcOptions = {}): SourceAdapter<PmcLocator> {
  const options: ObjectFetchOptions = { attempts: 5, ...fetchOptions };
  return {
    id: "pmc",
    name: "PubMed Central Open Access",
    enumeratorVersion: 1,
    urlSkip: "source",
    limits: { maxDownloadBytes: 100 * 1024 * 1024, maxInflatedBytes: 512 * 1024 * 1024 },
    pacing: { [HOST]: { rps: 10, minRps: 1, maxRps: 10 } },
    publishable: (candidate) => candidate.license?.id != null,
    parseLocator,
    collections: async () => [COLLECTION],
    async prepare(collection, ctx) {
      if (collection !== COLLECTION) {
        return { ready: false, reason: `PMC has no collection ${collection}` };
      }
      const index = indexOf(ctx);
      if (index === null) return { ready: false, reason: INDEX_HELP };
      try {
        const date = await prepareSnapshot(index, ctx, {
          shardSize,
          maxAgeDays,
          now,
          fetch: options,
        });
        return date === null
          ? { ready: false, reason: "the PMC bucket lists no inventory" }
          : { ready: true };
      } catch (err) {
        if (ctx.signal.aborted) {
          return { ready: false, reason: "stopped before the PMC inventory was prepared" };
        }
        if (err instanceof InventoryError) return { ready: false, reason: err.message };
        throw err;
      }
    },
    async deletions(ctx) {
      const removals = await loadRemovals(requireIndex(indexOf(ctx)));
      return {
        reasonFor(itemKey, listed) {
          const date = removals.get(versionOfKey(itemKey));
          const listedSince =
            listed !== undefined && date !== undefined && listed.inventory_date >= date;
          return date === undefined || listedSince ? undefined : reasonOf(date);
        },
      };
    },
    async *enumerate(collection, cursor, ctx) {
      if (collection !== COLLECTION) throw new Error(`PMC has no collection ${collection}`);
      const index = requireIndex(indexOf(ctx));
      const start = cursor === null ? null : parseCursor(cursor);
      if (cursor !== null && start === null) throw new Error(`bad PMC cursor ${cursor}`);
      const date = start?.date ?? (await headDate(index));
      if (date === null) throw new Error("no PMC inventory is prepared yet");
      const snapshot = await snapshotOf(index, date);
      if (snapshot === null) throw new Error(`PMC inventory ${date} is not prepared`);
      for (let shard = start?.shard ?? 0; shard < snapshot.shards; shard++) {
        const name = shardName(date, shard);
        const bytes = await index.read(name);
        if (bytes === null) throw new Error(`${name} is missing`);
        let found: PmcLocator[][];
        try {
          const articles = await possibleSupplements(decodeShard(bytes, name), ctx, options);
          found = await inOrder(articles, metadataConcurrency, (article) =>
            locatorsFor(article, date, ctx, options),
          );
        } catch (err) {
          if (!ctx.signal.aborted) throw err;
          yield { candidates: [], cursor: formatCursor({ date, shard }) };
          return;
        }
        const next = shard + 1 < snapshot.shards ? formatCursor({ date, shard: shard + 1 }) : null;
        const accessed = accessDateOf(now());
        yield {
          candidates: found.flat().map((locator) => candidateFor(locator, accessed)),
          cursor: next,
        };
      }
    },
    open(ctx) {
      return {
        concurrency,
        async fetch(candidate, signal): Promise<FetchOutcome> {
          const scoped =
            signal === ctx.signal ? ctx : { ...ctx, signal: AbortSignal.any([ctx.signal, signal]) };
          try {
            return await fetchDocxObject(
              objectUrl(candidate.locator.key),
              candidate,
              scoped,
              options,
            );
          } catch (err) {
            if (!signal.aborted && !ctx.signal.aborted) throw err;
            const detail = err instanceof Error ? err.message : String(err);
            return { kind: "interrupted", reason: "source_unavailable", detail };
          }
        },
      };
    },
  };
}

export const pmc = defineSource(pmcAdapter());

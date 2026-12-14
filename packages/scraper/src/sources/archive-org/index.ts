import { fetchDocxObject, type ObjectFetchOptions } from "../../fetchers/object";
import { sleep as realSleep } from "../../retry";
import {
  type Candidate,
  defineSource,
  type FetchOutcome,
  type Page,
  type SourceAdapter,
  type SourceContext,
} from "../types";
import { type ApiOptions, archiveContext, itemMetadata, scrapePage } from "./api";
import {
  type ArchiveLocator,
  belongsTo,
  candidatesOf,
  type Collection,
  COLLECTIONS,
  type Cursor,
  downloadUrl,
  formatCursor,
  HOST,
  isCollection,
  isPublishable,
  parseCursor,
  parseLocator,
  QUERIES,
  type ScrapeItem,
} from "./catalog";

export type { ArchiveLocator } from "./catalog";

export interface ArchiveOrgOptions {
  scrapeCount?: number;
  batchSize?: number;
  concurrency?: number;
  api?: Partial<ApiOptions>;
  fetch?: Pick<ObjectFetchOptions, "attempts" | "sleep">;
}

const START: Cursor = { page: null, skip: 0, last: null };

function startOf(cursor: string | null): Cursor {
  if (cursor === null) return START;
  const parsed = parseCursor(cursor);
  if (parsed === null) throw new Error(`bad archive.org cursor ${cursor}`);
  return parsed;
}

function resumeIndex(items: readonly ScrapeItem[], { skip, last }: Cursor): number {
  const found = last === null ? -1 : items.findIndex((item) => item.identifier === last);
  return found === -1 ? skip : found + 1;
}

function uniqueByKey<C extends { itemKey: string }>(candidates: readonly C[]): C[] {
  const seen = new Set<string>();
  return candidates.filter((candidate) => {
    if (seen.has(candidate.itemKey)) return false;
    seen.add(candidate.itemKey);
    return true;
  });
}

function sha1Checked(outcome: FetchOutcome, locator: ArchiveLocator): FetchOutcome {
  if (outcome.kind !== "docx" || locator.md5 === null || locator.sha1 === null) return outcome;
  if (outcome.digests === undefined || outcome.digests.sha1 === locator.sha1) return outcome;
  return {
    kind: "failed",
    reason: "checksum_mismatch",
    detail: "the sha1 checksum does not match the published one",
  };
}

export function archiveOrgAdapter({
  scrapeCount = 1000,
  batchSize = 25,
  concurrency = 1,
  api = {},
  fetch: fetchOptions = {},
}: ArchiveOrgOptions = {}): SourceAdapter<ArchiveLocator> {
  const apiOptions: ApiOptions = { timeoutMs: 120_000, attempts: 6, sleep: realSleep, ...api };

  async function* pagesOf(
    collection: Collection,
    cursor: string | null,
    ctx: SourceContext,
  ): AsyncGenerator<Page<ArchiveLocator>> {
    let at = startOf(cursor);
    for (;;) {
      const page = await scrapePage(
        { query: QUERIES[collection], count: scrapeCount, cursor: at.page },
        ctx,
        apiOptions,
      );
      const items = page.items.filter((item) => belongsTo(collection, item));
      const following = page.cursor === at.page ? null : page.cursor;
      const after: Cursor | null = following === null ? null : { ...START, page: following };
      let start = resumeIndex(items, at);
      if (start >= items.length && after !== null) {
        yield { candidates: [], cursor: formatCursor(after) };
      }
      for (; start < items.length; start += batchSize) {
        const end = Math.min(start + batchSize, items.length);
        const candidates: Candidate<ArchiveLocator>[] = [];
        for (const item of items.slice(start, end)) {
          const metadata = await itemMetadata(item.identifier, ctx, apiOptions);
          candidates.push(...candidatesOf(collection, item, metadata));
        }
        const last = items[end - 1]?.identifier ?? null;
        const next: Cursor | null = end < items.length ? { page: at.page, skip: end, last } : after;
        yield {
          candidates: uniqueByKey(candidates),
          cursor: next === null ? null : formatCursor(next),
        };
      }
      if (after === null) return;
      at = after;
    }
  }

  return {
    id: "archive-org",
    name: "Internet Archive",
    enumeratorVersion: 1,
    urlSkip: "source",
    limits: { maxDownloadBytes: 100 * 1024 * 1024, maxInflatedBytes: 512 * 1024 * 1024 },
    pacing: { [HOST]: { rps: 1, minRps: 0.25, maxRps: 1 } },
    publishable: (candidate) => isPublishable(candidate.license),
    parseLocator,
    collections: async () => COLLECTIONS,
    enumerate(collection, cursor, ctx) {
      if (!isCollection(collection)) {
        throw new Error(`archive.org has no collection ${collection}`);
      }
      return pagesOf(collection, cursor, archiveContext(ctx));
    },
    open(ctx) {
      const ia = archiveContext(ctx);
      const cap = ctx.limits.maxDownloadBytes;
      return {
        concurrency,
        async fetch(candidate, signal): Promise<FetchOutcome> {
          const { locator } = candidate;
          if (locator.size > cap) {
            return {
              kind: "invalid",
              reason: "invalid_too_large",
              detail: `archive.org lists ${candidate.itemKey} at ${locator.size} bytes, over the ${cap} byte limit`,
              sizeBytes: locator.size,
            };
          }
          const url = downloadUrl(locator.identifier, locator.file);
          try {
            const outcome = await fetchDocxObject(url, candidate, ia, fetchOptions);
            return sha1Checked(outcome, locator);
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

export const archiveOrg = defineSource(archiveOrgAdapter());

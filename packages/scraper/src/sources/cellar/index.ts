import { fetchDocxObject, type ObjectFetchOptions } from "../../fetchers/object";
import { sleep as realSleep } from "../../retry";
import { defineSource, type FetchOutcome, type SourceAdapter } from "../types";
import {
  candidateOf,
  type CellarLocator,
  COLLECTION,
  type Cursor,
  EU_REUSE,
  formatCursor,
  ITEM_URL,
  parseCursor,
  parseLocator,
  partitionsAt,
} from "./catalog";
import { selectPage, type SparqlOptions } from "./sparql";

export type { CellarLocator } from "./catalog";

export const HOST = "publications.europa.eu";
export const SPARQL_TIMEOUT_MS = 10 * 60_000;

export interface CellarOptions {
  now?: () => Date;
  pageSize?: number;
  concurrency?: number;
  sparql?: Partial<SparqlOptions>;
  fetch?: Pick<ObjectFetchOptions, "attempts" | "sleep">;
}

function startOf(cursor: string | null, names: readonly string[]): Cursor & { index: number } {
  if (cursor === null) return { partition: names[0] ?? "", after: "", index: 0 };
  const parsed = parseCursor(cursor);
  const index = parsed === null ? -1 : names.indexOf(parsed.partition);
  if (parsed === null || index === -1) throw new Error(`bad Cellar cursor ${cursor}`);
  return { ...parsed, index };
}

export function cellarAdapter({
  now = () => new Date(),
  pageSize = 1000,
  concurrency = 2,
  sparql = {},
  fetch: fetchOptions = {},
}: CellarOptions = {}): SourceAdapter<CellarLocator> {
  const sparqlOptions: SparqlOptions = {
    timeoutMs: SPARQL_TIMEOUT_MS,
    attempts: 6,
    minLimit: 25,
    sleep: realSleep,
    ...sparql,
  };
  return {
    id: "cellar",
    name: "EU Publications Office Cellar",
    enumeratorVersion: 1,
    urlSkip: "source",
    limits: { maxDownloadBytes: 100 * 1024 * 1024 },
    pacing: { [HOST]: { rps: 1 } },
    publishable: (candidate) => candidate.license?.id === EU_REUSE.id,
    parseLocator,
    collections: async () => [COLLECTION],
    async *enumerate(collection, cursor, ctx) {
      if (collection !== COLLECTION) throw new Error(`Cellar has no collection ${collection}`);
      const partitions = partitionsAt(now());
      const names = partitions.map((p) => p.name);
      let { index, after } = startOf(cursor, names);
      let limit = pageSize;
      for (; index < partitions.length; index++, after = "") {
        const partition = partitions[index];
        if (partition === undefined) break;
        for (;;) {
          const page = await selectPage(partition, after, limit, ctx, sparqlOptions);
          limit = page.limit;
          const last = page.rows.at(-1)?.["item"];
          if (last === undefined) break;
          const full = page.rows.length >= page.limit;
          const following = names[index + 1];
          const next: Cursor | null = full
            ? { partition: partition.name, after: last }
            : following === undefined
              ? null
              : { partition: following, after: "" };
          const candidates = page.rows.flatMap((row) => candidateOf(row) ?? []);
          yield { candidates, cursor: next === null ? null : formatCursor(next) };
          if (!full) break;
          after = last;
        }
      }
    },
    open(ctx) {
      const cap = ctx.limits.maxDownloadBytes;
      return {
        concurrency,
        async fetch(candidate, signal): Promise<FetchOutcome> {
          const declared = candidate.expected?.sizeBytes;
          if (declared !== undefined && declared > cap) {
            return {
              kind: "invalid",
              reason: "invalid_too_large",
              detail: `the catalogue lists ${candidate.itemKey} at ${declared} bytes, over the ${cap} byte limit`,
              sizeBytes: declared,
            };
          }
          try {
            return await fetchDocxObject(
              `${ITEM_URL}${candidate.itemKey}`,
              candidate,
              ctx,
              fetchOptions,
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

export const cellar = defineSource(cellarAdapter());

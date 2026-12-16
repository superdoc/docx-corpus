import { isRecord } from "@docx-corpus/shared/is-record";
import { fetchDocxObject, type ObjectFetchOptions } from "../../fetchers/object";
import { readResponseCapped } from "../../read-capped";
import { sleep as realSleep } from "../../retry";
import {
  type Candidate,
  defineSource,
  type FetchOutcome,
  type Http,
  type SourceAdapter,
} from "../types";
import {
  accessUrl,
  candidateOf,
  type Cursor,
  type DataverseLocator,
  formatCursor,
  isPublishable,
  LICENSE_LABELS,
  parseCursor,
  parseLocator,
  partitionsOf,
} from "./catalog";
import { type SearchOptions, searchPage } from "./search";

export type { DataverseLocator } from "./catalog";

export const HARVARD = "dataverse.harvard.edu";

export type DataverseInstall =
  | { host?: undefined; metadataSource?: undefined }
  | { host: string; metadataSource: string };

export type DataverseOptions = DataverseInstall & {
  licenses?: readonly string[];
  pageSize?: number;
  audit?: boolean;
  concurrency?: number;
  search?: Partial<SearchOptions>;
  fetch?: Pick<ObjectFetchOptions, "attempts" | "sleep">;
};

const REFUSED = new Set([400, 401, 403]);
const MAX_REFUSAL_BYTES = 4096;

interface Refusal {
  status: number;
  message: string;
}

function messageOf(body: string): string {
  try {
    const parsed: unknown = JSON.parse(body);
    if (isRecord(parsed) && typeof parsed["message"] === "string") return parsed["message"];
  } catch {
    return body.trim();
  }
  return body.trim();
}

async function refusalOf(response: Response): Promise<Refusal> {
  const read = await readResponseCapped(response.clone(), MAX_REFUSAL_BYTES).catch(() => null);
  const body = read !== null && "bytes" in read ? new TextDecoder().decode(read.bytes) : "";
  return { status: response.status, message: messageOf(body).slice(0, 300) };
}

function explained(
  outcome: FetchOutcome,
  refusal: Refusal | null,
  candidate: Candidate<DataverseLocator>,
): FetchOutcome {
  if (outcome.kind !== "failed" || refusal === null) return outcome;
  const file = `file ${candidate.itemKey} on ${candidate.locator.host}`;
  if (refusal.status === 400 && /guestbook/i.test(refusal.message)) {
    return {
      kind: "failed",
      reason: "access_guestbook_required",
      detail: `skipped: ${file} needs a guestbook response, which the corpus does not submit (${refusal.message})`,
    };
  }
  const why = refusal.message === "" ? "" : ` (${refusal.message})`;
  return {
    kind: "failed",
    reason: refusal.status === 400 ? "warc_http_error" : "warc_forbidden",
    detail: `HTTP ${refusal.status} for ${file}${why}`,
  };
}

function startOf(cursor: string | null, names: readonly string[]): Cursor & { index: number } {
  if (cursor === null) return { partition: names[0] ?? "", start: 0, index: 0 };
  const parsed = parseCursor(cursor);
  const index = parsed === null ? -1 : names.indexOf(parsed.partition);
  if (parsed === null || index === -1) throw new Error(`bad Dataverse cursor ${cursor}`);
  return { ...parsed, index };
}

function uniqueByKey<C extends { itemKey: string }>(candidates: readonly C[]): C[] {
  const seen = new Set<string>();
  return candidates.filter((candidate) => {
    if (seen.has(candidate.itemKey)) return false;
    seen.add(candidate.itemKey);
    return true;
  });
}

export function dataverseAdapter({
  host = HARVARD,
  metadataSource = "Harvard Dataverse",
  licenses = LICENSE_LABELS,
  pageSize = 1000,
  audit = false,
  concurrency = 2,
  search = {},
  fetch: fetchOptions = {},
}: DataverseOptions = {}): SourceAdapter<DataverseLocator> {
  const searchOptions: SearchOptions = {
    timeoutMs: 120_000,
    attempts: 6,
    sleep: realSleep,
    ...search,
  };
  const partitions = partitionsOf(licenses);
  const names = partitions.map((partition) => partition.name);
  return {
    id: "dataverse",
    name: "Dataverse",
    enumeratorVersion: 2,
    urlSkip: "collection",
    limits: { maxDownloadBytes: 100 * 1024 * 1024, maxInflatedBytes: 512 * 1024 * 1024 },
    pacing: { [host]: { rps: 1 } },
    publishable: (candidate) => isPublishable(candidate.license),
    parseLocator,
    collections: async () => [host],
    async *enumerate(collection, cursor, ctx) {
      if (collection !== host)
        throw new Error(`this Dataverse adapter reads ${host}, not ${collection}`);
      let { index, start } = startOf(cursor, names);
      for (; index < partitions.length; index++, start = 0) {
        const partition = partitions[index];
        if (partition === undefined) break;
        let total: number | undefined;
        for (;;) {
          const query = {
            host,
            metadataSource,
            filter: partition.filter,
            start,
            perPage: pageSize,
          };
          const page = await searchPage(query, ctx, searchOptions);
          total ??= page.total;
          if (audit && (page.total !== total || start + page.items.length > total)) {
            throw new Error("Dataverse partition count changed during the audit. Retry the scan.");
          }
          if (page.items.length === 0) break;
          const after = start + page.items.length;
          const following = names[index + 1];
          const next: Cursor | null =
            after < page.total
              ? { partition: partition.name, start: after }
              : following === undefined
                ? null
                : { partition: following, start: 0 };
          const candidates = page.items.flatMap(
            (item) => candidateOf(item, partition.license, host) ?? [],
          );
          yield {
            candidates: audit ? candidates : uniqueByKey(candidates),
            cursor: next === null ? null : formatCursor(next),
          };
          if (after >= page.total) break;
          start = after;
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
              detail: `Dataverse lists file ${candidate.itemKey} at ${declared} bytes, over the ${cap} byte limit`,
              sizeBytes: declared,
            };
          }
          let refusal: Refusal | null = null;
          const http: Http = async (url, init) => {
            const response = await ctx.http(url, init);
            refusal = REFUSED.has(response.status) ? await refusalOf(response) : null;
            return response;
          };
          const url = accessUrl(candidate.locator.host, candidate.locator.file_id);
          try {
            const outcome = await fetchDocxObject(url, candidate, { ...ctx, http }, fetchOptions);
            return explained(outcome, refusal, candidate);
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

export const dataverse = defineSource(dataverseAdapter());

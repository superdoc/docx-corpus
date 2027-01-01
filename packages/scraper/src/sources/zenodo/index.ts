import { fetchDocxObject, fetchObject, type ObjectFetchOptions } from "../../fetchers/object";
import { parseRetryAfter } from "../../pacing";
import { sleep as realSleep } from "../../retry";
import {
  type Candidate,
  defineSource,
  type FetchOutcome,
  type Preparation,
  type SourceAdapter,
  type SourceContext,
} from "../types";
import { carryDeletions, loadDeletions, type RecordIds, writeDeletions } from "./deletions";
import {
  DELETIONS_DUMP,
  DumpError,
  EXPORTER,
  type Export,
  gunzip,
  headExports,
  RECORDS_DUMP,
  type StreamOptions,
  tarFiles,
  verifiedBytes,
} from "./dump";
import {
  COLLECTION,
  candidateFor,
  parseLocator,
  readRecord,
  type Skip,
  type ZenodoLocator,
} from "./records";
import {
  defaultIndex,
  deletionsName,
  formatCursor,
  HEAD,
  headVersion,
  INDEX_HELP,
  type Manifest,
  manifestName,
  parseCursor,
  parseManifest,
  requireIndex,
  shardName,
  type ZenodoIndex,
} from "./shards";

export type { ZenodoLocator } from "./records";

export const HOST = "zenodo.org";
export const LOW_REMAINING = 10;
const RESET_FALLBACK_MS = 60_000;
const GC_RECORDS = 200_000;

export interface ZenodoOptions {
  index?: (ctx: SourceContext) => ZenodoIndex | null;
  shardSize?: number;
  concurrency?: number;
  now?: () => number;
  stream?: Partial<StreamOptions>;
  fetch?: Pick<ObjectFetchOptions, "attempts" | "sleep">;
}

export function watchRateLimit(ctx: SourceContext, now: () => number): SourceContext {
  return {
    ...ctx,
    async http(url, init) {
      const response = await ctx.http(url, init);
      const remaining = Number(response.headers.get("x-ratelimit-remaining") ?? Number.NaN);
      if (Number.isFinite(remaining) && remaining < LOW_REMAINING) {
        const reset = Number(response.headers.get("x-ratelimit-reset") ?? Number.NaN);
        const wait =
          Number.isFinite(reset) && reset > 0
            ? reset * 1000 - now()
            : (parseRetryAfter(response.headers.get("retry-after"), now()) ?? RESET_FALLBACK_MS);
        ctx.pacer.limiter(url).retryAfter(wait);
      }
      return response;
    },
  };
}

const DOCX = [0x64, 0x6f, 0x63, 0x78];

export function mentionsDocx(bytes: Uint8Array): boolean {
  for (let at = bytes.indexOf(0x2e); at !== -1; at = bytes.indexOf(0x2e, at + 1)) {
    if (DOCX.every((letter, i) => ((bytes[at + 1 + i] ?? 0) | 0x20) === letter)) return true;
  }
  return false;
}

async function drain(source: AsyncIterable<Uint8Array>): Promise<number> {
  let bytes = 0;
  for await (const chunk of source) bytes += chunk.length;
  return bytes;
}

async function exportsOf(ctx: SourceContext, options: ObjectFetchOptions) {
  const response = await fetchObject(EXPORTER, ctx, {
    ...options,
    headers: { Accept: "application/json" },
  });
  if (response.kind !== "bytes") {
    const detail = response.kind === "failed" ? response.detail : "the listing is too large";
    throw new DumpError(`could not list Zenodo's exports: ${detail}`);
  }
  let listing: unknown;
  try {
    listing = JSON.parse(new TextDecoder().decode(response.bytes));
  } catch {
    throw new DumpError("Zenodo's export listing is not JSON");
  }
  return headExports(listing);
}

interface ShardRun {
  dump: Export;
  isDeleted: (recid: string) => boolean;
  index: ZenodoIndex;
  shardSize: number;
  stream: StreamOptions;
  ctx: SourceContext;
}

async function writeShards({
  dump,
  isDeleted,
  index,
  shardSize,
  stream,
  ctx,
}: ShardRun): Promise<Pick<Manifest, "shards" | "candidates" | "records" | "skipped">> {
  const snapshot = { version_id: dump.versionId, created: dump.created };
  const skipped: Partial<Record<Skip, number>> = {};
  const skip = (why: Skip) => {
    skipped[why] = (skipped[why] ?? 0) + 1;
  };
  let lines: string[] = [];
  let shards = 0;
  let candidates = 0;
  let records = 0;
  const flush = async () => {
    if (lines.length === 0) return;
    await index.write(shardName(dump.versionId, shards), lines.join(""));
    shards++;
    lines = [];
  };
  const inflated = gunzip(verifiedBytes(dump, ctx, stream));
  for await (const file of tarFiles(inflated)) {
    records++;
    if (records % GC_RECORDS === 0) Bun.gc(true);
    if (!mentionsDocx(file.body)) {
      skip("no-docx");
      continue;
    }
    let value: unknown;
    try {
      value = JSON.parse(new TextDecoder().decode(file.body));
    } catch {
      skip("unreadable");
      continue;
    }
    const reading = readRecord(value, snapshot);
    if (reading.kind === "skip") {
      skip(reading.skip);
      continue;
    }
    if (reading.locators.some((locator) => isDeleted(locator.recid))) {
      skip("deleted");
      continue;
    }
    for (const locator of reading.locators) {
      lines.push(`${JSON.stringify(locator)}\n`);
      candidates++;
      if (lines.length >= shardSize) await flush();
    }
  }
  await drain(inflated);
  await flush();
  return { shards, candidates, records, skipped };
}

interface PrepareOptions {
  shardSize: number;
  stream: StreamOptions;
  fetch: ObjectFetchOptions;
}

async function headManifest(index: ZenodoIndex): Promise<Manifest | null> {
  const version = await headVersion(index);
  return version === null ? null : parseManifest(await index.read(manifestName(version)));
}

async function prepareSnapshot(
  index: ZenodoIndex,
  ctx: SourceContext,
  { shardSize, stream, fetch }: PrepareOptions,
): Promise<Preparation> {
  const heads = await exportsOf(ctx, fetch);
  const dump = heads.get(RECORDS_DUMP);
  if (dump === undefined) return { ready: false, reason: "Zenodo lists no records-json dump" };
  const head = JSON.stringify({ version_id: dump.versionId });
  const deletionsDump = heads.get(DELETIONS_DUMP);
  const saveDeletions = () =>
    writeDeletions(
      async function* () {
        if (deletionsDump) yield* gunzip(verifiedBytes(deletionsDump, ctx, stream));
      },
      () => index.writer(deletionsName(dump.versionId)),
    );
  const summaryOf = (deletions: RecordIds): Manifest["deletions"] =>
    deletionsDump
      ? {
          version_id: deletionsDump.versionId,
          created: deletionsDump.created,
          records: deletions.size,
        }
      : null;
  const saveManifest = (manifest: Manifest) =>
    index.write(manifestName(dump.versionId), `${JSON.stringify(manifest)}\n`);
  const prepared = parseManifest(await index.read(manifestName(dump.versionId)));
  if (prepared !== null) {
    if (deletionsDump && deletionsDump.versionId !== prepared.deletions?.version_id) {
      await saveManifest({ ...prepared, deletions: summaryOf(await saveDeletions()) });
    }
    if ((await headVersion(index)) !== dump.versionId) await index.write(HEAD, head);
    return { ready: true };
  }
  const last = deletionsDump ? null : await headManifest(index);
  const carried = last === null ? null : await carryDeletions(index, last, dump.versionId);
  const saved = carried === null ? await saveDeletions() : null;
  const isDeleted = (recid: string) => saved?.has(recid) ?? carried?.reasonFor(recid) !== undefined;
  const written = await writeShards({ dump, isDeleted, index, shardSize, stream, ctx });
  const manifest: Manifest = {
    version_id: dump.versionId,
    created: dump.created,
    md5: dump.md5,
    ...written,
    deletions: saved === null ? (last?.deletions ?? null) : summaryOf(saved),
    prepared_at: new Date().toISOString(),
  };
  await saveManifest(manifest);
  await index.write(HEAD, head);
  return { ready: true };
}

function parseShard(text: string, name: string): Candidate<ZenodoLocator>[] {
  return text
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => {
      let value: unknown;
      try {
        value = JSON.parse(line);
      } catch {
        value = null;
      }
      const locator = parseLocator(value);
      if (locator === null) throw new Error(`${name} has a line that is not a Zenodo locator`);
      return candidateFor(locator);
    });
}

export function zenodoAdapter({
  index: indexOf = defaultIndex,
  shardSize = 1000,
  concurrency = 1,
  now = Date.now,
  stream: streamOptions = {},
  fetch: fetchOptions = {},
}: ZenodoOptions = {}): SourceAdapter<ZenodoLocator> {
  const stream: StreamOptions = {
    attempts: 8,
    idleTimeoutMs: 120_000,
    sleep: realSleep,
    ...streamOptions,
  };
  return {
    id: "zenodo",
    name: "Zenodo",
    enumeratorVersion: 1,
    urlSkip: "source",
    limits: { maxDownloadBytes: 100 * 1024 * 1024, maxInflatedBytes: 512 * 1024 * 1024 },
    pacing: { [HOST]: { rps: 1 / 3 } },
    publishable: (candidate) => candidate.license?.id != null,
    parseLocator,
    collections: async () => [COLLECTION],
    async prepare(collection, ctx) {
      if (collection !== COLLECTION) {
        return { ready: false, reason: `Zenodo has no collection ${collection}` };
      }
      const index = indexOf(ctx);
      if (index === null) return { ready: false, reason: INDEX_HELP };
      try {
        return await prepareSnapshot(index, watchRateLimit(ctx, now), {
          shardSize,
          stream,
          fetch: fetchOptions,
        });
      } catch (err) {
        if (err instanceof DumpError) return { ready: false, reason: err.message };
        if (ctx.signal.aborted) {
          return { ready: false, reason: "stopped before the Zenodo snapshot was prepared" };
        }
        throw err;
      }
    },
    async deletions(ctx) {
      const index = requireIndex(indexOf(ctx));
      const manifest = await headManifest(index);
      const loaded = manifest === null ? null : await loadDeletions(index, manifest);
      if (loaded === null) return null;
      return { reasonFor: (itemKey) => loaded.reasonFor(itemKey.split(":")[0] ?? "") };
    },
    async *enumerate(collection, cursor, ctx) {
      if (collection !== COLLECTION) throw new Error(`Zenodo has no collection ${collection}`);
      const index = requireIndex(indexOf(ctx));
      const start = cursor === null ? null : parseCursor(cursor);
      if (cursor !== null && start === null) throw new Error(`bad Zenodo cursor ${cursor}`);
      const version = start?.version ?? (await headVersion(index));
      if (version === null) throw new Error("no Zenodo snapshot is prepared yet");
      const manifest = parseManifest(await index.read(manifestName(version)));
      if (manifest === null) throw new Error(`Zenodo snapshot ${version} is not prepared`);
      for (let shard = start?.shard ?? 0; shard < manifest.shards; shard++) {
        const name = shardName(version, shard);
        const text = await index.read(name);
        if (text === null) throw new Error(`${name} is missing`);
        const next =
          shard + 1 < manifest.shards ? formatCursor({ version, shard: shard + 1 }) : null;
        yield { candidates: parseShard(text, name), cursor: next };
      }
    },
    open(ctx) {
      const cap = ctx.limits.maxDownloadBytes;
      const watched = watchRateLimit(ctx, now);
      return {
        concurrency,
        async fetch(candidate, signal): Promise<FetchOutcome> {
          const declared = candidate.locator.size;
          if (declared > cap) {
            return {
              kind: "invalid",
              reason: "invalid_too_large",
              detail: `Zenodo lists ${candidate.itemKey} at ${declared} bytes, over the ${cap} byte limit`,
              sizeBytes: declared,
            };
          }
          try {
            return await fetchDocxObject(candidate.locator.url, candidate, watched, fetchOptions);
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

export const zenodo = defineSource(zenodoAdapter());

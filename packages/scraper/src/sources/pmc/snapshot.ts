import { gunzipSync, gzipSync } from "node:zlib";
import {
  ConfigError,
  createLocalStorage,
  createR2Storage,
  type Storage,
} from "@docx-corpus/shared";
import { isRecord } from "@docx-corpus/shared/is-record";
import type { ObjectFetchOptions } from "../../fetchers/object";
import type { SourceContext } from "../types";
import {
  INVENTORY_DATE,
  inflated,
  InventoryError,
  type InventoryFile,
  inventoryTime,
  latestInventory,
  pmcidOf,
  readInventoryFile,
  readInventoryManifest,
  readRows,
  VERSION_LIMIT,
  versionKey,
  VersionList,
  versionName,
  versionOf,
} from "./bucket";

export const INDEX_PREFIX = "pmc-index/v1/";
export const HEAD = "head.json";
const DAY_MS = 24 * 60 * 60_000;
export const MIN_SHARE = 0.9;
const LINE = /^PMC([1-9]\d{0,8})((?: [1-9]\d{0,4})+)$/;

export interface PmcIndex {
  read(name: string): Promise<Uint8Array | null>;
  write(name: string, content: Uint8Array | string): Promise<void>;
}

export function storageIndex(storage: Pick<Storage, "read" | "write">): PmcIndex {
  return {
    read: (name) => storage.read(`${INDEX_PREFIX}${name}`),
    write: (name, content) => storage.write(`${INDEX_PREFIX}${name}`, content),
  };
}

export function memoryIndex(): PmcIndex & { files: Map<string, Uint8Array> } {
  const files = new Map<string, Uint8Array>();
  return {
    files,
    read: async (name) => files.get(name) ?? null,
    write: async (name, content) => {
      files.set(name, typeof content === "string" ? new TextEncoder().encode(content) : content);
    },
  };
}

export const INDEX_HELP =
  "PMC's article shards need a home: set PMC_INDEX_DIR to a local directory, " +
  "or PMC_INDEX=r2 with R2 credentials";

export function defaultIndex(ctx: SourceContext): PmcIndex | null {
  const dir = ctx.env["PMC_INDEX_DIR"];
  if (dir !== undefined && dir !== "") return storageIndex(createLocalStorage(dir));
  if (ctx.env["PMC_INDEX"] === "r2" && ctx.r2) return storageIndex(createR2Storage(ctx.r2));
  return null;
}

export function requireIndex(index: PmcIndex | null): PmcIndex {
  if (index === null) throw new ConfigError(INDEX_HELP);
  return index;
}

export const shardName = (date: string, shard: number): string =>
  `${date}/shard-${String(shard).padStart(5, "0")}.txt.gz`;

export const manifestName = (date: string): string => `${date}/manifest.json`;

export const removedName = (date: string): string => `${date}/removed.txt.gz`;

export const relistedName = (date: string): string => `${date}/relisted.txt.gz`;

export interface Snapshot {
  inventory_date: string;
  inventory_created: string;
  inventory_files: InventoryFile[];
  shard_size: number;
  shards: number;
  articles: number;
  versions: number;
  unreadable: number;
  previous: string | null;
  removed: number;
  relisted: number;
  prepared_at: string;
}

export interface ArticleVersions {
  pmcid: number;
  versions: number[];
}

export interface Cursor {
  date: string;
  shard: number;
}

const count = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const isDate = (value: unknown): value is string =>
  typeof value === "string" && INVENTORY_DATE.test(value);

function jsonOf(bytes: Uint8Array | null): unknown {
  if (bytes === null) return null;
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
}

function filesOf(value: unknown): InventoryFile[] | null {
  if (!Array.isArray(value)) return null;
  const files: InventoryFile[] = [];
  for (const file of value) {
    if (!isRecord(file)) return null;
    const { key, size, md5 } = file;
    if (typeof key !== "string" || !count(size) || typeof md5 !== "string") return null;
    files.push({ key, size, md5 });
  }
  return files;
}

export function parseSnapshot(bytes: Uint8Array | null): Snapshot | null {
  const value = jsonOf(bytes);
  if (!isRecord(value)) return null;
  const { inventory_date, inventory_created, shard_size, shards, articles, versions } = value;
  const { unreadable, previous, removed, relisted = 0, prepared_at } = value;
  const inventoryFiles = filesOf(value["inventory_files"]);
  if (!isDate(inventory_date) || typeof inventory_created !== "string") return null;
  if (inventoryFiles === null || !count(shard_size) || shard_size < 1 || !count(shards))
    return null;
  if (!count(articles) || !count(versions) || !count(unreadable) || !count(removed)) return null;
  if (!count(relisted)) return null;
  if (!(previous === null || isDate(previous)) || typeof prepared_at !== "string") return null;
  return {
    inventory_date,
    inventory_created,
    inventory_files: inventoryFiles,
    shard_size,
    shards,
    articles,
    versions,
    unreadable,
    previous,
    removed,
    relisted,
    prepared_at,
  };
}

export async function headDate(index: PmcIndex): Promise<string | null> {
  const value = jsonOf(await index.read(HEAD));
  const date = isRecord(value) ? value["inventory_date"] : undefined;
  return isDate(date) ? date : null;
}

export async function snapshotOf(index: PmcIndex, date: string): Promise<Snapshot | null> {
  const snapshot = parseSnapshot(await index.read(manifestName(date)));
  return snapshot?.inventory_date === date ? snapshot : null;
}

export const formatCursor = (cursor: Cursor): string => JSON.stringify(cursor);

export function parseCursor(value: string): Cursor | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const { date, shard } = parsed;
  return isDate(date) && count(shard) ? { date, shard } : null;
}

export function encodeShard(articles: readonly ArticleVersions[]): Uint8Array {
  const text = articles.map(({ pmcid, versions }) => `PMC${pmcid} ${versions.join(" ")}\n`);
  return gzipSync(text.join(""));
}

export function decodeShard(bytes: Uint8Array, name: string): ArticleVersions[] {
  let text: string;
  try {
    text = new TextDecoder().decode(gunzipSync(bytes));
  } catch {
    throw new Error(`${name} is not valid gzip`);
  }
  return text
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => {
      const parts = LINE.exec(line);
      if (parts === null) throw new Error(`${name} has a line that is not a PMC article`);
      return { pmcid: Number(parts[1]), versions: (parts[2] ?? "").trim().split(" ").map(Number) };
    });
}

export function* articlesOf(keys: Iterable<number>): Generator<ArticleVersions> {
  let current: ArticleVersions | null = null;
  for (const key of keys) {
    const pmcid = pmcidOf(key);
    if (current !== null && current.pmcid !== pmcid) {
      yield current;
      current = null;
    }
    current ??= { pmcid, versions: [] };
    current.versions.push(versionOf(key));
  }
  if (current !== null) yield current;
}

export async function* versionsOf(index: PmcIndex, snapshot: Snapshot): AsyncGenerator<number> {
  let last = -1;
  for (let shard = 0; shard < snapshot.shards; shard++) {
    const name = shardName(snapshot.inventory_date, shard);
    const bytes = await index.read(name);
    if (bytes === null) throw new Error(`${name} is missing`);
    for (const { pmcid, versions } of decodeShard(bytes, name)) {
      for (const version of versions) {
        const key = pmcid * VERSION_LIMIT + version;
        if (key <= last) throw new Error(`${name} lists PMC${pmcid}.${version} out of order`);
        last = key;
        yield key;
      }
    }
  }
}

export async function removedVersions(
  before: AsyncIterable<number> | Iterable<number>,
  after: Iterable<number>,
): Promise<number[]> {
  const removed: number[] = [];
  const later = after[Symbol.iterator]();
  let next = later.next();
  for await (const key of before) {
    while (next.done !== true && next.value < key) next = later.next();
    if (next.done === true || next.value !== key) removed.push(key);
  }
  return removed;
}

export const encodeRemoved = (keys: readonly number[]): Uint8Array =>
  gzipSync(keys.map((key) => `${versionName(key)}\n`).join(""));

export function decodeRemoved(bytes: Uint8Array): string[] {
  return new TextDecoder()
    .decode(gunzipSync(bytes))
    .split("\n")
    .filter((line) => /^PMC[1-9]\d{0,8}\.[1-9]\d{0,4}$/.test(line));
}

async function savedVersions(index: PmcIndex, name: string, expected: number, what: string) {
  const bytes = await index.read(name);
  const versions = bytes === null ? [] : decodeRemoved(bytes);
  if (versions.length !== expected) {
    const found = bytes === null ? "is missing" : `lists ${versions.length}`;
    throw new Error(
      `${name} ${found}, but its manifest counts ${expected} ${what} article versions`,
    );
  }
  return versions;
}

export async function loadRemovals(index: PmcIndex): Promise<Map<string, string>> {
  const removals = new Map<string, string>();
  const relisted = new Set<string>();
  const seen = new Set<string>();
  for (let date = await headDate(index); date !== null && !seen.has(date);) {
    seen.add(date);
    const snapshot = await snapshotOf(index, date);
    if (snapshot === null) throw new Error(`PMC inventory ${date} has no readable manifest`);
    const gone = await savedVersions(index, removedName(date), snapshot.removed, "removed");
    for (const version of gone) {
      if (!removals.has(version) && !relisted.has(version)) removals.set(version, date);
    }
    if (snapshot.relisted > 0) {
      const back = await savedVersions(index, relistedName(date), snapshot.relisted, "relisted");
      for (const version of back) relisted.add(version);
    }
    date = snapshot.previous;
  }
  return removals;
}

async function relistedVersions(index: PmcIndex, listed: Iterable<number>): Promise<number[]> {
  const gone = [...(await loadRemovals(index)).keys()].map(versionKey).sort((a, b) => a - b);
  const still = new Set(await removedVersions(gone, listed));
  return gone.filter((key) => !still.has(key));
}

export interface PrepareOptions {
  shardSize: number;
  maxAgeDays: number;
  now: () => number;
  fetch: ObjectFetchOptions;
}

async function readFile(
  file: InventoryFile,
  into: VersionList,
  ctx: SourceContext,
  fetch: ObjectFetchOptions,
): Promise<number> {
  const bytes = await readInventoryFile(file, ctx, fetch);
  return readRows(inflated(file, bytes, ctx.limits.maxInflatedBytes), into);
}

async function setHead(index: PmcIndex, date: string): Promise<void> {
  if ((await headDate(index)) !== date) {
    await index.write(HEAD, `${JSON.stringify({ inventory_date: date })}\n`);
  }
}

export async function prepareSnapshot(
  index: PmcIndex,
  ctx: SourceContext,
  { shardSize, maxAgeDays, now, fetch }: PrepareOptions,
): Promise<string | null> {
  const head = await headDate(index);
  const current = head === null ? null : await snapshotOf(index, head);
  if (current !== null && now() - inventoryTime(current.inventory_date) < maxAgeDays * DAY_MS) {
    return current.inventory_date;
  }
  const date = await latestInventory(ctx, fetch);
  if (date === null) return null;
  if ((await snapshotOf(index, date)) !== null) {
    await setHead(index, date);
    return date;
  }
  const manifest = await readInventoryManifest(date, ctx, fetch);
  const list = new VersionList();
  let unreadable = 0;
  for (const file of manifest.files) {
    ctx.signal.throwIfAborted();
    unreadable += await readFile(file, list, ctx, fetch);
    Bun.gc(true);
  }
  const versions = list.count();
  if (versions === 0) {
    throw new InventoryError(`the ${date} inventory lists no article versions it could read`);
  }
  const previous = current !== null && current.inventory_date < date ? current : null;
  if (previous !== null && versions < previous.versions * MIN_SHARE) {
    throw new InventoryError(
      `the ${date} inventory lists ${versions} article versions, under ${MIN_SHARE * 100}% ` +
        `of the ${previous.versions} in ${previous.inventory_date}, so it looks partial`,
    );
  }
  let shards = 0;
  let articles = 0;
  let batch: ArticleVersions[] = [];
  const flush = async () => {
    if (batch.length === 0) return;
    ctx.signal.throwIfAborted();
    await index.write(shardName(date, shards), encodeShard(batch));
    shards++;
    batch = [];
  };
  for (const article of articlesOf(list.unique())) {
    batch.push(article);
    articles++;
    if (batch.length >= shardSize) await flush();
  }
  await flush();
  const removed =
    previous === null ? [] : await removedVersions(versionsOf(index, previous), list.unique());
  await index.write(removedName(date), encodeRemoved(removed));
  const relisted = previous === null ? [] : await relistedVersions(index, list.unique());
  if (relisted.length > 0) await index.write(relistedName(date), encodeRemoved(relisted));
  const snapshot: Snapshot = {
    inventory_date: date,
    inventory_created: manifest.created,
    inventory_files: manifest.files,
    shard_size: shardSize,
    shards,
    articles,
    versions,
    unreadable,
    previous: previous?.inventory_date ?? null,
    removed: removed.length,
    relisted: relisted.length,
    prepared_at: new Date(now()).toISOString(),
  };
  await index.write(manifestName(date), `${JSON.stringify(snapshot)}\n`);
  await setHead(index, date);
  return date;
}

export const latestVersion = (article: ArticleVersions): number =>
  article.versions.reduce((max, version) => Math.max(max, version), 0);

import { createHash } from "node:crypto";
import { createGunzip } from "node:zlib";
import { isRecord } from "@docx-corpus/shared/is-record";
import { fetchObject, type ObjectFetchOptions } from "../../fetchers/object";
import type { DownloadLimits, SourceContext } from "../types";

export const BUCKET = "pmc-oa-opendata";
export const HOST = `${BUCKET}.s3.amazonaws.com`;
export const BASE = `https://${HOST}/`;
export const INVENTORY_PREFIX = `inventory-reports/${BUCKET}/metadata/`;
export const INVENTORY_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}Z$/;
export const FILE_SCHEMA = "Bucket, Key, LastModifiedDate, ETag";
export const VERSION_LIMIT = 65_536;

const INVENTORY_TIMEOUT_MS = 15 * 60_000;
const SMALL_OBJECT_BYTES = 4 * 1024 * 1024;
const MD5 = /^[0-9a-f]{32}$/;
const ROW = /^"([^"]*)","([^"]*)","([^"]*)","([^"]*)"$/;
const METADATA_KEY = /^metadata\/PMC([1-9]\d{0,8})\.([1-9]\d{0,4})\.json$/;

export class InventoryError extends Error {}

export const objectUrl = (key: string): string =>
  `${BASE}${key.split("/").map(encodeURIComponent).join("/")}`;

export const listingUrl = (): string =>
  `${BASE}?list-type=2&prefix=${encodeURIComponent(INVENTORY_PREFIX)}&delimiter=%2F`;

export const manifestKey = (date: string): string => `${INVENTORY_PREFIX}${date}/manifest.json`;

export const checksumKey = (date: string): string => `${INVENTORY_PREFIX}${date}/manifest.checksum`;

export const metadataKey = (pmcid: number, version: number): string =>
  `metadata/PMC${pmcid}.${version}.json`;

export interface InventoryFile {
  key: string;
  size: number;
  md5: string;
}

export interface InventoryManifest {
  date: string;
  created: string;
  files: InventoryFile[];
}

const md5Of = (bytes: Uint8Array): string => createHash("md5").update(bytes).digest("hex");

export function inventoryDates(xml: string): string[] {
  if (/<IsTruncated>\s*true\s*<\/IsTruncated>/.test(xml)) {
    throw new InventoryError("the inventory listing is truncated");
  }
  const dates = new Set<string>();
  for (const [, prefix = ""] of xml.matchAll(
    /<CommonPrefixes>\s*<Prefix>([^<]*)<\/Prefix>\s*<\/CommonPrefixes>/g,
  )) {
    if (!prefix.startsWith(INVENTORY_PREFIX) || !prefix.endsWith("/")) continue;
    const date = prefix.slice(INVENTORY_PREFIX.length, -1);
    if (INVENTORY_DATE.test(date)) dates.add(date);
  }
  return [...dates].sort();
}

export function inventoryTime(date: string): number {
  const parts = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})Z$/.exec(date);
  return parts === null ? Number.NaN : Date.parse(`${parts[1]}T${parts[2]}:${parts[3]}:00Z`);
}

function fileOf(value: unknown): InventoryFile | null {
  if (!isRecord(value)) return null;
  const { key, size, MD5checksum: md5 } = value;
  if (typeof key !== "string" || !key.startsWith(`${INVENTORY_PREFIX}data/`)) return null;
  if (!key.endsWith(".csv.gz") || key.includes("..")) return null;
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size <= 0) return null;
  if (typeof md5 !== "string" || !MD5.test(md5)) return null;
  return { key, size, md5 };
}

export function parseInventoryManifest(text: string, date: string): InventoryManifest | string {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return "the inventory manifest is not JSON";
  }
  if (!isRecord(value)) return "the inventory manifest is not a JSON object";
  const { sourceBucket, fileFormat, fileSchema, creationTimestamp, files } = value;
  if (sourceBucket !== BUCKET) return `the inventory manifest is for ${String(sourceBucket)}`;
  if (fileFormat !== "CSV") return `the inventory is ${String(fileFormat)}, not CSV`;
  if (
    typeof fileSchema !== "string" ||
    fileSchema.replace(/\s/g, "") !== FILE_SCHEMA.replace(/\s/g, "")
  ) {
    return `the inventory has columns ${String(fileSchema)}, not ${FILE_SCHEMA}`;
  }
  const created = typeof creationTimestamp === "string" ? Number(creationTimestamp) : Number.NaN;
  if (!Number.isSafeInteger(created) || created <= 0) {
    return "the inventory manifest has no creation time";
  }
  if (!Array.isArray(files) || files.length === 0) return "the inventory manifest lists no files";
  const parsed = files.map(fileOf);
  const valid = parsed.filter((file): file is InventoryFile => file !== null);
  if (valid.length !== parsed.length) return "the inventory manifest lists a file it cannot read";
  return { date, created: new Date(created).toISOString(), files: valid };
}

export function checksumMatches(checksum: string, manifest: Uint8Array): boolean {
  const listed = checksum.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
  return MD5.test(listed) && listed === md5Of(manifest);
}

export class VersionList {
  private readonly runs: Float64Array[] = [];
  private run: Float64Array;
  private used = 0;
  private sorted = false;

  constructor(private readonly runSize = 1 << 20) {
    this.run = new Float64Array(runSize);
  }

  push(pmcid: number, version: number): void {
    if (this.used === this.run.length) {
      this.runs.push(this.run);
      this.run = new Float64Array(this.runSize);
      this.used = 0;
    }
    this.run[this.used++] = pmcid * VERSION_LIMIT + version;
    this.sorted = false;
  }

  *unique(): Generator<number> {
    const runs = [...this.runs, this.run.subarray(0, this.used)];
    if (!this.sorted) for (const run of runs) run.sort();
    this.sorted = true;
    const at = runs.map(() => 0);
    let last = -1;
    for (;;) {
      let next = -1;
      let min = Number.POSITIVE_INFINITY;
      for (let r = 0; r < runs.length; r++) {
        const key = runs[r]?.[at[r] ?? 0];
        if (key !== undefined && key < min) {
          min = key;
          next = r;
        }
      }
      if (next === -1) return;
      at[next] = (at[next] ?? 0) + 1;
      if (min !== last) yield (last = min);
    }
  }

  count(): number {
    let n = 0;
    for (const _ of this.unique()) n++;
    return n;
  }
}

export const pmcidOf = (key: number): number => Math.floor(key / VERSION_LIMIT);
export const versionOf = (key: number): number => key % VERSION_LIMIT;
export const versionName = (key: number): string => `PMC${pmcidOf(key)}.${versionOf(key)}`;
export function versionKey(name: string): number {
  const [pmcid, version] = name.slice("PMC".length).split(".").map(Number);
  return (pmcid ?? Number.NaN) * VERSION_LIMIT + (version ?? Number.NaN);
}

function readRow(line: string, into: VersionList): boolean {
  const row = line.endsWith("\r") ? line.slice(0, -1) : line;
  if (row === "") return true;
  const cells = ROW.exec(row);
  const key = cells?.[1] === BUCKET ? METADATA_KEY.exec(cells[2] ?? "") : null;
  const pmcid = Number(key?.[1]);
  const version = Number(key?.[2]);
  if (!Number.isSafeInteger(pmcid) || !Number.isSafeInteger(version) || version >= VERSION_LIMIT) {
    return false;
  }
  into.push(pmcid, version);
  return true;
}

export async function readRows(
  source: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
  into: VersionList,
): Promise<number> {
  const decoder = new TextDecoder();
  let unreadable = 0;
  let rest: string[] = [];
  const take = (text: string, last: boolean) => {
    if (!last && !text.includes("\n")) {
      rest.push(text);
      return;
    }
    const lines = (rest.join("") + text).split("\n");
    rest = last ? [] : [lines.pop() ?? ""];
    for (const line of lines) if (!readRow(line, into)) unreadable++;
  };
  for await (const chunk of source) take(decoder.decode(chunk, { stream: true }), false);
  take(decoder.decode(), true);
  return unreadable;
}

const withLimits = (ctx: SourceContext, limits: Partial<DownloadLimits>): SourceContext => ({
  ...ctx,
  limits: { ...ctx.limits, ...limits },
});

export async function readSmallObject(
  key: string,
  ctx: SourceContext,
  options: ObjectFetchOptions,
): Promise<Uint8Array | null> {
  const response = await fetchObject(
    objectUrl(key),
    withLimits(ctx, { maxDownloadBytes: SMALL_OBJECT_BYTES }),
    options,
  );
  switch (response.kind) {
    case "bytes":
      return response.bytes;
    case "too_large":
      throw new InventoryError(`${key} is over ${SMALL_OBJECT_BYTES} bytes`);
    case "failed":
      if (response.reason === "warc_not_found") return null;
      throw new InventoryError(`could not read ${key}: ${response.detail}`);
  }
}

export async function latestInventory(
  ctx: SourceContext,
  options: ObjectFetchOptions,
): Promise<string | null> {
  const response = await fetchObject(
    listingUrl(),
    withLimits(ctx, { maxDownloadBytes: SMALL_OBJECT_BYTES }),
    options,
  );
  if (response.kind !== "bytes") {
    const detail = response.kind === "failed" ? response.detail : "the listing is too large";
    throw new InventoryError(`could not list the PMC inventories: ${detail}`);
  }
  return inventoryDates(new TextDecoder().decode(response.bytes)).at(-1) ?? null;
}

export async function readInventoryManifest(
  date: string,
  ctx: SourceContext,
  options: ObjectFetchOptions,
): Promise<InventoryManifest> {
  const bytes = await readSmallObject(manifestKey(date), ctx, options);
  if (bytes === null) throw new InventoryError(`the ${date} inventory has no manifest.json`);
  const checksum = await readSmallObject(checksumKey(date), ctx, options);
  if (checksum === null) throw new InventoryError(`the ${date} inventory has no manifest.checksum`);
  if (!checksumMatches(new TextDecoder().decode(checksum), bytes)) {
    throw new InventoryError(`the ${date} manifest.json does not match its manifest.checksum`);
  }
  const manifest = parseInventoryManifest(new TextDecoder().decode(bytes), date);
  if (typeof manifest === "string") throw new InventoryError(`${date}: ${manifest}`);
  return manifest;
}

export async function readInventoryFile(
  file: InventoryFile,
  ctx: SourceContext,
  options: ObjectFetchOptions,
): Promise<Uint8Array> {
  const { maxDownloadBytes } = ctx.limits;
  if (file.size > maxDownloadBytes) {
    throw new InventoryError(
      `${file.key} is listed at ${file.size} bytes, over the ${maxDownloadBytes} byte limit`,
    );
  }
  const response = await fetchObject(
    objectUrl(file.key),
    withLimits(ctx, { maxDownloadBytes: file.size, timeoutMs: INVENTORY_TIMEOUT_MS }),
    options,
  );
  switch (response.kind) {
    case "failed":
      throw new InventoryError(`could not read ${file.key}: ${response.detail}`);
    case "too_large":
      throw new InventoryError(
        `${file.key} is longer than the ${file.size} bytes its manifest lists`,
      );
    case "bytes":
      break;
  }
  const { bytes } = response;
  if (bytes.length !== file.size) {
    throw new InventoryError(
      `${file.key} is ${bytes.length} bytes, but its manifest lists ${file.size}`,
    );
  }
  const md5 = md5Of(bytes);
  if (md5 !== file.md5) {
    throw new InventoryError(`${file.key} has MD5 ${md5}, but its manifest lists ${file.md5}`);
  }
  return bytes;
}

export async function* inflated(
  file: InventoryFile,
  bytes: Uint8Array,
  maxInflatedBytes: number,
): AsyncGenerator<Uint8Array> {
  const inflate = createGunzip({ chunkSize: 64 * 1024 });
  inflate.end(bytes);
  let total = 0;
  try {
    for await (const chunk of inflate) {
      if (!(chunk instanceof Uint8Array)) throw new Error("the gzip stream gave text");
      total += chunk.length;
      if (total > maxInflatedBytes) {
        throw new InventoryError(`${file.key} inflates past the ${maxInflatedBytes} byte limit`);
      }
      yield chunk;
    }
  } catch (err) {
    if (err instanceof InventoryError) throw err;
    const message = err instanceof Error ? err.message : String(err);
    throw new InventoryError(`${file.key} is not valid gzip: ${message}`);
  } finally {
    inflate.destroy();
  }
}

import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { isRecord } from "@docx-corpus/shared/is-record";
import { parseRetryAfter } from "../../pacing";
import { jitteredBackoff } from "../../retry";
import type { SourceContext } from "../types";
import { API } from "./records";

export const EXPORTER = `${API}/exporter`;
export const RECORDS_DUMP = "records-json.tar.gz";
export const DELETIONS_DUMP = "records-deleted.csv.gz";

export interface Export {
  name: string;
  versionId: string;
  created: string;
  size: number;
  md5: string;
  url: string;
}

export interface StreamOptions {
  attempts: number;
  idleTimeoutMs: number;
  sleep: (ms: number) => Promise<void>;
}

export class DumpError extends Error {}

export const VERSION = /^[0-9a-f-]{1,64}$/;
const MD5 = /^md5:([0-9a-f]{32})$/;
const BACKOFF = { baseMs: 2000, maxMs: 60_000 };
const BLOCK = 512;

function exportOf(name: string, value: unknown): Export | null {
  if (!isRecord(value) || value["is_head"] !== true) return null;
  const { version_id, created, size, checksum, links } = value;
  const md5 = typeof checksum === "string" ? MD5.exec(checksum)?.[1] : undefined;
  const url = isRecord(links) ? links["self"] : undefined;
  if (typeof version_id !== "string" || !VERSION.test(version_id)) return null;
  if (typeof created !== "string") return null;
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size <= 0) return null;
  if (md5 === undefined || typeof url !== "string" || !url.startsWith(`${EXPORTER}/`)) return null;
  return { name, versionId: version_id, created, size, md5, url };
}

export function headExports(listing: unknown): Map<string, Export> {
  const heads = new Map<string, Export>();
  if (!isRecord(listing)) return heads;
  for (const name of [RECORDS_DUMP, DELETIONS_DUMP]) {
    const versions = listing[name];
    const head = Array.isArray(versions)
      ? versions.map((version) => exportOf(name, version)).find((found) => found !== null)
      : undefined;
    if (head) heads.set(name, head);
  }
  return heads;
}

async function open(
  item: Export,
  offset: number,
  ctx: SourceContext,
): Promise<ReadableStreamDefaultReader<Uint8Array>> {
  const limiter = ctx.pacer.limiter(item.url);
  await limiter.acquire();
  const headers: Record<string, string> = { "User-Agent": ctx.userAgent };
  if (offset > 0) headers["Range"] = `bytes=${offset}-`;
  const response = await ctx.http(item.url, { headers, redirect: "follow", signal: ctx.signal });
  if (response.ok) limiter.reportSuccess();
  else {
    const wait = parseRetryAfter(response.headers.get("retry-after"));
    const throttled = response.status === 429 || response.status === 503;
    if (wait !== undefined && throttled) limiter.retryAfter(wait);
    limiter.reportError(response.status);
  }
  const expected = offset > 0 ? 206 : 200;
  const range = response.headers.get("content-range");
  const startsAt = offset > 0 ? /^bytes (\d+)-/.exec(range ?? "")?.[1] : "0";
  if (response.status !== expected || Number(startsAt) !== offset || response.body === null) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`HTTP ${response.status} for ${item.name} from byte ${offset}`);
  }
  return response.body.getReader();
}

async function readWithin(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  ms: number,
): ReturnType<ReadableStreamDefaultReader<Uint8Array>["read"]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const idle = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no bytes for ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([reader.read(), idle]);
  } finally {
    clearTimeout(timer);
  }
}

export async function* verifiedBytes(
  item: Export,
  ctx: SourceContext,
  { attempts, idleTimeoutMs, sleep }: StreamOptions,
): AsyncGenerator<Uint8Array> {
  const md5 = createHash("md5");
  let offset = 0;
  let failures = 0;
  while (offset < item.size) {
    ctx.signal.throwIfAborted();
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      reader = await open(item, offset, ctx);
      for (;;) {
        const { done, value } = await readWithin(reader, idleTimeoutMs);
        if (done) break;
        if (offset + value.length > item.size) throw new DumpError(`${item.name} is too long`);
        md5.update(value);
        offset += value.length;
        failures = 0;
        yield value;
      }
      if (offset < item.size) throw new Error(`${item.name} ended at byte ${offset}`);
    } catch (err) {
      await reader?.cancel().catch(() => {});
      if (err instanceof DumpError || ctx.signal.aborted) throw err;
      failures++;
      const message = err instanceof Error ? err.message : String(err);
      if (failures >= attempts) {
        throw new DumpError(`${item.name} failed ${failures} times in a row: ${message}`);
      }
      await sleep(jitteredBackoff(failures - 1, BACKOFF));
    }
  }
  const digest = md5.digest("hex");
  if (digest !== item.md5) {
    throw new DumpError(`${item.name} has MD5 ${digest}, but the exporter lists ${item.md5}`);
  }
}

const isZlibError = (err: unknown): err is Error =>
  err instanceof Error &&
  "code" in err &&
  typeof err.code === "string" &&
  err.code.startsWith("Z_");

export async function* gunzip(source: AsyncIterable<Uint8Array>): AsyncGenerator<Uint8Array> {
  const inflate = createGunzip();
  const piped = pipeline(Readable.from(source), inflate);
  piped.catch(() => {});
  try {
    for await (const chunk of inflate) {
      if (chunk instanceof Uint8Array) yield chunk;
    }
    await piped;
  } catch (err) {
    throw isZlibError(err) ? new DumpError(`the gzip stream is corrupt: ${err.message}`) : err;
  }
}

class ByteQueue {
  private chunks: Uint8Array[] = [];
  private length = 0;

  constructor(private readonly source: AsyncIterator<Uint8Array>) {}

  private async fill(n: number): Promise<boolean> {
    while (this.length < n) {
      const next = await this.source.next();
      if (next.done === true) return false;
      this.chunks.push(next.value);
      this.length += next.value.length;
    }
    return true;
  }

  async take(n: number): Promise<Uint8Array | null> {
    if (!(await this.fill(n))) return null;
    const out = new Uint8Array(n);
    let at = 0;
    while (at < n) {
      const head = this.chunks[0];
      if (head === undefined) break;
      const used = Math.min(head.length, n - at);
      out.set(head.subarray(0, used), at);
      at += used;
      if (used === head.length) this.chunks.shift();
      else this.chunks[0] = head.subarray(used);
    }
    this.length -= n;
    return out;
  }
}

function octal(header: Uint8Array, start: number, length: number): number {
  const first = header[start] ?? 0;
  if ((first & 0x80) !== 0) {
    let value = first & 0x7f;
    for (let i = 1; i < length; i++) value = value * 256 + (header[start + i] ?? 0);
    return value;
  }
  const digits = new TextDecoder()
    .decode(header.subarray(start, start + length))
    .replace(/[\0 ]+$/g, "")
    .trim();
  if (!/^[0-7]*$/.test(digits)) throw new DumpError(`bad tar number "${digits}"`);
  return digits === "" ? 0 : Number.parseInt(digits, 8);
}

const isZero = (block: Uint8Array) => block.every((byte) => byte === 0);

function headerSumMatches(header: Uint8Array): boolean {
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 32 : (header[i] ?? 0);
  return sum === octal(header, 148, 8);
}

export interface TarFile {
  name: string;
  body: Uint8Array;
}

export async function* tarFiles(source: AsyncIterable<Uint8Array>): AsyncGenerator<TarFile> {
  const queue = new ByteQueue(source[Symbol.asyncIterator]());
  for (;;) {
    const header = await queue.take(BLOCK);
    if (header === null) throw new DumpError("the tar stream ended without its end blocks");
    if (isZero(header)) return;
    if (!headerSumMatches(header)) throw new DumpError("a tar header has a bad checksum");
    const size = octal(header, 124, 12);
    const type = String.fromCharCode(header[156] ?? 0);
    const name = new TextDecoder().decode(header.subarray(0, 100)).replace(/\0.*$/s, "");
    const body = await queue.take(size);
    if (body === null) throw new DumpError(`the tar stream ended inside ${name}`);
    const padding = (BLOCK - (size % BLOCK)) % BLOCK;
    if (padding > 0 && (await queue.take(padding)) === null) {
      throw new DumpError(`the tar stream ended inside ${name}`);
    }
    if (type === "0" || type === "\0") yield { name, body };
  }
}

export async function* csvRows(source: AsyncIterable<Uint8Array>): AsyncGenerator<string[]> {
  const decoder = new TextDecoder();
  let row: string[] = [];
  let value = "";
  let quoted = false;
  let quoteSeen = false;
  const finishValue = () => {
    row.push(value);
    value = "";
  };
  const feed = function* (textChunk: string): Generator<string[]> {
    for (const char of textChunk) {
      if (quoted) {
        if (char === '"') {
          quoted = false;
          quoteSeen = true;
        } else value += char;
        continue;
      }
      if (char === '"') {
        if (quoteSeen) value += '"';
        quoted = true;
        quoteSeen = false;
        continue;
      }
      quoteSeen = false;
      if (char === ",") finishValue();
      else if (char === "\n") {
        finishValue();
        const done = row;
        row = [];
        yield done;
      } else if (char !== "\r") value += char;
    }
  };
  for await (const chunk of source) yield* feed(decoder.decode(chunk, { stream: true }));
  yield* feed(decoder.decode());
  if (value !== "" || row.length > 0) {
    finishValue();
    yield row;
  }
}

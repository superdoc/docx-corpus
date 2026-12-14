import { createHash } from "node:crypto";
import { type FailureReason, reasonForHttpStatus } from "@docx-corpus/shared/failure-reasons";
import { documentKey } from "@docx-corpus/shared/storage/keys";
import { parseRetryAfter } from "../pacing";
import { jitteredBackoff, sleep as realSleep } from "../retry";
import type { Candidate, Checksum, FetchOutcome, Locator, SourceContext } from "../sources/types";
import {
  declaredInflatedBytes,
  GENERIC_ARCHIVE,
  inspectDocx,
  type ArchiveProfile,
} from "../validation";

export type ObjectResponse =
  | { kind: "bytes"; bytes: Uint8Array; contentDisposition?: string }
  | { kind: "too_large"; sizeBytes: number; declared: boolean }
  | { kind: "failed"; reason: FailureReason; detail: string; retryAfterMs?: number };

export interface ObjectFetchOptions {
  attempts?: number;
  headers?: Record<string, string>;
  sleep?: (ms: number) => Promise<void>;
}

const RETRIED = new Set([429, 500, 502, 503, 504]);
const BACKOFF = { baseMs: 1000, maxMs: 30_000 };

async function readCapped(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<Uint8Array | number> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > maxBytes) {
      await reader.cancel();
      return size;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

function isTimeout(err: unknown): boolean {
  return err instanceof Error && err.name === "TimeoutError";
}

type Attempt =
  | Exclude<ObjectResponse, { kind: "failed" }>
  | { kind: "status"; status: number; retryAfterMs?: number };

async function attempt(
  url: string,
  ctx: SourceContext,
  headers: Record<string, string>,
): Promise<Attempt> {
  const limiter = ctx.pacer.limiter(url);
  await limiter.acquire();
  const response = await ctx.http(url, {
    headers: { "User-Agent": ctx.userAgent, ...headers },
    redirect: "follow",
    signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(ctx.limits.timeoutMs)]),
  });
  if (!response.ok) {
    await response.body?.cancel();
    const wait = parseRetryAfter(response.headers.get("retry-after"));
    const throttled = response.status === 429 || response.status === 503;
    if (wait !== undefined && throttled) limiter.retryAfter(wait);
    limiter.reportError(response.status);
    return wait === undefined
      ? { kind: "status", status: response.status }
      : { kind: "status", status: response.status, retryAfterMs: wait };
  }
  limiter.reportSuccess();
  const { maxDownloadBytes } = ctx.limits;
  const declared = Number(response.headers.get("content-length") ?? Number.NaN);
  if (declared > maxDownloadBytes) {
    await response.body?.cancel();
    return { kind: "too_large", sizeBytes: declared, declared: true };
  }
  const read = response.body ? await readCapped(response.body, maxDownloadBytes) : new Uint8Array();
  if (typeof read === "number") return { kind: "too_large", sizeBytes: read, declared: false };
  const contentDisposition = response.headers.get("content-disposition");
  return contentDisposition === null
    ? { kind: "bytes", bytes: read }
    : { kind: "bytes", bytes: read, contentDisposition };
}

export async function fetchObject(
  url: string,
  ctx: SourceContext,
  { attempts = 3, headers = {}, sleep = realSleep }: ObjectFetchOptions = {},
): Promise<ObjectResponse> {
  let last: ObjectResponse = { kind: "failed", reason: "warc_network", detail: "not attempted" };
  for (let tries = 1; tries <= attempts; tries++) {
    try {
      const result = await attempt(url, ctx, headers);
      if (result.kind !== "status") return result;
      last = {
        kind: "failed",
        reason: reasonForHttpStatus(result.status),
        detail: `HTTP ${result.status} for ${url}`,
        ...(result.retryAfterMs === undefined ? {} : { retryAfterMs: result.retryAfterMs }),
      };
      if (!RETRIED.has(result.status)) return last;
    } catch (err) {
      if (ctx.signal.aborted) throw err;
      const message = err instanceof Error ? err.message : String(err);
      last = isTimeout(err)
        ? {
            kind: "failed",
            reason: "deadline_exceeded",
            detail: `${url} took over ${ctx.limits.timeoutMs} ms`,
          }
        : { kind: "failed", reason: "warc_network", detail: `${url}: ${message}` };
    }
    if (tries < attempts) await sleep(jitteredBackoff(tries - 1, BACKOFF));
  }
  return last;
}

const hex = (algorithm: string, bytes: Uint8Array) =>
  createHash(algorithm).update(bytes).digest("hex");

function checksumMatches(expected: Checksum, bytes: Uint8Array): boolean {
  return hex(expected.algorithm, bytes) === expected.hex.toLowerCase();
}

export async function docxOutcome(
  bytes: Uint8Array,
  ctx: SourceContext,
  {
    expected,
    contentDisposition,
    archive = GENERIC_ARCHIVE,
    warcTruncated,
  }: {
    expected?: Candidate<Locator>["expected"];
    contentDisposition?: string;
    archive?: ArchiveProfile;
    warcTruncated?: string;
  } = {},
): Promise<FetchOutcome> {
  const disposition = contentDisposition === undefined ? {} : { contentDisposition };
  if (expected?.sizeBytes !== undefined && expected.sizeBytes !== bytes.length) {
    return {
      kind: "failed",
      reason: "checksum_mismatch",
      detail: `expected ${expected.sizeBytes} bytes, got ${bytes.length}`,
    };
  }
  if (expected?.checksum && !checksumMatches(expected.checksum, bytes)) {
    return {
      kind: "failed",
      reason: "checksum_mismatch",
      detail: `the ${expected.checksum.algorithm} checksum does not match the published one`,
    };
  }
  const inflated = declaredInflatedBytes(bytes);
  if (inflated !== null && inflated > ctx.limits.maxInflatedBytes) {
    return {
      kind: "invalid",
      reason: "invalid_inflate_limit",
      detail: `the archive inflates to ${inflated} bytes, over the ${ctx.limits.maxInflatedBytes} byte limit`,
      sizeBytes: bytes.length,
      ...disposition,
    };
  }
  const check = await inspectDocx(bytes, {
    archive,
    ...(warcTruncated === undefined ? {} : { warcTruncated }),
  });
  if (!check.valid) {
    return {
      kind: "invalid",
      reason: check.code,
      detail: check.error,
      sizeBytes: bytes.length,
      ...disposition,
    };
  }
  const { sha256 } = check;
  return {
    kind: "docx",
    sha256,
    sizeBytes: bytes.length,
    digests: { md5: hex("md5", bytes), sha1: hex("sha1", bytes) },
    ...disposition,
    save: () => ctx.storage.writeIfNotExists(documentKey(sha256), bytes),
    discard: async () => {},
  };
}

export async function fetchDocxObject(
  url: string,
  candidate: Pick<Candidate<Locator>, "expected">,
  ctx: SourceContext,
  options: ObjectFetchOptions = {},
): Promise<FetchOutcome> {
  const response = await fetchObject(url, ctx, options);
  switch (response.kind) {
    case "failed":
      return response;
    case "too_large":
      return {
        kind: "invalid",
        reason: "invalid_too_large",
        detail: `${url} is ${response.declared ? "declared as " : "over "}${response.sizeBytes} bytes, over the ${ctx.limits.maxDownloadBytes} byte limit`,
        sizeBytes: response.sizeBytes,
      };
    case "bytes":
      return docxOutcome(response.bytes, ctx, {
        ...(candidate.expected === undefined ? {} : { expected: candidate.expected }),
        ...(response.contentDisposition === undefined
          ? {}
          : { contentDisposition: response.contentDisposition }),
      });
  }
}

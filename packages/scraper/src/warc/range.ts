import { gunzipSync } from "node:zlib";
import { createRateLimiter, isSlowDown, type RateLimiter } from "../rate-limiter";
import { readResponseCapped } from "../read-capped";
import { backoffDelay, sleep as realSleep } from "../retry";
import { decodeWarcBytes, parseWarcRecord, type WarcResult, warcRange } from "./record";

const USER_AGENT = "docx-corpus (https://github.com/superdoc/docx-corpus)";

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export interface FetchOptions {
  timeoutMs?: number;
  maxRetries?: number;
  maxSlowDownRetries?: number;
  slowDownBudgetMs?: number;
  maxBackoffMs?: number;
  rateLimiter?: RateLimiter;
  onError?: (status: number, url: string, message: string) => void;
  fetch?: Fetch;
  userAgent?: string;
  refusing?: (status: number, budgetMs: number) => Error;
  sleep?: (ms: number) => Promise<void>;
  signal?: AbortSignal;
  maxBytes?: number;
  maxInflatedBytes?: number;
  verifyRange?: boolean;
}

export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

export class WarcRefusing extends Error {
  constructor(
    public status: number,
    budgetMs: number,
    archive = "The archive",
  ) {
    super(
      `${archive} kept refusing WARC requests (last HTTP ${status}) for ` +
        `${Math.round(budgetMs / 60_000)} minutes with no successful fetch, so the scrape stopped. ` +
        "Rerun later to retry these records.",
    );
    this.name = "WarcRefusing";
  }
}

export class WarcTooLarge extends Error {
  constructor(
    public sizeBytes: number,
    message: string,
  ) {
    super(message);
    this.name = "WarcTooLarge";
  }
}

const STATUS_TEXT: Record<number, string> = {
  403: "Forbidden",
  429: "Too Many Requests",
  503: "Service Unavailable",
};

type Attempt =
  | { kind: "ok"; bytes: Uint8Array }
  | { kind: "too_large"; sizeBytes: number }
  | { kind: "status"; status: number; statusText: string }
  | { kind: "error"; error: unknown };

interface AttemptOptions {
  timeoutMs: number;
  fetchFn: Fetch;
  userAgent: string;
  signal: AbortSignal | undefined;
  maxBytes: number | undefined;
  verifyRange: { offset: number; length: number } | undefined;
}

function servesRange(response: Response, { offset, length }: { offset: number; length: number }) {
  if (response.status !== 206) return false;
  const match = /^bytes (\d+)-(\d+)\//.exec(response.headers.get("content-range") ?? "");
  return match !== null && Number(match[1]) === offset && Number(match[2]) === offset + length - 1;
}

async function readOk(response: Response, maxBytes: number | undefined): Promise<Attempt> {
  if (maxBytes === undefined) {
    return { kind: "ok", bytes: new Uint8Array(await response.arrayBuffer()) };
  }
  const read = await readResponseCapped(response, maxBytes);
  return "tooLarge" in read
    ? { kind: "too_large", sizeBytes: read.tooLarge }
    : { kind: "ok", bytes: read.bytes };
}

async function attemptFetch(
  url: string,
  range: string,
  { timeoutMs, fetchFn, userAgent, signal, maxBytes, verifyRange }: AttemptOptions,
): Promise<Attempt> {
  const controller = new AbortController();
  const timeoutId = setTimeout(
    () => controller.abort(new Error(`WARC fetch timed out after ${timeoutMs} ms`)),
    timeoutMs,
  );
  const stop = () => controller.abort(signal?.reason);
  signal?.addEventListener("abort", stop, { once: true });
  try {
    const response = await fetchFn(url, {
      headers: { Range: range, "User-Agent": userAgent },
      signal: controller.signal,
    });
    if (response.ok && verifyRange !== undefined && !servesRange(response, verifyRange)) {
      await response.body?.cancel().catch(() => {});
      return {
        kind: "status",
        status: response.status,
        statusText: "did not serve the requested byte range",
      };
    }
    if (response.ok) return await readOk(response, maxBytes);
    await response.body?.cancel().catch(() => {});
    return { kind: "status", status: response.status, statusText: response.statusText };
  } catch (error) {
    return { kind: "error", error: controller.signal.aborted ? controller.signal.reason : error };
  } finally {
    clearTimeout(timeoutId);
    signal?.removeEventListener("abort", stop);
  }
}

function decode(bytes: Uint8Array, url: string, maxInflatedBytes: number | undefined) {
  if (maxInflatedBytes === undefined) return decodeWarcBytes(bytes);
  try {
    return new Uint8Array(gunzipSync(bytes, { maxOutputLength: maxInflatedBytes }));
  } catch (error) {
    if (error instanceof RangeError && "code" in error && error.code === "ERR_BUFFER_TOO_LARGE") {
      throw new WarcTooLarge(
        bytes.length,
        `WARC record from ${url} inflates past the ${maxInflatedBytes} byte limit`,
      );
    }
    return bytes;
  }
}

const isTransient = (status: number) => status >= 500;

const unsharedLimiter = (sleep: (ms: number) => Promise<void>) =>
  createRateLimiter({ initialRps: 1000, minRps: 1000, maxRps: 1000, firstPauseMs: 0, sleep });

export interface WarcLocation {
  url: string;
  offset: number;
  length: number;
  itemUrl?: string;
}

export async function fetchWarcRange(
  location: WarcLocation,
  options: FetchOptions = {},
): Promise<WarcResult> {
  const {
    timeoutMs = 45000,
    maxRetries = 10,
    maxSlowDownRetries = 20,
    slowDownBudgetMs = 30 * 60_000,
    maxBackoffMs = 60000,
    onError,
    fetch: fetchFn = fetch,
    sleep = realSleep,
    userAgent = USER_AGENT,
    refusing = (status: number, budgetMs: number) => new WarcRefusing(status, budgetMs),
    signal,
    maxBytes,
    maxInflatedBytes,
    verifyRange = false,
  } = options;
  const limiter = options.rateLimiter ?? unsharedLimiter(sleep);

  const range = warcRange(location.offset, location.length);
  const { url } = location;
  const itemUrl = location.itemUrl ?? url;
  let slowDowns = 0;
  let failures = 0;

  const stopIfRefused = (): number => {
    const slow = limiter.slowDown();
    if (slow === undefined) return slowDownBudgetMs;
    if (slow.forMs >= slowDownBudgetMs) {
      throw refusing(slow.status, slowDownBudgetMs);
    }
    return slowDownBudgetMs - slow.forMs;
  };

  for (;;) {
    signal?.throwIfAborted();
    await limiter.acquire(slowDownBudgetMs);
    signal?.throwIfAborted();
    stopIfRefused();
    const attempt = await attemptFetch(url, range, {
      timeoutMs,
      fetchFn,
      userAgent,
      signal,
      maxBytes,
      verifyRange: verifyRange ? { offset: location.offset, length: location.length } : undefined,
    });
    signal?.throwIfAborted();

    if (attempt.kind === "too_large") {
      limiter.reportSuccess();
      throw new WarcTooLarge(
        attempt.sizeBytes,
        `WARC record from ${url} is over the ${maxBytes} byte download limit`,
      );
    }

    if (attempt.kind === "ok") {
      limiter.reportSuccess();
      const decoded = decode(attempt.bytes, url, maxInflatedBytes);
      try {
        return parseWarcRecord(
          decoded,
          maxInflatedBytes === undefined ? {} : { maxDecodedBytes: maxInflatedBytes },
        );
      } catch (error) {
        if (failures === maxRetries) throw error;
        await sleep(backoffDelay(failures++, maxBackoffMs));
        continue;
      }
    }

    if (attempt.kind === "status" && isSlowDown(attempt.status)) {
      const { status } = attempt;
      limiter.reportError(status);
      onError?.(status, itemUrl, `${status} ${STATUS_TEXT[status]} - slowing down`);
      const left = stopIfRefused();
      if (slowDowns === maxSlowDownRetries) {
        throw new HttpError(status, `WARC fetch HTTP ${status} after ${slowDowns + 1} attempts`);
      }
      await sleep(Math.min(backoffDelay(slowDowns++, maxBackoffMs), left));
      continue;
    }

    if (attempt.kind === "status") {
      const { status, statusText } = attempt;
      onError?.(status, itemUrl, `${status} ${statusText}`);
      const failed = new HttpError(status, `WARC fetch failed: ${status} ${statusText}`);
      if (!isTransient(status)) throw failed;
      limiter.reportError(status);
      if (failures === maxRetries) throw failed;
    } else if (failures === maxRetries) {
      throw attempt.error;
    }
    await sleep(backoffDelay(failures++, maxBackoffMs));
  }
}

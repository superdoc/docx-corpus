import type { RateLimiter } from "../rate-limiter";
import { backoffDelay, sleep } from "../retry";
import type { CdxRecord } from "./cdx-r2";
import { decodeWarcBytes, parseWarcRecord, type WarcResult, warcRange } from "./warc-record";

const WARC_BASE_URL = "https://data.commoncrawl.org";
const USER_AGENT = "docx-corpus (https://github.com/superdoc/docx-corpus)";

export interface FetchOptions {
  timeoutMs?: number;
  maxRetries?: number;
  maxBackoffMs?: number;
  rateLimiter?: RateLimiter;
  onError?: (status: number, url: string, message: string) => void;
}

class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

/**
 * Download and extract content from a WARC record with retry logic
 */
export async function fetchWarcRecord(
  record: CdxRecord,
  options: FetchOptions = {},
): Promise<WarcResult> {
  const {
    timeoutMs = 45000,
    maxRetries = 10,
    maxBackoffMs = 60000,
    rateLimiter,
    onError,
  } = options;

  const range = warcRange(record.offset, record.length);

  const url = `${WARC_BASE_URL}/${record.filename}`;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetch(url, {
        headers: {
          Range: range,
          "User-Agent": USER_AGENT,
        },
        signal: controller.signal,
      });

      clearTimeout(timeoutId);

      // 403 = IP blocked for 24h, fail fast (unrecoverable)
      if (response.status === 403) {
        throw new HttpError(
          403,
          `WARC fetch blocked (403 Forbidden) - IP likely blocked for 24h. URL: ${record.url}`,
        );
      }

      // Handle rate limiting errors with retry
      if (response.status === 503 || response.status === 429) {
        rateLimiter?.reportError(response.status);
        const statusText = response.status === 429 ? "Too Many Requests" : "Service Unavailable";
        onError?.(response.status, record.url, `${response.status} ${statusText} - backing off`);
        await response.body?.cancel();
        if (attempt < maxRetries) {
          await sleep(backoffDelay(attempt, maxBackoffMs));
          continue;
        }
        throw new HttpError(
          response.status,
          `WARC fetch failed after ${maxRetries} retries: ${response.status}`,
        );
      }

      if (!response.ok && response.status !== 206) {
        onError?.(response.status, record.url, `${response.status} ${response.statusText}`);
        throw new HttpError(
          response.status,
          `WARC fetch failed: ${response.status} ${response.statusText}`,
        );
      }

      const buffer = decodeWarcBytes(new Uint8Array(await response.arrayBuffer()));
      rateLimiter?.reportSuccess();
      return parseWarcRecord(buffer);
    } catch (err) {
      clearTimeout(timeoutId);

      // Don't retry on non-retryable errors
      if (err instanceof HttpError && err.status !== 503 && err.status !== 429) {
        throw err;
      }

      // Retry on network errors or timeout
      if (attempt < maxRetries) {
        await sleep(backoffDelay(attempt, maxBackoffMs));
        continue;
      }

      throw err;
    }
  }

  throw new Error("Unexpected: exhausted retries without returning or throwing");
}

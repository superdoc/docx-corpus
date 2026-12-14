import { isAuthError } from "./fatal-errors";
import { jitteredBackoff, sleep as realSleep } from "./retry";

const TRANSIENT_NAMES = new Set([
  "InternalError",
  "ServiceUnavailable",
  "SlowDown",
  "RequestTimeout",
  "TimeoutError",
  "NetworkingError",
  "AbortError",
]);

const PERMANENT_5XX = new Set([501, 505]);

const isTransientStatus = (status: number) =>
  status >= 500 && status <= 599 && !PERMANENT_5XX.has(status);

const TRANSIENT_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "EPIPE",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ConnectionRefused",
  "ConnectionClosed",
]);

const TRANSIENT_MESSAGE =
  /We encountered an internal error|Please reduce your request rate|socket hang up|socket connection was closed|fetch failed|network error/i;

function field(err: object, name: string): unknown {
  return name in err ? Reflect.get(err, name) : undefined;
}

function httpStatus(err: object): number | undefined {
  const metadata = field(err, "$metadata");
  if (typeof metadata !== "object" || metadata === null) return undefined;
  const status = field(metadata, "httpStatusCode");
  return typeof status === "number" ? status : undefined;
}

export function isTransientStoreError(err: unknown): boolean {
  if (typeof err !== "object" || err === null || isAuthError(err)) return false;
  const name = field(err, "name");
  const code = field(err, "code");
  const message = field(err, "message");
  const status = httpStatus(err);
  return (
    (typeof name === "string" && TRANSIENT_NAMES.has(name)) ||
    (typeof code === "string" && TRANSIENT_CODES.has(code)) ||
    (status !== undefined && isTransientStatus(status)) ||
    (typeof message === "string" && TRANSIENT_MESSAGE.test(message))
  );
}

const SERIALIZED_CODE = /\b(E[A-Z_]{3,})\b/g;

export function isTransientStagingFailure(error: string, httpStatus?: number): boolean {
  const name = /^R2 upload failed: (\w+): /.exec(error)?.[1];
  const codes = [...error.matchAll(SERIALIZED_CODE)].map((match) => match[1]);
  return (
    codes.some((code) => code !== undefined && TRANSIENT_CODES.has(code)) ||
    isTransientStoreError({ name, message: error, $metadata: { httpStatusCode: httpStatus } })
  );
}

export interface StoreRetryOptions {
  attempts?: number;
  baseMs?: number;
  maxMs?: number;
  breakerThreshold?: number;
  breakerPauseMs?: number;
  breakerMaxPauseMs?: number;
  sleep?: (ms: number) => Promise<void>;
  onPause?: (ms: number, failures: number) => void;
}

export const STORE_ATTEMPTS = 4;
export const STORE_BREAKER_THRESHOLD = 5;
export const STORE_BREAKER_PAUSE_MS = 30_000;
export const STORE_BREAKER_MAX_PAUSE_MS = 300_000;

export interface StoreGuard {
  save<T>(save: () => Promise<T>): Promise<T>;
  consecutiveFailures(): number;
}

export function createStoreGuard({
  attempts = STORE_ATTEMPTS,
  baseMs = 1000,
  maxMs = 15_000,
  breakerThreshold = STORE_BREAKER_THRESHOLD,
  breakerPauseMs = STORE_BREAKER_PAUSE_MS,
  breakerMaxPauseMs = STORE_BREAKER_MAX_PAUSE_MS,
  sleep = realSleep,
  onPause,
}: StoreRetryOptions): StoreGuard {
  let failures = 0;
  let pauses = 0;
  let paused: Promise<void> | undefined;

  const waitIfOpen = async () => {
    while (paused) await paused;
    if (failures < breakerThreshold) return;
    const ms = jitteredBackoff(pauses++, { baseMs: breakerPauseMs, maxMs: breakerMaxPauseMs });
    onPause?.(ms, failures);
    paused = sleep(ms).finally(() => {
      failures = Math.min(failures, breakerThreshold - 1);
      paused = undefined;
    });
    await paused;
  };

  return {
    async save(save) {
      for (let attempt = 1; ; attempt++) {
        await waitIfOpen();
        try {
          const saved = await save();
          failures = 0;
          pauses = 0;
          return saved;
        } catch (err) {
          if (!isTransientStoreError(err)) throw err;
          if (attempt >= attempts) {
            failures++;
            throw err;
          }
          await sleep(jitteredBackoff(attempt - 1, { baseMs, maxMs }));
        }
      }
    },
    consecutiveFailures: () => failures,
  };
}

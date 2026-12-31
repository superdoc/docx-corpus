import { isAuthError } from "./fatal-errors";
import { createRetryGuard, type RetryGuard, type RetryOptions } from "./retry";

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
  "ERR_SOCKET_CLOSED",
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

export const createStoreGuard = (options: RetryOptions = {}): RetryGuard =>
  createRetryGuard(isTransientStoreError, options);

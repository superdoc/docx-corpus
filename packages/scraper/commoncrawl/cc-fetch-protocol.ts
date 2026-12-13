export const CC_FETCH_FUNCTION = "cc-fetch";
export const CC_FETCH_MAX_RECORDS = 50;

export interface CcFetchRecord {
  url: string;
  warcFilename: string;
  offset: number;
  length: number;
}

export interface CcFetchRequest {
  crawlId: string;
  records: CcFetchRecord[];
}

export type CcFetchResult =
  | {
      url: string;
      status: "staged";
      sha256: string;
      sizeBytes: number;
      stagingKey: string;
      contentDisposition?: string;
    }
  | {
      url: string;
      status: "exists";
      sha256: string;
      sizeBytes: number;
      contentDisposition?: string;
    }
  | {
      url: string;
      status: "invalid";
      sizeBytes: number;
      error: string;
      contentDisposition?: string;
    }
  | { url: string; status: "fetch_failed"; error: string }
  | { url: string; status: "storage_failed"; error: string };

export type CcFetchStatus = CcFetchResult["status"];

export interface CcFetchResponse {
  results: CcFetchResult[];
  throttles?: number;
}

export const THROTTLE_ERROR_NAMES: ReadonlySet<string> = new Set([
  "SlowDown",
  "Throttling",
  "ThrottlingException",
  "TooManyRequestsException",
  "RequestLimitExceeded",
  "ServiceUnavailable",
]);

const THROTTLE_ERROR =
  /\bSlowDown\b|\bSlow Down\b|\b503\b|\b429\b|Throttl|TooManyRequests|RequestLimitExceeded|ServiceUnavailable|Rate exceeded|reduce your request rate|ran out of time/i;

export function isThrottleError(message: string): boolean {
  return THROTTLE_ERROR.test(message);
}

export const stagingKey = (sha256: string, id: string) => `incoming/${sha256}/${id}.docx`;

export const STAGING_KEY = /^incoming\/[0-9a-f]{64}\/[0-9a-z-]+\.docx$/;

export const isStagingKeyFor = (key: string, sha256: string) =>
  STAGING_KEY.test(key) && key.startsWith(`incoming/${sha256}/`);

const SHA256 = /^[0-9a-f]{64}$/;
const MAX_SIZE_BYTES = 2_147_483_647;

const isSizeBytes = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MAX_SIZE_BYTES;

const isOptionalString = (value: unknown): value is string | undefined =>
  value === undefined || typeof value === "string";

function fieldsOf(value: unknown): Map<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return new Map<string, unknown>(Object.entries(value));
}

function malformedResult(value: unknown, problem: string): Error {
  return new Error(`Unexpected cc-fetch result, ${problem}: ${JSON.stringify(value)}`);
}

export function parseCcFetchResult(value: unknown): CcFetchResult | Error {
  const fields = fieldsOf(value);
  if (fields === null) return malformedResult(value, "not an object");
  const url = fields.get("url");
  const status = fields.get("status");
  const error = fields.get("error");
  const sizeBytes = fields.get("sizeBytes");
  const sha256 = fields.get("sha256");
  const stagingKey = fields.get("stagingKey");
  const contentDisposition = fields.get("contentDisposition");
  if (typeof url !== "string") return malformedResult(value, "no url");
  if (!isOptionalString(contentDisposition)) {
    return malformedResult(value, "contentDisposition is not a string");
  }
  switch (status) {
    case "fetch_failed":
    case "storage_failed":
      if (typeof error !== "string") return malformedResult(value, `${status} has no error`);
      return { url, status, error };
    case "invalid":
      if (typeof error !== "string") return malformedResult(value, "invalid has no error");
      if (!isSizeBytes(sizeBytes)) return malformedResult(value, "sizeBytes is not a byte count");
      return { url, status, sizeBytes, error, contentDisposition };
    case "exists":
    case "staged": {
      if (typeof sha256 !== "string" || !SHA256.test(sha256)) {
        return malformedResult(value, "sha256 is not a SHA-256 hex digest");
      }
      if (!isSizeBytes(sizeBytes) || sizeBytes === 0) {
        return malformedResult(value, "sizeBytes is not a positive byte count");
      }
      if (status === "exists") return { url, status, sha256, sizeBytes, contentDisposition };
      if (typeof stagingKey !== "string" || !isStagingKeyFor(stagingKey, sha256)) {
        return malformedResult(value, "stagingKey is not under incoming/{sha256}/");
      }
      return { url, status, sha256, sizeBytes, stagingKey, contentDisposition };
    }
  }
  return malformedResult(value, "unknown status");
}

function parseCcFetchRecord(value: unknown, index: number): CcFetchRecord {
  const fields = fieldsOf(value);
  const url = fields?.get("url");
  const warcFilename = fields?.get("warcFilename");
  const offset = fields?.get("offset");
  const length = fields?.get("length");
  if (
    typeof url === "string" &&
    typeof warcFilename === "string" &&
    warcFilename !== "" &&
    typeof offset === "number" &&
    typeof length === "number"
  ) {
    return { url, warcFilename, offset, length };
  }
  throw new Error(
    `records[${index}] must have a string url, a warcFilename and numeric offset and length: ${JSON.stringify(value)}`,
  );
}

export function parseCcFetchRequest(event: unknown): CcFetchRequest {
  const fields = fieldsOf(event);
  const crawlId = fields?.get("crawlId");
  const records = fields?.get("records");
  if (typeof crawlId !== "string") throw new Error("Expected an event with a string crawlId");
  if (!Array.isArray(records) || records.length > CC_FETCH_MAX_RECORDS) {
    throw new Error(`records must be an array of at most ${CC_FETCH_MAX_RECORDS} records`);
  }
  return { crawlId, records: records.map((record: unknown, i) => parseCcFetchRecord(record, i)) };
}

export interface CcFetchPayload {
  results: readonly unknown[];
  throttles?: unknown;
}

export function throttleCount(payload: CcFetchPayload): number {
  const { throttles } = payload;
  return typeof throttles === "number" && Number.isFinite(throttles) && throttles > 0
    ? throttles
    : 0;
}

export function isCcFetchPayload(value: unknown): value is CcFetchPayload {
  return (
    typeof value === "object" &&
    value !== null &&
    "results" in value &&
    Array.isArray(value.results)
  );
}

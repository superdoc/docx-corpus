import {
  FAILURE_REASONS,
  type FailureReason,
  isFailureReason,
} from "@docx-corpus/shared/failure-reasons";
import { type DocxRepair, REPAIR_KINDS } from "../validation";
import { isCrawlId } from "./cdx-filter-protocol";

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
      repair?: DocxRepair;
      stagingKey: string;
      contentDisposition?: string;
    }
  | {
      url: string;
      status: "exists";
      sha256: string;
      sizeBytes: number;
      repair?: DocxRepair;
      contentDisposition?: string;
    }
  | {
      url: string;
      status: "invalid";
      sizeBytes: number;
      error: string;
      reason?: FailureReason;
      contentDisposition?: string;
    }
  | {
      url: string;
      status: "fetch_failed" | "storage_failed";
      error: string;
      reason?: FailureReason;
      httpStatus?: number;
    };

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

const REASON_CATEGORY = {
  invalid: "invalid",
  fetch_failed: "fetch",
  storage_failed: "infra",
} as const;

const reasonFor = (
  status: keyof typeof REASON_CATEGORY,
  value: string | undefined,
): FailureReason | undefined =>
  value !== undefined &&
  isFailureReason(value) &&
  FAILURE_REASONS[value].category === REASON_CATEGORY[status]
    ? value
    : undefined;

const isOptionalHttpStatus = (value: unknown): value is number | undefined =>
  value === undefined ||
  (typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599);

function fieldsOf(value: unknown): Map<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return new Map<string, unknown>(Object.entries(value));
}

function repairOf(value: unknown): DocxRepair | null | undefined {
  if (value === undefined) return undefined;
  const fields = fieldsOf(value);
  const kind = REPAIR_KINDS.find((known) => known === fields?.get("kind"));
  const bytes = fields?.get("bytes");
  const fetchedSha256 = fields?.get("fetchedSha256");
  if (kind === undefined || !isSizeBytes(bytes) || bytes === 0) return null;
  if (kind === "padded_end_record" && bytes > 2) return null;
  if (typeof fetchedSha256 !== "string" || !SHA256.test(fetchedSha256)) return null;
  return { kind, bytes, fetchedSha256 };
}

export class MalformedCcFetchResult extends Error {
  readonly url: string | undefined;

  constructor(value: unknown, problem: string, url?: string) {
    super(`Unexpected cc-fetch result, ${problem}: ${JSON.stringify(value)}`);
    this.url = url;
  }
}

export function parseCcFetchResult(value: unknown): CcFetchResult | MalformedCcFetchResult {
  const fields = fieldsOf(value);
  if (fields === null) return new MalformedCcFetchResult(value, "not an object");
  const url = fields.get("url");
  const status = fields.get("status");
  const error = fields.get("error");
  const sizeBytes = fields.get("sizeBytes");
  const sha256 = fields.get("sha256");
  const stagingKey = fields.get("stagingKey");
  const contentDisposition = fields.get("contentDisposition");
  const reason = fields.get("reason");
  const httpStatus = fields.get("httpStatus");
  if (typeof url !== "string") return new MalformedCcFetchResult(value, "no url");
  if (!isOptionalString(contentDisposition)) {
    return new MalformedCcFetchResult(value, "contentDisposition is not a string", url);
  }
  switch (status) {
    case "fetch_failed":
    case "storage_failed":
      if (typeof error !== "string")
        return new MalformedCcFetchResult(value, `${status} has no error`, url);
      if (!isOptionalString(reason))
        return new MalformedCcFetchResult(value, "reason is not a string", url);
      if (!isOptionalHttpStatus(httpStatus))
        return new MalformedCcFetchResult(value, "httpStatus is not an HTTP status", url);
      return { url, status, error, reason: reasonFor(status, reason), httpStatus };
    case "invalid":
      if (typeof error !== "string")
        return new MalformedCcFetchResult(value, "invalid has no error", url);
      if (!isSizeBytes(sizeBytes))
        return new MalformedCcFetchResult(value, "sizeBytes is not a byte count", url);
      if (!isOptionalString(reason))
        return new MalformedCcFetchResult(value, "reason is not a string", url);
      return {
        url,
        status,
        sizeBytes,
        error,
        reason: reasonFor(status, reason),
        contentDisposition,
      };
    case "exists":
    case "staged": {
      if (typeof sha256 !== "string" || !SHA256.test(sha256)) {
        return new MalformedCcFetchResult(value, "sha256 is not a SHA-256 hex digest", url);
      }
      if (!isSizeBytes(sizeBytes) || sizeBytes === 0) {
        return new MalformedCcFetchResult(value, "sizeBytes is not a positive byte count", url);
      }
      const repair = repairOf(fields.get("repair"));
      if (repair === null) {
        return new MalformedCcFetchResult(
          value,
          "repair is not a known kind with a byte count and a fetchedSha256",
          url,
        );
      }
      const repaired = repair === undefined ? {} : { repair };
      if (status === "exists") {
        return { url, status, sha256, sizeBytes, ...repaired, contentDisposition };
      }
      if (typeof stagingKey !== "string" || !isStagingKeyFor(stagingKey, sha256)) {
        return new MalformedCcFetchResult(value, "stagingKey is not under incoming/{sha256}/", url);
      }
      return { url, status, sha256, sizeBytes, ...repaired, stagingKey, contentDisposition };
    }
  }
  return new MalformedCcFetchResult(value, "unknown status", url);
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
  if (typeof crawlId !== "string" || !isCrawlId(crawlId)) {
    throw new Error(`Expected an event with a crawl ID, not ${JSON.stringify(crawlId)}`);
  }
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

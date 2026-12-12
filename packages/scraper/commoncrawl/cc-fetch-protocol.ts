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

export const CC_FETCH_STATUSES = [
  "staged",
  "exists",
  "invalid",
  "fetch_failed",
  "storage_failed",
] as const;

export type CcFetchStatus = (typeof CC_FETCH_STATUSES)[number];

export interface CcFetchResult {
  url: string;
  status: CcFetchStatus;
  sha256?: string;
  sizeBytes?: number;
  stagingKey?: string;
  contentDisposition?: string;
  error?: string;
}

export interface CcFetchResponse {
  results: CcFetchResult[];
}

const optional = (value: unknown, type: "string" | "number") =>
  value === undefined || typeof value === type;

export function isCcFetchResult(value: unknown): value is CcFetchResult {
  if (typeof value !== "object" || value === null) return false;
  const fields = new Map<string, unknown>(Object.entries(value));
  const field = (name: keyof CcFetchResult) => fields.get(name);
  return (
    typeof field("url") === "string" &&
    CC_FETCH_STATUSES.some((status) => status === field("status")) &&
    optional(field("sha256"), "string") &&
    optional(field("sizeBytes"), "number") &&
    optional(field("stagingKey"), "string") &&
    optional(field("contentDisposition"), "string") &&
    optional(field("error"), "string")
  );
}

export interface CcFetchPayload {
  results: readonly unknown[];
}

export function isCcFetchPayload(value: unknown): value is CcFetchPayload {
  return (
    typeof value === "object" &&
    value !== null &&
    "results" in value &&
    Array.isArray(value.results)
  );
}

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

/**
 * `staged`: a valid docx not yet in `documents/`, uploaded to `stagingKey` for the CLI to promote
 * or drop. `exists`: a valid docx already in `documents/`; nothing was uploaded.
 */
export type CcFetchStatus = "staged" | "exists" | "invalid" | "fetch_failed" | "storage_failed";

/** One result per request record, in request order. */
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

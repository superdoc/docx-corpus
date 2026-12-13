import { DOCUMENTS_PREFIX } from "@docx-corpus/shared/storage/keys";

export {
  CC_FETCH_FUNCTION,
  CC_FETCH_MAX_RECORDS,
  type CcFetchRecord,
  type CcFetchRequest,
  type CcFetchResponse,
  type CcFetchResult,
  type CcFetchStatus,
  isThrottleError,
  THROTTLE_ERROR_NAMES,
} from "./commoncrawl/cc-fetch-protocol";
export {
  CDX_FILTER_FUNCTION,
  CDX_FILTER_VERSION,
  CDX_FILTERED_PREFIX,
  type CdxCandidate,
  type CdxFilterRequest,
  type CdxFilterResponse,
  cdxCandidate,
  cdxShardName,
  filterCdxLine,
  filteredShardKey,
  isCdxFilterResponse,
} from "./commoncrawl/cdx-filter-protocol";
export {
  decodeWarcBytes,
  findPattern,
  parseWarcRecord,
  type WarcResult,
  warcRange,
} from "./commoncrawl/warc-record";
export { type Admission, type Congestion, createAdmission } from "./admission";
export { backoffDelay, jitteredBackoff, sleep } from "./retry";
export {
  COMMON_CRAWL_TRUNCATION_BYTES,
  computeHash,
  type DocxCheck,
  INVALID_DOCX,
  inspectDocx,
  validateDocx,
} from "./validation";

export const documentKey = (sha256: string) => `${DOCUMENTS_PREFIX}/${sha256}.docx`;

export const stagingKey = (sha256: string, id: string) => `incoming/${sha256}/${id}.docx`;

export const STAGING_KEY = /^incoming\/[0-9a-f]{64}\/[0-9a-z-]+\.docx$/;

export const isStagingKeyFor = (key: string, sha256: string) =>
  STAGING_KEY.test(key) && key.startsWith(`incoming/${sha256}/`);

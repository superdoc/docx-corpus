/** WARC and docx helpers that the cc-fetch Lambda bundles for Node, so nothing here may use Bun APIs. */
import { DOCUMENTS_PREFIX } from "@docx-corpus/shared/storage/keys";

export {
  CC_FETCH_FUNCTION,
  CC_FETCH_MAX_RECORDS,
  type CcFetchRecord,
  type CcFetchRequest,
  type CcFetchResponse,
  type CcFetchResult,
  type CcFetchStatus,
} from "./commoncrawl/cc-fetch-protocol";
export {
  decodeWarcBytes,
  findPattern,
  parseWarcRecord,
  type WarcResult,
  warcRange,
} from "./commoncrawl/warc-record";
export { backoffDelay, sleep } from "./retry";
export { computeHash, type DocxCheck, inspectDocx, validateDocx } from "./validation";

export const documentKey = (sha256: string) => `${DOCUMENTS_PREFIX}/${sha256}.docx`;

/** Each staged copy gets its own key, so concurrent captures of the same bytes never share one. */
export const stagingKey = (sha256: string, id: string) => `incoming/${sha256}/${id}.docx`;

export const isStagingKeyFor = (key: string, sha256: string) =>
  /^incoming\/[0-9a-f]{64}\/[0-9a-z-]+\.docx$/.test(key) && key.startsWith(`incoming/${sha256}/`);

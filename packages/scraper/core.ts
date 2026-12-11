/** WARC and docx helpers that the cc-fetch Lambda bundles for Node, so nothing here may use Bun APIs. */
import { DOCUMENTS_PREFIX } from "@docx-corpus/shared/storage/keys";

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

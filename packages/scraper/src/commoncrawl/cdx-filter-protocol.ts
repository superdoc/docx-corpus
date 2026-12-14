export const CDX_FILTER_FUNCTION = "cdx-filter";
export const CDX_FILTER_VERSION = 3;
export const READABLE_CDX_FILTER_VERSIONS: readonly number[] = [CDX_FILTER_VERSION, 2];
const filteredPrefix = (version: number) => `cdx-filtered/v${version}/`;
export const CDX_FILTERED_PREFIX = filteredPrefix(CDX_FILTER_VERSION);
export const READABLE_CDX_FILTERED_PREFIXES = READABLE_CDX_FILTER_VERSIONS.map(filteredPrefix);

export const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
export const TIKA_OOXML_MIME = "application/x-tika-ooxml";
export const NOT_WORD_MIME = /excel|xls|spreadsheet|powerpoint|ppt|presentation/i;
export const NOT_ZIP_DETECTED_MIMES: ReadonlySet<string> = new Set([
  "text/html",
  "application/xhtml+xml",
  "application/pdf",
  "text/plain",
  "application/json",
  "application/x-tika-msoffice",
  "application/msword",
]);
export const NOT_WORD_OOXML_PATH = /\.(?:nupkg|3mf|xlsx|xlsm|pptx|ppsx|vsdx)$/i;

export type CdxCandidate = "docx" | "ooxml";

export interface CdxMimeFields {
  status?: unknown;
  url?: unknown;
  mime?: unknown;
  "mime-detected"?: unknown;
}

const urlPath = (url: unknown) => (typeof url === "string" ? (url.split(/[?#]/, 1)[0] ?? "") : "");

export function cdxCandidate(fields: CdxMimeFields): CdxCandidate | null {
  if (fields.status !== "200") return null;
  const mime = fields.mime;
  const detected = fields["mime-detected"];
  if (detected === DOCX_MIME) return "docx";
  if (typeof detected === "string" && NOT_ZIP_DETECTED_MIMES.has(detected)) return null;
  if (mime === DOCX_MIME) return "docx";
  if (detected !== TIKA_OOXML_MIME) return null;
  if (typeof mime === "string" && NOT_WORD_MIME.test(mime)) return null;
  return NOT_WORD_OOXML_PATH.test(urlPath(fields.url)) ? null : "ooxml";
}

const CRAWL_ID = /^(?!\.+$)[\w.-]+$/;

export const isCrawlId = (crawlId: string) => CRAWL_ID.test(crawlId);

export interface CdxRecord {
  url: string;
  mime: string;
  status: string;
  digest: string;
  offset: number;
  length: number;
  filename: string;
  timestamp?: string;
  "mime-detected"?: string;
  truncated?: string;
}

const BYTE_COUNT = /^\d+$/;

function byteCount(value: unknown): number | null {
  if (typeof value !== "string" || !BYTE_COUNT.test(value)) return null;
  const count = Number(value);
  return Number.isSafeInteger(count) ? count : null;
}

const isOptionalString = (value: unknown): value is string | undefined =>
  value === undefined || typeof value === "string";

function cdxRecord(fields: Map<string, unknown>): CdxRecord | null {
  const url = fields.get("url");
  const mime = fields.get("mime");
  const status = fields.get("status");
  const digest = fields.get("digest");
  const filename = fields.get("filename");
  const offset = byteCount(fields.get("offset"));
  const length = byteCount(fields.get("length"));
  const timestamp = fields.get("timestamp");
  const mimeDetected = fields.get("mime-detected");
  const truncated = fields.get("truncated");
  if (
    typeof url !== "string" ||
    typeof mime !== "string" ||
    typeof status !== "string" ||
    typeof digest !== "string" ||
    typeof filename !== "string" ||
    offset === null ||
    length === null ||
    length === 0 ||
    !isOptionalString(timestamp) ||
    !isOptionalString(mimeDetected) ||
    !isOptionalString(truncated)
  ) {
    return null;
  }
  return {
    url,
    mime,
    status,
    digest,
    offset,
    length,
    filename,
    timestamp,
    "mime-detected": mimeDetected,
    truncated,
  };
}

function jsonFields(json: string): Map<string, unknown> | null {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return new Map<string, unknown>(Object.entries(value));
}

export function parseCdxLine(line: string): CdxRecord | null {
  const fields = jsonFields(line);
  return fields === null ? null : cdxRecord(fields);
}

const CDX_LINE = /^\S+ (\d{14}) (\{.*\})$/;

const mayBeCandidate = (line: string) => line.includes(DOCX_MIME) || line.includes(TIKA_OOXML_MIME);

export type CdxLineResult = { kind: CdxCandidate; record: string } | { kind: "invalid" } | null;

export function filterCdxLine(line: string): CdxLineResult {
  if (!mayBeCandidate(line)) return null;
  const match = CDX_LINE.exec(line.trimEnd());
  const timestamp = match?.[1];
  const json = match?.[2];
  if (timestamp === undefined || json === undefined) return { kind: "invalid" };

  const fields = jsonFields(json);
  if (fields === null) return { kind: "invalid" };
  fields.delete("timestamp");
  const record = cdxRecord(fields);
  if (record === null) return { kind: "invalid" };

  const kind = cdxCandidate(record);
  if (kind === null) return null;
  return {
    kind,
    record: JSON.stringify(Object.fromEntries([["timestamp", timestamp], ...fields])),
  };
}

const CDX_SHARD = /^(?:.*\/)?(cdx-\d+)\.gz$/;
const CDX_COLLECTION = /(?:^|\/)collections\/([^/]+)\//;

export function cdxShardName(cdxPath: string): string | null {
  return CDX_SHARD.exec(cdxPath)?.[1] ?? null;
}

export function filteredShardKey(crawlId: string, cdxPath: string): string {
  const shard = cdxShardName(cdxPath);
  if (shard === null) throw new Error(`Not a CDX shard path: ${cdxPath}`);
  if (!isCrawlId(crawlId)) throw new Error(`Not a crawl ID: ${crawlId}`);
  if (CDX_COLLECTION.exec(cdxPath)?.[1] !== crawlId) {
    throw new Error(`CDX shard ${cdxPath} is not in crawl ${crawlId}`);
  }
  return `${CDX_FILTERED_PREFIX}${crawlId}/${shard}.jsonl`;
}

export interface CdxFilterRequest {
  cdxPath: string;
  crawlId: string;
}

export interface CdxFilterResponse {
  filterVersion: number;
  cdxPath: string;
  outputKey: string;
  records: number;
  docx: number;
  ooxml: number;
  invalid: number;
}

export function isCdxFilterResponse(value: unknown): value is CdxFilterResponse {
  if (typeof value !== "object" || value === null) return false;
  const fields = new Map<string, unknown>(Object.entries(value));
  return (
    ["cdxPath", "outputKey"].every((name) => typeof fields.get(name) === "string") &&
    ["filterVersion", "records", "docx", "ooxml", "invalid"].every((name) =>
      Number.isInteger(fields.get(name)),
    )
  );
}

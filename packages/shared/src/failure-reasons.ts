type FailureCategory = "fetch" | "invalid" | "infra" | "legacy";

const reason = (category: FailureCategory, retryable: boolean) => ({ category, retryable });

export const FAILURE_REASONS = {
  warc_forbidden: reason("fetch", true),
  warc_throttled: reason("fetch", true),
  warc_http_error: reason("fetch", true),
  warc_not_found: reason("fetch", true),
  warc_network: reason("fetch", true),
  deadline_exceeded: reason("fetch", true),
  warc_unparseable: reason("fetch", true),
  invalid_too_small: reason("invalid", false),
  invalid_not_zip: reason("invalid", false),
  invalid_truncated: reason("invalid", false),
  invalid_truncated_at_cap: reason("invalid", false),
  invalid_excess_bytes: reason("invalid", false),
  invalid_bad_central_directory: reason("invalid", false),
  invalid_integrity: reason("invalid", false),
  invalid_no_content_types: reason("invalid", false),
  invalid_no_document: reason("invalid", false),
  invalid_warc_truncated: reason("invalid", false),
  stage_upload_failed: reason("infra", true),
  source_unavailable: reason("infra", true),
  source_protocol_error: reason("infra", true),
  store_failed: reason("infra", true),
  record_failed: reason("infra", true),
  stored_truncated: reason("legacy", true),
  stored_corrupt_integrity: reason("legacy", true),
  stored_excess_bytes: reason("legacy", true),
  legacy_not_uploaded: reason("legacy", true),
  legacy_unclassified_valid: reason("legacy", true),
  legacy_unclassified_invalid: reason("legacy", false),
  invalid_too_large: reason("invalid", false),
  invalid_inflate_limit: reason("invalid", false),
  checksum_mismatch: reason("fetch", true),
  access_guestbook_required: reason("fetch", false),
  warc_forbidden_again: reason("fetch", false),
  warc_not_found_again: reason("fetch", false),
} as const;

export type FailureReason = keyof typeof FAILURE_REASONS;

export const isFailureReason = (value: string): value is FailureReason =>
  Object.hasOwn(FAILURE_REASONS, value);

export const INVALID_DOCX = {
  invalid_too_small: "File too small to be valid docx",
  invalid_not_zip: "Not a valid ZIP file (wrong magic bytes)",
  invalid_truncated: "File is truncated: no end of central directory",
  invalid_truncated_at_cap:
    "File is truncated at Common Crawl's 5 MiB limit: no end of central directory",
  invalid_excess_bytes: "File is corrupt: unexpected bytes after the zip archive",
  invalid_bad_central_directory: "File is corrupt: unreadable central directory",
  invalid_integrity: "File is corrupt: zip integrity check failed",
  invalid_no_content_types: "Missing [Content_Types].xml - not a valid Office document",
  invalid_no_document: "Missing word/document.xml - not a valid Word document",
  invalid_inflate_limit: "File inflates past the decompression limit",
} as const satisfies Partial<Record<FailureReason, string>>;

export type InvalidDocx = keyof typeof INVALID_DOCX;

export function reasonForHttpStatus(status: number): FailureReason {
  if (status === 403) return "warc_forbidden";
  if (status === 429 || status === 503) return "warc_throttled";
  if (status === 404 || status === 416) return "warc_not_found";
  return "warc_http_error";
}

export const QUARANTINE_MESSAGES = {
  stored_truncated: "stored file is truncated: no end of central directory",
  stored_corrupt_integrity: "stored file is corrupt: zip integrity check failed",
  stored_excess_bytes: "stored file is corrupt: unexpected bytes after the zip archive",
} as const satisfies Partial<Record<FailureReason, string>>;

export const REFUSED_AGAIN = {
  warc_forbidden_again:
    "Common Crawl refused the WARC read through cc-fetch again, so it is not retried",
  warc_not_found_again:
    "The WARC file or byte range was missing through cc-fetch again, so it is not retried",
} as const satisfies Partial<Record<FailureReason, string>>;

const PREFIXES: [string, FailureReason][] = [
  ...Object.entries({ ...INVALID_DOCX, ...QUARANTINE_MESSAGES, ...REFUSED_AGAIN }).flatMap(
    ([code, message]): [string, FailureReason][] =>
      isFailureReason(code) ? [[message, code]] : [],
  ),
  ["Not a valid ZIP", "invalid_not_zip"],
  ["Missing [Content_Types].xml", "invalid_no_content_types"],
  ["Missing word/document.xml", "invalid_no_document"],
  ["File is truncated: Common Crawl cut the record short", "invalid_warc_truncated"],
  ["backfill: valid docx but not uploaded", "legacy_not_uploaded"],
  ["WARC fetch via Lambda failed: R2 upload failed", "stage_upload_failed"],
  ["Recording upload failed", "record_failed"],
  ["The scrape stopped before this record's cc-fetch invocation", "source_unavailable"],
  ["cc-fetch Lambda failed", "source_unavailable"],
  ["cc-fetch Lambda returned status", "source_unavailable"],
  ["cc-fetch Lambda returned an unexpected payload", "source_protocol_error"],
  ["Unexpected cc-fetch result", "source_protocol_error"],
  ["cc-fetch returned", "source_protocol_error"],
  ["cc-fetch result", "source_protocol_error"],
];

const PATTERNS: [RegExp, FailureReason][] = [
  [/^\d+ cc-fetch invocations in a row failed/, "source_unavailable"],
  [/Invalid WARC (?:record|byte range)|Record has no warcFilename/, "warc_unparseable"],
  [/ran out of time before this record|with no time left to retry/, "deadline_exceeded"],
];

const WITH_HTTP_STATUS = [
  /^WARC fetch HTTP (\d{3})\b/,
  /^WARC fetch failed: (\d{3})\b/,
  /^WARC fetch failed after \d+ retries: (\d{3})\b/,
  /^WARC fetch blocked \((\d{3})\b/,
  /^Common Crawl kept refusing WARC requests \(last HTTP (\d{3})\)/,
];

const LAMBDA_READ =
  /^WARC fetch via Lambda failed: S3 GetObject failed after (\d+) attempts: (.*)$/s;

const S3_THROTTLE =
  /^(?:SlowDown|Throttl\w*|TooManyRequests\w*|RequestLimitExceeded|ServiceUnavailable)\b|^Unknown: (?:429|503)\b|\(HTTP (?:429|503)\)$/;

function lambdaReadReason(attempts: number, error: string): FailureReason {
  if (S3_THROTTLE.test(error)) return "warc_throttled";
  if (/^(?:Forbidden|AccessDenied)\b/.test(error)) return "warc_forbidden";
  if (/^(?:NoSuchKey|NotFound|InvalidRange)\b/.test(error)) return "warc_not_found";
  if (/^Unknown\b/.test(error)) return attempts === 1 ? "warc_forbidden" : "warc_http_error";
  if (/^InternalError\b|\(HTTP 5\d\d\)$/.test(error)) return "warc_http_error";
  return attempts === 1 ? "warc_http_error" : "warc_network";
}

export function failureReasonOf(message: string, isValidDocx: boolean | null): FailureReason {
  if (message.startsWith("R2 upload failed")) {
    return isValidDocx === null ? "stage_upload_failed" : "store_failed";
  }
  for (const [prefix, code] of PREFIXES) if (message.startsWith(prefix)) return code;
  for (const [pattern, code] of PATTERNS) if (pattern.test(message)) return code;
  for (const pattern of WITH_HTTP_STATUS) {
    const status = pattern.exec(message)?.[1];
    if (status !== undefined) return reasonForHttpStatus(Number(status));
  }
  const lambdaRead = LAMBDA_READ.exec(message);
  if (lambdaRead) return lambdaReadReason(Number(lambdaRead[1]), lambdaRead[2] ?? "");
  if (message.startsWith("WARC fetch timed out after")) return "warc_network";
  return isValidDocx === false ? "legacy_unclassified_invalid" : "legacy_unclassified_valid";
}

const AGAIN = {
  warc_forbidden: "warc_forbidden_again",
  warc_not_found: "warc_not_found_again",
} as const satisfies Partial<Record<FailureReason, keyof typeof REFUSED_AGAIN>>;

const isRefusal = (code: FailureReason): code is keyof typeof AGAIN => Object.hasOwn(AGAIN, code);

export function refusedAgain(
  message: string,
  before: readonly string[] = [],
  reason?: FailureReason,
): string | null {
  if (!LAMBDA_READ.test(message)) return null;
  const code = reason ?? failureReasonOf(message, null);
  if (!isRefusal(code)) return null;
  const again = AGAIN[code];
  const refusedBefore = before.some((earlier) => {
    const reason = failureReasonOf(earlier, null);
    return reason === code || reason === again;
  });
  return refusedBefore ? `${REFUSED_AGAIN[again]}: ${message}` : null;
}

export const isRefusedAgain = (message: string): boolean =>
  Object.values(REFUSED_AGAIN).some((prefix) => message.startsWith(prefix));

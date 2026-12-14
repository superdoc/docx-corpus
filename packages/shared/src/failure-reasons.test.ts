import { describe, expect, test } from "bun:test";
import {
  failureReasonOf,
  INVALID_DOCX,
  isRefusedAgain,
  QUARANTINE_MESSAGES,
  REFUSED_AGAIN,
  refusedAgain,
} from "./failure-reasons";

const RECORDING = new URL("expect/failure-reasons.txt", import.meta.url);
const S3 = "WARC fetch via Lambda failed: S3 GetObject failed after";
const CC_RESULT = '{"url":"https://a.example/x.docx","status":"done"}';

const invalid: string[] = [
  ...Object.values(INVALID_DOCX),
  `${INVALID_DOCX.invalid_integrity} (word/document.xml)`,
  "File is truncated: Common Crawl cut the record short (WARC-Truncated: length)",
  "Not a valid ZIP (wrong magic bytes)",
  "Missing [Content_Types].xml",
  "Missing word/document.xml",
  "Not a docx",
];

const unknownValidity: string[] = [
  "WARC fetch HTTP 403",
  "WARC fetch HTTP 403 after 21 attempts",
  "WARC fetch HTTP 429 after 21 attempts",
  "WARC fetch HTTP 503 after 21 attempts",
  "WARC fetch failed: 400 Bad Request",
  "WARC fetch failed: 404 Not Found",
  "WARC fetch failed: 416 Range Not Satisfiable",
  "WARC fetch failed: 500 Internal Server Error",
  "WARC fetch failed: 502 Bad Gateway",
  "WARC fetch failed after 10 retries: 429",
  "WARC fetch failed after 10 retries: 503",
  "WARC fetch blocked (403 Forbidden) - IP likely blocked for 24h. URL: https://a.example/x.docx",
  "WARC fetch timed out after 45000 ms",
  "The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()",
  "Common Crawl kept refusing WARC requests (last HTTP 503) for 30 minutes with no successful fetch, so the scrape stopped. Rerun later to retry these records.",
  "Common Crawl kept refusing WARC requests (last HTTP 403) for 30 minutes with no successful fetch, so the scrape stopped. Rerun later to retry these records.",
  "Invalid WARC record: no WARC header separator found",
  "Invalid WARC record: no HTTP header separator found",
  "Invalid WARC byte range: offset 0, length 0",
  `${S3} 20 attempts: SlowDown: Please reduce your request rate.`,
  `${S3} 20 attempts: Unknown: UnknownError (HTTP 503)`,
  `${S3} 20 attempts: Unknown: 503 Service Unavailable`,
  `${S3} 1 attempts: Forbidden: UnknownError`,
  `${S3} 1 attempts: AccessDenied: Access Denied`,
  `${S3} 1 attempts: NoSuchKey: The specified key does not exist.`,
  `${S3} 1 attempts: InvalidRange: The requested range is not satisfiable`,
  `${S3} 20 attempts: InternalError: We encountered an internal error. Please try again.`,
  `${S3} 20 attempts: TimeoutError: The operation was aborted due to timeout`,
  `${S3} 20 attempts: S3 returned no body`,
  `${S3} 20 attempts: NetworkingError: connect ECONNREFUSED 52.216.503.1:443`,
  `${S3} 1 attempts: InvalidArgument: Invalid argument`,
  `${S3} 1 attempts: Unknown: UnknownError`,
  `${S3} 20 attempts: Unknown: UnknownError`,
  `${S3} 3 attempts, with no time left to retry: SlowDown: Please reduce your request rate.`,
  "WARC fetch via Lambda failed: The invocation ran out of time before this record",
  "WARC fetch via Lambda failed: Invalid WARC record: no HTTP header separator found",
  "WARC fetch via Lambda failed: Invalid WARC byte range: offset 0, length 0",
  "WARC fetch via Lambda failed: Record has no warcFilename",
  "WARC fetch via Lambda failed: R2 upload failed: socket hang up",
  "R2 upload failed: socket hang up",
  "R2 upload failed: Forbidden: UnknownError",
  "Recording upload failed: Connection terminated unexpectedly",
  "The scrape stopped before this record's cc-fetch invocation",
  "cc-fetch Lambda failed: Task timed out after 300.00 seconds",
  "cc-fetch Lambda returned status 500",
  "cc-fetch Lambda returned an unexpected payload: {}",
  "5 cc-fetch invocations in a row failed, the last with: cc-fetch Lambda failed: Task timed out after 300.00 seconds",
  "Rate Exceeded.",
  "cc-fetch returned 49 results for 50 records",
  "cc-fetch returned no result 3",
  "cc-fetch result 3 is for https://a.example/x.docx, not https://a.example/y.docx",
  `Unexpected cc-fetch result, unknown status: ${CC_RESULT}`,
  `Unexpected cc-fetch result: ${CC_RESULT}`,
  ...Object.values(QUARANTINE_MESSAGES),
  `${REFUSED_AGAIN.warc_forbidden_again}: ${S3} 1 attempts: AccessDenied: Access Denied`,
  `${REFUSED_AGAIN.warc_not_found_again}: ${S3} 1 attempts: NoSuchKey: The specified key does not exist.`,
  "backfill: valid docx but not uploaded to R2",
  "an error no code matches",
];

const cases: [string, boolean | null][] = [
  ...invalid.map((message): [string, boolean] => [message, false]),
  ...unknownValidity.map((message): [string, null] => [message, null]),
  ["R2 upload failed: socket hang up", true],
  ["an error no code matches", false],
  ["an error no code matches", true],
];

test("failureReasonOf maps every message the scraper has written to a code", async () => {
  const lines = cases.map(([message, isValidDocx]) => {
    const code = failureReasonOf(message, isValidDocx);
    return `${code.padEnd(29)} ${String(isValidDocx).padEnd(5)} ${message}`;
  });
  const actual = `${lines.join("\n")}\n`;
  if (process.env.UPDATE_EXPECT === "1") {
    await Bun.write(RECORDING, actual);
    return;
  }
  const recording = Bun.file(RECORDING);
  if (!(await recording.exists())) {
    throw new Error("no recording for failure-reasons; run with UPDATE_EXPECT=1");
  }
  expect(actual).toBe(await recording.text());
});

describe("refusedAgain", () => {
  const forbidden = `${S3} 1 attempts: AccessDenied: Access Denied`;
  const missing = `${S3} 1 attempts: NoSuchKey: The specified key does not exist.`;
  const throttled = `${S3} 20 attempts: SlowDown: Please reduce your request rate.`;

  test("settles a cc-fetch 403 when the record's last failure in the crawl was a 403", () => {
    for (const before of ["WARC fetch HTTP 403", forbidden]) {
      const settled = refusedAgain(forbidden, [before]);
      expect(settled).toBe(`${REFUSED_AGAIN.warc_forbidden_again}: ${forbidden}`);
      expect(failureReasonOf(settled ?? "", null)).toBe("warc_forbidden_again");
      expect(isRefusedAgain(settled ?? "")).toBe(true);
    }
  });

  test("settles a cc-fetch missing file or range after an earlier 404 or 416", () => {
    for (const before of [
      "WARC fetch failed: 404 Not Found",
      "WARC fetch failed: 416 Range Not Satisfiable",
    ]) {
      expect(failureReasonOf(refusedAgain(missing, [before]) ?? "", null)).toBe(
        "warc_not_found_again",
      );
    }
  });

  test("leaves a first refusal, a different earlier failure, and other failures retryable", () => {
    expect(refusedAgain(forbidden)).toBeNull();
    expect(refusedAgain(forbidden, ["WARC fetch HTTP 429 after 21 attempts"])).toBeNull();
    expect(refusedAgain(forbidden, ["WARC fetch failed: 404 Not Found"])).toBeNull();
    expect(refusedAgain(throttled, [throttled])).toBeNull();
    expect(isRefusedAgain(forbidden)).toBe(false);
  });

  test("prefers cc-fetch's reason to the message, and reads the message only when there is none", () => {
    const unknown = `${S3} 1 attempts: Unknown: UnknownError`;
    expect(refusedAgain(unknown, [forbidden], "warc_http_error")).toBeNull();
    expect(refusedAgain(unknown, [forbidden], "warc_forbidden")).toBe(
      `${REFUSED_AGAIN.warc_forbidden_again}: ${unknown}`,
    );
    expect(refusedAgain(unknown, [forbidden])).toBe(
      `${REFUSED_AGAIN.warc_forbidden_again}: ${unknown}`,
    );
  });

  test("leaves a 403 over HTTPS retryable, since Common Crawl's CDN refuses requests it throttles", () => {
    const https =
      "WARC fetch blocked (403 Forbidden) - IP likely blocked for 24h. URL: https://a.example/x.docx";
    expect(refusedAgain(https, ["WARC fetch HTTP 403"])).toBeNull();
  });
});

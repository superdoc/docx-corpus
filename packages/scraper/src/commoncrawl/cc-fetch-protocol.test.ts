import { describe, expect, test } from "bun:test";
import {
  CC_FETCH_MAX_RECORDS,
  isThrottleError,
  parseCcFetchRequest,
  parseCcFetchResult,
  THROTTLE_ERROR_NAMES,
  throttleCount,
} from "./cc-fetch-protocol";

describe("isThrottleError", () => {
  test("recognizes every error name cc-fetch counts as throttling", () => {
    for (const name of THROTTLE_ERROR_NAMES) {
      expect(isThrottleError(`S3 GetObject failed after 20 attempts: ${name}: x`)).toBe(true);
    }
  });

  test.each([
    "S3 GetObject failed after 13 attempts, with no time left to retry: SlowDown: Please reduce your request rate.",
    "S3 GetObject failed after 20 attempts: Unknown: 503 Service Unavailable",
    "S3 GetObject failed after 20 attempts: TooManyRequests: 429",
    "The invocation ran out of time before this record",
  ])("treats %p as throttling", (message) => {
    expect(isThrottleError(message)).toBe(true);
  });

  test.each([
    "S3 GetObject failed after 1 attempts: NoSuchKey: The specified key does not exist.",
    "S3 GetObject failed after 20 attempts: TimeoutError: The operation was aborted due to timeout",
    "Invalid WARC byte range: offset 0, length 0",
  ])("does not treat %p as throttling", (message) => {
    expect(isThrottleError(message)).toBe(false);
  });
});

describe("throttleCount", () => {
  test("reads a positive throttle count and treats anything else as none", () => {
    expect(throttleCount({ results: [], throttles: 3 })).toBe(3);
    for (const throttles of [undefined, 0, -1, Number.NaN, Number.POSITIVE_INFINITY, "3", null]) {
      expect(throttleCount({ results: [], throttles })).toBe(0);
    }
  });
});

const SHA = "0123456789abcdef".repeat(4);
const STAGED = `incoming/${SHA}/2f1c7e0a-4b7d-4c1e-9f3a-8d2b6c5e4a10.docx`;
const FETCHED = "f".repeat(64);

const WIRE_RESULTS = {
  staged: `{"url":"https://a.example/x.docx","status":"staged","sha256":"${SHA}","sizeBytes":1234,"stagingKey":"${STAGED}","contentDisposition":"attachment; filename=\\"x.docx\\""}`,
  "staged without a Content-Disposition": `{"url":"https://a.example/x.docx","status":"staged","sha256":"${SHA}","sizeBytes":1234,"stagingKey":"${STAGED}"}`,
  exists: `{"url":"https://a.example/x.docx","status":"exists","sha256":"${SHA}","sizeBytes":1234}`,
  "staged after a trim": `{"url":"https://a.example/x.docx","status":"staged","sha256":"${SHA}","sizeBytes":1234,"repair":{"kind":"trimmed_appended_bytes","bytes":4,"fetchedSha256":"${FETCHED}"},"stagingKey":"${STAGED}"}`,
  "staged after padding": `{"url":"https://a.example/x.docx","status":"staged","sha256":"${SHA}","sizeBytes":1234,"repair":{"kind":"padded_end_record","bytes":1,"fetchedSha256":"${FETCHED}"},"stagingKey":"${STAGED}"}`,
  "exists after a trim": `{"url":"https://a.example/x.docx","status":"exists","sha256":"${SHA}","sizeBytes":1234,"repair":{"kind":"trimmed_appended_bytes","bytes":4,"fetchedSha256":"${FETCHED}"}}`,
  invalid: `{"url":"https://a.example/x.docx","status":"invalid","sizeBytes":22,"error":"File too small to be valid docx","contentDisposition":"inline"}`,
  "invalid and empty": `{"url":"https://a.example/x.docx","status":"invalid","sizeBytes":0,"error":"Not a docx"}`,
  fetch_failed: `{"url":"https://a.example/x.docx","status":"fetch_failed","error":"S3 GetObject failed after 1 attempts: NoSuchKey: The specified key does not exist."}`,
  storage_failed: `{"url":"https://a.example/x.docx","status":"storage_failed","error":"R2 upload failed: socket hang up"}`,
  "fetch_failed from the first Lambda, for an upload": `{"url":"https://a.example/x.docx","status":"fetch_failed","error":"R2 upload failed: socket hang up"}`,
  "coded invalid": `{"url":"https://a.example/x.docx","status":"invalid","sizeBytes":22,"error":"File too small to be valid docx","reason":"invalid_too_small","contentDisposition":"inline"}`,
  "coded fetch_failed with an HTTP status": `{"url":"https://a.example/x.docx","status":"fetch_failed","error":"S3 GetObject failed after 1 attempts: NoSuchKey: The specified key does not exist.","reason":"warc_not_found","httpStatus":404}`,
  "coded fetch_failed without an HTTP status": `{"url":"https://a.example/x.docx","status":"fetch_failed","error":"The invocation ran out of time before this record","reason":"deadline_exceeded"}`,
  "coded storage_failed": `{"url":"https://a.example/x.docx","status":"storage_failed","error":"R2 upload failed: Forbidden: UnknownError","reason":"stage_upload_failed","httpStatus":403}`,
};

describe("parseCcFetchResult", () => {
  test.each(Object.entries(WIRE_RESULTS))(
    "reads a %s result as the Lambda writes it and writes it back unchanged",
    (_, wire) => {
      const result = parseCcFetchResult(JSON.parse(wire));
      expect(result).not.toBeInstanceOf(Error);
      expect(JSON.stringify(result)).toBe(wire);
    },
  );

  test("ignores fields a status does not carry", () => {
    expect(
      parseCcFetchResult({ url: "u", status: "fetch_failed", error: "e", sizeBytes: 3, x: 1 }),
    ).toEqual({ url: "u", status: "fetch_failed", error: "e" });
  });

  test("drops a reason code it does not know, so a newer Lambda's codes cannot fail a record", () => {
    const result = parseCcFetchResult({
      url: "u",
      status: "fetch_failed",
      error: "e",
      reason: "x",
    });
    expect(JSON.stringify(result)).toBe('{"url":"u","status":"fetch_failed","error":"e"}');
  });

  test.each([
    ["invalid", "stage_upload_failed"],
    ["invalid", "warc_forbidden"],
    ["fetch_failed", "invalid_not_zip"],
    ["fetch_failed", "stage_upload_failed"],
    ["storage_failed", "warc_network"],
  ])("drops a reason whose category does not fit a %s result: %s", (status, reason) => {
    const result = parseCcFetchResult({ url: "u", status, sizeBytes: 1, error: "e", reason });
    expect(result).not.toBeInstanceOf(Error);
    expect(result).toHaveProperty("reason", undefined);
  });

  const staged = { url: "u", status: "staged", sha256: SHA, sizeBytes: 1234, stagingKey: STAGED };
  test.each([
    ["a non-object", null, "not an object"],
    ["an array", [], "not an object"],
    ["a result with no url", { status: "fetch_failed", error: "e" }, "no url"],
    ["an unknown status", { url: "u", status: "skipped" }, "unknown status"],
    ["a fetch_failed result with no error", { url: "u", status: "fetch_failed" }, "has no error"],
    [
      "a storage_failed result with no error",
      { url: "u", status: "storage_failed" },
      "has no error",
    ],
    ["an invalid result with no error", { url: "u", status: "invalid", sizeBytes: 1 }, "no error"],
    ["an invalid result with no size", { url: "u", status: "invalid", error: "e" }, "byte count"],
    ["a staged result with no sha256", { ...staged, sha256: undefined }, "sha256"],
    [
      "a staged result with an uppercase sha256",
      { ...staged, sha256: SHA.toUpperCase() },
      "sha256",
    ],
    ["a staged result with no size", { ...staged, sizeBytes: undefined }, "positive byte count"],
    ["a staged result with zero bytes", { ...staged, sizeBytes: 0 }, "positive byte count"],
    ["a staged result with a fractional size", { ...staged, sizeBytes: 1.5 }, "byte count"],
    ["a staged result too large to store", { ...staged, sizeBytes: 2 ** 31 }, "byte count"],
    ["a staged result with no staging key", { ...staged, stagingKey: undefined }, "stagingKey"],
    [
      "a staged result outside incoming/",
      { ...staged, stagingKey: `documents/${SHA}.docx` },
      "stagingKey",
    ],
    [
      "a staged result under another hash",
      { ...staged, stagingKey: STAGED.replace(SHA, "f".repeat(64)) },
      "stagingKey",
    ],
    ["an exists result with no sha256", { url: "u", status: "exists", sizeBytes: 1 }, "sha256"],
    ["a repair that is not an object", { ...staged, repair: 4 }, "repair"],
    [
      "a repair of an unknown kind",
      { ...staged, repair: { kind: "rewritten", bytes: 4, fetchedSha256: SHA } },
      "repair",
    ],
    [
      "padding of more than 2 bytes",
      { ...staged, repair: { kind: "padded_end_record", bytes: 3, fetchedSha256: SHA } },
      "repair",
    ],
    [
      "a repair that trimmed nothing",
      { ...staged, repair: { kind: "trimmed_appended_bytes", bytes: 0, fetchedSha256: SHA } },
      "repair",
    ],
    [
      "a repair with no fetched sha256",
      { ...staged, repair: { kind: "trimmed_appended_bytes", bytes: 4, fetchedSha256: "abc" } },
      "repair",
    ],
    [
      "a result with a non-string Content-Disposition",
      { ...staged, contentDisposition: 1 },
      "contentDisposition",
    ],
    [
      "a numeric reason",
      { url: "u", status: "invalid", sizeBytes: 1, error: "e", reason: 1 },
      "reason",
    ],
    [
      "a string HTTP status",
      { url: "u", status: "fetch_failed", error: "e", httpStatus: "403" },
      "httpStatus",
    ],
    [
      "a fractional HTTP status",
      { url: "u", status: "fetch_failed", error: "e", httpStatus: 403.5 },
      "httpStatus",
    ],
    [
      "an HTTP status out of range",
      { url: "u", status: "storage_failed", error: "e", httpStatus: 1000 },
      "httpStatus",
    ],
  ])("rejects %s, naming the problem", (_, value, problem) => {
    const result = parseCcFetchResult(value);
    if (!(result instanceof Error)) throw new Error(`Accepted ${JSON.stringify(value)}`);
    expect(result.message).toStartWith("Unexpected cc-fetch result, ");
    expect(result.message).toContain(problem);
  });
});

const WIRE_REQUESTS = {
  "a batch": `{"crawlId":"CC-MAIN-2026-17","records":[{"url":"https://a.example/x.docx","warcFilename":"crawl-data/CC-MAIN-2026-17/segments/1/warc/a.warc.gz","offset":100,"length":50},{"url":"https://b.example/y.docx","warcFilename":"crawl-data/CC-MAIN-2026-17/segments/1/warc/b.warc.gz","offset":0,"length":1}]}`,
  "the preflight": `{"crawlId":"preflight","records":[]}`,
};

describe("parseCcFetchRequest", () => {
  test.each(Object.entries(WIRE_REQUESTS))(
    "reads %s as the CLI sends it and writes it back unchanged",
    (_, wire) => {
      expect(JSON.stringify(parseCcFetchRequest(JSON.parse(wire)))).toBe(wire);
    },
  );

  const record = { url: "u", warcFilename: "f.warc.gz", offset: 0, length: 1 };
  test.each([
    ["no event", undefined, "crawl ID"],
    ["an event with no crawlId", { records: [] }, "crawl ID"],
    ["a numeric crawlId", { crawlId: 1, records: [] }, "crawl ID"],
    ["a crawlId that is a path", { crawlId: "../C", records: [] }, "crawl ID"],
    ["a crawlId of only dots", { crawlId: "..", records: [] }, "crawl ID"],
    ["an event with no records", { crawlId: "C" }, "records must be an array"],
    ["records that are not an array", { crawlId: "C", records: {} }, "records must be an array"],
    [
      "a batch over the limit",
      { crawlId: "C", records: Array.from({ length: CC_FETCH_MAX_RECORDS + 1 }, () => record) },
      `at most ${CC_FETCH_MAX_RECORDS} records`,
    ],
    ["a record that is not an object", { crawlId: "C", records: [record, "x"] }, "records[1]"],
    [
      "a record with no url",
      { crawlId: "C", records: [{ ...record, url: undefined }] },
      "records[0]",
    ],
    [
      "a record with no warcFilename",
      { crawlId: "C", records: [{ ...record, warcFilename: undefined }] },
      "records[0]",
    ],
    [
      "a record with an empty warcFilename",
      { crawlId: "C", records: [{ ...record, warcFilename: "" }] },
      "records[0]",
    ],
    [
      "a record with a string offset",
      { crawlId: "C", records: [{ ...record, offset: "100" }] },
      "records[0]",
    ],
    [
      "a record whose length was NaN before JSON",
      JSON.parse(JSON.stringify({ crawlId: "C", records: [{ ...record, length: Number.NaN }] })),
      "records[0]",
    ],
  ])("rejects %s with an error that names it", (_, event, problem) => {
    expect(() => parseCcFetchRequest(event)).toThrow(problem);
  });
});

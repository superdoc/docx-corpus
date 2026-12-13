import { describe, expect, test } from "bun:test";
import {
  isThrottleError,
  THROTTLE_ERROR_NAMES,
  throttleCount,
} from "../commoncrawl/cc-fetch-protocol";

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
    "Record has no warcFilename",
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

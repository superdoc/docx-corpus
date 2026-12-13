import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import type { CdxRecord } from "../commoncrawl/cdx-r2";
import { CommonCrawlRefusing, type Fetch, fetchWarcRecord } from "../commoncrawl/warc";
import {
  decodeWarcBytes,
  findPattern,
  parseWarcRecord,
  warcRange,
} from "../commoncrawl/warc-record";
import { originalFilename } from "../filename";
import { createRateLimiter, type RateLimiter } from "../rate-limiter";

describe("findPattern", () => {
  test("finds pattern at start of data", () => {
    const data = new Uint8Array([1, 2, 3, 4, 5]);
    expect(findPattern(data, [1, 2])).toBe(0);
  });

  test("finds pattern in middle of data", () => {
    const data = new Uint8Array([1, 2, 3, 4, 5]);
    expect(findPattern(data, [3, 4])).toBe(2);
  });

  test("finds pattern at end of data", () => {
    const data = new Uint8Array([1, 2, 3, 4, 5]);
    expect(findPattern(data, [4, 5])).toBe(3);
  });

  test("returns -1 when pattern not found", () => {
    const data = new Uint8Array([1, 2, 3, 4, 5]);
    expect(findPattern(data, [6, 7])).toBe(-1);
  });

  test("returns -1 for empty data", () => {
    const data = new Uint8Array([]);
    expect(findPattern(data, [1, 2])).toBe(-1);
  });

  test("finds single-byte pattern", () => {
    const data = new Uint8Array([1, 2, 3]);
    expect(findPattern(data, [2])).toBe(1);
  });

  test("finds CRLF CRLF pattern", () => {
    const data = new Uint8Array([65, 13, 10, 13, 10, 66]);
    expect(findPattern(data, [13, 10, 13, 10])).toBe(1);
  });

  test("handles pattern longer than data", () => {
    const data = new Uint8Array([1, 2]);
    expect(findPattern(data, [1, 2, 3, 4])).toBe(-1);
  });
});

describe("warcRange", () => {
  test("covers length bytes starting at offset, inclusive of the last byte", () => {
    expect(warcRange("1000", "500")).toBe("bytes=1000-1499");
    expect(warcRange(0, 1)).toBe("bytes=0-0");
  });

  test("handles offsets beyond 32 bits", () => {
    expect(warcRange("5368709120", "2048")).toBe("bytes=5368709120-5368711167");
  });

  test("rejects offsets and lengths that are not byte counts", () => {
    expect(() => warcRange("-1", "10")).toThrow("Invalid WARC byte range");
    expect(() => warcRange("10", "0")).toThrow("Invalid WARC byte range");
    expect(() => warcRange("1.5", "10")).toThrow("Invalid WARC byte range");
    expect(() => warcRange("abc", "10")).toThrow("Invalid WARC byte range");
    expect(() => warcRange("", "10")).toThrow("Invalid WARC byte range");
    expect(() => warcRange(" ", "10")).toThrow("Invalid WARC byte range");
    expect(() => warcRange("1e3", "10")).toThrow("Invalid WARC byte range");
    expect(() => warcRange("0x10", "10")).toThrow("Invalid WARC byte range");
    expect(() => warcRange("10", "")).toThrow("Invalid WARC byte range");
    expect(() => warcRange(-1, 10)).toThrow("Invalid WARC byte range");
  });
});

describe("decodeWarcBytes", () => {
  test("gunzips a gzip member and passes other bytes through", () => {
    const raw = new TextEncoder().encode("WARC/1.0\r\n");
    expect(decodeWarcBytes(Bun.gzipSync(raw))).toEqual(raw);
    expect(decodeWarcBytes(raw)).toEqual(raw);
  });
});

const CRLF2 = new Uint8Array([13, 10, 13, 10]);

function bytes(...parts: (string | Uint8Array)[]): Uint8Array {
  const encoded = parts.map((p) => (typeof p === "string" ? new TextEncoder().encode(p) : p));
  const result = new Uint8Array(encoded.reduce((sum, p) => sum + p.length, 0));
  let offset = 0;
  for (const part of encoded) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

function warcRecord(
  httpHeader: string | Uint8Array,
  body: string | Uint8Array,
  terminator = false,
) {
  const block = bytes(httpHeader, body);
  return bytes(
    `WARC/1.0\r\nWARC-Type: response\r\nContent-Length: ${block.length}\r\n\r\n`,
    block,
    terminator ? CRLF2 : new Uint8Array(),
  );
}

const text = (data: Uint8Array) => new TextDecoder().decode(data);

describe("parseWarcRecord", () => {
  test("returns the HTTP body", () => {
    const result = parseWarcRecord(warcRecord("HTTP/1.1 200 OK\r\n\r\n", "hello"));
    expect(text(result.content)).toBe("hello");
    expect(result.contentLength).toBe(5);
  });

  test("returns the HTTP Content-Disposition header", () => {
    const header = 'HTTP/1.1 200 OK\r\ncontent-disposition: attachment; filename="a.docx"\r\n\r\n';
    expect(parseWarcRecord(warcRecord(header, "x")).contentDisposition).toBe(
      'attachment; filename="a.docx"',
    );
    expect(
      parseWarcRecord(warcRecord("HTTP/1.1 200 OK\r\n\r\n", "x")).contentDisposition,
    ).toBeUndefined();
  });

  test("keeps an ISO-8859-1 file name in Content-Disposition", () => {
    const header = bytes(
      'HTTP/1.1 200 OK\r\nContent-Disposition: attachment; filename="caf',
      new Uint8Array([0xe9]),
      '.docx"\r\n\r\n',
    );
    const result = parseWarcRecord(warcRecord(header, "x"));
    expect(result.contentDisposition).toBe('attachment; filename="café.docx"');
    expect(originalFilename("https://example.com/other.docx", result.contentDisposition)).toBe(
      "café.docx",
    );
  });

  test("handles binary body content", () => {
    const binaryBody = new Uint8Array([0x00, 0xff, 0x50, 0x4b, 0x03, 0x04]);
    const result = parseWarcRecord(warcRecord("HTTP/1.1 200 OK\r\n\r\n", binaryBody));
    expect(result.content).toEqual(binaryBody);
  });

  test("handles empty body", () => {
    const result = parseWarcRecord(warcRecord("HTTP/1.1 200 OK\r\n\r\n", ""));
    expect(result.contentLength).toBe(0);
  });

  test("returns the WARC-Truncated reason when Common Crawl cut the record short", () => {
    const record = warcRecord("HTTP/1.1 200 OK\r\n\r\n", "partial");
    const marked = bytes(
      "WARC/1.0\r\nWARC-Truncated: length\r\n",
      record.subarray("WARC/1.0\r\n".length),
    );
    expect(parseWarcRecord(marked).truncated).toBe("length");
    expect(parseWarcRecord(record).truncated).toBeUndefined();
  });

  test("throws when WARC header separator missing", () => {
    expect(() => parseWarcRecord(bytes("WARC/1.0\r\nWARC-Type: response\r\n"))).toThrow(
      "Invalid WARC record: no WARC header separator found",
    );
  });

  test("throws when HTTP header separator missing", () => {
    const data = bytes("WARC/1.0\r\nWARC-Type: response\r\n", CRLF2, "HTTP/1.1 200 OK\r\n");
    expect(() => parseWarcRecord(data)).toThrow(
      "Invalid WARC record: no HTTP header separator found",
    );
  });

  test("respects HTTP Content-Length and excludes WARC record terminator", () => {
    const data = warcRecord("HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\n", "hello", true);
    expect(text(parseWarcRecord(data).content)).toBe("hello");
  });

  test("reads HTTP Content-Length case-insensitively", () => {
    const data = warcRecord("HTTP/1.1 200 OK\r\ncontent-length: 5\r\n\r\n", "hello+extra");
    expect(text(parseWarcRecord(data).content)).toBe("hello");
  });

  test("WARC Content-Length alone excludes record terminator (no HTTP Content-Length)", () => {
    const data = warcRecord("HTTP/1.1 200 OK\r\n\r\n", "no-http-clen", true);
    expect(text(parseWarcRecord(data).content)).toBe("no-http-clen");
  });

  test("falls back to slicing to end when no Content-Length present at all", () => {
    const data = bytes(
      "WARC/1.0\r\nWARC-Type: response\r\n\r\n",
      "HTTP/1.1 200 OK\r\n\r\n",
      "no-clen-anywhere",
    );
    expect(text(parseWarcRecord(data).content)).toBe("no-clen-anywhere");
  });

  test("falls back when Content-Length exceeds available data", () => {
    const data = bytes(
      "WARC/1.0\r\nWARC-Type: response\r\n\r\n",
      "HTTP/1.1 200 OK\r\nContent-Length: 9999999\r\n\r\n",
      "short",
    );
    expect(text(parseWarcRecord(data).content)).toBe("short");
  });
});

describe("fetchWarcRecord", () => {
  const record: CdxRecord = {
    url: "https://example.com/a.docx",
    mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    status: "200",
    digest: "sha1:A",
    length: "100",
    offset: "0",
    filename: "crawl-data/CC-MAIN-2025-01/warc/a.warc.gz",
  };

  afterEach(() => {
    mock.restore();
  });

  test("releases the body of each 503 response it retries", async () => {
    const unavailable = new Response("Service Unavailable", { status: 503 });
    const archived = Bun.gzipSync(new Uint8Array(warcRecord("HTTP/1.1 200 OK\r\n\r\n", "hello")));
    spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(unavailable)
      .mockResolvedValueOnce(new Response(archived, { status: 206 }));

    const result = await fetchWarcRecord(record, { maxBackoffMs: 1 });
    expect(text(result.content)).toBe("hello");
    expect(unavailable.bodyUsed).toBe(true);
  });
});

function fakeClock() {
  let time = 0;
  return {
    now: () => time,
    sleep: async (ms: number) => {
      time += ms;
    },
  };
}

type Reply = number | (() => Response);

function scriptedFetch(replies: Reply[], clock: { now: () => number }) {
  const calls: number[] = [];
  const archived = Bun.gzipSync(new Uint8Array(warcRecord("HTTP/1.1 200 OK\r\n\r\n", "hello")));
  const fetch: Fetch = async () => {
    calls.push(clock.now());
    const reply = replies.length > 1 ? replies.shift() : replies[0];
    if (reply === undefined) throw new Error("No reply scripted");
    if (typeof reply === "function") return reply();
    return reply === 206
      ? new Response(archived, { status: 206 })
      : new Response("refused", { status: reply });
  };
  return { fetch, calls };
}

function sharedLimiter(clock: ReturnType<typeof fakeClock>, events: string[] = []): RateLimiter {
  const limiter = createRateLimiter({
    initialRps: 1000,
    minRps: 1,
    maxRps: 1000,
    firstPauseMs: 2000,
    random: () => 1,
    ...clock,
  });
  return {
    ...limiter,
    acquire: async (budgetMs) => {
      events.push("acquire");
      await limiter.acquire(budgetMs);
    },
    reportSuccess: () => {
      events.push("success");
      limiter.reportSuccess();
    },
    reportError: (status) => {
      events.push(`error ${status}`);
      limiter.reportError(status);
    },
  };
}

describe("fetchWarcRecord slow-down handling", () => {
  const record: CdxRecord = {
    url: "https://example.com/a.docx",
    mime: "",
    status: "200",
    digest: "D",
    length: "100",
    offset: "0",
    filename: "crawl-data/C/a.warc.gz",
  };

  for (const status of [403, 429, 503]) {
    test(`backs off on HTTP ${status}, takes a new token for each attempt, and tells the limiter`, async () => {
      const clock = fakeClock();
      const events: string[] = [];
      const rateLimiter = sharedLimiter(clock, events);
      const { fetch, calls } = scriptedFetch([status, status, 206], clock);
      const errors: string[] = [];

      const result = await fetchWarcRecord(record, {
        fetch,
        rateLimiter,
        sleep: clock.sleep,
        onError: (_status, _url, message) => errors.push(message),
      });

      expect(text(result.content)).toBe("hello");
      expect(events).toEqual([
        "acquire",
        `error ${status}`,
        "acquire",
        `error ${status}`,
        "acquire",
        "success",
      ]);
      expect(calls).toHaveLength(3);
      expect((calls[1] ?? 0) - (calls[0] ?? 0)).toBeGreaterThanOrEqual(2000);
      expect((calls[2] ?? 0) - (calls[1] ?? 0)).toBeGreaterThanOrEqual(4000);
      expect(errors[0]).toEndWith("- slowing down");
    });
  }

  test("a refusal seen by one worker pauses the next request of every other worker", async () => {
    const clock = fakeClock();
    const rateLimiter = sharedLimiter(clock);
    const refused = scriptedFetch([403], clock);
    await expect(
      fetchWarcRecord(record, {
        fetch: refused.fetch,
        rateLimiter,
        sleep: async () => {},
        maxSlowDownRetries: 0,
      }),
    ).rejects.toThrow("WARC fetch HTTP 403 after 1 attempts");

    const other = scriptedFetch([206], clock);
    await fetchWarcRecord(record, { fetch: other.fetch, rateLimiter, sleep: clock.sleep });
    expect(refused.calls).toEqual([0]);
    expect(other.calls).toEqual([2000]);
  });

  test("gives up on one record after its own slow-down retries while others succeed", async () => {
    const clock = fakeClock();
    const { fetch, calls } = scriptedFetch([403], clock);
    const err = await fetchWarcRecord(record, {
      fetch,
      rateLimiter: sharedLimiter(clock),
      sleep: clock.sleep,
      maxSlowDownRetries: 3,
    }).catch((e: unknown) => e);
    expect(String(err)).toBe("HttpError: WARC fetch HTTP 403 after 4 attempts");
    expect(calls).toHaveLength(4);
  });

  test("stops the run when the budget runs out, without sending a request after it", async () => {
    const clock = fakeClock();
    const { fetch, calls } = scriptedFetch([503], clock);
    const err = await fetchWarcRecord(record, {
      fetch,
      rateLimiter: sharedLimiter(clock),
      sleep: clock.sleep,
      slowDownBudgetMs: 10 * 60_000,
      maxSlowDownRetries: 1000,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CommonCrawlRefusing);
    expect(String(err)).toContain("(last HTTP 503) for 10 minutes");
    expect(clock.now()).toBe(10 * 60_000);
    expect(calls.every((time) => time < 10 * 60_000)).toBe(true);
  });

  test("once the budget is spent, another worker stops without a request or a fresh pause", async () => {
    const clock = fakeClock();
    const options = {
      rateLimiter: sharedLimiter(clock),
      sleep: clock.sleep,
      slowDownBudgetMs: 10 * 60_000,
      maxSlowDownRetries: 1000,
    };
    const first = scriptedFetch([503], clock);
    await fetchWarcRecord(record, { ...options, fetch: first.fetch }).catch(() => {});
    const stoppedAt = clock.now();

    const other = scriptedFetch([206], clock);
    const err = await fetchWarcRecord(record, { ...options, fetch: other.fetch }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(CommonCrawlRefusing);
    expect(String(err)).toContain("(last HTTP 503)");
    expect(other.calls).toEqual([]);
    expect(clock.now()).toBe(stoppedAt);
  });

  test("retries 5xx errors and network errors without pausing, and never retries a 404", async () => {
    const clock = fakeClock();
    const events: string[] = [];
    const reset = () => {
      throw new TypeError("connection reset");
    };
    const { fetch, calls } = scriptedFetch([502, reset, 206], clock);
    const rateLimiter = sharedLimiter(clock, events);
    await fetchWarcRecord(record, { fetch, rateLimiter, sleep: clock.sleep });
    expect(events).toEqual(["acquire", "error 502", "acquire", "acquire", "success"]);
    expect(calls).toHaveLength(3);
    expect(rateLimiter.getCurrentRps()).toBe(1000);

    const missing = scriptedFetch([404, 206], clock);
    await expect(
      fetchWarcRecord(record, { fetch: missing.fetch, rateLimiter, sleep: clock.sleep }),
    ).rejects.toThrow("WARC fetch failed: 404");
    expect(missing.calls).toHaveLength(1);
  });

  test("the timeout covers reading the body, not only the response headers", async () => {
    const stalled = (signal: AbortSignal | null | undefined) =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("WARC/1.0"));
            signal?.addEventListener("abort", () => controller.error(signal.reason));
          },
        }),
        { status: 206 },
      );
    const archived = Bun.gzipSync(new Uint8Array(warcRecord("HTTP/1.1 200 OK\r\n\r\n", "hello")));
    let calls = 0;
    const fetch: Fetch = async (_url, init) => {
      calls++;
      return calls === 1 ? stalled(init.signal) : new Response(archived, { status: 206 });
    };

    const result = await fetchWarcRecord(record, { fetch, timeoutMs: 20, sleep: async () => {} });
    expect(text(result.content)).toBe("hello");
    expect(calls).toBe(2);

    calls = 0;
    await expect(fetchWarcRecord(record, { fetch, timeoutMs: 20, maxRetries: 0 })).rejects.toThrow(
      "WARC fetch timed out after 20 ms",
    );
  });
});

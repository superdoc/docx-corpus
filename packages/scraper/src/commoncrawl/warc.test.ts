import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import type { CdxRecord } from "./cdx-filter-protocol";
import { CommonCrawlRefusing, type Fetch, fetchWarcRecord } from "./warc";
import { createRateLimiter, type RateLimiter } from "../rate-limiter";

import { text, warcRecord } from "../warc/test-record";

describe("fetchWarcRecord", () => {
  const record: CdxRecord = {
    url: "https://example.com/a.docx",
    mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    status: "200",
    digest: "sha1:A",
    length: 100,
    offset: 0,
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

  test("asks data.commoncrawl.org for the record's byte range with the corpus User-Agent", async () => {
    const seen: { url: string; headers: Headers }[] = [];
    const archived = Bun.gzipSync(new Uint8Array(warcRecord("HTTP/1.1 200 OK\r\n\r\n", "hello")));
    const fetch: Fetch = async (url, init) => {
      seen.push({ url, headers: new Headers(init.headers) });
      return new Response(archived, { status: 206 });
    };
    await fetchWarcRecord({ ...record, offset: 10 }, { fetch });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe(
      "https://data.commoncrawl.org/crawl-data/CC-MAIN-2025-01/warc/a.warc.gz",
    );
    expect(seen[0]?.headers.get("range")).toBe("bytes=10-109");
    expect(seen[0]?.headers.get("user-agent")).toBe(
      "docx-corpus (https://github.com/superdoc/docx-corpus)",
    );
  });

  test("stops with the Common Crawl refusal, whatever refusal the caller passes", async () => {
    const reported: string[] = [];
    const err = await fetchWarcRecord(record, {
      fetch: async () => new Response("refused", { status: 503 }),
      slowDownBudgetMs: 0,
      refusing: () => new Error("other archive"),
      onError: (status, url, message) => reported.push(`${status} ${url} ${message}`),
    }).catch((e: unknown) => e);
    if (!(err instanceof CommonCrawlRefusing))
      throw new Error(`expected a refusal, got ${String(err)}`);
    expect(err.name).toBe("CommonCrawlRefusing");
    expect(err.status).toBe(503);
    expect(err.message).toBe(
      "Common Crawl kept refusing WARC requests (last HTTP 503) for 0 minutes with no successful " +
        "fetch, so the scrape stopped. Rerun later to retry these records.",
    );
    expect(reported).toEqual([
      "503 https://example.com/a.docx 503 Service Unavailable - slowing down",
    ]);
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
    length: 100,
    offset: 0,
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

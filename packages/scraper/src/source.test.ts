import { describe, expect, test } from "bun:test";
import { failureReasonOf } from "@docx-corpus/shared/failure-reasons";
import type { CdxRecord } from "./commoncrawl/cdx-filter-protocol";
import { CommonCrawlRefusing } from "./commoncrawl/warc";
import type { RateLimiter } from "./rate-limiter";
import { type FetchWarcRecord, httpsSource, SourceError } from "./source";
import { computeHash } from "./validation";
import { declaringInflatedBytes, docxBytes } from "./test-zip";

const DOCX = docxBytes();

const record: CdxRecord = {
  url: "https://example.com/a.docx",
  mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  status: "200",
  digest: "D",
  length: 100,
  offset: 0,
  filename: "crawl-data/C/x.warc.gz",
};

function recordingLimiter(events: string[]): RateLimiter {
  return {
    acquire: async () => {
      events.push("acquire");
    },
    reportSuccess: () => {},
    reportError: () => {},
    slowDown: () => undefined,
    getCurrentRps: () => 1,
    getStats: () => ({ successCount: 0, errorCount: 0 }),
  };
}

describe("httpsSource", () => {
  test("leaves taking rate-limiter tokens to the fetch, which takes one per attempt", async () => {
    const events: string[] = [];
    const rateLimiter = recordingLimiter(events);
    const onError = () => {};
    const fetch: FetchWarcRecord = async (_record, options) => {
      events.push("fetch");
      expect(options.timeoutMs).toBe(1234);
      expect(options.rateLimiter).toBe(rateLimiter);
      expect(options.onError).toBe(onError);
      return { content: DOCX, contentLength: DOCX.length };
    };
    const source = httpsSource({ writeIfNotExists: async () => true }, 3, fetch);

    expect(source.concurrency).toBe(3);
    await source.fetch(record, { crawlId: "C", timeoutMs: 1234, rateLimiter, onError });
    await source.fetch(record, { crawlId: "C", timeoutMs: 1234, rateLimiter, onError });
    expect(events).toEqual(["fetch", "fetch"]);
  });

  test("stores a valid docx under its hash only when saved", async () => {
    const writes: string[] = [];
    const fetch: FetchWarcRecord = async () => ({
      content: DOCX,
      contentLength: DOCX.length,
      contentDisposition: 'attachment; filename="a.docx"',
    });
    const source = httpsSource(
      {
        writeIfNotExists: async (key, content) => {
          expect(content).toBe(DOCX);
          writes.push(key);
          return true;
        },
      },
      1,
      fetch,
    );

    const fetched = await source.fetch(record, { crawlId: "C" });
    if (fetched.kind !== "docx") throw new Error(`expected a docx, got ${fetched.kind}`);
    const sha256 = await computeHash(DOCX);
    expect(fetched.sha256).toBe(sha256);
    expect(fetched.sizeBytes).toBe(DOCX.length);
    expect(fetched.contentDisposition).toBe('attachment; filename="a.docx"');

    await fetched.discard();
    expect(writes).toEqual([]);
    expect(await fetched.save()).toBe(true);
    expect(writes).toEqual([`documents/${sha256}.docx`]);
  });

  test("saves a docx sent with bytes after it as the trimmed file, under the trimmed file's hash", async () => {
    const served = new Uint8Array([...DOCX, 13, 10]);
    const saved: Uint8Array[] = [];
    const source = httpsSource(
      {
        writeIfNotExists: async (_key, content) => {
          saved.push(content);
          return true;
        },
      },
      1,
      async () => ({ content: served, contentLength: served.length }),
    );
    const fetched = await source.fetch(record, { crawlId: "C" });
    expect(fetched).toMatchObject({
      kind: "docx",
      sha256: await computeHash(DOCX),
      sizeBytes: DOCX.length,
      repair: {
        kind: "trimmed_appended_bytes",
        bytes: 2,
        fetchedSha256: await computeHash(served),
      },
    });
    if (fetched.kind !== "docx") throw new Error(`expected a docx, got ${fetched.kind}`);
    await fetched.save();
    expect(saved).toEqual([DOCX]);
  });

  test("reports a body that is not a docx with the validator's error", async () => {
    const body = new TextEncoder().encode("<html>not found</html>");
    const source = httpsSource({ writeIfNotExists: async () => true }, 1, async () => ({
      content: body,
      contentLength: body.length,
    }));

    expect(await source.fetch(record, { crawlId: "C" })).toEqual({
      kind: "invalid",
      sizeBytes: body.length,
      error: "File too small to be valid docx",
      contentDisposition: undefined,
    });
  });

  test("rejects a docx that inflates past the limit, as the other sources do", async () => {
    const content = declaringInflatedBytes(DOCX, 600 * 1024 * 1024);
    const source = httpsSource({ writeIfNotExists: async () => true }, 1, async () => ({
      content,
      contentLength: content.length,
    }));
    const fetched = await source.fetch(record, { crawlId: "C" });
    if (fetched.kind !== "invalid") throw new Error(`expected a rejection, got ${fetched.kind}`);
    expect(failureReasonOf(fetched.error, false)).toBe("invalid_inflate_limit");
  });

  test("never stores a docx Common Crawl cut short", async () => {
    const writes: string[] = [];
    const source = httpsSource(
      {
        writeIfNotExists: async (key) => {
          writes.push(key);
          return true;
        },
      },
      1,
      async () => {
        const content = DOCX.subarray(0, -30);
        return { content, contentLength: content.length, truncated: "length" };
      },
    );

    expect(await source.fetch(record, { crawlId: "C" })).toMatchObject({
      kind: "invalid",
      error: "File is truncated: Common Crawl cut the record short (WARC-Truncated: length)",
    });
    expect(writes).toEqual([]);
  });

  test("stops the scrape when Common Crawl keeps refusing every request", async () => {
    const source = httpsSource({ writeIfNotExists: async () => true }, 1, async () => {
      throw new CommonCrawlRefusing(403, 30 * 60_000);
    });

    const err = await source.fetch(record, { crawlId: "C" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SourceError);
    expect(String(err)).toContain("(last HTTP 403) for 30 minutes");
  });

  test("rethrows a fetch failure unchanged", async () => {
    const source = httpsSource({ writeIfNotExists: async () => true }, 1, async () => {
      throw new Error("WARC fetch failed after 10 retries: 503");
    });

    await expect(source.fetch(record, { crawlId: "C" })).rejects.toThrow(
      "WARC fetch failed after 10 retries: 503",
    );
  });
});

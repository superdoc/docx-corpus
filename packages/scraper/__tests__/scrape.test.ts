import { describe, expect, test } from "bun:test";
import type { DbClient } from "@docx-corpus/shared";
import { ccFetchInvoker, lambdaSource } from "../commoncrawl/cc-fetch";
import type { CdxRecord } from "../commoncrawl/cdx-r2";
import type { CrawlCompleteness } from "../commoncrawl/crawls";
import type { Config } from "../config";
import { createRateLimiter } from "../rate-limiter";
import { processRecord, type ScrapeDeps, scrape } from "../scraper";
import { type FetchWarcRecord, httpsSource } from "../source";

const r2 = { accountId: "test", accessKeyId: "test", secretAccessKey: "test", bucket: "bucket" };
const config: Config = {
  crawl: { id: "", concurrency: 1, rateLimitRps: 1, maxRps: 1, minRps: 1, timeoutMs: 1000 },
  storage: { localPath: "/nonexistent" },
  database: { url: "postgres://unused" },
  r2,
};

const record = (url: string): CdxRecord => ({
  url,
  mime: "",
  status: "200",
  digest: "",
  length: "1",
  offset: "0",
  filename: "f",
});

const completeness = (status: CrawlCompleteness["status"]): CrawlCompleteness => ({
  crawlId: "C",
  status,
  expected: ["cdx-00000", "cdx-00001"],
  present: status === "partial" ? ["cdx-00000"] : [],
  missing: status === "partial" ? ["cdx-00001"] : [],
});

function fakeDeps(overrides: Partial<ScrapeDeps> & { processedUrls?: string[] } = {}) {
  const outcomes: Parameters<DbClient["recordOutcome"]>[0][] = [];
  const calls = { createDb: 0, manifest: 0, duplicates: [] as string[], outcomes };
  const processed = new Set(
    (overrides.processedUrls ?? []).map((url) =>
      new Bun.CryptoHasher("md5").update(url).digest("hex"),
    ),
  );
  const deps: ScrapeDeps = {
    createDb: async () => {
      calls.createDb++;
      return {
        recordOutcome: async (doc) => {
          outcomes.push(doc);
        },
        getDocument: async () => null,
        findRemoved: async () => null,
        getProcessedUrlHashes: async () => processed,
        getUrlsForCrawl: async () => new Set(),
        upsertDuplicateBatch: async (batch) => {
          calls.duplicates.push(...batch.map((d) => d.sourceUrl));
        },
      };
    },
    createStorage: () => ({
      read: async () => null,
      write: async () => {},
      writeIfNotExists: async () => true,
      delete: async () => {},
    }),
    createSource: (storage) => httpsSource(storage, 1),
    streamCdx: async function* () {},
    crawlCompleteness: async () => completeness("complete"),
    generateManifest: async () => {
      calls.manifest++;
      return null;
    },
    ...overrides,
  };
  return { deps, calls };
}

const options = { config, crawlIds: ["C"], version: "test" };

describe("scrape", () => {
  test("refuses a partially filtered crawl before touching the database", async () => {
    const { deps, calls } = fakeDeps({ crawlCompleteness: async () => completeness("partial") });
    await expect(scrape(options, deps)).rejects.toThrow(
      "C is partially filtered (1 of 2 CDX shards missing)",
    );
    expect(calls.createDb).toBe(0);
  });

  test("refuses an unfiltered crawl even with --allow-partial", async () => {
    const { deps } = fakeDeps({ crawlCompleteness: async () => completeness("unfiltered") });
    await expect(scrape({ ...options, allowPartial: true }, deps)).rejects.toThrow(
      "C has not been filtered",
    );
  });

  test("scrapes a partially filtered crawl with --allow-partial", async () => {
    const { deps, calls } = fakeDeps({ crawlCompleteness: async () => completeness("partial") });
    await scrape({ ...options, allowPartial: true }, deps);
    expect(calls.manifest).toBe(1);
  });

  test("a failed save leaves a retryable outcome and fails the run without publishing", async () => {
    const url = "https://a.example/x.docx";
    const { deps, calls } = fakeDeps({
      streamCdx: async function* () {
        yield record(url);
      },
      createSource: () => ({
        concurrency: 1,
        fetch: async () => ({
          kind: "docx",
          sha256: "a".repeat(64),
          sizeBytes: 1024,
          save: async () => {
            throw new Error("write unavailable");
          },
          discard: async () => {},
        }),
      }),
    });
    await expect(scrape(options, deps)).rejects.toThrow("write unavailable");
    expect(calls.manifest).toBe(0);
    expect(calls.outcomes).toHaveLength(1);
    expect(calls.outcomes[0]).toMatchObject({
      status: "failed",
      source_url: url,
      crawl_id: "C",
      error_message: "R2 upload failed: write unavailable",
      is_valid_docx: true,
    });
    expect(calls.outcomes[0].id).toStartWith("failed-");
  });

  test.each([
    { StatusCode: 500 },
    { StatusCode: 200, Payload: new TextEncoder().encode('{"results":[null]}') },
    {
      StatusCode: 200,
      Payload: new TextEncoder().encode(
        '{"results":[{"url":"https://a.example/x.docx","status":"fetch_failed","error":42}]}',
      ),
    },
  ])("a failed or malformed Lambda response blocks publication (%#)", async (response) => {
    const url = "https://a.example/x.docx";
    const { deps, calls } = fakeDeps({
      streamCdx: async function* () {
        yield record(url);
      },
      createSource: () =>
        lambdaSource({
          invoke: ccFetchInvoker(async () => response),
          staging: { promote: async () => true, drop: async () => {} },
          invocations: 1,
          batchSize: 1,
        }),
    });
    await expect(scrape(options, deps)).rejects.toThrow("manifest was not regenerated");
    expect(calls.manifest).toBe(0);
    expect(calls.outcomes).toMatchObject([{ source_url: url, status: "failed" }]);
  });

  test("a failed database write fails the run without publishing", async () => {
    const { deps, calls } = fakeDeps({
      streamCdx: async function* () {
        yield record("https://a.example/x.docx");
      },
      createSource: () => ({
        concurrency: 1,
        fetch: async () => ({ kind: "invalid", sizeBytes: 1, error: "too small" }),
      }),
    });
    const db = await deps.createDb(config.database.url);
    db.recordOutcome = async () => {
      throw new Error("connection refused");
    };
    deps.createDb = async () => db;
    await expect(scrape(options, deps)).rejects.toThrow("connection refused");
    expect(calls.manifest).toBe(0);
  });

  test("ordinary WARC and validation failures still let the run publish", async () => {
    const { deps, calls } = fakeDeps({
      streamCdx: async function* () {
        yield record("https://a.example/x.docx");
        yield record("https://a.example/y.docx");
      },
      createSource: () => ({
        concurrency: 1,
        fetch: async ({ url }) => {
          if (url.endsWith("x.docx")) throw new Error("WARC unavailable");
          return { kind: "invalid", sizeBytes: 1, error: "too small" };
        },
      }),
    });
    await scrape(options, deps);
    expect(calls.outcomes.map((doc) => doc.error_message)).toEqual([
      "WARC unavailable",
      "too small",
    ]);
    expect(calls.manifest).toBe(1);
  });

  test("a CDX stream error fails the run, keeps processed results, and skips the manifest", async () => {
    const url = "https://a.example/x.docx";
    const { deps, calls } = fakeDeps({
      processedUrls: [url],
      streamCdx: async function* () {
        yield record(url);
        throw new Error("R2 connection reset");
      },
    });
    await expect(scrape(options, deps)).rejects.toThrow("C: R2 connection reset");
    expect(calls.duplicates).toEqual([url]);
    expect(calls.manifest).toBe(0);
  });
});

describe("processRecord filenames", () => {
  const DOCX = new Uint8Array([
    0x50,
    0x4b,
    0x03,
    0x04,
    ...new TextEncoder().encode("[Content_Types].xml word/document.xml ".repeat(4)),
  ]);
  const word = "https://www.legislation.gov.au/F2020L01234/latest/word";

  async function filenameFor(url: string, fetch: FetchWarcRecord) {
    const filenames: (string | null | undefined)[] = [];
    await processRecord(record(url), {
      db: {
        recordOutcome: async (doc) => {
          filenames.push(doc.original_filename);
        },
        getDocument: async () => null,
        findRemoved: async () => null,
      },
      source: httpsSource({ writeIfNotExists: async () => true }, 1, fetch),
      config,
      crawlId: "C",
      stats: { saved: 0, skipped: 0, failed: 0 },
      rateLimiter: createRateLimiter({ initialRps: 1000, minRps: 1, maxRps: 1000 }),
      processedHashes: new Set(),
    });
    return filenames;
  }

  test("come from the response's Content-Disposition", async () => {
    const fetch = async () => ({
      content: DOCX,
      contentLength: DOCX.length,
      contentDisposition: 'attachment; filename="F2020L01234.docx"',
    });
    expect(await filenameFor(word, fetch)).toEqual(["F2020L01234.docx"]);
  });

  test("are unknown.docx when neither the response nor the URL names the file", async () => {
    const fetch = async () => ({ content: DOCX, contentLength: DOCX.length });
    expect(await filenameFor(word, fetch)).toEqual(["unknown.docx"]);
  });
});

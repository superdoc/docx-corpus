import { describe, expect, test } from "bun:test";
import type { CdxRecord } from "../commoncrawl/cdx-r2";
import type { CrawlCompleteness } from "../commoncrawl/crawls";
import type { Config } from "../config";
import { type ScrapeDeps, scrape } from "../scraper";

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
  const calls = { createDb: 0, manifest: 0, duplicates: [] as string[] };
  const processed = new Set(
    (overrides.processedUrls ?? []).map((url) =>
      new Bun.CryptoHasher("md5").update(url).digest("hex"),
    ),
  );
  const deps: ScrapeDeps = {
    createDb: async () => {
      calls.createDb++;
      return {
        recordOutcome: async () => {},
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

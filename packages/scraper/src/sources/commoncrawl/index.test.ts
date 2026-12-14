import { describe, expect, test } from "bun:test";
import { FAILURE_REASONS, failureReasonOf } from "@docx-corpus/shared/failure-reasons";
import type { CdxRecord } from "../../commoncrawl/cdx-filter-protocol";
import { fetchWarcRecord } from "../../commoncrawl/warc";
import { httpsSource } from "../../source";
import { docxBytes } from "../../test-zip";
import { warcRecord } from "../../warc/test-record";
import { createSourceContext } from "../context";
import { describeSourceContract } from "../contract";
import { defineSource, type FetchOutcome, type Http, SourceHalt } from "../types";
import { candidateOf, commonCrawlAdapter, type CommonCrawlDeps } from "./index";

const R2 = { accountId: "a", accessKeyId: "k", secretAccessKey: "s", bucket: "b" };
const CRAWL = "CC-MAIN-2026-01";

const BODIES: Record<string, Uint8Array | number> = {
  "docx.warc.gz": docxBytes("hello"),
  "other.warc.gz": docxBytes("other"),
  "notzip.warc.gz": new TextEncoder().encode("<html>not a docx</html>".repeat(10)),
  "missing.warc.gz": 404,
  "forbidden.warc.gz": 403,
};

const cdx = (url: string, filename: string): CdxRecord => ({
  url,
  mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  status: "200",
  digest: `sha1:${filename}`,
  offset: 0,
  length: 1000,
  filename: `crawl-data/${CRAWL}/warc/${filename}`,
  timestamp: "20260101000000",
});

const line = (record: CdxRecord) =>
  JSON.stringify({ ...record, offset: String(record.offset), length: String(record.length) });

const SHARDS: Record<string, CdxRecord[]> = {
  "cdx-00000.jsonl": [
    cdx("https://a.example/1.docx", "docx.warc.gz"),
    cdx("https://a.example/2.docx", "notzip.warc.gz"),
  ],
  "cdx-00001.jsonl": [
    cdx("https://a.example/3.docx", "missing.warc.gz"),
    cdx("https://a.example/1.docx", "other.warc.gz"),
  ],
  "cdx-00002.jsonl": [cdx("https://a.example/4.docx", "other.warc.gz")],
};

const deps: CommonCrawlDeps = {
  crawlIds: async () => [CRAWL],
  completeness: async (_r2, crawlId) => ({
    crawlId,
    status: "complete",
    expected: [],
    present: [],
    missing: [],
  }),
  listShards: async () => Object.keys(SHARDS).reverse(),
  readShard: async (_r2, key) => (SHARDS[key] ?? []).map(line).join("\n"),
};

const http: Http = async (url) => {
  const name = url.split("/").pop() ?? "";
  if (name === "reset.warc.gz") throw new TypeError("fetch failed");
  const body = BODIES[name];
  if (body === undefined || typeof body === "number")
    return new Response(null, { status: body ?? 404 });
  const warc = warcRecord("HTTP/1.1 200 OK\r\n\r\n", body);
  return new Response(new Uint8Array(Bun.gzipSync(new Uint8Array(warc))), { status: 206 });
};

const context = (signal?: AbortSignal) =>
  createSourceContext({
    http,
    r2: R2,
    env: {},
    storage: { writeIfNotExists: async () => true },
    ...(signal === undefined ? {} : { signal }),
  });

const keysFrom = async (cursor: string | null, listShards: CommonCrawlDeps["listShards"]) => {
  const adapter = commonCrawlAdapter({ deps: { ...deps, listShards } });
  const pages: (string | null)[] = [];
  for await (const page of adapter.enumerate(CRAWL, cursor, context())) pages.push(page.cursor);
  return pages;
};

const fetchOne = (url: string, filename: string, signal?: AbortSignal): Promise<FetchOutcome> =>
  commonCrawlAdapter({ deps, warc: { maxRetries: 1, slowDownBudgetMs: 0, sleep: async () => {} } })
    .open(context(signal))
    .fetch(candidateOf(CRAWL, cdx(url, filename)), new AbortController().signal);

describe("the Common Crawl adapter", () => {
  describeSourceContract(defineSource(commonCrawlAdapter({ deps })), () => ({
    context: context(),
    fetchSample: 4,
  }));

  test("pages by filtered shard, keyed by the URL's MD5 as the processed set is", async () => {
    const adapter = commonCrawlAdapter({ deps });
    const pages = [];
    for await (const page of adapter.enumerate(CRAWL, null, context())) pages.push(page);
    expect(pages.map((p) => [p.candidates.length, p.cursor])).toEqual([
      [2, "cdx-00001.jsonl"],
      [2, "cdx-00002.jsonl"],
      [1, null],
    ]);
    expect(pages[0]?.candidates[0]?.itemKey).toBe(
      new Bun.CryptoHasher("md5").update("https://a.example/1.docx").digest("hex"),
    );
  });

  test("refuses a crawl that is not completely filtered", async () => {
    const adapter = commonCrawlAdapter({
      deps: {
        ...deps,
        completeness: async (_r2, crawlId) => ({
          crawlId,
          status: "partial",
          expected: ["a", "b"],
          present: ["a"],
          missing: ["b"],
        }),
      },
    });
    expect(await adapter.prepare?.(CRAWL, context())).toEqual({
      ready: false,
      reason: `${CRAWL} is missing 1 of 2 filtered CDX shards.`,
    });
  });

  test("classifies each record the way the scrape does", async () => {
    const legacy = httpsSource({ writeIfNotExists: async () => true }, 1, (record, options) =>
      fetchWarcRecord(record, { ...options, fetch: http, maxRetries: 0 }),
    );
    const fetcher = commonCrawlAdapter({ deps }).open(context());
    const records = Object.values(SHARDS).flat();
    for (const record of records) {
      const before = await legacy
        .fetch(record, { crawlId: CRAWL, timeoutMs: 1000 })
        .then((r) =>
          r.kind === "docx"
            ? `docx ${r.sha256}`
            : `invalid ${failureReasonOf(r.error, false)} ${r.error}`,
        )
        .catch(
          (err: unknown) =>
            `failed ${failureReasonOf(String(err instanceof Error ? err.message : err), null)}`,
        );
      const outcome = await fetcher.fetch(candidateOf(CRAWL, record), new AbortController().signal);
      const after =
        outcome.kind === "docx"
          ? `docx ${outcome.sha256}`
          : outcome.kind === "invalid"
            ? `invalid ${outcome.reason} ${outcome.detail}`
            : `${outcome.kind} ${outcome.reason}`;
      expect(after).toBe(before);
    }
  });

  test("resumes at the first shard at or after the cursor, even once that shard is gone", async () => {
    const without = async () => ["cdx-00002.jsonl", "cdx-00000.jsonl"];
    expect(await keysFrom("cdx-00001.jsonl", without)).toEqual([null]);
    expect(await keysFrom("cdx-00001.jsonl", deps.listShards)).toEqual(["cdx-00002.jsonl", null]);
    expect(await keysFrom("cdx-00003.jsonl", deps.listShards)).toEqual([]);
  });

  test("leaves a dropped connection retryable, as the scrape counts it", async () => {
    const outcome = await fetchOne("https://a.example/5.docx", "reset.warc.gz");
    expect(outcome).toEqual({ kind: "failed", reason: "warc_network", detail: "fetch failed" });
    expect(FAILURE_REASONS.warc_network.retryable).toBe(true);
    expect(FAILURE_REASONS[failureReasonOf("fetch failed", null)].retryable).toBe(true);
  });

  test("still records a failed record once the run is stopping", async () => {
    const stopping = new AbortController();
    stopping.abort();
    const outcome = await fetchOne("https://a.example/3.docx", "missing.warc.gz", stopping.signal);
    expect(outcome).toMatchObject({ kind: "failed", reason: "warc_not_found" });
  });

  test("halts the run when Common Crawl keeps refusing requests", async () => {
    await expect(fetchOne("https://a.example/6.docx", "forbidden.warc.gz")).rejects.toBeInstanceOf(
      SourceHalt,
    );
  });
});

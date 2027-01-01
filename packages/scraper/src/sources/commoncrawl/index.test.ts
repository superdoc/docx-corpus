import { describe, expect, test } from "bun:test";
import { ConfigError, createMemoryStorage } from "@docx-corpus/shared";
import { FAILURE_REASONS, failureReasonOf } from "@docx-corpus/shared/failure-reasons";
import type { CdxRecord } from "../../commoncrawl/cdx-filter-protocol";
import { fetchWarcRecord } from "../../commoncrawl/warc";
import { httpsSource } from "../../source";
import { declaringInflatedBytes, docxBytes } from "../../test-zip";
import { computeHash } from "../../validation";
import { warcRecord } from "../../warc/test-record";
import { memoryCaptureStore } from "../capture-store";
import { type ContextOptions, createSourceContext } from "../context";
import { describeSourceContract } from "../contract";
import { runSource } from "../runner";
import { defineSource, type FetchOutcome, type Http, SourceHalt } from "../types";
import { candidateOf, commonCrawlAdapter, type CommonCrawlDeps } from "./index";

const R2 = { accountId: "a", accessKeyId: "k", secretAccessKey: "s", bucket: "b" };
const CRAWL = "CC-MAIN-2026-01";

const BODIES: Record<string, Uint8Array | number> = {
  "docx.warc.gz": docxBytes("hello"),
  "named.warc.gz": docxBytes("named"),
  "other.warc.gz": docxBytes("other"),
  "footer.warc.gz": new Uint8Array([
    ...docxBytes("footer"),
    ...new TextEncoder().encode("\n<!-- page generated -->"),
  ]),
  "notzip.warc.gz": new TextEncoder().encode("<html>not a docx</html>".repeat(10)),
  "notzip2.warc.gz": new TextEncoder().encode("<html>not a docx</html>".repeat(10)),
  "inflating.warc.gz": declaringInflatedBytes(docxBytes("inflating"), 60_000),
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

const nameOf = (url: string) => url.split("/").pop() ?? "";

const http: Http = async (url) => {
  const name = nameOf(url);
  if (name === "reset.warc.gz") throw new TypeError("fetch failed");
  const body = BODIES[name];
  if (body === undefined || typeof body === "number")
    return new Response(null, { status: body ?? 404 });
  const header =
    name === "named.warc.gz"
      ? 'HTTP/1.1 200 OK\r\nContent-Disposition: attachment; filename="report.docx"\r\n\r\n'
      : "HTTP/1.1 200 OK\r\n\r\n";
  const warc = warcRecord(header, body);
  return new Response(new Uint8Array(Bun.gzipSync(new Uint8Array(warc))), { status: 206 });
};

const context = (signal?: AbortSignal, options: Partial<ContextOptions> = {}) =>
  createSourceContext({
    http,
    r2: R2,
    env: {},
    storage: createMemoryStorage(),
    ...(signal === undefined ? {} : { signal }),
    ...options,
  });

const keysFrom = async (cursor: string | null, listShards: CommonCrawlDeps["listShards"]) => {
  const adapter = commonCrawlAdapter({ deps: { ...deps, listShards } });
  const pages: (string | null)[] = [];
  for await (const page of adapter.enumerate(CRAWL, cursor, context())) pages.push(page.cursor);
  return pages;
};

const quick = { maxRetries: 1, slowDownBudgetMs: 0, sleep: async () => {} };

const fetchOne = (
  url: string,
  filename: string,
  options: Partial<ContextOptions> = {},
): Promise<FetchOutcome> =>
  commonCrawlAdapter({ deps, warc: quick })
    .open(context(undefined, options))
    .fetch(candidateOf(CRAWL, cdx(url, filename)), new AbortController().signal);

const counting = (reply: Http = http) => {
  const requests: string[] = [];
  const counted: Http = async (url, init) => {
    requests.push(nameOf(url));
    return reply(url, init);
  };
  return { requests, counted };
};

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

  test("skips records the previous filter version kept that the current one drops", async () => {
    const sheet = {
      ...cdx("https://a.example/book.xlsx", "other.warc.gz"),
      mime: "application/octet-stream",
      "mime-detected": "application/x-tika-ooxml",
    };
    const pdf = {
      ...cdx("https://a.example/paper.docx", "docx.warc.gz"),
      "mime-detected": "application/pdf",
    };
    const adapter = commonCrawlAdapter({
      deps: {
        ...deps,
        listShards: async () => ["cdx-filtered/v2/C/cdx-00000.jsonl"],
        readShard: async () =>
          [sheet, pdf, cdx("https://a.example/1.docx", "docx.warc.gz")].map(line).join("\n"),
      },
    });
    const urls = [];
    for await (const page of adapter.enumerate(CRAWL, null, context())) {
      urls.push(...page.candidates.map((c) => c.sourceUrl));
    }
    expect(urls).toEqual(["https://a.example/1.docx"]);
  });

  test("tries a URL's other captures in its shard until one is a docx", async () => {
    const url = "https://a.example/9.docx";
    const shard = [
      cdx(url, "notzip.warc.gz"),
      { ...cdx(url, "copy.warc.gz"), digest: "sha1:notzip.warc.gz" },
      cdx(url, "missing.warc.gz"),
      cdx(url, "docx.warc.gz"),
      cdx(url, "other.warc.gz"),
      cdx("https://a.example/10.docx", "notzip.warc.gz"),
    ];
    const adapter = commonCrawlAdapter({
      deps: {
        ...deps,
        listShards: async () => ["cdx-00000.jsonl"],
        readShard: async () => shard.map(line).join("\n"),
      },
      warc: quick,
    });
    const { requests, counted } = counting();
    const store = memoryCaptureStore();
    const [run] = await runSource(defineSource(adapter), {
      store,
      context: context(undefined, { http: counted }),
    });
    expect(run).toMatchObject({ status: "complete", tally: { stored: 1, failed: 1 } });
    expect(requests).toEqual([
      "notzip.warc.gz",
      "missing.warc.gz",
      "docx.warc.gz",
      "notzip.warc.gz",
    ]);
  });

  test("tries another location of a payload whose first location failed, but no location twice", async () => {
    const url = "https://a.example/13.docx";
    const shard = [
      { ...cdx(url, "missing.warc.gz"), digest: "sha1:docx.warc.gz" },
      { ...cdx(url, "missing.warc.gz"), digest: "sha1:docx.warc.gz" },
      cdx(url, "docx.warc.gz"),
    ];
    const adapter = commonCrawlAdapter({
      deps: {
        ...deps,
        listShards: async () => ["cdx-00000.jsonl"],
        readShard: async () => shard.map(line).join("\n"),
      },
      warc: quick,
    });
    const { requests, counted } = counting();
    const [run] = await runSource(defineSource(adapter), {
      store: memoryCaptureStore(),
      context: context(undefined, { http: counted }),
    });
    expect(run).toMatchObject({ status: "complete", tally: { stored: 1, failed: 0 } });
    expect(requests).toEqual(["missing.warc.gz", "docx.warc.gz"]);
  });

  test("keeps a URL retryable when one of its captures failed and none was a docx", async () => {
    const url = "https://a.example/11.docx";
    const fetcher = commonCrawlAdapter({ deps, warc: quick }).open(context());
    const fetch = (...records: CdxRecord[]) => {
      const [first, ...others] = records;
      if (first === undefined) throw new Error("no capture");
      return fetcher.fetch(candidateOf(CRAWL, first, others), new AbortController().signal);
    };
    expect(
      await fetch(cdx(url, "notzip.warc.gz"), cdx(url, "missing.warc.gz"), cdx(url, "x.warc.gz")),
    ).toMatchObject({ kind: "failed", reason: "warc_not_found" });
    expect(await fetch(cdx(url, "notzip.warc.gz"), cdx(url, "notzip2.warc.gz"))).toMatchObject({
      kind: "invalid",
      reason: "invalid_not_zip",
    });
  });

  test("reads back a locator with other captures and refuses malformed ones", () => {
    const adapter = commonCrawlAdapter({ deps });
    const url = "https://a.example/12.docx";
    const { locator } = candidateOf(CRAWL, cdx(url, "notzip.warc.gz"), [cdx(url, "docx.warc.gz")]);
    const saved: unknown = JSON.parse(JSON.stringify(locator));
    expect(adapter.parseLocator(saved)).toEqual(locator);
    expect(adapter.parseLocator({ ...locator, alternates: "docx.warc.gz" })).toBeNull();
    expect(adapter.parseLocator({ ...locator, alternates: [{ filename: "a" }] })).toBeNull();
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
    const legacy = httpsSource(createMemoryStorage(), 1, (record, options) =>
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

  test("records a failure that finished before a stop, and starts no request after it", async () => {
    const { requests, counted } = counting();
    const stop = new AbortController();
    const fetcher = commonCrawlAdapter({ deps, warc: quick }).open(
      context(undefined, { http: counted }),
    );
    const fetch = (url: string, filename: string) =>
      fetcher.fetch(candidateOf(CRAWL, cdx(url, filename)), stop.signal);
    expect(await fetch("https://a.example/3.docx", "missing.warc.gz")).toMatchObject({
      kind: "failed",
      reason: "warc_not_found",
    });
    stop.abort(new Error("run stopped"));
    expect(await fetch("https://a.example/1.docx", "docx.warc.gz")).toEqual({
      kind: "interrupted",
      reason: "source_unavailable",
      detail: "run stopped",
    });
    expect(requests).toEqual(["missing.warc.gz"]);
  });

  test("retries nothing once stopped during a failing request, and leaves the record interrupted", async () => {
    const stop = new AbortController();
    const { requests, counted } = counting(async () => {
      stop.abort(new Error("run stopped"));
      return new Response(null, { status: 500 });
    });
    const outcome = await commonCrawlAdapter({ deps, warc: quick })
      .open(context(undefined, { http: counted }))
      .fetch(candidateOf(CRAWL, cdx("https://a.example/7.docx", "flaky.warc.gz")), stop.signal);
    expect(outcome).toEqual({
      kind: "interrupted",
      reason: "source_unavailable",
      detail: "run stopped",
    });
    expect(requests).toEqual(["flaky.warc.gz"]);
  });

  test("refuses a record over the download or inflate limit as too large, without retrying", async () => {
    const big = counting();
    const oversized = await fetchOne("https://a.example/1.docx", "docx.warc.gz", {
      http: big.counted,
      limits: { maxDownloadBytes: 10 },
    });
    expect(oversized).toMatchObject({ kind: "invalid", reason: "invalid_too_large" });
    expect(oversized.kind === "invalid" && oversized.sizeBytes > 10).toBe(true);
    expect(big.requests).toHaveLength(1);

    expect(
      await fetchOne("https://a.example/1.docx", "docx.warc.gz", {
        limits: { maxInflatedBytes: 20 },
      }),
    ).toMatchObject({
      kind: "invalid",
      reason: "invalid_too_large",
      detail: `WARC record from https://data.commoncrawl.org/crawl-data/${CRAWL}/warc/docx.warc.gz inflates past the 20 byte limit`,
    });

    expect(
      await fetchOne("https://a.example/1.docx", "inflating.warc.gz", {
        limits: { maxInflatedBytes: 50_000 },
      }),
    ).toMatchObject({ kind: "invalid", reason: "invalid_inflate_limit" });
  });

  test("keeps the archived response's Content-Disposition", async () => {
    expect(await fetchOne("https://a.example/8", "named.warc.gz")).toMatchObject({
      kind: "docx",
      contentDisposition: 'attachment; filename="report.docx"',
    });
  });

  test("passes on a trim of bytes after the archive, with the trimmed file's hash and size", async () => {
    const clean = docxBytes("footer");
    expect(await fetchOne("https://a.example/9", "footer.warc.gz")).toMatchObject({
      kind: "docx",
      sha256: await computeHash(clean),
      sizeBytes: clean.length,
      repair: { kind: "trimmed_appended_bytes", bytes: "\n<!-- page generated -->".length },
    });
  });

  test("needs R2 credentials and a filtered crawl", async () => {
    const adapter = commonCrawlAdapter({
      deps: {
        ...deps,
        completeness: async (_r2, crawlId) => ({
          crawlId,
          status: "unfiltered",
          expected: [],
          present: [],
          missing: [],
        }),
      },
    });
    expect(await adapter.prepare?.(CRAWL, context())).toEqual({
      ready: false,
      reason: `${CRAWL} has not been filtered. Run \`corpus cdx-filter --crawl ${CRAWL}\` first.`,
    });
    const noR2 = createSourceContext({ env: {}, storage: createMemoryStorage() });
    await expect(adapter.prepare?.(CRAWL, noR2)).rejects.toBeInstanceOf(ConfigError);
  });

  test("halts the run when Common Crawl keeps refusing requests", async () => {
    await expect(fetchOne("https://a.example/6.docx", "forbidden.warc.gz")).rejects.toBeInstanceOf(
      SourceHalt,
    );
  });
});

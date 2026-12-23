import { describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigError, createMemoryStorage } from "@docx-corpus/shared";
import type { CdxRecord } from "../../commoncrawl/cdx-filter-protocol";
import { createRateLimiter, type RateLimiter } from "../../rate-limiter";
import { docxBytes } from "../../test-zip";
import { warcRecord } from "../../warc/test-record";
import { memoryCaptureStore } from "../capture-store";
import { type ContextOptions, createSourceContext } from "../context";
import { describeSourceContract } from "../contract";
import { runSource } from "../runner";
import { defineSource, type Http, SourceHalt } from "../types";
import {
  candidateOf,
  candidatesIn,
  candidatesOf,
  defaultIndex,
  digestKey,
  EOT_COLLECTIONS,
  EOT_HOST,
  endOfTermAdapter,
  type EndOfTermOptions,
  type EotIndex,
  linesOf,
  localIndex,
  INDEX_PREFIX,
  isExcluded,
  MANIFEST,
  objectUrl,
  r2Index,
  SHARD_FORMAT,
} from "./index";
import { US_GOV_PUBLIC_DOMAIN } from "./license";

const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const CRAWL = "EOT-2016";
const PREPARED = "2026-12-13";
const FIXTURE = new Uint8Array(
  await Bun.file(
    new URL("fixtures/past-performance-questionnaire.warc.gz", import.meta.url),
  ).arrayBuffer(),
);
const FIXTURE_SHA256 = "1bd66c1d53eb80dd2b8331a4ca876010a98687731f53b76947d0b2d1f9283c1b";

const segment = (name: string) => `crawl-data/${CRAWL}/segments/IA-000/warc/${name}`;

const capture = (
  url: string,
  name: string,
  { offset = 0, digest = `sha1:${name.toUpperCase()}`, ...rest }: Partial<CdxRecord> = {},
): CdxRecord => ({
  url,
  mime: DOCX,
  status: "200",
  digest,
  offset,
  length: FIXTURE.length,
  filename: segment(name),
  timestamp: "20170131194340",
  "mime-detected": DOCX,
  ...rest,
});

const line = (record: CdxRecord) =>
  JSON.stringify({ ...record, offset: String(record.offset), length: String(record.length) });

const manifest = (shards: string[], extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    crawl: CRAWL,
    format: SHARD_FORMAT,
    prepared_at: PREPARED,
    complete: true,
    shards,
    ...extra,
  });

function memoryIndex(files: Record<string, string>): EotIndex & { reads: string[] } {
  const reads: string[] = [];
  return {
    reads,
    list: async (crawl) => (crawl === CRAWL ? Object.keys(files) : []),
    async read(crawl, name) {
      reads.push(name);
      return crawl === CRAWL ? (files[name] ?? null) : null;
    },
    async chunks(crawl, name) {
      reads.push(name);
      const text = crawl === CRAWL ? files[name] : undefined;
      return text === undefined ? null : [new TextEncoder().encode(text)];
    },
  };
}

const SHARDS: Record<string, CdxRecord[]> = {
  "shard-00000.jsonl": [
    capture("https://www.usaid.gov/a.docx", "good-a.warc.gz"),
    capture("https://www.maine.gov/b.docx", "good-b.warc.gz"),
  ],
  "shard-00001.jsonl": [
    capture("https://www.epa.gov/c.docx", "missing.warc.gz"),
    capture("https://www.epa.gov/c-copy.docx", "good-c.warc.gz", {
      digest: "sha1:MISSING.WARC.GZ",
    }),
  ],
  "shard-00002.jsonl": [capture("https://cityofmacomb.com/d.docx", "good-d.warc.gz")],
};

const shardFiles = (shards: Record<string, CdxRecord[]>) => ({
  [MANIFEST]: manifest(Object.keys(shards)),
  ...Object.fromEntries(
    Object.entries(shards).map(([name, records]) => [name, records.map(line).join("\n")]),
  ),
});

const PARTIAL_OF = (init: RequestInit) => {
  const range = new Headers(init.headers).get("range") ?? "";
  const [, start = "0", end = "0"] = /^bytes=(\d+)-(\d+)$/.exec(range) ?? [];
  return { status: 206, headers: { "Content-Range": `bytes ${start}-${end}/9999999999` } };
};

const truncatedRecord = () => {
  const plain = new TextDecoder().decode(
    new Uint8Array(warcRecord("HTTP/1.1 200 OK\r\n\r\n", docxBytes("cut"))),
  );
  const flagged = plain.replace(
    "WARC-Type: response\r\n",
    "WARC-Type: response\r\nWARC-Truncated: length\r\n",
  );
  return new Uint8Array(Bun.gzipSync(new TextEncoder().encode(flagged)));
};

const BODIES: Record<string, () => Uint8Array | number> = {
  "missing.warc.gz": () => 404,
  "truncated.warc.gz": truncatedRecord,
};

function archive(busy = 0) {
  const requests: { url: string; range: string | null }[] = [];
  let refusals = busy;
  const http: Http = async (url, init) => {
    requests.push({ url, range: new Headers(init.headers).get("range") });
    const name = decodeURIComponent(url.split("/").pop() ?? "");
    if (refusals > 0) {
      refusals--;
      return new Response(null, { status: 503 });
    }
    const body = BODIES[name]?.() ?? FIXTURE;
    if (typeof body === "number") return new Response(null, { status: body });
    return new Response(new Uint8Array(body), PARTIAL_OF(init));
  };
  return { http, requests };
}

const fast = { rates: { [EOT_HOST]: { rps: 1000 } } };

const context = (http: Http, options: Partial<ContextOptions> = {}) =>
  createSourceContext({
    http,
    env: {},
    storage: createMemoryStorage(),
    pacer: fast,
    ...options,
  });

const noPauses = (): RateLimiter =>
  createRateLimiter({
    initialRps: 1000,
    minRps: 1000,
    maxRps: 1000,
    firstPauseMs: 0,
    sleep: async () => {},
  });

function fakeClock() {
  let clock = 0;
  return {
    now: () => clock,
    sleep: async (ms: number) => {
      clock += ms;
    },
  };
}

const quick = { maxRetries: 1, maxBackoffMs: 1, sleep: async () => {} };

const adapterOver = (files: Record<string, string>, options: EndOfTermOptions = {}) =>
  endOfTermAdapter({ index: () => memoryIndex(files), warc: quick, ...options });

async function pagesOf(files: Record<string, string>, cursor: string | null = null) {
  const pages = [];
  for await (const page of adapterOver(files).enumerate(CRAWL, cursor, context(archive().http))) {
    pages.push(page);
  }
  return pages;
}

describe("the End of Term adapter", () => {
  describeSourceContract(defineSource(adapterOver(shardFiles(SHARDS))), () => ({
    context: context(archive().http),
    collection: CRAWL,
    fetchSample: 5,
  }));

  test("lists the four crawls it reads and pages one shard at a time", async () => {
    expect(await adapterOver({}).collections(context(archive().http))).toEqual([
      "EOT-2012",
      "EOT-2016",
      "EOT-2020",
      "EOT-2024",
    ]);
    const pages = await pagesOf(shardFiles(SHARDS));
    expect(pages.map((p) => [p.candidates.map((c) => c.sourceUrl), p.cursor])).toEqual([
      [["https://www.usaid.gov/a.docx", "https://www.maine.gov/b.docx"], "shard-00001.jsonl"],
      [["https://www.epa.gov/c.docx"], "shard-00002.jsonl"],
      [["https://cityofmacomb.com/d.docx"], null],
    ]);
  });

  test("resumes from a page's cursor and ends when the cursor is past the last shard", async () => {
    const files = shardFiles(SHARDS);
    const resumed = await pagesOf(files, "shard-00002.jsonl");
    expect(resumed.map((p) => p.candidates.map((c) => c.sourceUrl))).toEqual([
      ["https://cityofmacomb.com/d.docx"],
    ]);
    expect(await pagesOf(files, "shard-99999.jsonl")).toEqual([]);
  });

  test("keys a capture by WARC file and offset and keeps where and when it was captured", () => {
    const record = capture("https://www.usaid.gov/a.docx", "a.warc.gz", { offset: 86877836 });
    expect(candidateOf(CRAWL, PREPARED, record)).toEqual({
      collection: CRAWL,
      itemKey: `${segment("a.warc.gz")}:86877836`,
      sourceUrl: "https://www.usaid.gov/a.docx",
      provenanceUrl: "https://www.usaid.gov/a.docx",
      capturedAt: "2017-01-31T19:43:40Z",
      license: {
        id: US_GOV_PUBLIC_DOMAIN,
        url: "https://www.copyright.gov/title17/92chap1.html#105",
        attribution: `End of Term Web Archive Dataset was accessed on ${PREPARED} from https://registry.opendata.aws/eot-web-archive`,
      },
      locator: {
        v: 1,
        bucket: "eotarchive",
        format: "warc",
        key: segment("a.warc.gz"),
        offset: 86877836,
        length: FIXTURE.length,
        url: "https://www.usaid.gov/a.docx",
        timestamp: "20170131194340",
        digest: "sha1:A.WARC.GZ",
        mime: DOCX,
        mime_detected: DOCX,
      },
    });
  });

  test("collapses captures of one payload into the first, with up to three others to fall back on", () => {
    const same = { digest: "sha1:samedigest" };
    const shard = [
      capture("https://www.usaid.gov/1.docx", "one.warc.gz", same),
      capture("https://www.usaid.gov/2.docx", "two.warc.gz", { digest: "SAMEDIGEST" }),
      capture("https://www.usaid.gov/3.docx", "three.warc.gz", { digest: "sha1:SAMEDIGEST" }),
      capture("https://www.usaid.gov/4.docx", "four.warc.gz", same),
      capture("https://www.usaid.gov/5.docx", "five.warc.gz", same),
      capture("https://www.usaid.gov/6.docx", "six.warc.gz", { digest: "sha256:abc" }),
    ]
      .map(line)
      .join("\n");
    const candidates = candidatesOf(CRAWL, PREPARED, shard);
    expect(candidates.map((c) => c.sourceUrl)).toEqual([
      "https://www.usaid.gov/1.docx",
      "https://www.usaid.gov/6.docx",
    ]);
    expect(candidates[0]?.locator["alternates"]).toEqual(
      ["two", "three", "four"].map((n, i) => ({
        key: segment(`${n}.warc.gz`),
        offset: 0,
        length: FIXTURE.length,
        url: `https://www.usaid.gov/${i + 2}.docx`,
        timestamp: "20170131194340",
      })),
    );
    expect(digestKey(" sha1:abc ")).toBe("ABC");
    expect(digestKey("sha256:abc")).toBe("sha256:abc");
  });

  test("finds the same candidates in a shard read in chunks as in its whole text", async () => {
    const same = { digest: "sha1:samedigest" };
    const text = [
      capture("https://www.usaid.gov/1.docx", "one.warc.gz", same),
      capture("https://www.maine.gov/caf\u00e9.docx", "two.warc.gz"),
      capture("https://www.usaid.gov/3.docx", "three.warc.gz", same),
      capture("https://pmc.ncbi.nlm.nih.gov/articles/PMC1/bin/a.docx", "pmc.warc.gz"),
    ]
      .map(line)
      .join("\r\n");
    const bytes = new TextEncoder().encode(`${text}\nnot json\n\n`);
    const whole = candidatesOf(CRAWL, PREPARED, new TextDecoder().decode(bytes));
    expect(whole).toHaveLength(2);
    for (const size of [1, 3, 64, bytes.length]) {
      const chunks = [];
      for (let at = 0; at < bytes.length; at += size) chunks.push(bytes.subarray(at, at + size));
      expect(await candidatesIn(CRAWL, PREPARED, chunks)).toEqual(whole);
    }
    expect(await Array.fromAsync(linesOf([bytes.subarray(0, 0)]))).toEqual([""]);
  });

  test("keeps a federal capture of a payload first even when other hosts captured it earlier", () => {
    const same = { digest: "sha1:shared" };
    const shard = [
      capture("https://www.maine.gov/1.docx", "one.warc.gz", same),
      capture("https://cityofmacomb.com/2.docx", "two.warc.gz", same),
      capture("https://www.mass.gov/3.docx", "three.warc.gz", same),
      capture("https://www.ilga.gov/4.docx", "four.warc.gz", same),
      capture("https://www.usaid.gov/5.docx", "five.warc.gz", same),
    ]
      .map(line)
      .join("\n");
    const [candidate, ...rest] = candidatesOf(CRAWL, PREPARED, shard);
    expect(rest).toEqual([]);
    expect(candidate?.sourceUrl).toBe("https://www.usaid.gov/5.docx");
    expect(candidate?.itemKey).toBe(`${segment("five.warc.gz")}:0`);
    expect(candidate?.license?.id).toBe(US_GOV_PUBLIC_DOMAIN);
    expect(candidate?.locator["alternates"]).toMatchObject([
      { url: "https://www.maine.gov/1.docx" },
      { url: "https://cityofmacomb.com/2.docx" },
      { url: "https://www.mass.gov/3.docx" },
    ]);
  });

  test("leaves out PubMed Central, non-200 captures and rows that are not docx", () => {
    const shard = [
      capture("https://pmc.ncbi.nlm.nih.gov/articles/PMC1/bin/a.docx", "pmc.warc.gz"),
      capture("https://PMC.NCBI.NLM.NIH.GOV/articles/PMC2/bin/b.docx", "pmc2.warc.gz"),
      capture("https://www.ncbi.nlm.nih.gov/pmc/articles/PMC3/bin/c.docx", "pmc3.warc.gz"),
      capture("https://www.usaid.gov/404.docx", "gone.warc.gz", { status: "404" }),
      capture("https://www.usaid.gov/a.xlsx", "xlsx.warc.gz", {
        mime: "application/vnd.ms-excel",
        "mime-detected": "application/x-tika-ooxml",
      }),
      capture("https://www.usaid.gov/a.html", "html.warc.gz", {
        mime: "text/html",
        "mime-detected": "text/html",
      }),
      capture("https://www.ncbi.nlm.nih.gov/books/a.docx", "books.warc.gz"),
    ];
    const kept = candidatesOf(CRAWL, PREPARED, [...shard.map(line), "not json", ""].join("\n"));
    expect(kept.map((c) => c.sourceUrl)).toEqual(["https://www.ncbi.nlm.nih.gov/books/a.docx"]);
    expect(isExcluded("https://www.ncbi.nlm.nih.gov/pmc")).toBe(true);
    expect(isExcluded("http://www.pubmedcentral.nih.gov/picrender.fcgi?artid=1")).toBe(true);
    expect(isExcluded("https://ftp.ncbi.nlm.nih.gov/pub/pmc/a.docx")).toBe(true);
    expect(isExcluded("https://ftp.ncbi.nlm.nih.gov/pub/other/a.docx")).toBe(false);
    expect(isExcluded("https://www.ncbi.nlm.nih.gov/pmcid/a.docx")).toBe(false);
    expect(isExcluded("https://pmc.ncbi.nlm.nih.gov./articles/PMC1/bin/a.docx")).toBe(true);
    expect(isExcluded("https://www.ncbi.nlm.nih.gov./pmc/articles/PMC1/bin/a.docx")).toBe(true);
    expect(isExcluded("not a url")).toBe(false);
  });

  test("publishes federal captures and stores the rest unpublished", async () => {
    const adapter = adapterOver(shardFiles(SHARDS), { concurrency: 1 });
    const store = memoryCaptureStore();
    const [run] = await runSource(defineSource(adapter), {
      store,
      collections: [CRAWL],
      context: context(archive().http),
    });
    expect(run).toMatchObject({ status: "complete", tally: { stored: 1, duplicate: 3 } });
    const rows = [...store.captures.values()].map((c) => [c.sourceUrl, c.outcome, c.publishable]);
    expect(rows).toEqual([
      ["https://www.usaid.gov/a.docx", "stored", true],
      ["https://www.maine.gov/b.docx", "duplicate", false],
      ["https://www.epa.gov/c.docx", "duplicate", true],
      ["https://cityofmacomb.com/d.docx", "duplicate", false],
    ]);
    expect([...store.documents.keys()]).toEqual([FIXTURE_SHA256]);
    const [again] = await runSource(defineSource(adapter), {
      store,
      collections: [CRAWL],
      context: context(archive().http),
    });
    expect(again?.status).toBe("done-before");
  });

  test("stores federally hosted third-party works unpublished, even where a federal page has a copy", async () => {
    const shards = {
      "shard-00000.jsonl": [
        capture("https://www.ncbi.nlm.nih.gov/books/NBK1/bin/a.docx", "bookshelf.warc.gz"),
        capture("https://www.ncbi.nlm.nih.gov/books/NBK2/bin/b.docx", "mixed-a.warc.gz", {
          digest: "sha1:MIXED",
        }),
        capture("https://www.epa.gov/b.docx", "mixed-b.warc.gz", { digest: "sha1:MIXED" }),
        capture("https://downloads.regulations.gov/X-1/attachment_1.docx", "docket.warc.gz"),
      ],
    };
    const store = memoryCaptureStore();
    await runSource(defineSource(adapterOver(shardFiles(shards), { concurrency: 1 })), {
      store,
      collections: [CRAWL],
      context: context(archive().http),
    });
    expect([...store.captures.values()].map((c) => [c.sourceUrl, c.publishable])).toEqual([
      ["https://www.ncbi.nlm.nih.gov/books/NBK1/bin/a.docx", false],
      ["https://www.epa.gov/b.docx", false],
      ["https://downloads.regulations.gov/X-1/attachment_1.docx", false],
    ]);
  });

  test("says how to prepare a crawl that has no shards, or only some", async () => {
    const http = archive().http;
    const prepare = (files: Record<string, string>, crawl = CRAWL) =>
      adapterOver(files).prepare?.(crawl, context(http));
    expect(await prepare({})).toEqual({
      ready: false,
      reason: `it has no index shards yet. Run \`uv run --script packages/scraper/src/sources/eot/prepare.py ${CRAWL} --upload\` first`,
    });
    expect(
      await prepare({ [MANIFEST]: manifest(["shard-00000.jsonl", "shard-00001.jsonl"]) }),
    ).toEqual({ ready: false, reason: "it is missing 2 of 2 index shards" });
    expect(await prepare({ [MANIFEST]: manifest([], { format: 2 }) })).toEqual({
      ready: false,
      reason: "its manifest has format 2, not 1",
    });
    expect(await prepare({ [MANIFEST]: manifest([], { crawl: "EOT-2020" }) })).toEqual({
      ready: false,
      reason: "its manifest is for EOT-2020",
    });
    expect(
      await prepare({ ...shardFiles(SHARDS), [MANIFEST]: manifest([], { complete: false }) }),
    ).toEqual({
      ready: false,
      reason: `its shards cover part of the index. Run \`uv run --script packages/scraper/src/sources/eot/prepare.py ${CRAWL}\` without --files or --row-groups`,
    });
    expect(await prepare({ [MANIFEST]: manifest(["../x"]) })).toEqual({
      ready: false,
      reason: "its manifest lists a shard with a bad name",
    });
    expect(await prepare({ [MANIFEST]: "{" })).toEqual({
      ready: false,
      reason: "its manifest is not JSON",
    });
    expect(await prepare(shardFiles(SHARDS), "EOT-2008")).toEqual({
      ready: false,
      reason: "End of Term reads only EOT-2012, EOT-2016, EOT-2020, EOT-2024",
    });
    expect(await prepare(shardFiles(SHARDS))).toEqual({ ready: true });
    const enumerating = adapterOver({}).enumerate(CRAWL, null, context(http));
    await expect(enumerating[Symbol.asyncIterator]().next()).rejects.toThrow(ConfigError);
  });

  test("reads shards from EOT_INDEX_DIR, or needs R2", async () => {
    const root = await mkdtemp(join(tmpdir(), "eot-index-"));
    try {
      const dir = join(root, CRAWL, "shards");
      await mkdir(dir, { recursive: true });
      for (const [name, text] of Object.entries(shardFiles(SHARDS))) {
        await writeFile(join(dir, name), text);
      }
      const ctx = context(archive().http, { env: { EOT_INDEX_DIR: root } });
      const adapter = endOfTermAdapter();
      expect(await adapter.prepare?.(CRAWL, ctx)).toEqual({ ready: true });
      const urls = [];
      for await (const page of adapter.enumerate(CRAWL, null, ctx)) {
        urls.push(...page.candidates.map((c) => c.sourceUrl));
      }
      expect(urls).toHaveLength(4);
      expect(await localIndex(root).chunks(CRAWL, "shard-09999.jsonl")).toBeNull();
      expect(await adapter.prepare?.("EOT-2020", ctx)).toMatchObject({ ready: false });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
    expect(() => defaultIndex(context(archive().http))).toThrow(ConfigError);
  });

  test("reads the manifest and streams shards from R2", async () => {
    const files: Record<string, string> = shardFiles(SHARDS);
    const server = Bun.serve({
      port: 0,
      hostname: "localhost",
      fetch(req) {
        const { pathname } = new URL(req.url);
        const prefix = `/corpus/${INDEX_PREFIX}${CRAWL}/`;
        const text = pathname.startsWith(prefix) ? files[pathname.slice(prefix.length)] : undefined;
        return text === undefined
          ? new Response("<Error><Code>NoSuchKey</Code></Error>", {
              status: 404,
              headers: { "Content-Type": "application/xml" },
            })
          : new Response(text);
      },
    });
    try {
      const index = r2Index({
        accountId: "",
        accessKeyId: "key",
        secretAccessKey: "secret",
        bucket: "corpus",
        endpoint: `http://localhost:${server.port}`,
      });
      expect(await index.read(CRAWL, MANIFEST)).toBe(files[MANIFEST] ?? "");
      const chunks = await index.chunks(CRAWL, "shard-00001.jsonl");
      if (chunks === null) throw new Error("the shard is missing");
      expect(await candidatesIn(CRAWL, PREPARED, chunks)).toEqual(
        candidatesOf(CRAWL, PREPARED, files["shard-00001.jsonl"] ?? ""),
      );
      expect(await index.read(CRAWL, "shard-09999.jsonl")).toBeNull();
      expect(await index.chunks(CRAWL, "shard-09999.jsonl")).toBeNull();
    } finally {
      await server.stop(true);
    }
  });

  test("reads back a locator saved as JSON and refuses one from another bucket", () => {
    const adapter = adapterOver({});
    const record = capture("https://www.usaid.gov/a.docx", "a.warc.gz");
    const { locator } = candidateOf(CRAWL, PREPARED, record, [
      capture("https://www.usaid.gov/b.docx", "b.warc.gz", { timestamp: undefined }),
    ]);
    expect(adapter.parseLocator(JSON.parse(JSON.stringify(locator)))).toEqual(locator);
    expect(adapter.parseLocator({ ...locator, bucket: "commoncrawl" })).toBeNull();
    expect(adapter.parseLocator({ ...locator, length: 0 })).toBeNull();
    expect(adapter.parseLocator({ ...locator, alternates: [{ key: "a" }] })).toBeNull();
    expect(adapter.parseLocator({ ...locator, alternates: "a" })).toBeNull();
  });
});

describe("fetching from the End of Term archive", () => {
  const fetchOne = async (
    records: CdxRecord[],
    { busy = 0, ...options }: Partial<ContextOptions> & { busy?: number } = {},
    adapterOptions: EndOfTermOptions = {},
  ) => {
    const [first, ...others] = records;
    if (first === undefined) throw new Error("no capture");
    const { http, requests } = archive(busy);
    const ctx = context(http, options);
    const outcome = await adapterOver({}, adapterOptions)
      .open(ctx)
      .fetch(candidateOf(CRAWL, PREPARED, first, others), ctx.signal);
    return { outcome, requests, ctx };
  };

  test("range-reads the record anonymously from the public bucket and checks the docx", async () => {
    const name = "EOT-2016-PATCH-x~wbgrp-crawl009.us.archive.org~8443.warc.gz";
    const { outcome, requests } = await fetchOne([
      capture("https://www.usaid.gov/a.docx", name, { offset: 86877836 }),
    ]);
    expect(outcome).toMatchObject({ kind: "docx", sha256: FIXTURE_SHA256, sizeBytes: 16068 });
    expect(requests).toEqual([
      {
        url: `https://eotarchive.s3.amazonaws.com/${segment(name)}`,
        range: `bytes=86877836-${86877836 + FIXTURE.length - 1}`,
      },
    ]);
    expect(objectUrl("a b/c#d.warc.gz")).toBe(
      "https://eotarchive.s3.amazonaws.com/a%20b/c%23d.warc.gz",
    );
  });

  test("falls back to another capture of the payload when one is missing", async () => {
    const missing = await fetchOne([capture("https://www.usaid.gov/a.docx", "missing.warc.gz")]);
    expect(missing.outcome).toMatchObject({ kind: "failed", reason: "warc_not_found" });
    const recovered = await fetchOne([
      capture("https://www.usaid.gov/a.docx", "missing.warc.gz"),
      capture("https://www.usaid.gov/b.docx", "good.warc.gz"),
    ]);
    expect(recovered.outcome).toMatchObject({ kind: "docx", sha256: FIXTURE_SHA256 });
    expect(recovered.requests.map((r) => r.url.split("/").pop())).toEqual([
      "missing.warc.gz",
      "good.warc.gz",
    ]);
  });

  test("slows down on 503 and stops the source when the archive keeps refusing", async () => {
    const { outcome, ctx, requests } = await fetchOne(
      [capture("https://www.usaid.gov/a.docx", "good.warc.gz")],
      { busy: 2, pacer: { rates: { [EOT_HOST]: { rps: 10, minRps: 1 } }, ...fakeClock() } },
      { warc: { ...quick, maxRetries: 0, rateLimiter: noPauses() } },
    );
    expect(outcome).toMatchObject({ kind: "docx" });
    expect(requests).toHaveLength(3);
    expect(ctx.pacer.limiter(`https://${EOT_HOST}/x`).currentRps()).toBeLessThan(10);

    const refused = fetchOne(
      [capture("https://www.usaid.gov/a.docx", "good.warc.gz")],
      { busy: 1000 },
      { warc: { ...quick, slowDownBudgetMs: 0 } },
    );
    await expect(refused).rejects.toBeInstanceOf(SourceHalt);
  });

  test("turns a record the archive cut short into an invalid capture without trying others", async () => {
    const { outcome, requests } = await fetchOne([
      capture("https://www.usaid.gov/a.docx", "truncated.warc.gz"),
      capture("https://www.usaid.gov/b.docx", "good.warc.gz"),
    ]);
    expect(outcome).toMatchObject({ kind: "invalid", reason: "invalid_warc_truncated" });
    expect(requests).toHaveLength(1);
  });

  test("refuses a record over the 100 MiB cap without requesting it", async () => {
    const { outcome, requests } = await fetchOne([
      capture("https://www.usaid.gov/a.docx", "huge.warc.gz", { length: 100 * 1024 * 1024 + 1 }),
    ]);
    expect(outcome).toEqual({
      kind: "invalid",
      reason: "invalid_too_large",
      detail: "the WARC record is 104857601 bytes, over the 104857600 byte limit",
      sizeBytes: 104857601,
    });
    expect(requests).toEqual([]);
  });

  test("reports an interrupted capture when the run stops mid-request", async () => {
    const controller = new AbortController();
    const http: Http = (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        controller.abort(new Error("run stopped"));
      });
    const ctx = context(http, { signal: controller.signal });
    const outcome = await adapterOver({})
      .open(ctx)
      .fetch(
        candidateOf(CRAWL, PREPARED, capture("https://www.usaid.gov/a.docx", "a.warc.gz")),
        ctx.signal,
      );
    expect(outcome).toEqual({
      kind: "interrupted",
      reason: "source_unavailable",
      detail: "run stopped",
    });
  });
});

describe("the prepare script", () => {
  test("writes the shard layout the adapter reads", async () => {
    const script = await Bun.file(new URL("prepare.py", import.meta.url)).text();
    expect(script).toContain(`SHARD_PREFIX = "${INDEX_PREFIX}"`);
    expect(script).toContain(`SHARD_FORMAT = ${SHARD_FORMAT}`);
    expect(script).toContain(`MANIFEST = "${MANIFEST}"`);
    expect(script).toContain(`CRAWLS = (${EOT_COLLECTIONS.map((c) => `"${c}"`).join(", ")})`);
  });
});

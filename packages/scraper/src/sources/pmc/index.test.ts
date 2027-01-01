import { createMemoryStorage } from "@docx-corpus/shared";
import { describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { docxBytes } from "../../test-zip";
import { type CaptureOutcome, memoryCaptureStore } from "../capture-store";
import { contextFor } from "../context";
import { describeSourceContract } from "../contract";
import { findSource } from "../registry";
import { runSource } from "../runner";
import {
  type Candidate,
  defineSource,
  type DownloadLimits,
  type FetchOutcome,
  type Http,
} from "../types";
import { candidateFor, type PmcLocator } from "./articles";
import { BASE, HOST, INVENTORY_PREFIX } from "./bucket";
import { type FakeArticle, type FakePmcOptions, fakePmc } from "./fake-pmc";
import { type PmcOptions, pmcAdapter, XML_HEAD_BYTES } from "./index";
import {
  articlesOf,
  decodeRemoved,
  encodeRemoved,
  encodeShard,
  formatCursor,
  INDEX_HELP,
  loadRemovals,
  memoryIndex,
  type PmcIndex,
  parseCursor,
  parseSnapshot,
  relistedName,
  removedName,
  shardName,
} from "./snapshot";

const OLD = "2026-12-06T01-00Z";
const DATE = "2026-12-13T01-00Z";
const NOW = Date.parse("2026-12-14T00:00:00Z");
const DAY = 24 * 60 * 60_000;
const BY_4 = "https://creativecommons.org/licenses/by/4.0/";

const file = (name: string) => ({ name, bytes: docxBytes(name) });

const ARTICLES: FakeArticle[] = [
  { pmcid: 101, version: 1, licenseUrls: [BY_4], files: [file("s002.DOCX"), file("s001.docx")] },
  { pmcid: 102, version: 1, licenseUrls: [BY_4], files: [file("old.docx")] },
  {
    pmcid: 102,
    version: 2,
    licenseUrls: ["http://creativecommons.org/licenses/by/3.0/igo/"],
    files: [file("new.docx")],
  },
  { pmcid: 103, version: 1, license: "CC0", files: [file("cc0.docx")] },
  {
    pmcid: 104,
    version: 1,
    license: "CC BY-NC",
    licenseUrls: ["https://creativecommons.org/licenses/by-nc/4.0/"],
    files: [file("nc.docx")],
  },
  { pmcid: 105, version: 1, license: "TDM", manuscript: true, files: [file("tdm.docx")] },
  { pmcid: 106, version: 1, licenseUrls: [BY_4], retracted: true, files: [file("retracted.docx")] },
  { pmcid: 107, version: 1, files: [file("nourl.docx")] },
  { pmcid: 108, version: 1, licenseUrls: [BY_4] },
  { pmcid: 109, version: 1, licenseUrls: [BY_4], files: [file("missing.docx")], served: false },
  { pmcid: 111, version: 1, license: null, files: [file("none.docx")] },
];

const LATEST = [
  "PMC101.1",
  "PMC102.1",
  "PMC102.2",
  "PMC103.1",
  "PMC104.1",
  "PMC105.1",
  "PMC106.1",
  "PMC107.1",
  "PMC108.1",
  "PMC109.1",
  "PMC110.1",
  "PMC111.1",
];
const EARLIER = ["PMC100.1", ...LATEST.filter((name) => name !== "PMC102.2")];

const ORDER = [
  "PMC101.1/s001.docx",
  "PMC101.1/s002.DOCX",
  "PMC102.2/new.docx",
  "PMC103.1/cc0.docx",
  "PMC104.1/nc.docx",
  "PMC105.1/tdm.docx",
  "PMC107.1/nourl.docx",
  "PMC109.1/missing.docx",
  "PMC111.1/none.docx",
];

interface Setup {
  server?: Partial<FakePmcOptions>;
  options?: PmcOptions;
  index?: PmcIndex & { files: Map<string, Uint8Array> };
  now?: number;
  limits?: Partial<DownloadLimits>;
}

async function setup({
  server = {},
  options = {},
  index = memoryIndex(),
  now = NOW,
  limits,
}: Setup = {}) {
  const fake = await fakePmc({ inventories: { [DATE]: LATEST }, articles: ARTICLES, ...server });
  let clock = now;
  const adapter = pmcAdapter({
    index: () => index,
    shardSize: 3,
    now: () => clock,
    fetch: { sleep: async () => {} },
    ...options,
  });
  const ctx = contextFor(adapter, {
    http: fake.http,
    env: {},
    storage: createMemoryStorage(),
    ...(limits === undefined ? {} : { limits }),
    pacer: {
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    },
  });
  return { fake, index, adapter, ctx, clock: () => clock };
}

type Run = Awaited<ReturnType<typeof setup>>;

async function prepared(run?: Run): Promise<Run> {
  const ready = run ?? (await setup());
  expect(await ready.adapter.prepare?.("oa", ready.ctx)).toEqual({ ready: true });
  return ready;
}

async function enumerateAll({ adapter, ctx }: Run, cursor: string | null = null) {
  const pages: { candidates: Candidate<PmcLocator>[]; cursor: string | null }[] = [];
  for await (const page of adapter.enumerate("oa", cursor, ctx)) {
    pages.push({ candidates: [...page.candidates], cursor: page.cursor });
  }
  return pages;
}

const keysOf = (pages: { candidates: Candidate<PmcLocator>[] }[]) =>
  pages.flatMap((page) => page.candidates.map((c) => c.itemKey));

async function candidateOf(run: Run, itemKey: string): Promise<Candidate<PmcLocator>> {
  const found = (await enumerateAll(run))
    .flatMap((page) => page.candidates)
    .find((c) => c.itemKey === itemKey);
  if (found === undefined) throw new Error(`no candidate ${itemKey}`);
  return found;
}

const contractRun = await prepared();

describe("the PMC source", () => {
  describeSourceContract(defineSource(contractRun.adapter), () => ({
    context: contractRun.ctx,
    maxPages: 4,
    fetchSample: 4,
  }));

  test("is registered as ready, paced at 10 requests a second on the bucket host", () => {
    expect(findSource("pmc")?.status).toBe("ready");
    const adapter = pmcAdapter();
    expect(adapter.pacing).toEqual({ [HOST]: { rps: 10, minRps: 1, maxRps: 10 } });
    const limiter = contextFor(adapter, { storage: contractRun.ctx.storage }).pacer.limiter(BASE);
    for (let at = 0; at < 1000; at++) limiter.reportSuccess();
    expect(limiter.currentRps()).toBe(10);
    expect(adapter.limits).toEqual({
      maxDownloadBytes: 100 * 1024 * 1024,
      maxInflatedBytes: 512 * 1024 * 1024,
    });
    expect(adapter.open(contractRun.ctx).concurrency).toBe(16);
  });

  test("prepares the latest inventory into article shards, a manifest and a removal list", async () => {
    const run = await prepared();
    expect([...run.index.files.keys()].sort()).toEqual([
      `${DATE}/manifest.json`,
      `${DATE}/removed.txt.gz`,
      `${DATE}/shard-00000.txt.gz`,
      `${DATE}/shard-00001.txt.gz`,
      `${DATE}/shard-00002.txt.gz`,
      `${DATE}/shard-00003.txt.gz`,
      "head.json",
    ]);
    expect(parseSnapshot(run.index.files.get(`${DATE}/manifest.json`) ?? null)).toMatchObject({
      inventory_date: DATE,
      inventory_created: "2026-12-13T01:00:00.000Z",
      shard_size: 3,
      shards: 4,
      articles: 11,
      versions: 12,
      unreadable: 0,
      previous: null,
      removed: 0,
    });
    expect(run.fake.requests.map((r) => r.url)).toEqual([
      `${BASE}?list-type=2&prefix=${encodeURIComponent(INVENTORY_PREFIX)}&delimiter=%2F`,
      `${BASE}${INVENTORY_PREFIX}${DATE}/manifest.json`,
      `${BASE}${INVENTORY_PREFIX}${DATE}/manifest.checksum`,
      `${BASE}${INVENTORY_PREFIX}data/${DATE}-0.csv.gz`,
      `${BASE}${INVENTORY_PREFIX}data/${DATE}-1.csv.gz`,
    ]);
  });

  test("reuses a prepared inventory for a week, then checks for a newer one", async () => {
    const run = await prepared();
    const before = run.fake.requests.length;
    await prepared(run);
    expect(run.fake.requests.length).toBe(before);
    const later = await setup({ index: run.index, now: NOW + 8 * DAY });
    await prepared(later);
    expect(later.fake.requests.map((r) => r.url)).toEqual([
      `${BASE}?list-type=2&prefix=${encodeURIComponent(INVENTORY_PREFIX)}&delimiter=%2F`,
    ]);
  });

  test("diffs a new inventory against the last one to find removed article versions", async () => {
    const index = memoryIndex();
    const first = await setup({
      index,
      now: Date.parse("2026-12-06T12:00:00Z"),
      server: { inventories: { [OLD]: EARLIER } },
    });
    await prepared(first);
    const second = await setup({
      index,
      server: { inventories: { [OLD]: EARLIER, [DATE]: LATEST } },
    });
    await prepared(second);
    expect(parseSnapshot(index.files.get(`${DATE}/manifest.json`) ?? null)).toMatchObject({
      previous: OLD,
      removed: 1,
    });
    expect(decodeRemoved(index.files.get(removedName(DATE)) ?? new Uint8Array())).toEqual([
      "PMC100.1",
    ]);
    expect([...(await loadRemovals(index)).entries()]).toEqual([["PMC100.1", DATE]]);
  });

  test("writes the shards and removals a full sort of both inventories gives", async () => {
    let seed = 7;
    const random = (n: number) => {
      seed = (seed * 48_271) % 2_147_483_647;
      return seed % n;
    };
    const inventory = (size: number) =>
      Array.from({ length: size }, () => `PMC${1 + random(900)}.${1 + random(4)}`);
    const before = inventory(1500);
    const after = [...before.filter(() => random(10) > 0), ...inventory(400)];
    const index = memoryIndex();
    const server = { chunks: 5, articles: [] };
    await prepared(
      await setup({
        index,
        now: Date.parse("2026-12-06T12:00:00Z"),
        server: { ...server, inventories: { [OLD]: before } },
      }),
    );
    await prepared(
      await setup({ index, server: { ...server, inventories: { [OLD]: before, [DATE]: after } } }),
    );
    const keyOf = (name: string) => {
      const [, pmcid = "", version = ""] = /^PMC(\d+)\.(\d+)$/.exec(name) ?? [];
      return Number(pmcid) * 65_536 + Number(version);
    };
    const sortedKeys = (names: string[]) => [...new Set(names.map(keyOf))].sort((a, b) => a - b);
    const articles = [...articlesOf(sortedKeys(after))];
    const shards = Array.from({ length: Math.ceil(articles.length / 3) }, (_, at) =>
      encodeShard(articles.slice(at * 3, at * 3 + 3)),
    );
    expect(shards.map((_, at) => index.files.get(shardName(DATE, at)))).toEqual(shards);
    expect(index.files.has(shardName(DATE, shards.length))).toBe(false);
    const kept = new Set(sortedKeys(after));
    const removed = sortedKeys(before).filter((key) => !kept.has(key));
    expect(index.files.get(removedName(DATE))).toEqual(encodeRemoved(removed));
    expect(parseSnapshot(index.files.get(`${DATE}/manifest.json`) ?? null)).toMatchObject({
      shards: shards.length,
      articles: articles.length,
      versions: kept.size,
      removed: removed.length,
    });
  });

  test("refuses to diff against an earlier inventory whose shards are out of order", async () => {
    const index = memoryIndex();
    await prepared(
      await setup({
        index,
        now: Date.parse("2026-12-06T12:00:00Z"),
        server: { inventories: { [OLD]: EARLIER } },
      }),
    );
    index.files.set(shardName(OLD, 1), encodeShard([{ pmcid: 1, versions: [1] }]));
    const second = await setup({
      index,
      server: { inventories: { [OLD]: EARLIER, [DATE]: LATEST } },
    });
    await expect(second.adapter.prepare?.("oa", second.ctx)).rejects.toThrow(
      `${shardName(OLD, 1)} lists PMC1.1 out of order`,
    );
  });

  test("is not ready, and removes nothing, when a new inventory looks partial", async () => {
    const index = memoryIndex();
    const first = await setup({
      index,
      now: Date.parse("2026-12-06T12:00:00Z"),
      server: { inventories: { [OLD]: EARLIER } },
    });
    await prepared(first);
    const partial = LATEST.slice(0, 10);
    const second = await setup({
      index,
      server: { inventories: { [OLD]: EARLIER, [DATE]: partial } },
    });
    expect(await second.adapter.prepare?.("oa", second.ctx)).toEqual({
      ready: false,
      reason:
        `the ${DATE} inventory lists 10 article versions, under 90% of the 12 in ${OLD}, ` +
        "so it looks partial",
    });
    expect(index.files.has(`${DATE}/manifest.json`)).toBe(false);
    expect(index.files.has(removedName(DATE))).toBe(false);
    expect(await loadRemovals(index)).toEqual(new Map());
  });

  test("resumes an older inventory without the versions removed since, and lists the stored ones", async () => {
    const index = memoryIndex();
    const articles: FakeArticle[] = [
      { pmcid: 99, version: 1, licenseUrls: [BY_4], files: [file("stored.docx")] },
      { pmcid: 100, version: 1, licenseUrls: [BY_4], files: [file("waiting.docx")] },
      ...ARTICLES,
    ];
    const before = ["PMC99.1", ...EARLIER];
    const store = memoryCaptureStore();
    const controller = new AbortController();
    const first = await setup({
      index,
      now: Date.parse("2026-12-06T12:00:00Z"),
      options: { shardSize: 1 },
      server: { articles, inventories: { [OLD]: before } },
    });
    await runSource(defineSource(first.adapter), {
      store,
      context: { ...first.ctx, signal: controller.signal },
      onProgress: () => controller.abort(),
    });
    expect([...store.captures.values()].map((c) => c.itemKey)).toEqual(["PMC99.1/stored.docx"]);

    const second = await setup({
      index,
      server: { articles, inventories: { [OLD]: before, [DATE]: LATEST } },
    });
    const [resumed] = await runSource(defineSource(second.adapter), {
      store,
      context: second.ctx,
    });
    expect(resumed).toMatchObject({ status: "complete", deletedUpstream: 1 });
    const reason = `removed from the PMC bucket: its article version is not in the ${DATE} inventory`;
    const removed = [...store.captures.values()].filter((c) => c.outcome === "skipped");
    expect(removed).toMatchObject([{ itemKey: "PMC100.1/waiting.docx", detail: reason }]);
    expect(second.fake.requests.some((r) => r.url.endsWith("/waiting.docx"))).toBe(false);
    expect(Object.fromEntries(store.upstreamDeletions)).toEqual({
      "pmc:PMC99.1/stored.docx": reason,
    });
  });

  test("still fetches an article version an inventory lists again after its removal", async () => {
    const index = memoryIndex();
    await prepared(await setup({ index, server: { inventories: { [DATE]: LATEST } } }));
    index.files.set(removedName(DATE), encodeRemoved([103 * 65_536 + 1]));
    const manifest = parseSnapshot(index.files.get(`${DATE}/manifest.json`) ?? null);
    await index.write(`${DATE}/manifest.json`, JSON.stringify({ ...manifest, removed: 1 }));
    const run = await setup({ index });
    const deletions = await run.adapter.deletions?.(run.ctx);
    const relisted = await candidateOf(run, "PMC103.1/cc0.docx");
    expect(deletions?.reasonFor(relisted.itemKey)).toContain("removed from the PMC bucket");
    expect(deletions?.reasonFor(relisted.itemKey, relisted.locator)).toBeUndefined();

    const store = memoryCaptureStore();
    await runSource(defineSource(run.adapter), { store, context: run.ctx });
    const capture = [...store.captures.values()].find((c) => c.itemKey === relisted.itemKey);
    expect(capture?.outcome).toBe("stored");
    expect(run.fake.requests.some((r) => r.url.endsWith("/cc0.docx"))).toBe(true);
  });

  test("stops calling an article version removed once a later inventory lists it again", async () => {
    const index = memoryIndex();
    const middle = "2026-12-09T01-00Z";
    const kept = Array.from({ length: 30 }, (_, at) => `PMC${200 + at}.1`);
    const all = ["PMC99.1", "PMC100.1", ...kept];
    const inventories = { [OLD]: all, [middle]: kept, [DATE]: all.slice(1) };
    for (const date of [OLD, middle, DATE]) {
      const listed = Object.entries(inventories).filter(([name]) => name <= date);
      await prepared(
        await setup({
          index,
          now: Date.parse(`${date.slice(0, 10)}T12:00:00Z`),
          options: { maxAgeDays: 1 },
          server: { inventories: Object.fromEntries(listed) },
        }),
      );
      const removals = Object.fromEntries(await loadRemovals(index));
      if (date === middle) expect(removals).toEqual({ "PMC99.1": middle, "PMC100.1": middle });
      if (date === DATE) expect(removals).toEqual({ "PMC99.1": middle });
    }
    const run = await setup({ index });
    const deletions = await run.adapter.deletions?.(run.ctx);
    expect(deletions?.reasonFor("PMC99.1/a.docx")).toContain("removed from the PMC bucket");
    expect(deletions?.reasonFor("PMC100.1/a.docx")).toBeUndefined();
    index.files.delete(relistedName(DATE));
    await expect(loadRemovals(index)).rejects.toThrow("counts 1 relisted article versions");
  });

  test("is not ready, and publishes no manifest, when an inventory file's MD5 does not match", async () => {
    const run = await setup({
      server: {
        patch: (key, bytes) => (key.endsWith(`${DATE}-1.csv.gz`) ? bytes.map((b) => b ^ 1) : bytes),
      },
    });
    const result = await run.adapter.prepare?.("oa", run.ctx);
    expect(result).toMatchObject({ ready: false });
    expect(result?.ready === false ? result.reason : "").toContain("has MD5");
    expect(run.index.files.has(`${DATE}/manifest.json`)).toBe(false);
    expect(run.index.files.has("head.json")).toBe(false);
    await expect(enumerateAll(run)).rejects.toThrow("no PMC inventory is prepared yet");
  });

  test("is not ready when an inventory file is over the download or inflate cap", async () => {
    const big = await setup({ limits: { maxDownloadBytes: 10 } });
    const refused = await big.adapter.prepare?.("oa", big.ctx);
    expect(refused?.ready === false ? refused.reason : "").toContain("over the 10 byte limit");
    expect(big.fake.requests.some((r) => r.url.endsWith(".csv.gz"))).toBe(false);
    const bomb = await setup({ limits: { maxInflatedBytes: 10 } });
    const inflated = await bomb.adapter.prepare?.("oa", bomb.ctx);
    expect(inflated?.ready === false ? inflated.reason : "").toContain(
      "inflates past the 10 byte limit",
    );
    expect(bomb.index.files.has("head.json")).toBe(false);
  });

  test("is not ready when manifest.json does not match manifest.checksum", async () => {
    const run = await setup({
      server: {
        patch: (key, bytes) =>
          key.endsWith("manifest.checksum")
            ? new TextEncoder().encode(`${"0".repeat(32)}\n`)
            : bytes,
      },
    });
    expect(await run.adapter.prepare?.("oa", run.ctx)).toEqual({
      ready: false,
      reason: `the ${DATE} manifest.json does not match its manifest.checksum`,
    });
  });

  test("is not ready, and writes nothing, when a first inventory has no readable rows", async () => {
    const run = await setup({ server: { inventories: { [DATE]: ["PMC0.1", "notes"] } } });
    const reason = `the ${DATE} inventory lists no article versions it could read`;
    expect(await run.adapter.prepare?.("oa", run.ctx)).toEqual({ ready: false, reason });
    expect(run.index.files.size).toBe(0);
    const [result] = await runSource(defineSource(run.adapter), {
      store: memoryCaptureStore(),
      context: run.ctx,
    });
    expect(result).toMatchObject({ status: "not-ready", detail: reason });
  });

  test("counts inventory rows it cannot read instead of failing", async () => {
    const run = await prepared(
      await setup({
        server: { inventories: { [DATE]: [...LATEST, "PMC0.1", "PMC12.0", "notes"] } },
      }),
    );
    expect(parseSnapshot(run.index.files.get(`${DATE}/manifest.json`) ?? null)).toMatchObject({
      articles: 11,
      unreadable: 3,
    });
  });

  test("is not ready without a place for its shards, and writes to PMC_INDEX_DIR", async () => {
    const plain = pmcAdapter({ now: () => NOW, fetch: { sleep: async () => {} } });
    const fake = await fakePmc({ inventories: { [DATE]: LATEST }, articles: ARTICLES });
    const ctx = contextFor(plain, {
      http: fake.http,
      env: {},
      storage: createMemoryStorage(),
      pacer: { now: () => NOW, sleep: async () => {} },
    });
    expect(await plain.prepare?.("oa", ctx)).toEqual({ ready: false, reason: INDEX_HELP });
    expect(await plain.prepare?.("other", ctx)).toEqual({
      ready: false,
      reason: "PMC has no collection other",
    });
    expect(await plain.prepare?.("oa", { ...ctx, env: { PMC_INDEX: "r2" } })).toEqual({
      ready: false,
      reason: INDEX_HELP,
    });
    const dir = await mkdtemp(join(tmpdir(), "pmc-index-"));
    try {
      const local = { ...ctx, env: { PMC_INDEX_DIR: dir } };
      expect(await plain.prepare?.("oa", local)).toEqual({ ready: true });
      expect((await readdir(join(dir, "pmc-index/v1", DATE))).sort()).toEqual([
        "manifest.json",
        "removed.txt.gz",
        "shard-00000.txt.gz",
      ]);
      const keys: string[] = [];
      for await (const page of plain.enumerate("oa", null, local)) {
        keys.push(...page.candidates.map((c) => c.itemKey));
      }
      expect(keys).toEqual(ORDER);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("is not ready when the bucket lists no inventory or cannot be listed", async () => {
    const empty = await setup({ server: { inventories: {} } });
    expect(await empty.adapter.prepare?.("oa", empty.ctx)).toEqual({
      ready: false,
      reason: "the PMC bucket lists no inventory",
    });
    const down = await setup({
      server: {
        onRequest: (key) => (key === "" ? new Response(null, { status: 500 }) : undefined),
      },
    });
    expect(await down.adapter.prepare?.("oa", down.ctx)).toMatchObject({ ready: false });
  });

  test("is not ready, rather than failing, when stopped during the inventory download", async () => {
    const controller = new AbortController();
    const run = await setup({
      server: {
        onRequest: (key) => {
          if (!key.endsWith(".csv.gz")) return undefined;
          controller.abort();
          throw new DOMException("aborted", "AbortError");
        },
      },
    });
    expect(await run.adapter.prepare?.("oa", { ...run.ctx, signal: controller.signal })).toEqual({
      ready: false,
      reason: "stopped before the PMC inventory was prepared",
    });
    expect(run.index.files.has("head.json")).toBe(false);
  });

  test("enumerates only the latest version of each article, one shard per page", async () => {
    const run = await prepared();
    const pages = await enumerateAll(run);
    expect(keysOf(pages)).toEqual(ORDER);
    expect(pages.map((page) => (page.cursor === null ? null : parseCursor(page.cursor)))).toEqual([
      { date: DATE, shard: 1 },
      { date: DATE, shard: 2 },
      { date: DATE, shard: 3 },
      null,
    ]);
    const metadata = run.fake.requests.filter((r) => r.url.includes("/metadata/"));
    expect(metadata.some((r) => r.url.endsWith("PMC102.1.json"))).toBe(false);
    expect(metadata.some((r) => r.url.endsWith("PMC102.2.json"))).toBe(true);
    for (const [at, page] of pages.slice(0, -1).entries()) {
      expect(keysOf(await enumerateAll(run, page.cursor))).toEqual(keysOf(pages.slice(at + 1)));
    }
  });

  test("reads only the head of the article XML, and only for CC BY articles with a docx", async () => {
    const run = await prepared();
    await enumerateAll(run);
    const xml = run.fake.requests.filter((r) => r.url.endsWith(".xml"));
    expect(xml.map((r) => r.url.slice(BASE.length))).toEqual([
      "PMC101.1/PMC101.1.xml",
      "PMC102.2/PMC102.2.xml",
      "PMC107.1/PMC107.1.xml",
      "PMC109.1/PMC109.1.xml",
    ]);
    expect(new Set(xml.map((r) => r.range))).toEqual(new Set([`bytes=0-${XML_HEAD_BYTES - 1}`]));
  });

  test("builds locators with the inventory date, and attributes them to the day of access", async () => {
    const run = await prepared();
    const candidate = await candidateOf(run, "PMC102.2/new.docx");
    expect(candidate).toMatchObject({
      collection: "oa",
      sourceUrl: `${BASE}PMC102.2/new.docx`,
      provenanceUrl: "https://pmc.ncbi.nlm.nih.gov/articles/PMC102/",
      filename: "new.docx",
      license: { id: "CC-BY-3.0-IGO", url: "https://creativecommons.org/licenses/by/3.0/igo/" },
    });
    expect(candidate.locator).toEqual({
      v: 1,
      key: "PMC102.2/new.docx",
      pmcid: "PMC102",
      version: 2,
      md5: new Bun.CryptoHasher("md5").update(docxBytes("new.docx")).digest("hex"),
      license_code: "CC BY",
      license_url: "https://creativecommons.org/licenses/by/3.0/igo/",
      manuscript: false,
      retracted: false,
      open_access: true,
      pmid: 30_000_102,
      doi: "10.1234/fake.102",
      mid: null,
      citation: "Fake J. 2024;102:e2. doi: 10.1234/fake.102",
      inventory_date: DATE,
    });
    expect(candidate.license?.attribution).toBe(
      "Supplementary material of PMC102, Fake J. 2024;102:e2. doi: 10.1234/fake.102. " +
        "Source: National Library of Medicine (NLM), PMC Article Datasets on AWS, accessed on " +
        "2026-12-14 from https://registry.opendata.aws/ncbi-pmc.",
    );
  });

  test("records stored files, their licenses and whether they may be published", async () => {
    const run = await prepared();
    const store = memoryCaptureStore();
    const [result] = await runSource(defineSource(run.adapter), { store, context: run.ctx });
    expect(result?.status).toBe("complete");
    const byKey = new Map([...store.captures.values()].map((c) => [c.itemKey, c]));
    expect(store.captures.size).toBe(ORDER.length);
    const expectations: [string, string | null, CaptureOutcome][] = [
      ["PMC101.1/s001.docx", "CC-BY-4.0", "stored"],
      ["PMC102.2/new.docx", "CC-BY-3.0-IGO", "stored"],
      ["PMC103.1/cc0.docx", "CC0-1.0", "stored"],
      ["PMC104.1/nc.docx", null, "stored"],
      ["PMC105.1/tdm.docx", null, "stored"],
      ["PMC107.1/nourl.docx", null, "stored"],
      ["PMC111.1/none.docx", null, "stored"],
      ["PMC109.1/missing.docx", null, "failed"],
    ];
    for (const [key, id, outcome] of expectations) {
      const capture = byKey.get(key);
      expect(capture?.outcome).toBe(outcome);
      if (outcome === "stored") {
        expect(capture?.license?.id ?? null).toBe(id);
        expect(capture?.publishable).toBe(id !== null);
      }
    }
    expect(byKey.get("PMC109.1/missing.docx")?.failureReason).toBe("warc_not_found");
    expect(byKey.get("PMC101.1/s001.docx")?.filename).toBe("s001.docx");
    expect(byKey.has("PMC106.1/retracted.docx")).toBe(false);
    expect(byKey.has("PMC102.1/old.docx")).toBe(false);
  });

  test("resumes a stopped run from the page it stopped on, without refetching earlier pages", async () => {
    const controller = new AbortController();
    const run = await prepared(
      await setup({
        server: {
          onRequest: (key) => {
            if (key !== "PMC104.1/nc.docx" || controller.signal.aborted) return undefined;
            controller.abort();
            throw new DOMException("aborted", "AbortError");
          },
        },
      }),
    );
    const store = memoryCaptureStore();
    const [stopped] = await runSource(defineSource(run.adapter), {
      store,
      context: { ...run.ctx, signal: controller.signal },
    });
    expect(stopped?.status).toBe("stopped");
    expect((await store.collectionState("pmc", "oa"))?.cursor).toBe(
      formatCursor({ date: DATE, shard: 1 }),
    );
    const [resumed] = await runSource(defineSource(run.adapter), { store, context: run.ctx });
    expect(resumed?.status).toBe("complete");
    expect(store.captures.size).toBe(ORDER.length);
    const fetched = run.fake.requests.filter((r) => r.url.endsWith("/s001.docx"));
    expect(fetched).toHaveLength(1);
  });

  test("attributes files fetched by a run resumed on a later day to that day", async () => {
    const controller = new AbortController();
    const index = memoryIndex();
    const first = await prepared(
      await setup({
        index,
        server: {
          onRequest: (key) => {
            if (key !== "PMC104.1/nc.docx" || controller.signal.aborted) return undefined;
            controller.abort();
            throw new DOMException("aborted", "AbortError");
          },
        },
      }),
    );
    const store = memoryCaptureStore();
    const [stopped] = await runSource(defineSource(first.adapter), {
      store,
      context: { ...first.ctx, signal: controller.signal },
    });
    expect(stopped?.status).toBe("stopped");
    const later = await setup({ index, now: NOW + 2 * DAY });
    const [resumed] = await runSource(defineSource(later.adapter), { store, context: later.ctx });
    expect(resumed?.status).toBe("complete");
    const accessed = new Map(
      [...store.captures.values()].map((c) => [
        c.itemKey,
        /accessed on (\S+) from/.exec(c.license?.attribution ?? "")?.[1],
      ]),
    );
    expect(Object.fromEntries(accessed)).toEqual({
      "PMC101.1/s001.docx": "2026-12-14",
      "PMC101.1/s002.DOCX": "2026-12-14",
      "PMC102.2/new.docx": "2026-12-14",
      "PMC103.1/cc0.docx": "2026-12-14",
      "PMC104.1/nc.docx": "2026-12-16",
      "PMC105.1/tdm.docx": "2026-12-16",
      "PMC107.1/nourl.docx": "2026-12-16",
      "PMC109.1/missing.docx": "2026-12-16",
      "PMC111.1/none.docx": "2026-12-16",
    });
    const dates = new Set([...store.captures.values()].map((c) => c.locator["inventory_date"]));
    expect(dates).toEqual(new Set([DATE]));
    expect(later.fake.requests.some((r) => r.url.includes(INVENTORY_PREFIX))).toBe(false);
  });

  test("reads the same candidates and cursors with fewer requests across listing and digit boundaries", async () => {
    const articles = Array.from({ length: 1020 }, (_, i) => ({
      pmcid: 9500 + i,
      version: 1,
      licenseUrls: [BY_4],
      files: i % 10 === 0 ? [file("extra + %.DOCX")] : [],
      retracted: i === 10,
    }));
    const versions = articles.map(({ pmcid }) => `PMC${pmcid}.1`);
    versions.push("PMC9500.2");
    const run = await prepared(
      await setup({
        server: {
          inventories: { [DATE]: versions },
          articles: [...articles, { pmcid: 9500, version: 2 }],
        },
        options: { shardSize: 1000 },
      }),
    );
    run.fake.requests.length = 0;
    const baseline = await enumerateAll({
      ...run,
      ctx: { ...run.ctx, env: { PMC_METADATA_ONLY: "1" } },
    });
    expect(keysOf(baseline)).toHaveLength(100);
    expect(run.fake.requests.filter(({ url }) => url.includes("/metadata/"))).toHaveLength(1020);
    run.fake.requests.length = 0;
    const pages = await enumerateAll(run);
    expect(pages).toEqual(baseline);
    expect(run.fake.requests.filter(({ url }) => url.includes("start-after="))).toHaveLength(4);
    expect(run.fake.requests.filter(({ url }) => url.includes("/metadata/")).length).toBeLessThan(
      110,
    );
    expect(await enumerateAll(run, formatCursor({ date: DATE, shard: 1 }))).toEqual(pages.slice(1));
  });

  test("metadata-only mode includes references to missing objects even among complete listings", async () => {
    const articles = Array.from({ length: 20 }, (_, i) => ({
      pmcid: 100 + i,
      version: 1,
      served: false,
      files: i === 0 ? [file("absent.docx")] : [],
    }));
    const run = await prepared(
      await setup({
        server: { inventories: { [DATE]: articles.map(({ pmcid }) => `PMC${pmcid}.1`) }, articles },
        options: { shardSize: 20 },
      }),
    );
    expect(keysOf(await enumerateAll(run))).toEqual([]);
    expect(
      keysOf(await enumerateAll({ ...run, ctx: { ...run.ctx, env: { PMC_METADATA_ONLY: "1" } } })),
    ).toEqual(["PMC100.1/absent.docx"]);
  });

  test("stops, rather than failing, when stopped while reading article metadata", async () => {
    const controller = new AbortController();
    const run = await prepared(
      await setup({
        server: {
          onRequest: (key) => {
            if (key !== "metadata/PMC104.1.json" || controller.signal.aborted) return undefined;
            controller.abort();
            throw new DOMException("aborted", "AbortError");
          },
        },
      }),
    );
    const store = memoryCaptureStore();
    const [stopped] = await runSource(defineSource(run.adapter), {
      store,
      context: { ...run.ctx, signal: controller.signal },
    });
    expect(stopped?.status).toBe("stopped");
    expect((await store.collectionState("pmc", "oa"))?.cursor).toBe(
      formatCursor({ date: DATE, shard: 1 }),
    );
    const [resumed] = await runSource(defineSource(run.adapter), { store, context: run.ctx });
    expect(resumed?.status).toBe("complete");
    expect(store.captures.size).toBe(ORDER.length);
  });

  test("rejects a cursor it did not write or for an inventory it has not prepared", async () => {
    const run = await prepared();
    for (const cursor of ["7", '{"date":"yesterday","shard":0}', `{"date":"${DATE}","shard":-1}`]) {
      await expect(enumerateAll(run, cursor)).rejects.toThrow("bad PMC cursor");
    }
    await expect(enumerateAll(run, formatCursor({ date: OLD, shard: 0 }))).rejects.toThrow(
      `PMC inventory ${OLD} is not prepared`,
    );
    await expect(
      run.adapter.enumerate("x", null, run.ctx)[Symbol.asyncIterator]().next(),
    ).rejects.toThrow("PMC has no collection x");
  });

  test("gives up on a stalled metadata read after the download timeout, not the inventory one", async () => {
    const run = await prepared();
    const stalled: Http = (url, init) =>
      url.includes("/metadata/")
        ? new Promise((_, reject) => {
            init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
          })
        : run.fake.http(url, init);
    const ctx = { ...run.ctx, http: stalled, limits: { ...run.ctx.limits, timeoutMs: 20 } };
    await expect(enumerateAll({ ...run, ctx })).rejects.toThrow("took over 20 ms");
  });

  test("stops enumerating with an error when article metadata keeps failing", async () => {
    const run = await prepared(
      await setup({
        server: {
          onRequest: (key) =>
            key === "metadata/PMC104.1.json" ? new Response(null, { status: 500 }) : undefined,
        },
      }),
    );
    await expect(enumerateAll(run)).rejects.toThrow("could not read metadata/PMC104.1.json");
  });
});

describe("fetching a PMC file", () => {
  const fetchOne = async (
    itemKey: string,
    { server, limits }: Pick<Setup, "server" | "limits"> = {},
    change: (locator: PmcLocator) => PmcLocator = (l) => l,
  ): Promise<{ outcome: FetchOutcome; run: Run }> => {
    const run = await prepared(await setup(server === undefined ? {} : { server }));
    const found = await candidateOf(run, itemKey);
    const before = run.fake.requests.length;
    const ctx = { ...run.ctx, limits: { ...run.ctx.limits, ...limits } };
    const outcome = await run.adapter
      .open(ctx)
      .fetch(candidateFor(change(found.locator), "2026-12-14"), new AbortController().signal);
    run.fake.requests.splice(0, before);
    return { outcome, run };
  };

  test("stores a file whose MD5 matches the article metadata, with one anonymous GET", async () => {
    const { outcome, run } = await fetchOne("PMC101.1/s001.docx");
    expect(outcome).toMatchObject({
      kind: "docx",
      sizeBytes: docxBytes("s001.docx").length,
      digests: { md5: new Bun.CryptoHasher("md5").update(docxBytes("s001.docx")).digest("hex") },
    });
    expect(run.fake.requests).toEqual([{ url: `${BASE}PMC101.1/s001.docx`, range: null }]);
  });

  test("reports a missing file as not found", async () => {
    const { outcome } = await fetchOne("PMC109.1/missing.docx");
    expect(outcome).toMatchObject({ kind: "failed", reason: "warc_not_found" });
  });

  test("backs off on a 503 SlowDown and then stores the file", async () => {
    let refused = 0;
    const { outcome, run } = await fetchOne("PMC101.1/s001.docx", {
      server: {
        onRequest: (key) =>
          key === "PMC101.1/s001.docx" && refused++ < 2
            ? new Response("<Error><Code>SlowDown</Code></Error>", { status: 503 })
            : undefined,
      },
    });
    expect(outcome.kind).toBe("docx");
    expect(run.fake.requests).toHaveLength(3);
    expect(run.ctx.pacer.limiter(BASE).currentRps()).toBeLessThan(10);
  });

  test("gives up as throttled when every attempt is refused with a 503", async () => {
    const { outcome, run } = await fetchOne("PMC101.1/s001.docx", {
      server: {
        onRequest: (key) =>
          key === "PMC101.1/s001.docx" ? new Response(null, { status: 503 }) : undefined,
      },
    });
    expect(outcome).toMatchObject({ kind: "failed", reason: "warc_throttled" });
    expect(run.fake.requests).toHaveLength(5);
  });

  test("fails with checksum_mismatch when the bytes differ from the listed MD5", async () => {
    const { outcome } = await fetchOne("PMC101.1/s001.docx", {}, (l) => ({
      ...l,
      md5: "0".repeat(32),
    }));
    expect(outcome).toMatchObject({ kind: "failed", reason: "checksum_mismatch" });
  });

  test("refuses a file over the download cap from its Content-Length", async () => {
    const { outcome } = await fetchOne("PMC101.1/s001.docx", { limits: { maxDownloadBytes: 100 } });
    expect(outcome).toMatchObject({ kind: "invalid", reason: "invalid_too_large" });
  });

  test("refuses a file that would inflate past the inflate cap", async () => {
    const { outcome } = await fetchOne("PMC101.1/s001.docx", { limits: { maxInflatedBytes: 10 } });
    expect(outcome).toMatchObject({ kind: "invalid", reason: "invalid_inflate_limit" });
  });

  test("reports a file cut off by a stop as interrupted", async () => {
    const controller = new AbortController();
    const run = await prepared(
      await setup({
        server: {
          onRequest: (key) => {
            if (key !== "PMC101.1/s001.docx") return undefined;
            controller.abort();
            throw new DOMException("aborted", "AbortError");
          },
        },
      }),
    );
    const candidate = await candidateOf(run, "PMC101.1/s001.docx");
    const ctx = { ...run.ctx, signal: controller.signal };
    const outcome = await run.adapter.open(ctx).fetch(candidate, controller.signal);
    expect(outcome).toMatchObject({ kind: "interrupted", reason: "source_unavailable" });
  });
});

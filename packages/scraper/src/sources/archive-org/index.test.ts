import { describe, expect, test } from "bun:test";
import { memoryCaptureStore } from "../capture-store";
import { type ContextOptions, contextFor } from "../context";
import { describeSourceContract } from "../contract";
import { findSource } from "../registry";
import { runSource } from "../runner";
import { defineSource, type FetchOutcome } from "../types";
import { scrapePageOf } from "./api";
import { belongsTo, candidatesOf, type Collection, parseCursor, scrapeItemOf } from "./catalog";
import {
  DATA_NODE,
  type FakeArchiveOptions,
  fakeArchive,
  fixtureBytes,
  fixtureItems,
} from "./fake-archive";
import { type ArchiveOrgOptions, archiveOrgAdapter } from "./index";

const MEBIBYTE = 1024 * 1024;
const ATLANTA = "1913-november-20-atlanta-journal-18-pages-georgia";
const GRIMOIRE = "decaringian-grimoire-large-print";
const ATLANTA_FILE = `${ATLANTA}/atlanta-journal-1913-11-20-full-pages.docx`;
const GRIMOIRE_FILE = `${GRIMOIRE}/Decaringian_Grimoire_Editable.docx`;
const VOA_FILE = "voa-newscasts-2025-01-04/250104.docx";

const items = await fixtureItems();
const atlanta = await fixtureBytes("atlanta-journal-1913-11-20.docx");
const grimoire = await fixtureBytes("decaringian-grimoire.docx");
const files: Record<string, Uint8Array> = {
  [ATLANTA_FILE]: atlanta,
  [GRIMOIRE_FILE]: grimoire,
  "example-by/chapters/part one.docx": grimoire,
  "example-by-sa-ported/ported.docx": atlanta,
  "example-noncommercial/nc.docx": atlanta,
  "example-private-file/public.docx": grimoire,
  "example-private-file/draft.docx": atlanta,
  "example-unlisted-sha1/Upper.DOCX": grimoire,
  "example-municipal-policy/policy.docx": atlanta,
  "example-no-license/notes.docx": grimoire,
};

const CC_KEYS = [
  ATLANTA_FILE,
  GRIMOIRE_FILE,
  "example-by/chapters/part one.docx",
  "example-by-sa-ported/ported.docx",
  "example-noncommercial/nc.docx",
  "example-private-file/public.docx",
  "example-unlisted-sha1/Upper.DOCX",
  VOA_FILE,
];
const ALL_KEYS = ["example-municipal-policy/policy.docx", "example-no-license/notes.docx"];

function setup(
  server: Partial<FakeArchiveOptions> = {},
  options: ArchiveOrgOptions = {},
  context: Partial<ContextOptions> = {},
) {
  const fake = fakeArchive({ items, files, ...server });
  const adapter = archiveOrgAdapter({
    api: { sleep: async () => {} },
    fetch: { sleep: async () => {} },
    ...options,
  });
  let clock = 0;
  const written: string[] = [];
  const ctx = contextFor(adapter, {
    http: fake.http,
    env: {},
    storage: {
      writeIfNotExists: async (key) => {
        written.push(key);
        return true;
      },
    },
    pacer: {
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    },
    ...context,
  });
  return { fake, adapter, ctx, written, clock: () => clock };
}

async function enumerateAll(
  { adapter, ctx }: Pick<ReturnType<typeof setup>, "adapter" | "ctx">,
  collection: Collection = "cc",
  cursor: string | null = null,
) {
  const pages: { keys: string[]; cursor: string | null }[] = [];
  for await (const page of adapter.enumerate(collection, cursor, ctx)) {
    pages.push({ keys: page.candidates.map((c) => c.itemKey), cursor: page.cursor });
  }
  return pages;
}

function candidate(itemKey: string) {
  const identifier = itemKey.split("/")[0];
  const item = items.find((entry) => entry.scrape["identifier"] === identifier);
  const listed = item === undefined ? null : scrapeItemOf(item.scrape);
  if (item === undefined || listed === null) throw new Error(`no fixture item ${identifier}`);
  const collection = belongsTo("cc", listed) ? "cc" : "all";
  const found = candidatesOf(collection, listed, item.metadata).find((c) => c.itemKey === itemKey);
  if (found === undefined) throw new Error(`no fixture candidate ${itemKey}`);
  return found;
}

describe("the archive.org source", () => {
  describeSourceContract(defineSource(setup({}, { scrapeCount: 3, batchSize: 2 }).adapter), () => ({
    context: setup().ctx,
    maxPages: 20,
    fetchSample: 8,
  }));

  describeSourceContract(defineSource(setup({}, { scrapeCount: 2, batchSize: 1 }).adapter), () => ({
    context: setup().ctx,
    collection: "all",
    maxPages: 20,
  }));

  test("is registered as ready, reading archive.org at one request a second with 100 MiB caps", async () => {
    expect(findSource("archive-org")?.status).toBe("ready");
    const adapter = archiveOrgAdapter();
    expect(adapter.pacing).toEqual({ "archive.org": { rps: 1, minRps: 0.25, maxRps: 1 } });
    expect(adapter.limits).toEqual({
      maxDownloadBytes: 100 * MEBIBYTE,
      maxInflatedBytes: 512 * MEBIBYTE,
    });
    expect(adapter.urlSkip).toBe("source");
    expect(await adapter.collections(setup().ctx)).toEqual(["cc", "all"]);
    expect(adapter.open(setup().ctx).concurrency).toBe(1);
  });

  test("lists the Creative Commons items first and everything else in the second collection", async () => {
    const run = setup();
    expect((await enumerateAll(run, "cc")).flatMap((page) => page.keys)).toEqual(CC_KEYS);
    expect((await enumerateAll(run, "all")).flatMap((page) => page.keys)).toEqual(ALL_KEYS);
    expect(run.fake.scrapes.map(({ query, fields, count }) => ({ query, fields, count }))).toEqual([
      {
        query: 'format:"Word Document" AND licenseurl:*',
        fields: "identifier,licenseurl,publicdate",
        count: 1000,
      },
      { query: 'format:"Word Document"', fields: "identifier,licenseurl,publicdate", count: 1000 },
    ]);
    const asked = run.fake.gets.map((get) => get.replace("metadata/", ""));
    expect(asked).not.toContain("example-municipal-policy/policy.docx");
    expect(asked.filter((id) => id === "example-municipal-policy")).toHaveLength(1);
  });

  test("refuses a collection or a cursor it did not make", async () => {
    const run = setup();
    expect(() => run.adapter.enumerate("x", null, run.ctx)).toThrow("no collection x");
    for (const cursor of ["7", '{"page":null,"last":1}']) {
      await expect(enumerateAll(run, "cc", cursor)).rejects.toThrow("bad archive.org cursor");
    }
  });

  test("pages through the scrape API with its cursor, a few items at a time", async () => {
    const run = setup({}, { scrapeCount: 5, batchSize: 2 });
    const pages = await enumerateAll(run);
    expect(pages.flatMap((page) => page.keys)).toEqual(CC_KEYS);
    expect(run.fake.scrapes.map((call) => call.count)).toEqual([5, 5, 5]);
    expect(run.fake.scrapes[0]?.cursor).toBeNull();
    const cursors = pages.map((page) => (page.cursor === null ? null : parseCursor(page.cursor)));
    expect(cursors.map((c) => c && c.last)).toEqual([
      GRIMOIRE,
      "example-by-sa-ported",
      null,
      "example-noncommercial",
      null,
      "rudolf-steiner-ga-058",
      null,
    ]);
    expect(cursors.slice(0, 2).every((c) => c?.page === null)).toBe(true);
    expect(cursors[2]?.page).toBe(run.fake.scrapes[1]?.cursor);
  });

  test("resumes from any cursor it wrote", async () => {
    const options = { scrapeCount: 5, batchSize: 2 };
    for (const collection of ["cc", "all"] as const) {
      const first = await enumerateAll(setup({}, options), collection);
      for (const [at, page] of first.slice(0, -1).entries()) {
        const resumed = await enumerateAll(setup({}, options), collection, page.cursor);
        expect(resumed.flatMap((p) => p.keys)).toEqual(first.slice(at + 1).flatMap((p) => p.keys));
      }
    }
  });

  test("resumes after the last item it finished, and relists the page when that item has gone", async () => {
    const options = { scrapeCount: 5, batchSize: 2 };
    const first = await enumerateAll(setup({}, options));
    const cursor = first[0]?.cursor ?? null;
    expect(cursor === null ? null : parseCursor(cursor)).toEqual({ page: null, last: GRIMOIRE });
    const shrunk = setup(
      { items: items.filter((item) => item.scrape["identifier"] !== ATLANTA) },
      options,
    );
    const keys = (await enumerateAll(shrunk, "cc", cursor)).flatMap((page) => page.keys);
    expect(keys).toEqual(CC_KEYS.slice(2));
    const lastGone = setup(
      { items: items.filter((item) => item.scrape["identifier"] !== GRIMOIRE) },
      options,
    );
    const relisted = (await enumerateAll(lastGone, "cc", cursor)).flatMap((page) => page.keys);
    expect(relisted).toEqual([ATLANTA_FILE, ...CC_KEYS.slice(2)]);
  });

  test("waits out a throttled or failing scrape and metadata call and still lists everything", async () => {
    const run = setup({
      onScrape: (_call, at) =>
        at === 0
          ? new Response("slow down", { status: 429, headers: { "Retry-After": "20" } })
          : at === 1
            ? new Response("oops", { status: 502 })
            : at === 2
              ? "timeout"
              : at === 3
                ? new Response("<html>maintenance</html>")
                : at === 4
                  ? Response.json({ error: "busy" })
                  : undefined,
      onMetadata: (_id, at) =>
        at === 0
          ? new Response(null, { status: 503, headers: { "Retry-After": "40" } })
          : at === 1
            ? Response.json(["not", "an", "item"])
            : at === 2
              ? Response.json({ error: "busy" })
              : undefined,
    });
    expect((await enumerateAll(run)).flatMap((page) => page.keys)).toEqual(CC_KEYS);
    expect(run.clock()).toBeGreaterThanOrEqual(60_000);
    expect(run.fake.scrapes).toHaveLength(6);
  });

  test("stops when archive.org keeps failing or refuses the query", async () => {
    const failing = setup({ onScrape: () => new Response(null, { status: 503 }) });
    await expect(enumerateAll(failing)).rejects.toThrow("archive.org failed 6 times");
    const refused = setup({ onScrape: () => new Response(null, { status: 400 }) });
    await expect(enumerateAll(refused)).rejects.toThrow("answered HTTP 400");
    expect(refused.fake.scrapes).toHaveLength(1);
    const erring = setup({ onMetadata: () => Response.json({ error: "busy" }) });
    await expect(enumerateAll(erring)).rejects.toThrow('reported an error: "busy"');
    expect(erring.fake.gets).toHaveLength(6);
    const gone = setup({ onMetadata: () => new Response(null, { status: 403 }) });
    await expect(enumerateAll(gone)).rejects.toThrow("answered HTTP 403");
  });

  test("reads a scrape page, ending on a missing, empty or null cursor", () => {
    const rows = [{ identifier: "a" }, { identifier: "../b" }];
    for (const cursor of [{}, { cursor: "" }, { cursor: null }]) {
      expect(scrapePageOf({ items: rows, ...cursor })).toEqual({
        items: [{ identifier: "a", licenseurl: null, publicdate: null }],
        cursor: null,
      });
    }
    expect(scrapePageOf({ items: [], cursor: "W10=" })).toEqual({ items: [], cursor: "W10=" });
    for (const bad of [null, {}, { items: "x" }, { items: [], cursor: 1 }]) {
      expect(scrapePageOf(bad)).toBeNull();
    }
  });

  test("ends on a scrape page that hands back the cursor it was given", async () => {
    const pages = await enumerateAll(setup({}, { scrapeCount: 5 }));
    const stuck = setup(
      {
        onScrape: (call) =>
          call.cursor === null ? undefined : Response.json({ items: [], cursor: call.cursor }),
      },
      { scrapeCount: 5 },
    );
    expect((await enumerateAll(stuck)).flatMap((page) => page.keys)).toEqual(pages[0]?.keys ?? []);
    expect(stuck.fake.scrapes).toHaveLength(2);
  });

  test("spaces every request to archive.org and its data nodes a second apart in one bucket", async () => {
    const run = setup({}, { scrapeCount: 5, batchSize: 3 });
    const requests: { host: string; at: number }[] = [];
    const context = {
      ...run.ctx,
      http: (url: string, init: RequestInit) => {
        requests.push({ host: new URL(url).host, at: run.clock() });
        return run.ctx.http(url, init);
      },
    };
    await runSource(defineSource(run.adapter), { store: memoryCaptureStore(), context });
    expect(new Set(requests.map((r) => r.host))).toEqual(new Set(["archive.org", DATA_NODE]));
    const gaps = requests.slice(1).map((r, at) => r.at - (requests[at]?.at ?? 0));
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(1000);
    expect(run.ctx.pacer.hosts()).toEqual(["archive.org"]);
  });

  test("records stored files with their license, and publishes only CC0, PDM, CC BY and CC BY-SA", async () => {
    const run = setup({}, { scrapeCount: 4, batchSize: 3 });
    const store = memoryCaptureStore();
    const runs = await runSource(defineSource(run.adapter), { store, context: run.ctx });
    expect(runs.map((r) => [r.collection, r.status])).toEqual([
      ["cc", "complete"],
      ["all", "complete"],
    ]);
    const byKey = new Map([...store.captures.values()].map((c) => [c.itemKey, c]));
    expect([...byKey.keys()].sort()).toEqual([...CC_KEYS, ...ALL_KEYS].sort());
    expect(byKey.get(ATLANTA_FILE)).toMatchObject({
      collection: "cc",
      outcome: "stored",
      publishable: true,
      license: { id: "CC-PDM-1.0" },
      filename: "atlanta-journal-1913-11-20-full-pages.docx",
      sourceUrl: `https://archive.org/download/${ATLANTA_FILE}`,
      provenanceUrl: `https://archive.org/details/${ATLANTA}`,
    });
    expect(byKey.get(GRIMOIRE_FILE)).toMatchObject({
      outcome: "stored",
      publishable: true,
      license: { id: "CC0-1.0" },
    });
    expect(byKey.get("example-by/chapters/part one.docx")).toMatchObject({
      outcome: "duplicate",
      publishable: true,
      license: { id: "CC-BY-4.0" },
    });
    expect(byKey.get("example-private-file/public.docx")).toMatchObject({
      publishable: true,
      license: { id: "CC-BY-SA-4.0" },
    });
    for (const key of [
      "example-by-sa-ported/ported.docx",
      "example-noncommercial/nc.docx",
      "example-municipal-policy/policy.docx",
      "example-no-license/notes.docx",
    ]) {
      expect(byKey.get(key)).toMatchObject({
        outcome: "duplicate",
        publishable: false,
        license: { id: null },
      });
    }
    expect(byKey.get("example-noncommercial/nc.docx")?.locator).toMatchObject({
      licenseurl: "https://creativecommons.org/licenses/by-nc-nd/4.0/",
    });
    expect(byKey.get("example-municipal-policy/policy.docx")?.license?.url).toBe(
      "http://mfma.treasury.gov.za",
    );
    expect(byKey.get(VOA_FILE)).toMatchObject({
      outcome: "failed",
      failureReason: "warc_not_found",
    });
    expect(run.written).toHaveLength(2);
    expect(store.documents.get(byKey.get(GRIMOIRE_FILE)?.sha256 ?? "")?.sha1).toBe(
      "6884910062eef516ba630d2fe26d4bfd2d41a410",
    );
  });
});

describe("fetching an archive.org file", () => {
  const fetchOne = async (
    itemKey: string,
    server: Partial<FakeArchiveOptions> = {},
    change: (c: ReturnType<typeof candidate>) => ReturnType<typeof candidate> = (c) => c,
  ): Promise<{ outcome: FetchOutcome; run: ReturnType<typeof setup> }> => {
    const run = setup(server, { fetch: { sleep: async () => {}, attempts: 3 } });
    const outcome = await run.adapter
      .open(run.ctx)
      .fetch(change(candidate(itemKey)), new AbortController().signal);
    return { outcome, run };
  };

  test("follows the 302 to a data node and stores a file whose size, MD5 and SHA-1 match", async () => {
    const { outcome, run } = await fetchOne("example-by/chapters/part one.docx");
    expect(outcome).toMatchObject({
      kind: "docx",
      sizeBytes: 44882,
      digests: {
        md5: "cff73fb625d6b033a967ac6e9d0df184",
        sha1: "6884910062eef516ba630d2fe26d4bfd2d41a410",
      },
    });
    expect(run.fake.gets).toEqual([
      "download/example-by/chapters/part%20one.docx",
      "node/example-by/chapters/part%20one.docx",
    ]);
    expect(run.ctx.pacer.hosts()).toEqual(["archive.org"]);
    expect(run.clock()).toBeGreaterThanOrEqual(1000);
  });

  test("reports a missing file or item as not found", async () => {
    const { outcome, run } = await fetchOne(VOA_FILE);
    expect(outcome).toMatchObject({ kind: "failed", reason: "warc_not_found" });
    expect(run.fake.gets).toEqual([`download/${VOA_FILE}`, `node/${VOA_FILE}`]);
    const item = await fetchOne(GRIMOIRE_FILE, {
      onDownload: () => new Response("Item not found", { status: 404 }),
    });
    expect(item.outcome).toMatchObject({ kind: "failed", reason: "warc_not_found" });
  });

  test("reports a refused file as forbidden", async () => {
    const { outcome } = await fetchOne(GRIMOIRE_FILE, {
      onDataNode: () => new Response("restricted", { status: 403 }),
    });
    expect(outcome).toMatchObject({ kind: "failed", reason: "warc_forbidden" });
  });

  test("waits out Retry-After on a 429 from a data node, in the shared bucket, then stores the file", async () => {
    const { outcome, run } = await fetchOne(GRIMOIRE_FILE, {
      onDataNode: (_path, at) =>
        at === 1
          ? new Response("slow down", { status: 429, headers: { "Retry-After": "30" } })
          : undefined,
    });
    expect(outcome.kind).toBe("docx");
    expect(run.fake.gets.map((get) => get.split("/")[0])).toEqual([
      "download",
      "node",
      "download",
      "node",
    ]);
    expect(run.clock()).toBeGreaterThanOrEqual(30_000);
    expect(run.ctx.pacer.hosts()).toEqual(["archive.org"]);
  });

  test("gives up as throttled when every attempt is refused", async () => {
    const { outcome } = await fetchOne(GRIMOIRE_FILE, {
      onDownload: () => new Response(null, { status: 429 }),
    });
    expect(outcome).toMatchObject({ kind: "failed", reason: "warc_throttled" });
  });

  test("fails with checksum_mismatch when the size, MD5 or SHA-1 differs from the metadata", async () => {
    const md5 = await fetchOne(GRIMOIRE_FILE, {}, (c) => ({
      ...c,
      expected: { sizeBytes: 44882, checksum: { algorithm: "md5", hex: "0".repeat(32) } },
    }));
    expect(md5.outcome).toMatchObject({
      kind: "failed",
      reason: "checksum_mismatch",
      detail: "the md5 checksum does not match the published one",
    });
    const size = await fetchOne(GRIMOIRE_FILE, {}, (c) => ({ ...c, expected: { sizeBytes: 1 } }));
    expect(size.outcome).toMatchObject({ kind: "failed", reason: "checksum_mismatch" });
    const sha1 = await fetchOne(GRIMOIRE_FILE, {}, (c) => ({
      ...c,
      locator: { ...c.locator, sha1: "0".repeat(40) },
    }));
    expect(sha1.outcome).toEqual({
      kind: "failed",
      reason: "checksum_mismatch",
      detail: "the sha1 checksum does not match the published one",
    });
    const unlisted = await fetchOne("example-unlisted-sha1/Upper.DOCX");
    expect(unlisted.outcome.kind).toBe("docx");
  });

  test("skips a file listed over the 100 MiB cap without fetching it", async () => {
    const huge = 100 * MEBIBYTE + 1;
    const { outcome, run } = await fetchOne(GRIMOIRE_FILE, {}, (c) => ({
      ...c,
      locator: { ...c.locator, size: huge },
    }));
    expect(outcome).toMatchObject({
      kind: "invalid",
      reason: "invalid_too_large",
      sizeBytes: huge,
    });
    expect(run.fake.gets).toEqual([]);
  });

  test("stops reading a body that grows past the cap", async () => {
    const { adapter, ctx } = setup({}, {}, { limits: { maxDownloadBytes: 1000 } });
    const small = candidate(GRIMOIRE_FILE);
    const outcome = await adapter
      .open(ctx)
      .fetch({ ...small, locator: { ...small.locator, size: 10 } }, ctx.signal);
    expect(outcome).toMatchObject({ kind: "invalid", reason: "invalid_too_large" });
  });

  test("does not follow a redirect that leaves archive.org", async () => {
    const { outcome, run } = await fetchOne(GRIMOIRE_FILE, {
      onDownload: () =>
        new Response(null, { status: 302, headers: { Location: "https://example.com/x.docx" } }),
    });
    expect(outcome).toMatchObject({ kind: "failed", reason: "warc_http_error" });
    expect(run.fake.gets).toEqual([`download/${GRIMOIRE_FILE}`]);
    const plain = await fetchOne(GRIMOIRE_FILE, {
      onDownload: (path) =>
        new Response(null, {
          status: 302,
          headers: { Location: `http://${DATA_NODE}/3/items/${path}` },
        }),
    });
    expect(plain.outcome).toMatchObject({ kind: "failed", reason: "warc_http_error" });
    expect(plain.run.fake.gets).toEqual([`download/${GRIMOIRE_FILE}`]);
  });

  test("gives up on a redirect loop after five hops", async () => {
    const { outcome, run } = await fetchOne(GRIMOIRE_FILE, {
      onDataNode: (path) =>
        new Response(null, {
          status: 302,
          headers: { Location: `https://${DATA_NODE}/3/items/${path}` },
        }),
    });
    expect(outcome).toMatchObject({ kind: "failed", reason: "warc_http_error" });
    expect(run.fake.gets).toEqual([
      `download/${GRIMOIRE_FILE}`,
      ...Array.from({ length: 5 }, () => `node/${GRIMOIRE_FILE}`),
    ]);
  });

  test("reports a file cut off by a stop as interrupted", async () => {
    const controller = new AbortController();
    const { adapter, ctx } = setup(
      {
        onDataNode: () => {
          controller.abort();
          throw new DOMException("aborted", "AbortError");
        },
      },
      {},
      { signal: controller.signal },
    );
    const outcome = await adapter.open(ctx).fetch(candidate(GRIMOIRE_FILE), controller.signal);
    expect(outcome).toMatchObject({ kind: "interrupted", reason: "source_unavailable" });
  });
});

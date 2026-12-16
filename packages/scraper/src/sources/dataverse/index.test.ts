import { createMemoryStorage } from "@docx-corpus/shared";
import { describe, expect, test } from "bun:test";
import { memoryCaptureStore } from "../capture-store";
import { contextFor } from "../context";
import { describeSourceContract } from "../contract";
import { findSource } from "../registry";
import { runSource } from "../runner";
import { defineSource, type FetchOutcome } from "../types";
import { candidateOf, parseCursor } from "./catalog";
import {
  type FakeDataverseOptions,
  fakeDataverse,
  fixtureBytes,
  fixtureHits,
  S3_HOST,
} from "./fake-dataverse";
import { type DataverseOptions, dataverseAdapter, HARVARD } from "./index";
import { recordingStorage } from "../../test-storage";

const NEWS = "7053406";
const TABLE = "14104800";
const SURVEY = "2968911";
const RESTRICTED = "7477596";
const HARVESTED = "3838914";
const FLAGGED = "9000003";
const ELSEWHERE = "9000004";
const MEBIBYTE = 1024 * 1024;

const hits = await fixtureHits();
const files = {
  [NEWS]: await fixtureBytes("news_wave_table.docx"),
  [TABLE]: await fixtureBytes("table_s1.docx"),
};

const keyOf = (fileId: string) => fileId;
const listed = (license: string | null) =>
  hits
    .filter((e) => e.license === license && e.source === "Harvard Dataverse")
    .filter((e) => e.access === "Public")
    .map((e) => String(e.hit["file_id"]))
    .filter((id) => id !== FLAGGED && id !== ELSEWHERE);
const ordered = (license: string | null) =>
  hits
    .filter((e) => listed(license).includes(String(e.hit["file_id"])))
    .sort((a, b) => (String(a.hit["published_at"]) < String(b.hit["published_at"]) ? -1 : 1))
    .map((e) => keyOf(String(e.hit["file_id"])));
const everything = [
  ...ordered("CC0 1.0"),
  ...ordered("CC BY 4.0"),
  ...ordered("CC BY-SA 4.0"),
  ...ordered("CC BY-NC 4.0"),
  ...ordered("Custom Terms"),
  ...ordered("MIT"),
  ...ordered("ODbL 1.0"),
  ...ordered(null),
];

function setup(server: Partial<FakeDataverseOptions> = {}, options: DataverseOptions = {}) {
  const fake = fakeDataverse({ hits, files, guestbook: [SURVEY], ...server });
  const adapter = dataverseAdapter({
    search: { sleep: async () => {} },
    fetch: { sleep: async () => {} },
    ...options,
  });
  let clock = 0;
  const written: string[] = [];
  const ctx = contextFor(adapter, {
    http: fake.http,
    env: {},
    storage: recordingStorage(written),
    pacer: {
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    },
  });
  return { fake, adapter, ctx, written, clock: () => clock };
}

async function enumerateAll(
  { adapter, ctx }: Pick<ReturnType<typeof setup>, "adapter" | "ctx">,
  cursor: string | null = null,
) {
  const pages: { keys: string[]; cursor: string | null }[] = [];
  for await (const page of adapter.enumerate(HARVARD, cursor, ctx)) {
    pages.push({ keys: page.candidates.map((c) => c.itemKey), cursor: page.cursor });
  }
  return pages;
}

function candidate(fileId: string) {
  const entry = hits.find((e) => e.hit["file_id"] === fileId);
  const found = entry === undefined ? null : candidateOf(entry.hit, entry.license, HARVARD);
  if (found === null) throw new Error(`no fixture candidate for ${fileId}`);
  return found;
}

describe("the Dataverse source", () => {
  describeSourceContract(defineSource(setup({}, { pageSize: 2 }).adapter), () => ({
    context: setup().ctx,
    maxPages: 12,
    fetchSample: 4,
  }));

  test("is registered as ready, reading Harvard at one request a second with 100 MiB caps", () => {
    expect(findSource("dataverse")?.status).toBe("ready");
    const adapter = dataverseAdapter();
    expect(adapter.pacing).toEqual({ [HARVARD]: { rps: 1 } });
    expect(adapter.limits).toEqual({
      maxDownloadBytes: 100 * MEBIBYTE,
      maxInflatedBytes: 512 * MEBIBYTE,
    });
    expect(adapter.urlSkip).toBe("collection");
  });

  test("names its collection after the install it reads", async () => {
    const run = setup();
    expect(await run.adapter.collections(run.ctx)).toEqual([HARVARD]);
    const other = dataverseAdapter({ host: "borealisdata.ca", metadataSource: "Borealis" });
    expect(await other.collections(run.ctx)).toEqual(["borealisdata.ca"]);
    expect(other.pacing).toEqual({ "borealisdata.ca": { rps: 1 } });
    const borealis = setup({}, { host: "borealisdata.ca", metadataSource: "Borealis" });
    for await (const page of borealis.adapter.enumerate("borealisdata.ca", null, borealis.ctx)) {
      expect(page.candidates).toEqual([]);
    }
    expect(borealis.fake.searches[0]?.filters).toContain('metadataSource:"Borealis"');
    const elsewhere = async () => {
      for await (const page of run.adapter.enumerate("x", null, run.ctx)) return page;
      return null;
    };
    await expect(elsewhere()).rejects.toThrow("not x");
  });

  test("asks only for public docx files hosted by the install, one license at a time, oldest first", async () => {
    const run = setup();
    await enumerateAll(run);
    const common = [
      'fileContentType:"application/vnd.openxmlformats-officedocument.wordprocessingml.document"',
      'metadataSource:"Harvard Dataverse"',
      'fileAccess:"Public"',
    ];
    for (const call of run.fake.searches) {
      expect(call.filters.slice(0, 3)).toEqual(common);
      expect(call.perPage).toBe(1000);
    }
    expect(run.fake.searches.map((call) => call.filters[3])).toEqual([
      'license:"CC0 1.0"',
      'license:"CC BY 4.0"',
      'license:"CC BY-SA 4.0"',
      'license:"CC BY-NC 4.0"',
      'license:"CC BY-NC-SA 4.0"',
      'license:"CC BY-NC-ND 4.0"',
      'license:"CC BY-ND 4.0"',
      'license:"Custom Terms"',
      'license:"MIT"',
      'license:"PDDL-1.0"',
      'license:"ODC-By 1.0"',
      'license:"ODbL 1.0"',
      'license:"OGL UK 3.0"',
      '-license:("CC0 1.0" OR "CC BY 4.0" OR "CC BY-SA 4.0" OR "CC BY-NC 4.0" OR "CC BY-NC-SA 4.0" OR "CC BY-NC-ND 4.0" OR "CC BY-ND 4.0" OR "Custom Terms" OR "MIT" OR "PDDL-1.0" OR "ODC-By 1.0" OR "ODbL 1.0" OR "OGL UK 3.0")',
    ]);
  });

  test("leaves out restricted, harvested and elsewhere-hosted files", async () => {
    const run = setup();
    const keys = (await enumerateAll(run)).flatMap((page) => page.keys);
    expect(keys).toEqual(everything);
    for (const skipped of [RESTRICTED, HARVESTED, FLAGGED, ELSEWHERE]) {
      expect(keys).not.toContain(skipped);
    }
  });

  test("pages through each license with a start offset, then moves to the next", async () => {
    const run = setup({}, { pageSize: 2 });
    const pages = await enumerateAll(run);
    expect(pages.flatMap((page) => page.keys)).toEqual(everything);
    expect(pages.map((page) => (page.cursor === null ? null : parseCursor(page.cursor)))).toEqual([
      { partition: "CC0 1.0", start: 2 },
      { partition: "CC BY 4.0", start: 0 },
      { partition: "CC BY 4.0", start: 2 },
      { partition: "CC BY 4.0", start: 4 },
      { partition: "CC BY-SA 4.0", start: 0 },
      { partition: "CC BY-SA 4.0", start: 2 },
      { partition: "CC BY-NC 4.0", start: 0 },
      { partition: "CC BY-NC-SA 4.0", start: 0 },
      { partition: "MIT", start: 0 },
      { partition: "PDDL-1.0", start: 0 },
      { partition: "OGL UK 3.0", start: 0 },
      null,
    ]);
    expect(pages[2]?.keys).toEqual([]);
    expect(run.fake.searches.map((call) => call.start)).toEqual([
      0, 2, 0, 2, 4, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    ]);
  });

  test("resumes from any cursor it wrote", async () => {
    const first = await enumerateAll(setup({}, { pageSize: 2 }));
    for (const [at, page] of first.slice(0, -1).entries()) {
      const resumed = await enumerateAll(setup({}, { pageSize: 2 }), page.cursor);
      expect(resumed.flatMap((p) => p.keys)).toEqual(first.slice(at + 1).flatMap((p) => p.keys));
    }
  });

  test("rejects a cursor it did not write", async () => {
    for (const cursor of ["7", '{"partition":"CC BY 9.0","start":0}', '{"partition":"MIT"}']) {
      await expect(enumerateAll(setup(), cursor)).rejects.toThrow("bad Dataverse cursor");
    }
  });

  test("waits out a throttled or failing search and still lists everything", async () => {
    const run = setup({
      onSearch: (_call, at) =>
        at === 0
          ? new Response("slow down", { status: 429, headers: { "Retry-After": "20" } })
          : at === 1
            ? new Response("oops", { status: 502 })
            : at === 2
              ? "timeout"
              : at === 3
                ? new Response("<html>maintenance</html>")
                : undefined,
    });
    const keys = (await enumerateAll(run)).flatMap((page) => page.keys);
    expect(keys).toEqual(everything);
    expect(run.clock()).toBeGreaterThanOrEqual(20_000);
  });

  test("refuses to audit a partition whose total changes between pages", async () => {
    const run = setup(
      {
        onSearch: (_, index) =>
          index === 1
            ? Response.json({ status: "OK", data: { total_count: 2, items: [] } })
            : undefined,
      },
      { pageSize: 2, audit: true },
    );
    await expect(enumerateAll(run)).rejects.toThrow("partition count changed");
  });

  test("asks again for an empty page before the end, and stops if it stays empty", async () => {
    const empty = () => Response.json({ status: "OK", data: { total_count: 4, items: [] } });
    const once = setup({ onSearch: (_call, at) => (at === 0 ? empty() : undefined) });
    expect((await enumerateAll(once)).flatMap((page) => page.keys)).toEqual(everything);
    const always = setup({ onSearch: () => empty() });
    await expect(enumerateAll(always)).rejects.toThrow("an empty page at 0 of 4 results");
    expect(always.fake.searches).toHaveLength(6);
  });

  test("stops when the search keeps failing or refuses the query", async () => {
    const failing = setup({ onSearch: () => new Response(null, { status: 503 }) });
    await expect(enumerateAll(failing)).rejects.toThrow("Dataverse search failed 6 times");
    const refused = setup({ onSearch: () => new Response(null, { status: 400 }) });
    await expect(enumerateAll(refused)).rejects.toThrow("answered HTTP 400");
    expect(refused.fake.searches).toHaveLength(1);
  });

  test("spaces searches and access requests a second apart but does not pace the S3 download", async () => {
    const run = setup({}, { pageSize: 3, concurrency: 1 });
    const requests: { host: string; at: number }[] = [];
    const context = {
      ...run.ctx,
      http: (url: string, init: RequestInit) => {
        requests.push({ host: new URL(url).host, at: run.clock() });
        return run.ctx.http(url, init);
      },
    };
    await runSource(defineSource(run.adapter), { store: memoryCaptureStore(), context });
    const dataverse = requests.filter((r) => r.host === HARVARD);
    const gaps = dataverse.slice(1).map((r, at) => r.at - (dataverse[at]?.at ?? 0));
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(1000);
    expect(run.fake.gets.filter((get) => get.startsWith("s3/"))).toEqual([
      `s3/${NEWS}`,
      `s3/${TABLE}`,
    ]);
    expect(run.ctx.pacer.hosts()).toEqual([HARVARD]);
  });

  test("records stored files with their license, and publishes only open licenses", async () => {
    const run = setup({}, { pageSize: 3 });
    const store = memoryCaptureStore();
    const [result] = await runSource(defineSource(run.adapter), { store, context: run.ctx });
    expect(result?.status).toBe("complete");
    const byKey = new Map([...store.captures.values()].map((c) => [c.itemKey, c]));
    expect(byKey.get(NEWS)).toMatchObject({
      outcome: "stored",
      publishable: true,
      license: { id: "CC0-1.0" },
      filename: "news_wave_table.docx",
    });
    expect(byKey.get(TABLE)).toMatchObject({
      outcome: "stored",
      publishable: true,
      license: { id: "CC-BY-4.0", url: "https://creativecommons.org/licenses/by/4.0/" },
    });
    expect(byKey.get(SURVEY)).toMatchObject({
      outcome: "failed",
      failureReason: "access_guestbook_required",
      publishable: true,
    });
    expect(byKey.get(SURVEY)?.detail).toContain("guestbook");
    expect(byKey.get("9000005")).toMatchObject({ publishable: true, license: { id: "MIT" } });
    expect(byKey.get("9000006")).toMatchObject({
      publishable: true,
      license: { id: "ODbL-1.0", url: "https://opendatacommons.org/licenses/odbl/1-0/" },
    });
    for (const key of ["9000001", "9000002", "2971594"]) {
      expect(byKey.get(key)).toMatchObject({ publishable: false, license: { id: null } });
    }
    expect(byKey.get("14542260")).toMatchObject({
      outcome: "failed",
      failureReason: "warc_not_found",
    });
    expect([...byKey.keys()].sort()).toEqual([...everything].sort());
    expect(run.written).toHaveLength(2);
    expect(store.documents.get(byKey.get(TABLE)?.sha256 ?? "")?.md5).toBe(
      "aec0bbe5dca3473f515f83ed6a489751",
    );
  });

  test("a refresh discovers a new file without downloading old files or retrying failures", async () => {
    const store = memoryCaptureStore();
    const first = setup({ hits: hits.filter((entry) => entry.hit["file_id"] !== TABLE) });
    await runSource(defineSource(first.adapter), { store, context: first.ctx });
    const next = setup();
    const source = defineSource(next.adapter);
    const options = { store, context: next.ctx };
    expect((await runSource(source, options))[0]?.status).toBe("done-before");
    expect(next.fake.searches).toHaveLength(0);
    const [refresh] = await runSource(source, { ...options, refresh: true });
    expect(refresh).toMatchObject({
      status: "complete",
      tally: { stored: 1, duplicate: 0, failed: 0 },
    });
    expect(next.fake.gets).toEqual([`access/${TABLE}`, `s3/${TABLE}`]);
    expect(store.documents.size).toBe(2);
    expect(next.written).toHaveLength(1);
  });

  test("--retry-failed asks again for a file that may pass, but not for one that needs a guestbook", async () => {
    const run = setup({}, { pageSize: 3 });
    const store = memoryCaptureStore();
    const source = defineSource(run.adapter);
    await runSource(source, { store, context: run.ctx });
    const accessed = () => run.fake.gets.filter((get) => get.startsWith("access/"));
    expect(accessed()).toContain(`access/${SURVEY}`);
    run.fake.gets.length = 0;
    const [retry] = await runSource(source, { store, context: run.ctx, retryFailed: true });
    expect(retry?.status).toBe("complete");
    expect(accessed()).toContain("access/14542260");
    expect(accessed()).not.toContain(`access/${SURVEY}`);
    const survey = [...store.captures.values()].find((c) => c.itemKey === SURVEY);
    expect(survey).toMatchObject({ outcome: "failed", failureReason: "access_guestbook_required" });
  });
});

describe("fetching a Dataverse file", () => {
  const fetchOne = async (
    fileId: string,
    server: Partial<FakeDataverseOptions> = {},
    change: (c: ReturnType<typeof candidate>) => ReturnType<typeof candidate> = (c) => c,
  ): Promise<{ outcome: FetchOutcome; run: ReturnType<typeof setup> }> => {
    const run = setup(server, { fetch: { sleep: async () => {}, attempts: 3 } });
    const outcome = await run.adapter
      .open(run.ctx)
      .fetch(change(candidate(fileId)), new AbortController().signal);
    return { outcome, run };
  };

  test("follows the 303 to S3 and stores a file whose size and MD5 match", async () => {
    const { outcome, run } = await fetchOne(TABLE);
    expect(outcome).toMatchObject({
      kind: "docx",
      sizeBytes: 13273,
      digests: { md5: "aec0bbe5dca3473f515f83ed6a489751" },
      contentDisposition: `attachment; filename*=UTF-8''${TABLE}.docx`,
    });
    expect(run.fake.gets).toEqual([`access/${TABLE}`, `s3/${TABLE}`]);
    expect(run.ctx.pacer.hosts()).toEqual([HARVARD]);
    expect(S3_HOST).not.toBe(HARVARD);
  });

  test("skips a file that needs a guestbook response without submitting one", async () => {
    const { outcome, run } = await fetchOne(SURVEY);
    expect(outcome).toMatchObject({ kind: "failed", reason: "access_guestbook_required" });
    expect(outcome.kind === "failed" ? outcome.detail : "").toBe(
      "skipped: file 2968911 on dataverse.harvard.edu needs a guestbook response, which the corpus does not submit (You may not download this file without the required Guestbook response for guestbookID 193.)",
    );
    expect(run.fake.gets).toEqual([`access/${SURVEY}`]);
  });

  test("reports a refused file as forbidden, with the install's message", async () => {
    const { outcome } = await fetchOne(TABLE, {
      onAccess: () =>
        Response.json(
          {
            status: "ERROR",
            message: "Not authorized to access this object via this API endpoint.",
          },
          { status: 403 },
        ),
    });
    expect(outcome).toEqual({
      kind: "failed",
      reason: "warc_forbidden",
      detail:
        "HTTP 403 for file 14104800 on dataverse.harvard.edu (Not authorized to access this object via this API endpoint.)",
    });
    const unauthorized = await fetchOne(TABLE, {
      onAccess: () => new Response(null, { status: 401 }),
    });
    expect(unauthorized.outcome).toMatchObject({ kind: "failed", reason: "warc_forbidden" });
    const bad = await fetchOne(TABLE, { onAccess: () => new Response("bad id", { status: 400 }) });
    expect(bad.outcome).toEqual({
      kind: "failed",
      reason: "warc_http_error",
      detail: "HTTP 400 for file 14104800 on dataverse.harvard.edu (bad id)",
    });
  });

  test("reports a refused presigned download as forbidden", async () => {
    const { outcome, run } = await fetchOne(TABLE, {
      onS3: () => new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 }),
    });
    expect(outcome).toMatchObject({ kind: "failed", reason: "warc_forbidden" });
    expect(run.fake.gets).toEqual([`access/${TABLE}`, `s3/${TABLE}`]);
  });

  test("reports a missing file as not found", async () => {
    const { outcome } = await fetchOne("14542260");
    expect(outcome).toMatchObject({ kind: "failed", reason: "warc_not_found" });
  });

  test("waits out Retry-After on a 429 and then stores the file", async () => {
    const { outcome, run } = await fetchOne(TABLE, {
      onAccess: (_id, at) =>
        at === 0
          ? new Response("slow down", { status: 429, headers: { "Retry-After": "30" } })
          : undefined,
    });
    expect(outcome.kind).toBe("docx");
    expect(run.fake.gets).toEqual([`access/${TABLE}`, `access/${TABLE}`, `s3/${TABLE}`]);
    expect(run.clock()).toBeGreaterThanOrEqual(30_000);
  });

  test("gives up as throttled when every attempt is refused", async () => {
    const { outcome } = await fetchOne(TABLE, {
      onAccess: () => new Response(null, { status: 429 }),
    });
    expect(outcome).toMatchObject({ kind: "failed", reason: "warc_throttled" });
  });

  test("fails with checksum_mismatch when the size or MD5 differs from the search hit", async () => {
    const md5 = await fetchOne(TABLE, {}, (c) => ({
      ...c,
      expected: { sizeBytes: 13273, checksum: { algorithm: "md5", hex: "0".repeat(32) } },
    }));
    expect(md5.outcome).toMatchObject({
      kind: "failed",
      reason: "checksum_mismatch",
      detail: "the md5 checksum does not match the published one",
    });
    const size = await fetchOne(TABLE, {}, (c) => ({ ...c, expected: { sizeBytes: 13272 } }));
    expect(size.outcome).toMatchObject({ kind: "failed", reason: "checksum_mismatch" });
  });

  test("skips a file listed over the 100 MiB cap without fetching it", async () => {
    const huge = 100 * MEBIBYTE + 1;
    const { outcome, run } = await fetchOne(TABLE, {}, (c) => ({
      ...c,
      expected: { ...c.expected, sizeBytes: huge },
    }));
    expect(outcome).toMatchObject({
      kind: "invalid",
      reason: "invalid_too_large",
      sizeBytes: huge,
    });
    expect(run.fake.gets).toEqual([]);
  });

  test("reports a file cut off by a stop as interrupted", async () => {
    const controller = new AbortController();
    const run = setup({
      onAccess: () => {
        controller.abort();
        throw new DOMException("aborted", "AbortError");
      },
    });
    const ctx = contextFor(run.adapter, {
      http: run.fake.http,
      env: {},
      storage: createMemoryStorage(),
      signal: controller.signal,
    });
    const outcome = await run.adapter.open(ctx).fetch(candidate(TABLE), controller.signal);
    expect(outcome).toMatchObject({ kind: "interrupted", reason: "source_unavailable" });
  });
});

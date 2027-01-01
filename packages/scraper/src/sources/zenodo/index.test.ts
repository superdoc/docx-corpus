import { createMemoryStorage } from "@docx-corpus/shared";
import { describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { docxBytes } from "../../test-zip";
import { memoryCaptureStore } from "../capture-store";
import { contextFor } from "../context";
import { describeSourceContract } from "../contract";
import { findSource } from "../registry";
import { runSource } from "../runner";
import { defineSource, type FetchOutcome } from "../types";
import {
  DELETIONS_URL,
  deletionsOf,
  deletionsUrl,
  DUMP_URL,
  DUMP_VERSION,
  dumpOf,
  type FakeZenodoOptions,
  fakeZenodo,
  type FileSpec,
  recordWith,
} from "./fake-zenodo";
import { HOST, LOW_REMAINING, mentionsDocx, type ZenodoOptions, zenodoAdapter } from "./index";
import { candidateFor, contentUrl, type ZenodoLocator } from "./records";
import { EXPORTER } from "./dump";
import {
  deletionsName,
  localIndex,
  formatCursor,
  INDEX_HELP,
  memoryIndex,
  parseCursor,
  parseManifest,
} from "./shards";

let files = 0;
const docx = (recid: number, key: string): FileSpec => ({
  key,
  id: `00000000-0000-4000-8000-${String(++files).padStart(12, "0")}`,
  bytes: docxBytes(`${recid} ${key}`),
});

const rightsOf =
  (...ids: (string | null)[]) =>
  (record: Record<string, unknown>) => {
    record["metadata"] = {
      rights: ids.map((id) =>
        id === null ? { title: { en: "All rights reserved, ask the author" } } : { id },
      ),
    };
  };

const OPEN = docx(2001, "paper.docx");
const TWO_A = docx(2003, "a.docx");
const TWO_B = docx(2003, "b.docx");
const NON_COMMERCIAL = docx(2005, "nc.docx");
const FREE_TEXT = docx(2011, "terms.docx");
const DELETED = docx(2013, "gone.docx");
const MISSING = docx(2015, "missing.docx");

const records = [
  await recordWith(2001, [OPEN, { key: "data.csv", id: "csv-1", bytes: new Uint8Array(4) }]),
  await recordWith(2003, [TWO_B, TWO_A], rightsOf("cc0-1.0")),
  await recordWith(2005, [NON_COMMERCIAL], rightsOf("cc-by-nc-4.0")),
  await recordWith(2007, [docx(2007, "locked.docx")], (r) => {
    r["access"] = { record: "public", files: "restricted", embargo: { active: false } };
  }),
  await recordWith(2009, [docx(2009, "old.docx")], (r) => {
    r["versions"] = { is_latest: false, index: 1 };
  }),
  await recordWith(2011, [FREE_TEXT], rightsOf(null)),
  await recordWith(2013, [DELETED]),
  await recordWith(2015, [MISSING]),
  await recordWith(2017, [{ key: "paper.pdf", id: "pdf-1", bytes: new Uint8Array(4) }]),
];
const dump = dumpOf(records);
const deletions = deletionsOf([
  "2013,10.5281/zenodo.2013,2012,10.5281/zenodo.2012,a note,spam,2026-03-04 05:06:07,a citation\n",
]);
const NEXT_DUMP = "0a0a0a0a-0000-4000-8000-000000000001";
const NEXT_DELETIONS = "0b0b0b0b-0000-4000-8000-000000000002";
const laterDeletions = deletionsOf([
  "2013,10.5281/zenodo.2013,2012,10.5281/zenodo.2012,a note,spam,2026-03-04 05:06:07,a citation\n",
  "2001,10.5281/zenodo.2001,2000,10.5281/zenodo.2000,a note,copyright,2026-12-01 05:06:07,a citation\n",
  "2011,10.5281/zenodo.2011,2010,10.5281/zenodo.2010,,,,a citation\n",
]);
const servedFiles: [number, FileSpec][] = [
  [2001, OPEN],
  [2003, TWO_A],
  [2003, TWO_B],
  [2005, NON_COMMERCIAL],
  [2011, FREE_TEXT],
];
const served = Object.fromEntries(
  servedFiles.map(([recid, file]) => [contentUrl(String(recid), file.key), file.bytes]),
);
const keyOf = (recid: number, file: FileSpec) => `${recid}:${file.id}`;
const ORDER = [
  keyOf(2001, OPEN),
  keyOf(2003, TWO_A),
  keyOf(2003, TWO_B),
  keyOf(2005, NON_COMMERCIAL),
  keyOf(2011, FREE_TEXT),
  keyOf(2015, MISSING),
];

function setup(
  server: Partial<FakeZenodoOptions> = {},
  options: ZenodoOptions = {},
  index = memoryIndex(),
) {
  const fake = fakeZenodo({ dump, deletions, files: served, ...server });
  let clock = 0;
  const adapter = zenodoAdapter({
    index: () => index,
    shardSize: 2,
    now: () => clock,
    stream: { sleep: async () => {} },
    fetch: { sleep: async () => {} },
    ...options,
  });
  const ctx = contextFor(adapter, {
    http: fake.http,
    env: {},
    storage: createMemoryStorage(),
    pacer: {
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    },
  });
  return { fake, index, adapter, ctx, clock: () => clock };
}

type Run = ReturnType<typeof setup>;

async function prepared(run: Run = setup()): Promise<Run> {
  expect(await run.adapter.prepare?.("records", run.ctx)).toEqual({ ready: true });
  return run;
}

async function enumerateAll({ adapter, ctx }: Run, cursor: string | null = null) {
  const pages: { keys: string[]; cursor: string | null }[] = [];
  for await (const page of adapter.enumerate("records", cursor, ctx)) {
    pages.push({ keys: page.candidates.map((c) => c.itemKey), cursor: page.cursor });
  }
  return pages;
}

async function candidateOf(run: Run, itemKey: string) {
  for await (const page of run.adapter.enumerate("records", null, run.ctx)) {
    const found = page.candidates.find((c) => c.itemKey === itemKey);
    if (found) return found;
  }
  throw new Error(`no candidate ${itemKey}`);
}

const contractRun = await prepared();

describe("the Zenodo source", () => {
  describeSourceContract(defineSource(contractRun.adapter), () => ({
    context: contractRun.ctx,
    maxPages: 4,
    fetchSample: 6,
  }));

  test("is registered as ready, with one request every 3 seconds to zenodo.org", () => {
    expect(findSource("zenodo")?.status).toBe("ready");
    expect(zenodoAdapter().pacing).toEqual({ [HOST]: { rps: 1 / 3 } });
    expect(zenodoAdapter().limits).toEqual({
      maxDownloadBytes: 100 * 1024 * 1024,
      maxInflatedBytes: 512 * 1024 * 1024,
    });
  });

  test("prepares a snapshot into candidate shards, a manifest and the deletions list", async () => {
    const run = await prepared();
    expect([...run.index.files.keys()].sort()).toEqual([
      `${DUMP_VERSION}/deletions.jsonl`,
      `${DUMP_VERSION}/manifest.json`,
      `${DUMP_VERSION}/shard-00000.jsonl`,
      `${DUMP_VERSION}/shard-00001.jsonl`,
      `${DUMP_VERSION}/shard-00002.jsonl`,
      "head.json",
    ]);
    expect(
      parseManifest(run.index.files.get(`${DUMP_VERSION}/manifest.json`) ?? null),
    ).toMatchObject({
      version_id: DUMP_VERSION,
      shards: 3,
      candidates: 6,
      records: 9,
      skipped: { restricted: 1, "old-version": 1, deleted: 1, "no-docx": 1 },
      deletions: { records: 1 },
    });
    expect(run.index.files.get(deletionsName(DUMP_VERSION))).toBe(
      `${JSON.stringify({ recid: "2013", parent_id: "2012", reason: "spam", date: "2026-03-04" })}\n`,
    );
    const listed = await run.adapter.deletions?.(run.ctx);
    expect(listed?.reasonFor("2013:some-file")).toBe("deleted from Zenodo (spam) on 2026-03-04");
    expect(listed?.reasonFor("2001:some-file")).toBeUndefined();
    expect(run.fake.requests.map((r) => r.url)).toEqual([EXPORTER, DELETIONS_URL, DUMP_URL]);
  });

  test("does not download a snapshot it has already prepared", async () => {
    const run = await prepared();
    await prepared(run);
    expect(run.fake.requests.map((r) => r.url)).toEqual([
      EXPORTER,
      DELETIONS_URL,
      DUMP_URL,
      EXPORTER,
    ]);
  });

  test("is not ready without a place for its shards, and writes to ZENODO_INDEX_DIR", async () => {
    const plain = zenodoAdapter();
    const ctx = contextFor(plain, {
      http: fakeZenodo({ dump, deletions }).http,
      env: {},
      storage: createMemoryStorage(),
      pacer: { now: () => 0, sleep: async () => {} },
    });
    expect(await plain.prepare?.("records", ctx)).toEqual({ ready: false, reason: INDEX_HELP });
    expect(await plain.prepare?.("other", ctx)).toEqual({
      ready: false,
      reason: "Zenodo has no collection other",
    });
    const dir = await mkdtemp(join(tmpdir(), "zenodo-index-"));
    try {
      const local = { ...ctx, env: { ZENODO_INDEX_DIR: dir } };
      const deletionsFile = join(dir, "zenodo-index/v1", DUMP_VERSION, "deletions.jsonl");
      await Bun.write(deletionsFile, "x".repeat(10_000));
      expect(await plain.prepare?.("records", local)).toEqual({ ready: true });
      expect(await Bun.file(deletionsFile).text()).toBe(
        `${JSON.stringify({ recid: "2013", parent_id: "2012", reason: "spam", date: "2026-03-04" })}\n`,
      );
      expect((await readdir(join(dir, "zenodo-index/v1", DUMP_VERSION))).sort()).toEqual([
        "deletions.jsonl",
        "manifest.json",
        "shard-00000.jsonl",
      ]);
      const keys: string[] = [];
      for await (const page of plain.enumerate("records", null, local)) {
        keys.push(...page.candidates.map((c) => c.itemKey));
      }
      expect(keys).toEqual(ORDER);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("is not ready, and publishes no manifest, when the dump's MD5 does not match", async () => {
    const run = setup({ dumpMd5: "0".repeat(32) });
    const prepared = await run.adapter.prepare?.("records", run.ctx);
    expect(prepared).toMatchObject({ ready: false });
    expect(prepared?.ready === false ? prepared.reason : "").toContain("has MD5");
    expect(run.index.files.has(`${DUMP_VERSION}/manifest.json`)).toBe(false);
    expect(run.index.files.has("head.json")).toBe(false);
    await expect(enumerateAll(run)).rejects.toThrow("no Zenodo snapshot is prepared yet");
  });

  test("is not ready when the export listing cannot be read", async () => {
    const run = setup({
      onRequest: (url) => (url === EXPORTER ? new Response("gone", { status: 404 }) : undefined),
    });
    expect(await run.adapter.prepare?.("records", run.ctx)).toMatchObject({ ready: false });
  });

  test("waits out Retry-After when the dump download is refused with a 429", async () => {
    let refused = 0;
    const run = setup({
      onRequest: (url) =>
        url === DUMP_URL && refused++ === 0
          ? new Response("slow down", { status: 429, headers: { "Retry-After": "120" } })
          : undefined,
    });
    const before = run.clock();
    await prepared(run);
    expect(run.fake.requests.filter((r) => r.url === DUMP_URL)).toHaveLength(2);
    expect(run.clock() - before).toBeGreaterThanOrEqual(120_000);
  });

  test("is not ready, rather than failing, when stopped during the dump download", async () => {
    const controller = new AbortController();
    const run = setup({
      onRequest: (url) => {
        if (url !== DUMP_URL) return undefined;
        controller.abort();
        throw new DOMException("aborted", "AbortError");
      },
    });
    const ctx = { ...run.ctx, signal: controller.signal };
    expect(await run.adapter.prepare?.("records", ctx)).toEqual({
      ready: false,
      reason: "stopped before the Zenodo snapshot was prepared",
    });
    expect(run.index.files.has("head.json")).toBe(false);
  });

  test("pages through one shard at a time and resumes from any cursor", async () => {
    const run = await prepared();
    const pages = await enumerateAll(run);
    expect(pages.flatMap((page) => page.keys)).toEqual(ORDER);
    expect(pages.map((page) => (page.cursor === null ? null : parseCursor(page.cursor)))).toEqual([
      { version: DUMP_VERSION, shard: 1 },
      { version: DUMP_VERSION, shard: 2 },
      null,
    ]);
    for (const [at, page] of pages.slice(0, -1).entries()) {
      const resumed = await enumerateAll(run, page.cursor);
      expect(resumed.flatMap((p) => p.keys)).toEqual(pages.slice(at + 1).flatMap((p) => p.keys));
    }
  });

  test("rejects a cursor it did not write or for a snapshot it has not prepared", async () => {
    const run = await prepared();
    for (const cursor of ["7", '{"version":"x y","shard":0}', '{"version":"abc","shard":-1}']) {
      await expect(enumerateAll(run, cursor)).rejects.toThrow("bad Zenodo cursor");
    }
    await expect(enumerateAll(run, formatCursor({ version: "abc", shard: 0 }))).rejects.toThrow(
      "Zenodo snapshot abc is not prepared",
    );
  });

  test("records stored files, their licenses and whether they may be published", async () => {
    const run = await prepared();
    const store = memoryCaptureStore();
    const [result] = await runSource(defineSource(run.adapter), { store, context: run.ctx });
    expect(result?.status).toBe("complete");
    const byKey = new Map([...store.captures.values()].map((c) => [c.itemKey, c]));
    expect(byKey.get(keyOf(2001, OPEN))).toMatchObject({
      outcome: "stored",
      publishable: true,
      license: { id: "CC-BY-4.0" },
      filename: "paper.docx",
      provenanceUrl: "https://zenodo.org/records/2001",
    });
    expect(byKey.get(keyOf(2003, TWO_A))).toMatchObject({
      outcome: "stored",
      publishable: true,
      license: { id: "CC0-1.0" },
    });
    expect(byKey.get(keyOf(2005, NON_COMMERCIAL))).toMatchObject({
      outcome: "stored",
      publishable: false,
      license: { id: null },
    });
    expect(byKey.get(keyOf(2011, FREE_TEXT))).toMatchObject({
      outcome: "stored",
      publishable: false,
      license: { id: null },
    });
    expect(byKey.get(keyOf(2015, MISSING))).toMatchObject({
      outcome: "failed",
      failureReason: "warc_not_found",
    });
    expect(store.captures.size).toBe(ORDER.length);
    const stored = store.documents.get(byKey.get(keyOf(2001, OPEN))?.sha256 ?? "");
    expect(stored?.md5).toBe(new Bun.CryptoHasher("md5").update(OPEN.bytes).digest("hex"));
  });

  test("resumes an older snapshot without the records deleted since, and lists the stored ones", async () => {
    const first = setup();
    const store = memoryCaptureStore();
    const controller = new AbortController();
    const [stopped] = await runSource(defineSource(first.adapter), {
      store,
      context: { ...first.ctx, signal: controller.signal },
      onProgress: () => controller.abort(),
    });
    expect(stopped?.status).toBe("stopped");
    expect(store.captures.size).toBe(2);

    const next = setup(
      {
        dump: dumpOf(records.filter((r) => r["id"] !== "2001" && r["id"] !== "2011")),
        dumpVersion: NEXT_DUMP,
        deletions: laterDeletions,
        deletionsVersion: NEXT_DELETIONS,
      },
      {},
      first.index,
    );
    const [resumed] = await runSource(defineSource(next.adapter), { store, context: next.ctx });
    expect(resumed).toMatchObject({ status: "complete", deletedUpstream: 1 });
    expect(next.fake.requests.some((r) => r.url.includes("/records/2011/"))).toBe(false);
    const byKey = new Map([...store.captures.values()].map((c) => [c.itemKey, c]));
    expect([...byKey.keys()].sort()).toEqual([...ORDER].sort());
    expect(byKey.get(keyOf(2011, FREE_TEXT))).toMatchObject({
      outcome: "skipped",
      detail: "deleted from Zenodo (no reason given)",
    });
    expect(Object.fromEntries(store.upstreamDeletions)).toEqual({
      [`zenodo:${keyOf(2001, OPEN)}`]: "deleted from Zenodo (copyright) on 2026-12-01",
    });
    const kept = byKey.get(keyOf(2001, OPEN));
    expect(kept?.outcome).toBe("stored");
    expect(store.visibility.get(kept?.documentId ?? "")).toBe("public");

    const restored = setup(
      {
        dumpVersion: "0a0a0a0a-0000-4000-8000-000000000003",
        deletionsVersion: "0b0b0b0b-0000-4000-8000-000000000004",
      },
      {},
      first.index,
    );
    await runSource(defineSource(restored.adapter), {
      store,
      context: restored.ctx,
      refresh: true,
    });
    const back = [...store.captures.values()].find((c) => c.itemKey === keyOf(2011, FREE_TEXT));
    expect(back?.outcome).toBe("stored");
    expect(store.upstreamDeletions.size).toBe(0);
  });

  test("keeps the last deletions list when a new records dump comes without one", async () => {
    const later = { deletions: laterDeletions, deletionsVersion: NEXT_DELETIONS };
    const run = await prepared(setup(later));
    const next = await prepared(
      setup({ dumpVersion: NEXT_DUMP, deletions: undefined }, {}, run.index),
    );
    expect((await next.adapter.deletions?.(next.ctx))?.reasonFor("2011:x")).toBeDefined();
    const listed = (await enumerateAll(next)).flatMap((page) => page.keys);
    expect(listed).toEqual(ORDER.filter((key) => !/^20(01|11):/.test(key)));

    const back = await prepared(setup({ ...later, dumpVersion: NEXT_DUMP }, {}, run.index));
    expect(back.fake.requests.map((r) => r.url)).toEqual([EXPORTER]);
  });

  test("keeps the last deletions file on disk when a newer one cannot be read", async () => {
    const dir = await mkdtemp(join(tmpdir(), "zenodo-index-"));
    try {
      const local = { index: () => localIndex(dir) };
      await prepared(setup({}, local));
      const cut = setup(
        {
          deletions: laterDeletions,
          deletionsVersion: NEXT_DELETIONS,
          onRequest: (url) =>
            url === deletionsUrl(NEXT_DELETIONS)
              ? new Response("gone", { status: 404 })
              : undefined,
        },
        local,
      );
      expect(await cut.adapter.prepare?.("records", cut.ctx)).toMatchObject({ ready: false });
      const after = await prepared(setup({ deletions: undefined }, local));
      expect((await after.adapter.deletions?.(after.ctx))?.reasonFor("2013:x")).toBeDefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("reads a newer deletions list without downloading the same records dump again", async () => {
    const run = await prepared();
    const server = { deletions: laterDeletions, deletionsVersion: NEXT_DELETIONS };
    const later = await prepared(setup(server, {}, run.index));
    expect(later.fake.requests.map((r) => r.url)).toEqual([EXPORTER, deletionsUrl(NEXT_DELETIONS)]);
    expect((await later.adapter.deletions?.(later.ctx))?.reasonFor("2001:x")).toBeDefined();
    const again = await prepared(setup(server, {}, run.index));
    expect(again.fake.requests.map((r) => r.url)).toEqual([EXPORTER]);

    const unlisted = await prepared(setup({ deletions: undefined }, {}, run.index));
    expect((await unlisted.adapter.deletions?.(unlisted.ctx))?.reasonFor("2001:x")).toBeDefined();
  });

  test("is not ready when a newer deletions list cannot be read, and reads it on the next run", async () => {
    const run = await prepared();
    const server = { deletions: laterDeletions, deletionsVersion: NEXT_DELETIONS };
    const cut = setup(
      {
        ...server,
        onRequest: (url) =>
          url === deletionsUrl(NEXT_DELETIONS) ? new Response("gone", { status: 404 }) : undefined,
      },
      {},
      run.index,
    );
    expect(await cut.adapter.prepare?.("records", cut.ctx)).toMatchObject({ ready: false });
    const later = await prepared(setup(server, {}, run.index));
    expect((await later.adapter.deletions?.(later.ctx))?.reasonFor("2001:x")).toBeDefined();
  });

  test("refuses a deletions list that is missing or short, and says when Zenodo published none", async () => {
    const run = await prepared();
    run.index.files.set(deletionsName(DUMP_VERSION), "");
    await expect(run.adapter.deletions?.(run.ctx)).rejects.toThrow(
      "lists 0, but its manifest counts 1 deleted records",
    );
    run.index.files.delete(deletionsName(DUMP_VERSION));
    await expect(run.adapter.deletions?.(run.ctx)).rejects.toThrow("is missing");

    const none = setup({ deletions: undefined });
    const [result] = await runSource(defineSource(none.adapter), {
      store: memoryCaptureStore(),
      context: none.ctx,
    });
    expect(result).toMatchObject({ status: "complete" });
    expect(result?.detail).toContain("stored files were not checked");
  });

  test("spaces every request to zenodo.org at least 3 seconds apart", async () => {
    const run = setup();
    const times: number[] = [];
    const context = {
      ...run.ctx,
      http: (url: string, init: RequestInit) => {
        times.push(run.clock());
        return run.ctx.http(url, init);
      },
    };
    await runSource(defineSource(run.adapter), { store: memoryCaptureStore(), context });
    expect(times.length).toBe(3 + ORDER.length);
    const gaps = times.slice(1).map((at, i) => at - (times[i] ?? 0));
    expect(Math.round(Math.min(...gaps))).toBeGreaterThanOrEqual(3000);
  });
});

describe("fetching a Zenodo file", () => {
  const fetchOne = async (
    itemKey: string,
    server: Partial<FakeZenodoOptions> = {},
    change: (locator: ZenodoLocator) => ZenodoLocator = (l) => l,
  ): Promise<{ outcome: FetchOutcome; run: Run }> => {
    const run = await prepared(setup(server, { fetch: { sleep: async () => {}, attempts: 3 } }));
    const found = await candidateOf(run, itemKey);
    const before = run.fake.requests.length;
    const outcome = await run.adapter
      .open(run.ctx)
      .fetch(candidateFor(change(found.locator)), new AbortController().signal);
    run.fake.requests.splice(0, before);
    return { outcome, run };
  };

  test("stores a file whose size and MD5 match the record", async () => {
    const { outcome, run } = await fetchOne(keyOf(2001, OPEN));
    expect(outcome).toMatchObject({
      kind: "docx",
      sizeBytes: OPEN.bytes.length,
      digests: { md5: new Bun.CryptoHasher("md5").update(OPEN.bytes).digest("hex") },
    });
    expect(run.fake.requests).toEqual([
      { url: "https://zenodo.org/api/records/2001/files/paper.docx/content", range: null },
    ]);
  });

  test("reports a missing file as not found", async () => {
    const { outcome } = await fetchOne(keyOf(2015, MISSING));
    expect(outcome).toMatchObject({ kind: "failed", reason: "warc_not_found" });
  });

  test("waits out Retry-After on a 429 and then stores the file", async () => {
    let refused = 0;
    const { outcome, run } = await fetchOne(keyOf(2001, OPEN), {
      onRequest: (url) =>
        url.includes("/files/") && refused++ === 0
          ? new Response("slow down", { status: 429, headers: { "Retry-After": "60" } })
          : undefined,
    });
    expect(outcome.kind).toBe("docx");
    expect(run.fake.requests).toHaveLength(2);
    expect(run.clock()).toBeGreaterThanOrEqual(60_000);
  });

  test("gives up as throttled when every attempt is refused", async () => {
    const { outcome } = await fetchOne(keyOf(2001, OPEN), {
      onRequest: (url) =>
        url.includes("/files/") ? new Response(null, { status: 429 }) : undefined,
    });
    expect(outcome).toMatchObject({ kind: "failed", reason: "warc_throttled" });
  });

  test("fails with checksum_mismatch when the size or MD5 differs from the record", async () => {
    const size = await fetchOne(keyOf(2001, OPEN), {}, (l) => ({ ...l, size: l.size - 1 }));
    expect(size.outcome).toMatchObject({ kind: "failed", reason: "checksum_mismatch" });
    const md5 = await fetchOne(keyOf(2001, OPEN), {}, (l) => ({ ...l, md5: "0".repeat(32) }));
    expect(md5.outcome).toMatchObject({ kind: "failed", reason: "checksum_mismatch" });
  });

  test("skips a file listed over the 100 MiB cap without fetching it", async () => {
    const huge = 100 * 1024 * 1024 + 1;
    const { outcome, run } = await fetchOne(keyOf(2001, OPEN), {}, (l) => ({ ...l, size: huge }));
    expect(outcome).toMatchObject({
      kind: "invalid",
      reason: "invalid_too_large",
      sizeBytes: huge,
    });
    expect(run.fake.requests).toEqual([]);
  });

  test("pauses until the reset when fewer than 10 requests are left in the window", async () => {
    let clockAt = () => 0;
    const run = await prepared(
      setup({
        headers: (url): Record<string, string> =>
          url.includes("/files/")
            ? {
                "X-RateLimit-Remaining": String(LOW_REMAINING - 1),
                "X-RateLimit-Reset": String((clockAt() + 45_000) / 1000),
              }
            : {},
      }),
    );
    clockAt = run.clock;
    const fetcher = run.adapter.open(run.ctx);
    const signal = new AbortController().signal;
    await fetcher.fetch(await candidateOf(run, keyOf(2001, OPEN)), signal);
    const after = run.clock();
    await fetcher.fetch(await candidateOf(run, keyOf(2003, TWO_A)), signal);
    expect(run.clock() - after).toBeGreaterThanOrEqual(45_000);
  });

  test("reports a file cut off by a stop as interrupted", async () => {
    const controller = new AbortController();
    const run = await prepared(
      setup({
        onRequest: (url) => {
          if (!url.includes("/files/")) return undefined;
          controller.abort();
          throw new DOMException("aborted", "AbortError");
        },
      }),
    );
    const ctx = { ...run.ctx, signal: controller.signal };
    const candidate = await candidateOf(run, keyOf(2001, OPEN));
    const outcome = await run.adapter.open(ctx).fetch(candidate, controller.signal);
    expect(outcome).toMatchObject({ kind: "interrupted", reason: "source_unavailable" });
  });
});

describe("the dump pre-filter", () => {
  test("parses only records that mention a .docx name in any letter case", () => {
    const bytes = (text: string) => new TextEncoder().encode(text);
    expect(mentionsDocx(bytes('{"key":"a.docx"}'))).toBe(true);
    expect(mentionsDocx(bytes('{"key":"A.DocX"}'))).toBe(true);
    expect(mentionsDocx(bytes('{"key":"a.doc","note":"docx"}'))).toBe(false);
    expect(mentionsDocx(bytes('{"key":"a.docs"}'))).toBe(false);
    expect(mentionsDocx(bytes("."))).toBe(false);
  });
});

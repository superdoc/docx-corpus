import { createMemoryStorage } from "@docx-corpus/shared";
import { describe, expect, spyOn, test } from "bun:test";
import { memoryCaptureStore } from "../capture-store";
import { contextFor } from "../context";
import { describeSourceContract } from "../contract";
import { findSource } from "../registry";
import { runSource } from "../runner";
import { defineSource, type FetchOutcome } from "../types";
import { candidateOf, EU_REUSE, parseCursor } from "./catalog";
import {
  type FakeCellarOptions,
  fakeCellar,
  fixtureBytes,
  fixtureRows,
  missingItemBody,
} from "./fake-cellar";
import { type CellarOptions, cellarAdapter, HOST, SPARQL_TIMEOUT_MS } from "./index";
import { recordingStorage } from "../../test-storage";

const NOW = new Date("2023-07-15T12:00:00Z");
const CES = "bb26d801-2972-4ae6-b504-159451553692.0012.07/DOC_1";
const FRA = "1069c7d7-ff8e-11ed-a05c-01aa75ed71a1.0004.01/DOC_1";
const ENG = "1069c7d7-ff8e-11ed-a05c-01aa75ed71a1.0006.01/DOC_1";
const NATIONAL = "0613afbc-13f6-11ee-806b-01aa75ed71a1.0001.01/DOC_1";

const rows = [
  ...(await fixtureRows("sparql-items.json")),
  ...(await fixtureRows("sparql-2023-05.json")),
];
const files = {
  [CES]: await fixtureBytes("ces.docx"),
  [FRA]: await fixtureBytes("fra.docx"),
  [ENG]: await fixtureBytes("eng.docx"),
};
const allKeys = rows
  .map((row) => row["item"]?.value.split("/cellar/")[1] ?? "")
  .sort((a, b) => (a < b ? -1 : 1));
const ordered = [CES, ...allKeys.filter((key) => key !== CES)];

function setup(server: Partial<FakeCellarOptions> = {}, options: CellarOptions = {}) {
  const fake = fakeCellar({ rows, files, ...server });
  const adapter = cellarAdapter({
    now: () => NOW,
    sparql: { sleep: async () => {} },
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
  for await (const page of adapter.enumerate("docx", cursor, ctx)) {
    pages.push({ keys: page.candidates.map((c) => c.itemKey), cursor: page.cursor });
  }
  return pages;
}

function candidate(key: string) {
  const row = rows.find((binding) => binding["item"]?.value.endsWith(key));
  const values = Object.fromEntries(Object.entries(row ?? {}).map(([k, v]) => [k, v.value]));
  const found = candidateOf(values);
  if (found === null) throw new Error(`no fixture row for ${key}`);
  return found;
}

describe("the Cellar source", () => {
  describeSourceContract(defineSource(setup({}, { pageSize: 2 }).adapter), () => ({
    context: setup().ctx,
    maxPages: 6,
    fetchSample: 4,
  }));

  test("is registered as ready, with one bucket of one request a second for its host", () => {
    expect(findSource("cellar")?.status).toBe("ready");
    expect(cellarAdapter().pacing).toEqual({ [HOST]: { rps: 1 } });
    expect(cellarAdapter().limits?.maxDownloadBytes).toBe(100 * 1024 * 1024);
  });

  test("gives a catalogue query the minutes the endpoint takes, and a stop ends the wait at once", async () => {
    expect(SPARQL_TIMEOUT_MS).toBeGreaterThanOrEqual(5 * 60_000);
    const timeouts = spyOn(AbortSignal, "timeout").mockImplementation(
      () => new AbortController().signal,
    );
    try {
      const controller = new AbortController();
      const { promise: asked, resolve } = Promise.withResolvers<AbortSignal | null | undefined>();
      const adapter = cellarAdapter({ now: () => NOW });
      const ctx = contextFor(adapter, {
        http: (_url, init) =>
          new Promise((_resolve, reject) => {
            init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
            resolve(init.signal);
          }),
        env: {},
        storage: { writeIfNotExists: async () => true },
        signal: controller.signal,
      });
      const listing = enumerateAll({ adapter, ctx });
      const request = await asked;
      expect(timeouts.mock.calls).toEqual([[SPARQL_TIMEOUT_MS]]);
      controller.abort();
      expect(request?.aborted).toBe(true);
      await expect(listing).rejects.toThrow("aborted");
    } finally {
      timeouts.mockRestore();
    }
  });

  test("pages through every partition in item order, with a cursor after each page", async () => {
    const run = setup({}, { pageSize: 2 });
    const pages = await enumerateAll(run);
    expect(pages.flatMap((page) => page.keys)).toEqual(ordered);
    expect(pages.map((page) => (page.cursor === null ? null : parseCursor(page.cursor)))).toEqual([
      { partition: "2015-01", after: "" },
      {
        partition: "2023-05",
        after: `http://publications.europa.eu/resource/cellar/${allKeys[1]}`,
      },
      {
        partition: "2023-05",
        after: `http://publications.europa.eu/resource/cellar/${allKeys[3]}`,
      },
      {
        partition: "2023-05",
        after: `http://publications.europa.eu/resource/cellar/${allKeys[5]}`,
      },
      { partition: "2023-06", after: `http://publications.europa.eu/resource/cellar/${ENG}` },
    ]);
    expect(run.fake.sparql.at(-1)).toEqual({
      from: "2023-07-01",
      to: null,
      after: "",
      limit: 2,
    });
    expect(run.fake.sparql[0]).toEqual({ from: null, to: "2015-01-01", after: "", limit: 2 });
  });

  test("resumes from a cursor inside a partition or at the start of the next one", async () => {
    const first = await enumerateAll(setup({}, { pageSize: 2 }));
    for (const [at, page] of first.slice(0, -1).entries()) {
      const resumed = await enumerateAll(setup({}, { pageSize: 2 }), page.cursor);
      expect(resumed.flatMap((p) => p.keys)).toEqual(first.slice(at + 1).flatMap((p) => p.keys));
    }
  });

  test("resumes after a page that ends on an item it does not turn into a candidate", async () => {
    const [may] = await fixtureRows("sparql-2023-05.json");
    const odd = {
      ...may,
      item: { value: "http://publications.europa.eu/resource/cellar/zz/DOC_1" },
    };
    const server = { rows: [...rows, odd] };
    const first = await enumerateAll(setup(server, { pageSize: 1 }));
    expect(first.some((page) => page.cursor?.includes("cellar/zz/DOC_1") === true)).toBe(true);
    for (const [at, page] of first.slice(0, -1).entries()) {
      const resumed = await enumerateAll(setup(server, { pageSize: 1 }), page.cursor);
      expect(resumed.flatMap((p) => p.keys)).toEqual(first.slice(at + 1).flatMap((p) => p.keys));
    }
    expect(first.flatMap((page) => page.keys)).toEqual(ordered);
  });

  test("rejects a cursor it did not write", async () => {
    for (const cursor of ["7", '{"partition":"1999-01","after":""}', '{"partition":"2023-05"}']) {
      await expect(enumerateAll(setup(), cursor)).rejects.toThrow("bad Cellar cursor");
    }
    await expect(enumerateAll(setup(), '{"partition":"2023-05","after":"x\\""}')).rejects.toThrow(
      "bad Cellar cursor",
    );
  });

  test("keeps the smaller page after a gateway timeout, and still lists everything", async () => {
    const run = setup({
      onSparql: (call) =>
        call.limit > 100 ? new Response("gateway timeout", { status: 504 }) : undefined,
    });
    const pages = await enumerateAll(run);
    expect(pages.flatMap((page) => page.keys)).toEqual(ordered);
    expect(run.fake.sparql.slice(0, 7).map((call) => call.limit)).toEqual([
      1000, 500, 250, 125, 62, 62, 62,
    ]);
  });

  test("asks again for a page in which a row has no item, and still lists everything", async () => {
    const [may] = await fixtureRows("sparql-2023-05.json");
    let malformed = 0;
    const run = setup(
      {
        onSparql: (call) =>
          call.from === "2023-05-01" && call.after === "" && malformed++ === 0
            ? Response.json({ results: { bindings: [may, {}] } })
            : undefined,
      },
      { pageSize: 2 },
    );
    const pages = await enumerateAll(run);
    expect(pages.flatMap((page) => page.keys)).toEqual(ordered);
    const mayStarts = run.fake.sparql.filter(
      (call) => call.from === "2023-05-01" && call.after === "",
    );
    expect(mayStarts).toEqual([
      { from: "2023-05-01", to: "2023-06-01", after: "", limit: 2 },
      { from: "2023-05-01", to: "2023-06-01", after: "", limit: 2 },
    ]);
  });

  test("spaces catalogue queries and file downloads a second apart, as one bucket", async () => {
    const run = setup({}, { pageSize: 3, concurrency: 1 });
    const requests: { url: string; at: number }[] = [];
    const context = {
      ...run.ctx,
      http: (url: string, init: RequestInit) => {
        requests.push({ url, at: run.clock() });
        return run.ctx.http(url, init);
      },
    };
    await runSource(defineSource(run.adapter), { store: memoryCaptureStore(), context });
    expect(requests.some(({ url }) => url.endsWith("/sparql"))).toBe(true);
    expect(requests.some(({ url }) => url.endsWith("/DOC_1"))).toBe(true);
    const gaps = requests.slice(1).map((request, at) => request.at - (requests[at]?.at ?? 0));
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(1000);
  });

  test("records a stored file, its license and whether it may be published", async () => {
    const run = setup({}, { pageSize: 3 });
    const store = memoryCaptureStore();
    const [result] = await runSource(defineSource(run.adapter), { store, context: run.ctx });
    expect(result?.status).toBe("complete");
    const captures = [...store.captures.values()];
    const byKey = new Map(captures.map((c) => [c.itemKey, c]));
    expect(byKey.get(CES)).toMatchObject({
      outcome: "stored",
      publishable: true,
      license: EU_REUSE,
    });
    expect(byKey.get(ENG)).toMatchObject({
      outcome: "stored",
      publishable: true,
      filename: "report_en.docx",
    });
    expect(byKey.get(FRA)?.outcome).toBe("stored");
    expect(byKey.get(NATIONAL)).toMatchObject({
      outcome: "failed",
      failureReason: "warc_not_found",
      publishable: false,
      license: { id: null },
    });
    expect(captures).toHaveLength(ordered.length);
    expect(run.written).toHaveLength(3);
    expect(store.documents.get(byKey.get(ENG)?.sha256 ?? "")?.sha1).toBe(
      "30ceed42512219be742b8b2234c05ea37bf670be",
    );
  });
});

describe("fetching a Cellar item", () => {
  const fetchOne = async (
    key: string,
    server: Partial<FakeCellarOptions> = {},
    change: (c: ReturnType<typeof candidate>) => ReturnType<typeof candidate> = (c) => c,
  ): Promise<{ outcome: FetchOutcome; run: ReturnType<typeof setup> }> => {
    const run = setup(server, { fetch: { sleep: async () => {}, attempts: 3 } });
    const outcome = await run.adapter
      .open(run.ctx)
      .fetch(change(candidate(key)), new AbortController().signal);
    return { outcome, run };
  };

  test("stores a file whose size and SHA-1 match the catalogue", async () => {
    const { outcome, run } = await fetchOne(ENG);
    expect(outcome).toMatchObject({
      kind: "docx",
      sizeBytes: 61931,
      digests: { sha1: "30ceed42512219be742b8b2234c05ea37bf670be" },
    });
    expect(run.fake.gets).toEqual([ENG]);
  });

  test("fetches a file the catalogue gives no size or checksum for", async () => {
    expect((await fetchOne(FRA)).outcome).toMatchObject({ kind: "docx", sizeBytes: 62355 });
  });

  test("reports a missing item as not found", async () => {
    const { outcome } = await fetchOne(NATIONAL, { missing: await missingItemBody() });
    expect(outcome).toMatchObject({ kind: "failed", reason: "warc_not_found" });
  });

  test("waits out Retry-After on a 429 and then stores the file", async () => {
    const { outcome, run } = await fetchOne(ENG, {
      onGet: (_key, at) =>
        at === 0
          ? new Response("slow down", { status: 429, headers: { "Retry-After": "30" } })
          : undefined,
    });
    expect(outcome.kind).toBe("docx");
    expect(run.fake.gets).toEqual([ENG, ENG]);
    expect(run.clock()).toBeGreaterThanOrEqual(30_000);
  });

  test("gives up as throttled when every attempt is refused", async () => {
    const { outcome } = await fetchOne(ENG, {
      onGet: () => new Response(null, { status: 429 }),
    });
    expect(outcome).toMatchObject({ kind: "failed", reason: "warc_throttled" });
  });

  test("skips an item the catalogue lists over the 100 MiB cap without fetching it", async () => {
    const huge = 179_824_294;
    const { outcome, run } = await fetchOne(ENG, {}, (c) => ({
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

  test("fails with checksum_mismatch when the size or SHA-1 differs from the catalogue", async () => {
    const size = await fetchOne(ENG, {}, (c) => ({ ...c, expected: { sizeBytes: 61930 } }));
    expect(size.outcome).toMatchObject({ kind: "failed", reason: "checksum_mismatch" });
    const sha1 = await fetchOne(ENG, {}, (c) => ({
      ...c,
      expected: { checksum: { algorithm: "sha1", hex: "0".repeat(40) } },
    }));
    expect(sha1.outcome).toMatchObject({ kind: "failed", reason: "checksum_mismatch" });
  });

  test("reports an item cut off by a stop as interrupted", async () => {
    const controller = new AbortController();
    const run = setup({
      onGet: () => {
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
    const outcome = await run.adapter.open(ctx).fetch(candidate(ENG), controller.signal);
    expect(outcome).toMatchObject({ kind: "interrupted", reason: "source_unavailable" });
  });
});

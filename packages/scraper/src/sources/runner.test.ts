import { createMemoryStorage, isTransientDbError } from "@docx-corpus/shared";
import { documentKeys, keptExtractionKeys } from "@docx-corpus/shared/storage/keys";
import { describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { createDbGuard } from "../db-retry";
import { createStoreGuard, isTransientStoreError } from "../store-retry";
import { docxBytes } from "../test-zip";
import { computeHash } from "../validation";
import { type CaptureStore, type DocumentPromotions, memoryCaptureStore } from "./capture-store";
import { createSourceContext } from "./context";
import { type FakeItem, fakeSource } from "./fake-source";
import { PublicationFailed, PublicationUnconfirmed, runSource } from "./runner";
import { defineSource, SourceHalt, type UrlSkip } from "./types";

const r2Internal = () =>
  Object.assign(new Error("We encountered an internal error. Please try again."), {
    name: "InternalError",
    $metadata: { httpStatusCode: 500 },
  });

function setup(
  collections: Record<string, FakeItem[]>,
  {
    urlSkip = "collection",
    failStores = 0,
    concurrency = 2,
  }: { urlSkip?: UrlSkip; failStores?: number; concurrency?: number } = {},
) {
  const written: string[] = [];
  let failures = failStores;
  const files = createMemoryStorage();
  const storage = {
    ...files,
    writeIfNotExists: async (key: string, content: Uint8Array) => {
      if (failures-- > 0) throw r2Internal();
      written.push(key);
      return files.writeIfNotExists(key, content);
    },
  };
  const store = memoryCaptureStore();
  const fake = fakeSource({ collections, urlSkip, concurrency });
  const controller = new AbortController();
  const context = createSourceContext({ storage, env: {}, signal: controller.signal });
  const storeGuard = createStoreGuard({ sleep: async () => {}, attempts: 2 });
  const run = (options: { retryFailed?: boolean; collections?: string[] } = {}) =>
    runSource(fake.entry, { store, context, storeGuard, ...options });
  return { store, fake, run, written, controller, context, files };
}

const outcomes = (store: ReturnType<typeof memoryCaptureStore>) =>
  Object.fromEntries(
    [...store.captures.values()].map((c) => [
      `${c.collection}/${c.itemKey}`,
      c.failureReason ? `${c.outcome} ${c.failureReason}` : c.outcome,
    ]),
  );

describe("running a source", () => {
  test("reports committed batches before advancing the page, including the short final batch", async () => {
    const store = memoryCaptureStore();
    const context = createSourceContext({ env: {}, storage: createMemoryStorage() });
    const items = Array.from({ length: 237 }, (_, i) => ({
      itemKey: String(i),
      fails: "warc_not_found" as const,
    }));
    const fake = fakeSource({ collections: { c1: items }, pageSize: 1000 });
    const snapshots: number[][] = [];
    await runSource(fake.entry, {
      store,
      context,
      onProgress: ({ reviewed, pages, tally }) => {
        snapshots.push([reviewed, pages, tally.failed, store.captures.size]);
      },
    });
    expect(snapshots).toEqual([
      [100, 0, 100, 100],
      [200, 0, 200, 200],
      [237, 1, 237, 237],
    ]);
  });

  test("records each candidate's outcome, stores new documents once, and completes", async () => {
    const same = docxBytes("same");
    const { store, run, written } = setup(
      {
        c1: [
          {
            itemKey: "a",
            bytes: same,
            url: "https://x.example/files/a.docx",
            license: "CC-BY-4.0",
          },
          { itemKey: "b", bytes: same },
          { itemKey: "c", bytes: new Uint8Array(300) },
          { itemKey: "d", fails: "warc_not_found" },
        ],
      },
      { concurrency: 1 },
    );
    const [result] = await run();
    expect(result).toMatchObject({
      status: "complete",
      tally: { stored: 1, duplicate: 1, failed: 2, interrupted: 0 },
    });
    expect(outcomes(store)).toEqual({
      "c1/a": "stored",
      "c1/b": "duplicate",
      "c1/c": "failed invalid_not_zip",
      "c1/d": "failed warc_not_found",
    });
    expect(written).toHaveLength(1);
    const [document] = store.documents.values();
    expect(document).toMatchObject({
      sourceUrl: "https://x.example/files/a.docx",
      filename: "a.docx",
    });
    expect(store.captures.get(JSON.stringify(["pmc", "c1", "a"]))).toMatchObject({
      publishable: true,
      license: { id: "CC-BY-4.0" },
      sourceUrl: "https://x.example/files/a.docx",
    });
    expect(store.captures.get(JSON.stringify(["pmc", "c1", "b"]))?.publishable).toBe(false);
    expect((await run())[0]?.status).toBe("done-before");
  });

  test("stores a file sent with bytes after it as the trimmed file, which a clean copy duplicates", async () => {
    const clean = docxBytes("same");
    const served = new Uint8Array([...clean, ...new TextEncoder().encode("\r\n<footer/>")]);
    const { store, run, files } = setup(
      {
        c1: [
          { itemKey: "a", bytes: served },
          { itemKey: "b", bytes: clean },
        ],
      },
      { concurrency: 1 },
    );
    await run();
    const sha256 = await computeHash(clean);
    const capture = (itemKey: string) => store.captures.get(JSON.stringify(["pmc", "c1", itemKey]));
    expect(capture("a")).toMatchObject({
      outcome: "stored",
      documentId: sha256,
      sha256,
      sizeBytes: clean.length,
      repair: {
        kind: "trimmed_appended_bytes",
        bytes: served.length - clean.length,
        fetchedSha256: await computeHash(served),
      },
    });
    expect(capture("b")).toMatchObject({ outcome: "duplicate", documentId: sha256 });
    expect(capture("b")?.repair).toBeUndefined();
    expect(await files.read(documentKeys(sha256, "private").document)).toEqual(clean);
  });

  test("leaves a collection incomplete while an item is interrupted, and refetches failures only when asked", async () => {
    const items: FakeItem[] = [
      { itemKey: "a", bytes: docxBytes("a") },
      { itemKey: "b", fails: "warc_throttled" },
      { itemKey: "c", fails: "source_unavailable", interrupted: true },
      { itemKey: "d", bytes: new Uint8Array(300) },
    ];
    const { store, run, fake } = setup({ c1: items });
    expect((await run())[0]).toMatchObject({
      status: "incomplete",
      tally: { stored: 1, failed: 2, interrupted: 1 },
    });
    expect(await store.collectionState("pmc", "c1")).toMatchObject({
      cursor: null,
      completedAt: null,
    });
    items[1] = { itemKey: "b", bytes: docxBytes("b") };
    items[2] = { itemKey: "c", bytes: docxBytes("c") };
    fake.fetched.length = 0;
    expect((await run())[0]?.status).toBe("complete");
    expect(fake.fetched).toEqual(["c1/c"]);
    fake.fetched.length = 0;
    await run({ retryFailed: true });
    expect(fake.fetched).toEqual(["c1/b"]);
    expect(outcomes(store)).toMatchObject({ "c1/b": "stored", "c1/d": "failed invalid_not_zip" });
  });

  test("completes once an interrupted item's retry fails for good, and does not fetch it again", async () => {
    const items: FakeItem[] = [{ itemKey: "a", fails: "source_unavailable", interrupted: true }];
    const { store, run, fake } = setup({ c1: items });
    expect((await run())[0]?.status).toBe("incomplete");
    items[0] = { itemKey: "a", bytes: new Uint8Array(300) };
    expect((await run())[0]).toMatchObject({ status: "complete", tally: { failed: 1 } });
    expect(outcomes(store)).toEqual({ "c1/a": "failed invalid_not_zip" });
    fake.fetched.length = 0;
    expect((await run())[0]?.status).toBe("done-before");
    expect(fake.fetched).toEqual([]);
  });

  test("reopens a completed collection while a retry pass leaves an item interrupted", async () => {
    const items: FakeItem[] = [{ itemKey: "a", fails: "warc_throttled" }];
    const { store, run, fake } = setup({ c1: items });
    expect((await run())[0]?.status).toBe("complete");
    items[0] = { itemKey: "a", fails: "source_unavailable", interrupted: true };
    expect((await run({ retryFailed: true }))[0]?.status).toBe("incomplete");
    expect((await store.collectionState("pmc", "c1"))?.completedAt).toBeNull();
    items[0] = { itemKey: "a", bytes: docxBytes("a") };
    fake.fetched.length = 0;
    expect((await run())[0]?.status).toBe("complete");
    expect(fake.fetched).toEqual(["c1/a"]);
  });

  test("reopens a completed collection when a retry pass stops mid-page", async () => {
    const items: FakeItem[] = [{ itemKey: "a", fails: "warc_throttled" }];
    const { store, fake, controller, context, run } = setup({ c1: items });
    expect((await run())[0]?.status).toBe("complete");
    items[0] = { itemKey: "a", fails: "source_unavailable", interrupted: true };
    const stopping = defineSource({
      ...fake.adapter,
      open: (ctx) => {
        const fetcher = fake.adapter.open(ctx);
        return {
          concurrency: 1,
          fetch: async (candidate, signal) => {
            controller.abort();
            return fetcher.fetch(candidate, signal);
          },
        };
      },
    });
    expect((await runSource(stopping, { store, context, retryFailed: true }))[0]?.status).toBe(
      "stopped",
    );
    items[0] = { itemKey: "a", bytes: docxBytes("a") };
    fake.fetched.length = 0;
    const fresh = createSourceContext({ storage: context.storage, env: {} });
    expect((await runSource(fake.entry, { store, context: fresh }))[0]?.status).toBe("complete");
    expect(fake.fetched).toEqual(["c1/a"]);
  });

  test("retries a transient store failure, then leaves the item interrupted and keeps going", async () => {
    const once = setup({ c1: [{ itemKey: "a", bytes: docxBytes("a") }] }, { failStores: 1 });
    expect((await once.run())[0]?.status).toBe("complete");
    expect(outcomes(once.store)).toEqual({ "c1/a": "stored" });

    const twice = setup(
      {
        c1: [
          { itemKey: "a", bytes: docxBytes("a") },
          { itemKey: "b", bytes: docxBytes("b") },
        ],
      },
      { failStores: 2 },
    );
    const [result] = await twice.run();
    expect(result).toMatchObject({ status: "incomplete", tally: { stored: 1, interrupted: 1 } });
    expect(Object.values(outcomes(twice.store)).sort()).toEqual([
      "interrupted store_failed",
      "stored",
    ]);
    expect(twice.store.documents.size).toBe(1);
    expect((await twice.run())[0]?.status).toBe("complete");
    expect(twice.store.documents.size).toBe(2);
  });

  test("halts on a store error that is not transient", async () => {
    const { entry } = fakeSource({
      collections: { c1: [{ itemKey: "a", bytes: docxBytes("a") }] },
    });
    const store = memoryCaptureStore();
    const denied = Object.assign(new Error("Access Denied"), {
      name: "AccessDenied",
      $metadata: { httpStatusCode: 403 },
    });
    const context = createSourceContext({
      env: {},
      storage: {
        ...createMemoryStorage(),
        writeIfNotExists: async () => {
          throw denied;
        },
      },
    });
    const storeGuard = createStoreGuard({ sleep: async () => {} });
    await expect(runSource(entry, { store, context, storeGuard })).rejects.toBe(denied);
    expect(store.captures.size).toBe(0);
  });

  describe("with a database call that fails", () => {
    const closed = () =>
      new SQL.PostgresError("Connection closed", { code: "ERR_POSTGRES_CONNECTION_CLOSED" });
    const items = { c1: [{ itemKey: "a", bytes: docxBytes("a") }] };

    function flaky(failures: Partial<Record<"insertDocument" | "recordCaptures", () => unknown>>) {
      const memory = memoryCaptureStore();
      const { entry } = fakeSource({ collections: items });
      const context = createSourceContext({
        env: {},
        storage: createMemoryStorage(),
      });
      const store: CaptureStore & DocumentPromotions = {
        ...memory,
        insertDocument: async (document) => {
          failures.insertDocument?.();
          return memory.insertDocument(document);
        },
        recordCaptures: async (writes) => {
          failures.recordCaptures?.();
          await memory.recordCaptures(writes);
        },
      };
      const slept: number[] = [];
      const dbGuard = createDbGuard({ sleep: async (ms) => void slept.push(ms) });
      const run = () => runSource(entry, { store, context, dbGuard });
      return { memory, run, slept };
    }

    test("that drops once is retried, and the collection completes", async () => {
      let drops = 1;
      const { memory, run, slept } = flaky({
        recordCaptures: () => {
          if (drops-- > 0) throw closed();
        },
      });
      expect((await run())[0]?.status).toBe("complete");
      expect(outcomes(memory)).toEqual({ "c1/a": "stored" });
      expect(slept).toHaveLength(1);
    });

    test("that keeps dropping leaves a stored item interrupted as record_failed for the rerun", async () => {
      let down = true;
      const { memory, run } = flaky({
        insertDocument: () => {
          if (down) throw closed();
        },
      });
      expect((await run())[0]).toMatchObject({ status: "incomplete", tally: { interrupted: 1 } });
      expect(outcomes(memory)).toEqual({ "c1/a": "interrupted record_failed" });
      down = false;
      expect((await run())[0]?.status).toBe("complete");
      expect(outcomes(memory)).toEqual({ "c1/a": "stored" });
    });

    test("halts on an error that is not transient", async () => {
      const missing = new SQL.PostgresError('relation "captures" does not exist', {
        code: "ERR_POSTGRES_SERVER_ERROR",
        errno: "42P01",
      });
      const { run, slept } = flaky({
        insertDocument: () => {
          throw missing;
        },
      });
      await expect(run()).rejects.toBe(missing);
      expect(slept).toEqual([]);
    });
  });

  test("skips removed items and content, and items another collection settled when the source says so", async () => {
    const shared = docxBytes("shared");
    const { store, run, fake } = setup(
      {
        c1: [{ itemKey: "a", bytes: shared }],
        c2: [
          { itemKey: "a", bytes: shared },
          { itemKey: "gone", bytes: docxBytes("gone") },
          { itemKey: "byurl", bytes: docxBytes("u"), url: "https://x.example/u.docx" },
          { itemKey: "content", bytes: docxBytes("content") },
        ],
      },
      { urlSkip: "source" },
    );
    store.removeItem("pmc", "gone", "Owner request");
    store.remove({ kind: "url", value: "https://x.example/u.docx", reason: "Author request" });
    const contentSha = new Bun.CryptoHasher("sha256").update(docxBytes("content")).digest("hex");
    store.remove({ kind: "content", value: contentSha, reason: "Owner request" });
    await run();
    expect(outcomes(store)).toEqual({
      "c1/a": "stored",
      "c2/a": "skipped",
      "c2/gone": "removed",
      "c2/byurl": "removed",
      "c2/content": "removed",
    });
    expect(fake.fetched).toEqual(["c1/a", "c2/content"]);
    expect(store.documents.size).toBe(1);
  });

  test("stops after the page in flight and resumes from its cursor, and propagates a halt", async () => {
    const items: FakeItem[] = Array.from({ length: 6 }, (_, i) => ({
      itemKey: `k${i}`,
      bytes: docxBytes(`k${i}`),
    }));
    const { store, fake, controller, context } = setup({ c1: items });
    const stopping = defineSource({
      ...fake.adapter,
      open: (ctx) => {
        const fetcher = fake.adapter.open(ctx);
        return {
          concurrency: 1,
          fetch: async (candidate, signal) => {
            if (candidate.itemKey === "k1") controller.abort();
            return fetcher.fetch(candidate, signal);
          },
        };
      },
    });
    expect((await runSource(stopping, { store, context }))[0]?.status).toBe("stopped");
    expect(await store.collectionState("pmc", "c1")).toMatchObject({ cursor: "2" });
    const resumed = setup({ c1: items });
    await resumed.store.saveCursor("pmc", "c1", 1, "2");
    await resumed.run();
    expect(resumed.fake.fetched).toEqual(["c1/k2", "c1/k3", "c1/k4", "c1/k5"]);

    const halting = setup({ c1: [{ itemKey: "a", halts: "the archive is down" }] });
    await expect(halting.run()).rejects.toBeInstanceOf(SourceHalt);
  });

  test("records what a page finished before a halt, and starts nothing after it", async () => {
    const page: FakeItem[] = [
      { itemKey: "halt", halts: "the archive is down" },
      { itemKey: "b", bytes: docxBytes("b") },
    ];
    const alone = setup({ c1: page }, { concurrency: 1 });
    await expect(alone.run()).rejects.toBeInstanceOf(SourceHalt);
    expect(alone.fake.fetched).toEqual(["c1/halt"]);
    expect(alone.store.captures.size).toBe(0);

    const together = setup({ c1: page }, { concurrency: 2 });
    await expect(together.run()).rejects.toBeInstanceOf(SourceHalt);
    expect(outcomes(together.store)).toEqual({ "c1/b": "stored" });
    expect(await together.store.collectionState("pmc", "c1")).toBeNull();
  });

  test("starts nothing once stopped, and resumes the page it stopped in", async () => {
    const items: FakeItem[] = Array.from({ length: 6 }, (_, i) => ({
      itemKey: `k${i}`,
      bytes: docxBytes(`k${i}`),
    }));
    const { store, fake, controller, context } = setup({ c1: items });
    const stopping = defineSource({
      ...fake.adapter,
      open: (ctx) => {
        const fetcher = fake.adapter.open(ctx);
        return {
          concurrency: 1,
          fetch: async (candidate, signal) => {
            if (candidate.itemKey === "k0") controller.abort();
            return fetcher.fetch(candidate, signal);
          },
        };
      },
    });
    expect((await runSource(stopping, { store, context }))[0]?.status).toBe("stopped");
    expect(fake.fetched).toEqual(["c1/k0"]);
    expect(await store.collectionState("pmc", "c1")).toBeNull();
    fake.fetched.length = 0;
    const fresh = createSourceContext({ storage: context.storage, env: {} });
    expect((await runSource(fake.entry, { store, context: fresh }))[0]?.status).toBe("complete");
    expect(fake.fetched).toEqual(["c1/k1", "c1/k2", "c1/k3", "c1/k4", "c1/k5"]);
  });

  test("stops when the listing fails because the run was stopped, keeping the cursor of the last page finished", async () => {
    const items: FakeItem[] = Array.from({ length: 4 }, (_, i) => ({
      itemKey: `k${i}`,
      bytes: docxBytes(`k${i}`),
    }));
    const { store, fake, controller, context } = setup({ c1: items });
    const stopping = defineSource({
      ...fake.adapter,
      async *enumerate(collection, cursor, ctx) {
        for await (const page of fake.adapter.enumerate(collection, cursor, ctx)) {
          yield page;
          controller.abort();
          ctx.signal.throwIfAborted();
        }
      },
    });
    expect((await runSource(stopping, { store, context }))[0]).toMatchObject({
      status: "stopped",
      tally: { stored: 2 },
    });
    expect(await store.collectionState("pmc", "c1")).toMatchObject({ cursor: "2" });
  });

  test("fails the run when the listing fails for a reason other than a stop, even once stopped", async () => {
    const items: FakeItem[] = Array.from({ length: 4 }, (_, i) => ({
      itemKey: `k${i}`,
      bytes: docxBytes(`k${i}`),
    }));
    const failing = (fail: (controller: AbortController) => void) => {
      const { store, fake, controller, context } = setup({ c1: items });
      const source = defineSource({
        ...fake.adapter,
        async *enumerate(collection, cursor, ctx) {
          for await (const page of fake.adapter.enumerate(collection, cursor, ctx)) {
            yield page;
            fail(controller);
          }
        },
      });
      return runSource(source, { store, context });
    };
    await expect(
      failing(() => {
        throw new Error("archive.org answered HTTP 404");
      }),
    ).rejects.toThrow("archive.org answered HTTP 404");
    await expect(
      failing((controller) => {
        controller.abort();
        throw new Error("pmc/inventory/shard-00003 is missing");
      }),
    ).rejects.toThrow("pmc/inventory/shard-00003 is missing");
    await expect(
      failing((controller) => {
        controller.abort();
        throw new SourceHalt("the archive is down");
      }),
    ).rejects.toBeInstanceOf(SourceHalt);
  });

  test("closes the listing when the run stops or fails partway through it", async () => {
    const items: FakeItem[] = Array.from({ length: 4 }, (_, i) => ({
      itemKey: `k${i}`,
      bytes: docxBytes(`k${i}`),
    }));
    const tracked = (collection: FakeItem[], stopAt?: string) => {
      const { store, fake, controller, context } = setup({ c1: collection });
      let closed = false;
      const source = defineSource({
        ...fake.adapter,
        async *enumerate(name, cursor, ctx) {
          try {
            yield* fake.adapter.enumerate(name, cursor, ctx);
          } finally {
            closed = true;
          }
        },
        open: (ctx) => {
          const fetcher = fake.adapter.open(ctx);
          return {
            concurrency: 1,
            fetch: async (candidate, signal) => {
              if (candidate.itemKey === stopAt) controller.abort();
              return fetcher.fetch(candidate, signal);
            },
          };
        },
      });
      return { run: () => runSource(source, { store, context }), closed: () => closed };
    };
    const stopping = tracked(items, "k0");
    expect((await stopping.run())[0]?.status).toBe("stopped");
    expect(stopping.closed()).toBe(true);

    const halting = tracked([{ itemKey: "halt", halts: "the archive is down" }, ...items]);
    await expect(halting.run()).rejects.toBeInstanceOf(SourceHalt);
    expect(halting.closed()).toBe(true);
  });

  test("completes a collection stopped after its last page finished", async () => {
    const { store, fake, controller, context } = setup({
      c1: [
        { itemKey: "a", bytes: docxBytes("a") },
        { itemKey: "b", bytes: docxBytes("b") },
      ],
    });
    const stopping = defineSource({
      ...fake.adapter,
      open: (ctx) => {
        const fetcher = fake.adapter.open(ctx);
        return {
          concurrency: 1,
          fetch: async (candidate, signal) => {
            if (candidate.itemKey === "b") controller.abort();
            return fetcher.fetch(candidate, signal);
          },
        };
      },
    });
    expect((await runSource(stopping, { store, context }))[0]?.status).toBe("complete");
    expect((await store.collectionState("pmc", "c1"))?.completedAt).not.toBeNull();
  });

  test("refetches an interrupted item another collection settled since, so the collection can complete", async () => {
    const shared = docxBytes("shared");
    const { store, run } = setup(
      { c1: [{ itemKey: "a", bytes: shared }], c2: [{ itemKey: "a", bytes: shared }] },
      { urlSkip: "source", failStores: 2 },
    );
    expect((await run({ collections: ["c2"] }))[0]?.status).toBe("incomplete");
    expect((await run({ collections: ["c1"] }))[0]?.status).toBe("complete");
    expect((await run({ collections: ["c2"] }))[0]?.status).toBe("complete");
    expect(outcomes(store)).toEqual({ "c1/a": "stored", "c2/a": "duplicate" });
  });

  test("stops the fetcher when its preflight fails", async () => {
    const { store, fake, context } = setup({ c1: [{ itemKey: "a", bytes: docxBytes("a") }] });
    let stopped = false;
    const refused = defineSource({
      ...fake.adapter,
      open: (ctx) => ({
        ...fake.adapter.open(ctx),
        preflight: async () => {
          throw new Error("credentials refused");
        },
        stop: () => {
          stopped = true;
        },
      }),
    });
    await expect(runSource(refused, { store, context })).rejects.toThrow("credentials refused");
    expect(stopped).toBe(true);
    expect(fake.fetched).toEqual([]);
  });

  test("names a document by the source's filename, and leaves it unnamed with no URL to name it by", async () => {
    const { store, fake, context } = setup({
      c1: [
        { itemKey: "named", bytes: docxBytes("named") },
        { itemKey: "bare", bytes: docxBytes("bare") },
      ],
    });
    const urlless = defineSource({
      ...fake.adapter,
      async *enumerate(collection, cursor, ctx) {
        for await (const page of fake.adapter.enumerate(collection, cursor, ctx)) {
          yield {
            ...page,
            candidates: page.candidates.map((candidate) =>
              candidate.itemKey === "named"
                ? { ...candidate, filename: "Report.docx" }
                : { ...candidate, sourceUrl: undefined },
            ),
          };
        }
      },
    });
    await runSource(urlless, { store, context });
    const named = new Bun.CryptoHasher("sha256").update(docxBytes("named")).digest("hex");
    const bare = new Bun.CryptoHasher("sha256").update(docxBytes("bare")).digest("hex");
    expect(store.documents.get(named)?.filename).toBe("Report.docx");
    const document = store.documents.get(bare);
    expect(document?.id).toBe(bare);
    expect(document?.filename).toBeUndefined();
    expect(document?.sourceUrl).toBeUndefined();
  });

  test("records the second of two identical files fetched at once as a duplicate", async () => {
    const same = docxBytes("same");
    const { store, run } = setup({
      c1: [
        { itemKey: "a", bytes: same },
        { itemKey: "b", bytes: same },
      ],
    });
    await run();
    expect(Object.values(outcomes(store)).sort()).toEqual(["duplicate", "stored"]);
    expect(store.documents.size).toBe(1);
  });

  test("publishes a file stored privately while a copy that may be published is fetched", async () => {
    const same = docxBytes("same");
    const id = new Bun.CryptoHasher("sha256").update(same).digest("hex");
    const memory = memoryCaptureStore();
    const files = createMemoryStorage();
    const { entry } = fakeSource({
      collections: {
        c1: [
          { itemKey: "a", bytes: same },
          { itemKey: "b", bytes: same, license: "CC0-1.0" },
        ],
      },
      concurrency: 1,
    });
    await runSource(entry, {
      store: { ...memory, findDocument: async () => null },
      context: createSourceContext({ env: {}, storage: files }),
    });
    expect(outcomes(memory)).toEqual({ "c1/a": "stored", "c1/b": "duplicate" });
    expect([...files.objects.keys()].sort()).toEqual([
      `documents/${id}.docx`,
      `private/documents/${id}.docx`,
    ]);
    expect(memory.visibility.get(id)).toBe("public");
  });
});

describe("publishing a file kept privately", () => {
  const kept = docxBytes("kept");
  const id = new Bun.CryptoHasher("sha256").update(kept).digest("hex");
  const items = {
    c1: [{ itemKey: "kept", bytes: kept }],
    c2: [{ itemKey: "licensed", bytes: kept, license: "CC0-1.0" }],
  };

  const recorded = { text: "1".repeat(64), json: "2".repeat(64) };
  const recordedKeys = keptExtractionKeys(id, recorded);

  function harness({
    failCopies = 0,
    promoteDocument,
    extracted = false,
  }: {
    failCopies?: number;
    promoteDocument?: DocumentPromotions["promoteDocument"];
    extracted?: boolean;
  } = {}) {
    const files = createMemoryStorage();
    const memory = memoryCaptureStore();
    const store = {
      ...memory,
      ...(promoteDocument ? { promoteDocument } : {}),
      ...(extracted ? { committedExtraction: async () => recorded } : {}),
    };
    let failures = failCopies;
    const context = createSourceContext({
      env: {},
      storage: {
        ...files,
        copy: async (from, to) => {
          if (failures-- > 0) throw r2Internal();
          return files.copy(from, to);
        },
      },
    });
    const storeGuard = createStoreGuard({ sleep: async () => {}, attempts: 2 });
    const { entry } = fakeSource({ collections: items });
    const run = (collection: string) =>
      runSource(entry, { store, context, storeGuard, collections: [collection] });
    const keys = () => [...files.objects.keys()].sort();
    return { files, memory, run, keys };
  }

  test("copies the file and its recorded text and JSON to the public keys, then promotes it", async () => {
    const { files, memory, run, keys } = harness({ extracted: true });
    await run("c1");
    expect(memory.visibility.get(id)).toBe("private");
    await files.write(recordedKeys.text, "recorded text");
    await files.write(recordedKeys.json, "{}");
    await files.write(`private/extracted/${id}.txt`, "unrecorded text");

    expect((await run("c2"))[0]?.status).toBe("complete");
    expect(outcomes(memory)["c2/licensed"]).toBe("duplicate");
    expect(keys()).toEqual(
      [
        `documents/${id}.docx`,
        `extracted/${id}.json`,
        `extracted/${id}.txt`,
        `private/documents/${id}.docx`,
        `private/extracted/${id}.txt`,
        recordedKeys.json,
        recordedKeys.text,
      ].sort(),
    );
    expect(new TextDecoder().decode(files.objects.get(`extracted/${id}.txt`))).toBe(
      "recorded text",
    );
    expect(memory.visibility.get(id)).toBe("public");
  });

  test("copies only the file of a document with no recorded extraction", async () => {
    const { files, run, keys } = harness();
    await run("c1");
    await files.write(`private/extracted/${id}.txt`, "unrecorded text");
    await files.write(`private/extracted/${id}.json`, "{}");

    await run("c2");
    expect(keys().filter((key) => !key.startsWith("private/"))).toEqual([`documents/${id}.docx`]);
  });

  test("a copy that keeps failing after the promotion stops the run, leaving the public document without its file for the repair", async () => {
    const { memory, run, keys } = harness({ failCopies: 2 });
    await run("c1");
    const failed = await run("c2").catch((err: unknown) => err);
    expect(failed).toBeInstanceOf(PublicationFailed);
    expect(failed).toMatchObject({ ids: [id], cause: { name: "InternalError" } });
    expect(outcomes(memory)["c2/licensed"]).toBe("duplicate");
    expect(keys()).toEqual([`private/documents/${id}.docx`]);
    expect(memory.visibility.get(id)).toBe("public");
    expect(await memory.pendingPromotions(10)).toEqual([]);
  });

  test("a copy that keeps failing after a publishable file is recorded stops the run and names the document for the repair", async () => {
    const { memory, run, keys } = harness({ failCopies: 2 });
    const failed = await run("c2").catch((err: unknown) => err);
    expect(failed).toBeInstanceOf(PublicationFailed);
    expect(failed).toMatchObject({ ids: [id], cause: { name: "InternalError" } });
    expect(String(failed)).toContain("corpus publish --repair --apply");
    expect(outcomes(memory)["c2/licensed"]).toBe("stored");
    expect(memory.visibility.get(id)).toBe("public");
    expect(keys()).toEqual([`private/documents/${id}.docx`]);
  });

  test("keeps owing a file whose copy failed, and publishes it on the next run", async () => {
    const { memory, run, keys } = harness({ failCopies: 4 });
    await run("c2").catch(() => {});
    expect(await memory.owedPublications(10)).toEqual([id]);
    expect(await run("c1").catch((err: unknown) => err)).toBeInstanceOf(PublicationFailed);
    expect(await memory.owedPublications(10)).toEqual([id]);

    await run("c1");
    expect(await memory.owedPublications(10)).toEqual([]);
    expect(keys()).toEqual([`documents/${id}.docx`, `private/documents/${id}.docx`]);
  });

  test("keeps owing a file that is missing under both keys, and says so", async () => {
    const { files, memory, run } = harness({ failCopies: 2 });
    await run("c2").catch(() => {});
    await files.delete(documentKeys(id, "private").document);

    const failed = await run("c1").catch((err: unknown) => err);
    expect(failed).toBeInstanceOf(PublicationFailed);
    expect(String(failed)).toContain("restore the file or take the document down");
    expect(await memory.owedPublications(10)).toEqual([id]);
  });

  test("stops owing a published file whose recorded text and JSON are missing, and asks for a repair", async () => {
    const { memory, run, keys } = harness({ extracted: true });

    const failed = await run("c2").catch((err: unknown) => err);
    expect(failed).toBeInstanceOf(PublicationFailed);
    expect(String(failed)).toContain(`corpus extract --ids ${id}`);
    expect(String(failed)).not.toContain("run the source again");
    expect(keys()).toEqual([`documents/${id}.docx`, `private/documents/${id}.docx`]);
    expect(await memory.owedPublications(10)).toEqual([]);
  });

  test("asks for the file, not another extraction, when both are missing", async () => {
    const { files, memory, run } = harness({ extracted: true, failCopies: 2 });
    await run("c2").catch(() => {});
    await files.delete(`private/documents/${id}.docx`);

    const failed = await run("c2").catch((err: unknown) => err);
    expect(failed).toBeInstanceOf(PublicationFailed);
    expect(String(failed)).toContain("restore the file or take the document down");
    expect(String(failed)).not.toContain("corpus extract");
    expect(await memory.owedPublications(10)).toEqual([id]);
  });

  test("leaves a file another source has published alone when the database cannot confirm it", async () => {
    const { files, memory, run } = harness();
    await run("c1");
    const other = {
      ...memory,
      promoteDocument: async (document: string) => {
        await memory.promoteDocument(document);
        await files.copy(`private/documents/${document}.docx`, `documents/${document}.docx`);
        await memory.settlePublications([document]);
        return memory.promoteDocument(document);
      },
      isPublic: async (): Promise<boolean> => {
        throw new Error("connection lost");
      },
    };
    const { entry } = fakeSource({ collections: items });
    await runSource(entry, {
      store: other,
      context: createSourceContext({ env: {}, storage: files }),
      collections: ["c2"],
      publicationRetry: { giveUpMs: 0 },
    });
    expect(files.objects.has(`documents/${id}.docx`)).toBe(true);
    expect(memory.visibility.get(id)).toBe("public");
  });

  test("stops owing a file once its document is no longer public", async () => {
    const { memory, run, keys } = harness({ failCopies: 2 });
    await run("c2").catch(() => {});
    memory.remove({ kind: "content", value: id, reason: "Owner request" });

    await run("c1");
    expect(await memory.owedPublications(10)).toEqual([]);
    expect(keys()).toEqual([`private/documents/${id}.docx`]);
  });

  test("deletes the public copies and stops the run when the database never confirms them", async () => {
    const { files, memory, keys } = harness();
    let asked = 0;
    const store = {
      ...memory,
      isPublic: async (document: string) => {
        asked++;
        if (asked > 1) throw new Error("connection lost");
        return memory.isPublic(document);
      },
    };
    const { entry } = fakeSource({ collections: items });
    const failed = await runSource(entry, {
      store,
      context: createSourceContext({ env: {}, storage: files }),
      collections: ["c2"],
      publicationRetry: { giveUpMs: 20, firstDelayMs: 5, maxDelayMs: 5 },
    }).catch((err: unknown) => err);
    expect(failed).toBeInstanceOf(PublicationUnconfirmed);
    expect(failed).toMatchObject({ ids: [id] });
    expect(asked).toBeGreaterThan(1);
    expect(memory.visibility.get(id)).toBe("public");
    expect(keys()).toEqual([`private/documents/${id}.docx`]);
  });

  test("stops after four unconfirmed publications and includes unstarted files in the repair", async () => {
    const memory = memoryCaptureStore();
    const files = createMemoryStorage();
    const asked: string[] = [];
    const store = {
      ...memory,
      isPublic: async (document: string) => {
        asked.push(document);
        throw new Error("connection lost");
      },
    };
    const page = ["one", "two", "three", "four", "five", "six"].map((name) => ({
      itemKey: name,
      bytes: docxBytes(name),
      license: "CC0-1.0",
    }));
    const ids = page.map(({ bytes }) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex"));
    const { entry } = fakeSource({ collections: { c1: page }, pageSize: page.length });
    const failed = await runSource(entry, {
      store,
      context: createSourceContext({ env: {}, storage: files }),
      publicationRetry: { giveUpMs: 20, firstDelayMs: 5, maxDelayMs: 5 },
    }).catch((err: unknown) => err);
    if (!(failed instanceof PublicationUnconfirmed)) throw failed;
    expect([...failed.ids].sort()).toEqual([...ids].sort());
    expect(asked.length).toBeGreaterThan(1);
    expect([...new Set(asked)]).toEqual(failed.ids.slice(0, 4));
    expect([...files.objects.keys()].every((key) => key.startsWith("private/"))).toBe(true);
  });

  test("drains in-flight confirmations and cleanup before reporting failed and unstarted copies", async () => {
    const memory = memoryCaptureStore();
    const files = createMemoryStorage();
    const page = Array.from({ length: 8 }, (_, i) => ({
      itemKey: String(i),
      bytes: docxBytes(String(i)),
      license: "CC0-1.0",
    }));
    const { entry } = fakeSource({
      collections: { c1: page },
      pageSize: page.length,
      concurrency: 1,
    });
    const ids = page.map(({ bytes }) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex"));
    const started: string[] = [];
    const full = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const store = {
      ...memory,
      async committedExtraction(document: string) {
        started.push(document);
        if (started.length === 4) full.resolve();
        if (document === ids[0]) throw r2Internal();
        await gate.promise;
        return null;
      },
      async isPublic(document: string) {
        const copied = files.objects.has(documentKeys(document, "public").document);
        if (copied && document === ids[2]) return false;
        if (copied && document === ids[3]) throw new Error("confirmation lost");
        return true;
      },
    };
    const running = runSource(entry, {
      store,
      context: createSourceContext({ env: {}, storage: files }),
      publicationRetry: { giveUpMs: 0 },
    }).catch((err: unknown) => err);
    await full.promise;
    gate.resolve();
    const failed = await running;
    if (!(failed instanceof PublicationFailed)) throw failed;
    expect(started).toEqual(ids.slice(0, 4));
    expect(failed.ids).toEqual(ids.filter((_, i) => i === 0 || i >= 3));
    expect(failed.cause).toBeInstanceOf(AggregateError);
    expect(isTransientStoreError(failed.cause)).toBe(false);
    expect([...files.objects.keys()].filter((key) => !key.startsWith("private/"))).toEqual([
      `documents/${ids[1]}.docx`,
    ]);
    expect(await memory.collectionState("pmc", "c1")).toBeNull();
  });

  test("retains a retryable cause when all concurrent copies fail transiently", async () => {
    const page = ["a", "b", "c", "d", "e"].map((itemKey) => ({
      itemKey,
      bytes: docxBytes(itemKey),
      license: "CC0-1.0",
    }));
    const { entry } = fakeSource({ collections: { c1: page }, pageSize: page.length });
    const storage = {
      ...createMemoryStorage(),
      async copy(): Promise<boolean> {
        throw r2Internal();
      },
    };
    const failed = await runSource(entry, {
      store: memoryCaptureStore(),
      context: createSourceContext({ env: {}, storage }),
      storeGuard: createStoreGuard({ attempts: 1 }),
    }).catch((err: unknown) => err);
    if (!(failed instanceof PublicationFailed)) throw failed;
    expect(failed.ids).toHaveLength(page.length);
    expect(failed.cause).toMatchObject({ name: "InternalError" });
  });

  test("does not automatically retry a mixed outage with unconfirmed copies", async () => {
    const memory = memoryCaptureStore();
    const page = ["a", "b", "c", "d", "e"].map((itemKey) => ({
      itemKey,
      bytes: docxBytes(itemKey),
      license: "CC0-1.0",
    }));
    const ids = page.map(({ bytes }) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex"));
    const store = {
      ...memory,
      async committedExtraction(document: string) {
        if (document === ids[0]) {
          throw new SQL.PostgresError("Connection closed", {
            code: "ERR_POSTGRES_CONNECTION_CLOSED",
          });
        }
        return null;
      },
      async isPublic(): Promise<boolean> {
        throw new Error("connection lost");
      },
    };
    const failed = await runSource(
      fakeSource({ collections: { c1: page }, pageSize: page.length, concurrency: 1 }).entry,
      {
        store,
        context: createSourceContext({ env: {}, storage: createMemoryStorage() }),
        dbGuard: createDbGuard({ attempts: 1 }),
        publicationRetry: { giveUpMs: 0 },
      },
    ).catch((err: unknown) => err);
    if (!(failed instanceof PublicationFailed)) throw failed;
    expect(failed.ids).toEqual(ids);
    expect(isTransientDbError(failed.cause)).toBe(false);
    expect(failed.message).toContain("Connection closed");
    expect(failed.message).toContain("could not confirm");
  });

  test("names every failure and leaked file when publications fail differently", async () => {
    const memory = memoryCaptureStore();
    const files = createMemoryStorage();
    const page = ["a", "b"].map((itemKey) => ({
      itemKey,
      bytes: docxBytes(itemKey),
      license: "CC0-1.0",
    }));
    const ids = page.map(({ bytes }) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex"));
    const leaked = documentKeys(ids[1] ?? "", "public").document;
    const store = {
      ...memory,
      async committedExtraction(document: string) {
        if (document === ids[0]) throw new Error("unreadable extraction row");
        return null;
      },
      async isPublic(document: string) {
        return !files.objects.has(documentKeys(document, "public").document);
      },
    };
    const storage = {
      ...files,
      async delete(key: string) {
        if (key === leaked) throw new Error("network error during deletion");
        return files.delete(key);
      },
    };
    const failed = await runSource(
      fakeSource({ collections: { c1: page }, pageSize: page.length, concurrency: 1 }).entry,
      {
        store,
        context: createSourceContext({ env: {}, storage }),
        storeGuard: createStoreGuard({ attempts: 1 }),
      },
    ).catch((err: unknown) => err);
    if (!(failed instanceof PublicationFailed)) throw failed;
    expect(failed.ids).toEqual(ids);
    expect(failed.cause).toBeInstanceOf(AggregateError);
    expect(failed.message).toContain("public files may still need removal");
    expect(failed.message).toContain("unreadable extraction row");
    expect(failed.message).toContain(leaked);
    expect(failed.message).toContain("corpus publish --repair --apply");
    expect(failed.message).not.toContain("run the source again");
    expect(isTransientStoreError(failed.cause)).toBe(false);
  });

  test("copies the recorded text over a public one of another extraction", async () => {
    const { files, run } = harness({ extracted: true });
    await run("c1");
    await files.write(recordedKeys.text, "recorded");
    await files.write(recordedKeys.json, "{}");
    await files.write(`extracted/${id}.txt`, "another");
    await files.write(`extracted/${id}.json`, "{}");

    await run("c2");
    expect(new TextDecoder().decode(files.objects.get(`extracted/${id}.txt`))).toBe("recorded");
  });

  test("copies nothing when the promotion finds the document taken down or unpublishable", async () => {
    for (const result of ["unpublishable", "gone"] as const) {
      const { files, run, keys } = harness({ promoteDocument: async () => result });
      await run("c1");
      await files.write(`private/extracted/${id}.txt`, "kept text");

      await run("c2");
      expect(keys()).toEqual([`private/documents/${id}.docx`, `private/extracted/${id}.txt`]);
    }
  });

  test("deletes the public copies again when the document stops being public before the confirmation", async () => {
    const { files, memory, run, keys } = harness();
    await run("c1");
    await files.write(`private/extracted/${id}.txt`, "kept text");
    let asked = 0;
    const store = {
      ...memory,
      isPublic: async (document: string) => {
        asked++;
        if (asked === 2)
          memory.remove({ kind: "content", value: document, reason: "Owner request" });
        return memory.isPublic(document);
      },
    };
    const { entry } = fakeSource({ collections: items });
    await runSource(entry, {
      store,
      context: createSourceContext({ env: {}, storage: files }),
      collections: ["c2"],
    });
    expect(memory.visibility.get(id)).toBe("private");
    expect(keys()).toEqual([`private/documents/${id}.docx`, `private/extracted/${id}.txt`]);
  });

  test("promotes a document whose file is only under the public key", async () => {
    const { files, memory, run, keys } = harness();
    await run("c1");
    await files.copy(`private/documents/${id}.docx`, `documents/${id}.docx`);
    await files.delete(`private/documents/${id}.docx`);

    await run("c2");
    expect(keys()).toEqual([`documents/${id}.docx`]);
    expect(memory.visibility.get(id)).toBe("public");
  });

  test("leaves a document private while neither key holds its file", async () => {
    const { files, memory, run, keys } = harness();
    await run("c1");
    await files.delete(`private/documents/${id}.docx`);

    expect((await run("c2"))[0]?.status).toBe("complete");
    expect(keys()).toEqual([]);
    expect(memory.visibility.get(id)).toBe("private");
    expect(await memory.pendingPromotions(10)).toEqual([id]);
  });

  test("pages past documents whose file is missing, so a later one is still published", async () => {
    const files = createMemoryStorage();
    const waiting = Array.from({ length: 101 }, (_, i) => i.toString(16).padStart(64, "0"));
    const last = waiting.at(-1) ?? "";
    await files.write(`private/documents/${last}.docx`, kept);
    const promoted: string[] = [];
    const memory = memoryCaptureStore();
    const store = {
      ...memory,
      pendingPromotions: async (limit: number, after = "") =>
        waiting.filter((id) => id > after && !promoted.includes(id)).slice(0, limit),
      promoteDocument: async (promotedId: string) => {
        promoted.push(promotedId);
        return "promoted" as const;
      },
      isPublic: async (asked: string) => promoted.includes(asked),
    };
    const { entry } = fakeSource({ collections: { c1: [] } });
    await runSource(entry, { store, context: createSourceContext({ env: {}, storage: files }) });
    expect(promoted).toEqual([last]);
    expect(files.objects.has(`documents/${last}.docx`)).toBe(true);
  });

  test("searches every document once per run, and after a batch only the documents its publishable duplicates name", async () => {
    const memory = memoryCaptureStore();
    const files = createMemoryStorage();
    const calls: string[] = [];
    const store = {
      ...memory,
      pendingPromotions: async (limit: number, after?: string) => {
        calls.push("every document");
        return memory.pendingPromotions(limit, after);
      },
      pendingAmong: async (ids: readonly string[]) => {
        calls.push(ids.join());
        return memory.pendingAmong(ids);
      },
    };
    const { entry } = fakeSource({
      collections: {
        c1: [{ itemKey: "kept", bytes: kept }],
        c2: [{ itemKey: "unlicensed", bytes: kept }],
        c3: [
          { itemKey: "licensed", bytes: kept, license: "CC0-1.0" },
          { itemKey: "licensed-again", bytes: kept, license: "CC0-1.0" },
        ],
      },
    });
    await runSource(entry, { store, context: createSourceContext({ env: {}, storage: files }) });
    expect(calls).toEqual(["every document", id]);
    expect(memory.visibility.get(id)).toBe("public");
    expect(files.objects.has(`documents/${id}.docx`)).toBe(true);
  });

  test("copies nothing for a duplicate that may not be published", async () => {
    const { memory, run, keys } = harness();
    await run("c1");
    const { entry } = fakeSource({ collections: { c3: [{ itemKey: "again", bytes: kept }] } });
    await runSource(entry, {
      store: memory,
      context: createSourceContext({ env: {}, storage: createMemoryStorage() }),
    });
    expect(outcomes(memory)["c3/again"]).toBe("duplicate");
    expect(keys()).toEqual([`private/documents/${id}.docx`]);
    expect(memory.visibility.get(id)).toBe("private");
  });
});

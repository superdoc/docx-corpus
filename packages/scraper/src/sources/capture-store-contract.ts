import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createMemoryStorage } from "@docx-corpus/shared";
import { recordingStorage } from "../test-storage";
import { docxBytes } from "../test-zip";
import type {
  CaptureOutcome,
  CaptureStore,
  CaptureWrite,
  DocumentPromotions,
} from "./capture-store";
import { createSourceContext } from "./context";
import { type FakeItem, fakeSource } from "./fake-source";
import { runSource } from "./runner";
import { SourceHalt, type SourceId } from "./types";

export interface StoreHarness {
  store: CaptureStore & DocumentPromotions;
  removeContent(sha256: string, reason: string): Promise<void>;
  removeUrl(url: string, reason: string): Promise<void>;
  removeItem(source: SourceId, itemKey: string, reason: string): Promise<void>;
  close(): Promise<void>;
}

const hex = (c: string) => c.repeat(64);

const write = (outcome: CaptureOutcome, fields: Partial<CaptureWrite> = {}): CaptureWrite => ({
  source: "pmc",
  collection: "2026-01",
  itemKey: "k",
  outcome,
  publishable: false,
  locator: { v: 1 },
  ...(outcome === "failed" || outcome === "interrupted"
    ? { failureReason: "warc_network" as const }
    : {}),
  ...fields,
});

const document = (id: string) => ({
  id,
  source: "pmc" as const,
  collection: "2026-01",
  sourceUrl: `https://x.example/${id.slice(0, 8)}.docx`,
  sizeBytes: 1,
});

const stored = (id: string, fields: Partial<CaptureWrite> = {}) =>
  write("stored", { documentId: id, sha256: id, ...fields });

export function describeCaptureStore(name: string, open: () => Promise<StoreHarness>): void {
  describe(`${name} meets the capture store contract`, () => {
    let harness: StoreHarness;
    let store: CaptureStore & DocumentPromotions;

    beforeEach(async () => {
      harness = await open();
      store = harness.store;
    });

    afterEach(async () => {
      await harness.close();
    });

    const outcomeOf = async (itemKey: string, collection = "2026-01") =>
      (await store.priorCaptures("pmc", collection, [itemKey])).here.get(itemKey);

    for (const stop of ["crash", "abort"] as const) {
      test(`checkpoints 100 captures at a time and resumes the same page after ${stop}`, async () => {
        const items = Array.from({ length: 237 }, (_, i) => ({
          itemKey: String(i),
          fails: "warc_not_found" as const,
        }));
        const fake = fakeSource({ collections: { c1: items }, pageSize: 1000 });
        const controller = new AbortController();
        const storage = createMemoryStorage();
        const context = createSourceContext({ env: {}, storage, signal: controller.signal });
        const batches: number[] = [];
        const recording = {
          ...store,
          async recordCaptures(writes: readonly CaptureWrite[]) {
            batches.push(writes.length);
            if (stop === "crash" && batches.length === 2) throw new Error("simulated crash");
            await store.recordCaptures(writes);
            if (stop === "abort") controller.abort();
          },
        };
        const running = runSource(fake.entry, { store: recording, context });
        if (stop === "crash") {
          expect(await running.catch((error: unknown) => error)).toEqual(
            new Error("simulated crash"),
          );
          expect(fake.fetched).toHaveLength(200);
        } else {
          expect((await running)[0]?.status).toBe("stopped");
          expect(fake.fetched).toHaveLength(100);
        }
        expect(await store.collectionState("pmc", "c1")).toBeNull();
        expect(await outcomeOf("99", "c1")).toMatchObject({ outcome: "failed" });
        expect(await outcomeOf("100", "c1")).toBeUndefined();

        fake.fetched.length = 0;
        const resumed = await runSource(fake.entry, {
          store,
          context: createSourceContext({ storage, env: {} }),
        });
        expect(resumed[0]).toMatchObject({ status: "complete", tally: { failed: 137 } });
        expect(fake.fetched).toEqual(items.slice(100).map((item) => `c1/${item.itemKey}`));
      });
    }

    test("keeps a settled outcome and splits this collection's captures from other collections'", async () => {
      await store.insertDocument(document(hex("d")));
      await store.recordCaptures([write("failed")]);
      await store.recordCaptures([stored(hex("d"))]);
      await store.recordCaptures([write("failed")]);
      await store.recordCaptures([
        write("failed", { collection: "2025-12", failureReason: "invalid_not_zip" }),
        write("failed", { collection: "2025-11" }),
        write("skipped", { collection: "2025-10", itemKey: "other" }),
        write("interrupted", { collection: "2025-09", itemKey: "other" }),
        write("skipped", { collection: "2025-08", itemKey: "other" }),
      ]);
      const prior = await store.priorCaptures("pmc", "2026-01", ["k", "other", "none"]);
      expect(Object.fromEntries(prior.here)).toEqual({
        k: { outcome: "stored", retryable: false },
      });
      expect(Object.fromEntries(prior.elsewhere)).toEqual({
        k: { outcome: "failed", retryable: false },
        other: { outcome: "interrupted", retryable: true },
      });
      expect((await store.priorCaptures("zenodo", "2026-01", ["k"])).here.size).toBe(0);
    });

    test("lets the latest attempt replace an unsettled capture, but never lets a skip replace an attempt", async () => {
      const seen: (string | undefined)[] = [];
      for (const outcome of ["skipped", "failed", "skipped", "interrupted", "failed"] as const) {
        await store.recordCaptures([write(outcome)]);
        seen.push((await outcomeOf("k"))?.outcome);
      }
      expect(seen).toEqual(["skipped", "failed", "failed", "interrupted", "failed"]);
      await store.recordCaptures([write("failed", { failureReason: "invalid_not_zip" })]);
      expect(await outcomeOf("k")).toEqual({ outcome: "failed", retryable: false });
    });

    test("reads a refusal no retry can pass as not retryable, and a forbidden fetch as retryable", async () => {
      await store.recordCaptures([
        write("failed", { itemKey: "guestbook", failureReason: "access_guestbook_required" }),
        write("failed", { itemKey: "forbidden", failureReason: "warc_forbidden" }),
      ]);
      const prior = await store.priorCaptures("pmc", "2026-01", ["guestbook", "forbidden"]);
      expect(Object.fromEntries(prior.here)).toEqual({
        guestbook: { outcome: "failed", retryable: false },
        forbidden: { outcome: "failed", retryable: true },
      });
    });

    test("keeps the first settled outcome of an item when a second one is recorded", async () => {
      await store.insertDocument(document(hex("a")));
      await store.insertDocument(document(hex("b")));
      await store.recordCaptures([stored(hex("a"))]);
      await store.recordCaptures([write("removed", { detail: "Owner request" })]);
      await store.recordCaptures([stored(hex("b"))]);
      expect(await outcomeOf("k")).toEqual({ outcome: "stored", retryable: false });
    });

    test("records several items of a page at once, and the same item twice in order", async () => {
      await store.recordCaptures([
        write("failed", { itemKey: "a" }),
        write("interrupted", { itemKey: "b" }),
        write("interrupted", { itemKey: "a" }),
      ]);
      expect((await outcomeOf("a"))?.outcome).toBe("interrupted");
      expect(await store.interruptedCount("pmc", "2026-01")).toBe(2);
      expect(await store.interruptedCount("pmc", "2025-12")).toBe(0);
    });

    test("finds removals by item, by URL and by content", async () => {
      await harness.removeItem("pmc", "a", "Owner request");
      await harness.removeUrl("https://x.example/b.docx", "Author request");
      await harness.removeContent(hex("f"), "Owner request");
      const found = await store.removedItems("pmc", [
        { itemKey: "a", urls: [] },
        { itemKey: "b", urls: ["https://x.example/b.docx"] },
        { itemKey: "c", urls: ["https://x.example/c.docx"] },
      ]);
      expect(Object.fromEntries(found)).toEqual({
        a: { match: "item", reason: "Owner request" },
        b: { match: "url", reason: "Author request" },
      });
      expect((await store.removedItems("zenodo", [{ itemKey: "a", urls: [] }])).size).toBe(0);
      expect(await store.removedContent(hex("f"))).toEqual({
        match: "content",
        reason: "Owner request",
      });
      expect(await store.removedContent(hex("e"))).toBeNull();
    });

    test("inserts a document once and resumes a collection from its cursor until it completes, and reopens it on the next cursor", async () => {
      expect(await store.insertDocument(document(hex("a")))).toBe(true);
      expect(await store.insertDocument(document(hex("a")))).toBe(false);
      expect(await store.findDocument(hex("a"))).toEqual({ id: hex("a") });
      expect(await store.findDocument(hex("b"))).toBeNull();
      expect(await store.collectionState("pmc", "2026-01")).toBeNull();
      await store.saveCursor("pmc", "2026-01", 1, "40");
      expect(await store.collectionState("pmc", "2026-01")).toEqual({
        version: 1,
        cursor: "40",
        completedAt: null,
      });
      await store.completeCollection("pmc", "2026-01", 1);
      const completed = await store.collectionState("pmc", "2026-01");
      expect(completed?.cursor).toBeNull();
      expect(completed?.version).toBe(1);
      expect(Number.isNaN(Date.parse(completed?.completedAt ?? ""))).toBe(false);
      await store.saveCursor("pmc", "2026-01", 2, null);
      expect(await store.collectionState("pmc", "2026-01")).toEqual({
        version: 2,
        cursor: null,
        completedAt: null,
      });
    });

    test("keeps a stored document private until a publishable capture is recorded and it is promoted", async () => {
      const id = hex("a");
      await store.insertDocument(document(id));
      expect(await store.pendingPromotions(10)).toEqual([]);
      expect(await store.promoteDocument(id)).toBe("unpublishable");
      await store.recordCaptures([stored(id, { publishable: false })]);
      expect(await store.pendingPromotions(10)).toEqual([]);
      expect(await store.promoteDocument(id)).toBe("unpublishable");
      await store.recordCaptures([
        write("duplicate", { itemKey: "copy", documentId: id, publishable: true }),
      ]);
      expect(await store.pendingPromotions(10)).toEqual([id]);
      expect(await store.promoteDocument(id)).toBe("promoted");
      expect(await store.pendingPromotions(10)).toEqual([]);
      expect(await store.promoteDocument(id)).toBe("public");
      expect(await store.promoteDocument(hex("b"))).toBe("gone");
    });

    test("lists documents waiting for promotion a page at a time, after the last id it was given", async () => {
      const ids = [hex("a"), hex("b"), hex("c")];
      for (const id of ids) {
        await store.insertDocument(document(id));
        await store.recordCaptures([
          stored(id, { itemKey: id, publishable: false }),
          write("duplicate", { itemKey: `copy-${id}`, documentId: id, publishable: true }),
        ]);
      }
      expect(await store.pendingPromotions(2)).toEqual([hex("a"), hex("b")]);
      expect(await store.pendingPromotions(2, hex("b"))).toEqual([hex("c")]);
      expect(await store.pendingPromotions(2, hex("c"))).toEqual([]);
    });

    test("lists only the given documents that wait for promotion", async () => {
      const [waiting, unpublishable, published, other] = [hex("a"), hex("b"), hex("c"), hex("d")];
      for (const id of [waiting, unpublishable, published, other]) {
        await store.insertDocument(document(id));
      }
      await store.recordCaptures([
        stored(unpublishable, { itemKey: "unpublishable" }),
        stored(published, { itemKey: "published", publishable: true }),
        ...[waiting, other].flatMap((id) => [
          stored(id, { itemKey: id }),
          write("duplicate", { itemKey: `copy-${id}`, documentId: id, publishable: true }),
        ]),
      ]);
      const asked = [published, waiting, unpublishable, waiting, hex("e")];
      expect(await store.pendingAmong(asked)).toEqual([waiting]);
      expect(await store.pendingAmong([])).toEqual([]);
      await harness.removeContent(waiting, "Owner request");
      expect(await store.pendingAmong(asked)).toEqual([]);
    });

    test("makes a document public with the publishable capture that stored it, unless it was taken down", async () => {
      const [a, b] = [hex("a"), hex("b")];
      await store.insertDocument(document(a));
      await store.insertDocument(document(b));
      expect(await store.promoteDocument(a)).toBe("unpublishable");
      await harness.removeItem("pmc", "taken", "Owner request");
      await store.recordCaptures([
        stored(a, { itemKey: "a", publishable: true }),
        stored(b, { itemKey: "taken", publishable: true }),
      ]);
      expect(await store.promoteDocument(a)).toBe("public");
      expect(await store.promoteDocument(b)).toBe("unpublishable");
      expect(await store.pendingPromotions(10)).toEqual([]);
    });

    test("makes a public document private once no capture may publish it", async () => {
      const [a, b] = [hex("a"), hex("b")];
      const url = (key: string) => `https://x.example/${key}.docx`;
      await store.insertDocument(document(a));
      await store.insertDocument(document(b));
      await store.recordCaptures([
        stored(a, { itemKey: "a", publishable: true, sourceUrl: url("a") }),
        stored(b, { itemKey: "b", publishable: true, sourceUrl: url("b") }),
        write("duplicate", {
          itemKey: "b2",
          documentId: b,
          publishable: true,
          sourceUrl: url("b2"),
        }),
      ]);
      expect(await store.pendingPromotions(10)).toEqual([]);
      expect(await store.promoteDocument(a)).toBe("public");
      expect(await store.promoteDocument(b)).toBe("public");
      await harness.removeItem("pmc", "a", "Owner request");
      expect(await store.promoteDocument(a)).toBe("unpublishable");
      await harness.removeUrl(url("b"), "Author request");
      expect(await store.promoteDocument(b)).toBe("public");
      await harness.removeContent(b, "Owner request");
      expect(await store.promoteDocument(b)).toBe("unpublishable");
      expect(await store.pendingPromotions(10)).toEqual([]);
    });

    test("keeps a file its source may not publish in private/, and publishes it by copy once a capture may", async () => {
      const kept = docxBytes("kept");
      const open = docxBytes("open");
      const sha = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
      const fake = fakeSource({
        collections: {
          c1: [
            { itemKey: "kept", bytes: kept },
            { itemKey: "open", bytes: open, license: "CC-BY-4.0" },
          ],
          c2: [
            { itemKey: "open-again", bytes: open },
            { itemKey: "kept-again", bytes: kept },
          ],
          c3: [{ itemKey: "kept-licensed", bytes: kept, license: "CC0-1.0" }],
        },
        concurrency: 1,
      });
      const files = createMemoryStorage();
      const calls: string[] = [];
      const context = createSourceContext({
        env: {},
        storage: {
          ...files,
          writeIfNotExists: async (key, content) => {
            calls.push(`write ${key}`);
            return files.writeIfNotExists(key, content);
          },
          copy: async (from, to) => {
            calls.push(`copy ${from} ${to}`);
            return files.copy(from, to);
          },
        },
      });
      const keptId = sha(kept);
      const openId = sha(open);

      await runSource(fake.entry, { store, context, collections: ["c1", "c2"] });
      expect(calls).toEqual([
        `write private/documents/${keptId}.docx`,
        `write private/documents/${openId}.docx`,
        `copy private/documents/${openId}.docx documents/${openId}.docx`,
      ]);
      expect(await store.promoteDocument(keptId)).toBe("unpublishable");
      expect(await store.promoteDocument(openId)).toBe("public");
      expect([...files.objects.keys()].sort()).toEqual(
        [
          `documents/${openId}.docx`,
          `private/documents/${keptId}.docx`,
          `private/documents/${openId}.docx`,
        ].sort(),
      );

      await files.write(`private/extracted/${keptId}.txt`, "unrecorded text");
      await files.write(`private/extracted/${keptId}.json`, "{}");
      calls.length = 0;
      const [run] = await runSource(fake.entry, { store, context, collections: ["c3"] });
      expect(run?.tally).toMatchObject({ stored: 0, duplicate: 1 });
      expect(calls).toEqual([`copy private/documents/${keptId}.docx documents/${keptId}.docx`]);
      expect(files.objects.get(`documents/${keptId}.docx`)).toEqual(kept);
      expect(files.objects.get(`private/documents/${keptId}.docx`)).toEqual(kept);
      expect(await store.pendingPromotions(10)).toEqual([]);
      expect(await store.promoteDocument(keptId)).toBe("public");
    });

    test("promotes on the next run a document whose promotion a crash cut off before it committed, copying nothing before then", async () => {
      const kept = docxBytes("kept");
      const keptId = new Bun.CryptoHasher("sha256").update(kept).digest("hex");
      const fake = fakeSource({
        collections: {
          c1: [{ itemKey: "kept", bytes: kept }],
          c2: [{ itemKey: "licensed", bytes: kept, license: "CC0-1.0" }],
        },
      });
      const files = createMemoryStorage();
      const context = createSourceContext({ env: {}, storage: files });
      const crashing = {
        ...store,
        promoteDocument: async () => {
          throw new Error("crashed");
        },
      };
      await runSource(fake.entry, { store, context, collections: ["c1"] });
      const crashed = await runSource(fake.entry, {
        store: crashing,
        context,
        collections: ["c2"],
      }).catch((err: unknown) => err);
      expect(crashed).toEqual(new Error("crashed"));
      expect(files.objects.has(`documents/${keptId}.docx`)).toBe(false);
      expect(await store.pendingPromotions(10)).toEqual([keptId]);

      fake.fetched.length = 0;
      await runSource(fake.entry, { store, context, collections: ["c2"] });
      expect(fake.fetched).toEqual([]);
      expect(await store.pendingPromotions(10)).toEqual([]);
      expect(await store.promoteDocument(keptId)).toBe("public");
      expect(files.objects.has(`documents/${keptId}.docx`)).toBe(true);
    });

    describe("with an interrupted item its source stops listing", () => {
      const gone: FakeItem = { itemKey: "gone", fails: "warc_network", interrupted: true };
      const item = (itemKey: string): FakeItem => ({ itemKey, bytes: docxBytes(itemKey) });
      const walk = async (
        items: readonly FakeItem[],
        options: { refresh?: boolean; signal?: AbortSignal } = {},
      ) => {
        const { signal, ...rest } = options;
        const fake = fakeSource({ collections: { c1: items }, pageSize: 1, concurrency: 1 });
        const context = createSourceContext({
          env: {},
          storage: createMemoryStorage(),
          ...(signal === undefined ? {} : { signal }),
        });
        const [run] = await runSource(fake.entry, { store, context, ...rest });
        return { run, fetched: fake.fetched };
      };

      test("completes after a whole listing without it, and keeps it for review", async () => {
        expect((await walk([item("a"), gone])).run?.status).toBe("incomplete");
        expect((await walk([item("a")])).run).toMatchObject({ status: "complete", unlisted: 1 });
        expect((await walk([item("a")])).run?.status).toBe("done-before");
        expect(await outcomeOf("gone", "c1")).toEqual({ outcome: "interrupted", retryable: true });
        expect(await store.unlistedCount("pmc", "c1")).toBe(1);
      });

      test("fetches it again once it is listed again", async () => {
        await walk([gone]);
        await walk([item("a")]);
        const again = await walk([item("a"), gone], { refresh: true });
        expect(again).toMatchObject({ run: { status: "incomplete" }, fetched: ["c1/gone"] });
        expect(await store.unlistedCount("pmc", "c1")).toBe(0);

        const settled = await walk([item("a"), item("gone")]);
        expect(settled.run).toMatchObject({ status: "complete", tally: { stored: 1 } });
        expect(settled.run?.unlisted).toBeUndefined();
        expect(await outcomeOf("gone", "c1")).toMatchObject({ outcome: "stored" });
      });

      test("still retries a listed item that is interrupted again", async () => {
        await walk([gone]);
        expect((await walk([gone])).run?.status).toBe("incomplete");
        expect((await walk([gone])).fetched).toEqual(["c1/gone"]);
        expect(await store.interruptedCount("pmc", "c1")).toBe(1);
      });

      test("counts what a stopped listing met before it was resumed", async () => {
        await walk([gone, item("a")]);
        const halted = await walk([gone, { itemKey: "a2", halts: "unavailable" }]).catch(
          (err: unknown) => err,
        );
        expect(halted).toBeInstanceOf(SourceHalt);
        expect(await store.collectionState("pmc", "c1")).toMatchObject({ cursor: "1" });

        const resumed = await walk([gone, item("a2")]);
        expect(resumed.fetched).toEqual(["c1/a2"]);
        expect(resumed.run?.status).toBe("incomplete");
      });
    });

    test("lists the items it holds files for, a page at a time, without those taken down", async () => {
      const ids = ["a", "b", "c", "d"].map((c) => hex(c));
      for (const id of ids) await store.insertDocument(document(id));
      await store.recordCaptures([
        ...ids.map((id) => stored(id, { itemKey: id.slice(0, 1) })),
        write("duplicate", { itemKey: "e", documentId: hex("a") }),
        write("failed", { itemKey: "f" }),
        write("duplicate", { itemKey: "g", collection: "2025-12", documentId: hex("a") }),
      ]);
      await harness.removeItem("pmc", "b", "Owner request");
      expect(await store.heldItems("pmc", "2026-01", 2)).toEqual(["a", "c"]);
      expect(await store.heldItems("pmc", "2026-01", 2, "c")).toEqual(["d", "e"]);
      expect(await store.heldItems("pmc", "2026-01", 2, "e")).toEqual([]);
      expect(await store.heldItems("zenodo", "2026-01", 2)).toEqual([]);
      await harness.removeContent(hex("a"), "Owner request");
      expect(await store.heldItems("pmc", "2026-01", 9)).toEqual(["c", "d"]);
    });

    test("owes a public file to each document it makes public, until that is settled", async () => {
      const [a, b, c] = [hex("a"), hex("b"), hex("c")];
      for (const id of [a, b, c]) await store.insertDocument(document(id));
      await store.recordCaptures([
        stored(a, { itemKey: "a", publishable: true }),
        stored(b, { itemKey: "b" }),
        stored(c, { itemKey: "c" }),
        write("duplicate", { itemKey: "b2", documentId: b, publishable: true }),
      ]);
      expect(await store.owedPublications(10)).toEqual([a]);
      await store.promoteDocument(b);
      await store.promoteDocument(c);
      expect(await store.owedPublications(10)).toEqual([a, b]);
      expect(await store.owedPublications(1)).toEqual([a]);
      expect(await store.owedAmong([b, c, hex("e")])).toEqual([b]);
      await store.settlePublications([a]);
      await store.promoteDocument(a);
      expect(await store.owedPublications(10)).toEqual([b]);
    });

    for (const [made, collections] of [
      ["recorded", ["c2"]],
      ["promoted", ["c1", "c2"]],
    ] as const) {
      test(`publishes on the next run a document a stopped run ${made} as public, with nothing left to fetch`, async () => {
        const bytes = docxBytes("kept");
        const id = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
        const fake = fakeSource({
          collections: {
            c1: [{ itemKey: "kept", bytes }],
            c2: [{ itemKey: "licensed", bytes, license: "CC0-1.0" }],
            done: [],
          },
        });
        const files = createMemoryStorage();
        const context = createSourceContext({ env: {}, storage: files });
        const stopping = {
          ...store,
          committedExtraction: async () => {
            throw new Error("stopped");
          },
        };
        await runSource(fake.entry, { store, context, collections: ["done"] });
        const stopped = await runSource(fake.entry, {
          store: stopping,
          context,
          collections: [...collections],
        }).catch((err: unknown) => err);
        expect(stopped).toBeInstanceOf(Error);
        expect(await store.promoteDocument(id)).toBe("public");
        expect(files.objects.has(`documents/${id}.docx`)).toBe(false);

        fake.fetched.length = 0;
        const [run] = await runSource(fake.entry, { store, context, collections: ["done"] });
        expect(run?.status).toBe("done-before");
        expect(fake.fetched).toEqual([]);
        expect(files.objects.get(`documents/${id}.docx`)).toEqual(bytes);
        expect(await store.owedPublications(10)).toEqual([]);
      });
    }

    test("a refresh resumes after a halt and deduplicates a new item against another source", async () => {
      const context = createSourceContext({ env: {}, storage: createMemoryStorage() });
      const bytes = docxBytes("shared");
      const original = fakeSource({ collections: { oa: [{ itemKey: "original", bytes }] } });
      await runSource(original.entry, { store, context });
      await store.completeCollection("dataverse", "catalog", 1);
      const duplicate = { itemKey: "copy", bytes };
      const stopped = fakeSource({
        id: "dataverse",
        pageSize: 1,
        collections: { catalog: [duplicate, { itemKey: "new", halts: "unavailable" }] },
      });
      const options = { store, context, refresh: true };
      const halt = await runSource(stopped.entry, options).catch((err: unknown) => err);
      expect(halt).toBeInstanceOf(SourceHalt);
      expect(await store.collectionState("dataverse", "catalog")).toMatchObject({
        completedAt: null,
        cursor: "1",
      });
      const prior = await store.priorCaptures("dataverse", "catalog", ["copy"]);
      expect(prior.here.get("copy")?.outcome).toBe("duplicate");

      const resumed = fakeSource({
        id: "dataverse",
        pageSize: 1,
        collections: { catalog: [duplicate, { itemKey: "new", bytes: docxBytes("new") }] },
      });
      const [result] = await runSource(resumed.entry, options);
      expect(resumed.fetched).toEqual(["catalog/new"]);
      expect(result).toMatchObject({ status: "complete", tally: { stored: 1 } });
      expect((await runSource(resumed.entry, { store, context }))[0]?.status).toBe("done-before");
    });

    test("runs a source through to completion, skipping what is removed and what it settled", async () => {
      const same = docxBytes("same");
      const removedBytes = docxBytes("removed");
      const fake = fakeSource({
        collections: {
          c1: [
            { itemKey: "a", bytes: same, url: "https://x.example/a.docx", license: "CC-BY-4.0" },
            { itemKey: "b", bytes: same },
            { itemKey: "c", bytes: new Uint8Array(300) },
            { itemKey: "d", fails: "warc_not_found" },
            { itemKey: "e", bytes: removedBytes },
            { itemKey: "f", bytes: docxBytes("f") },
          ],
        },
        concurrency: 1,
      });
      await harness.removeItem("pmc", "f", "Owner request");
      const sha = new Bun.CryptoHasher("sha256").update(removedBytes).digest("hex");
      await harness.removeContent(sha, "Owner request");
      const written: string[] = [];
      const context = createSourceContext({
        env: {},
        storage: recordingStorage(written),
      });
      const [run] = await runSource(fake.entry, { store, context });
      expect(run).toMatchObject({
        status: "complete",
        tally: { stored: 1, duplicate: 1, failed: 2, removed: 2, interrupted: 0 },
      });
      expect(written).toHaveLength(1);
      const prior = await store.priorCaptures("pmc", "c1", ["a", "b", "c", "d", "e", "f"]);
      expect(Object.fromEntries([...prior.here].map(([k, p]) => [k, p.outcome]))).toEqual({
        a: "stored",
        b: "duplicate",
        c: "failed",
        d: "failed",
        e: "removed",
        f: "removed",
      });
      fake.fetched.length = 0;
      expect((await runSource(fake.entry, { store, context }))[0]?.status).toBe("done-before");
      expect((await runSource(fake.entry, { store, context, retryFailed: true }))[0]?.status).toBe(
        "complete",
      );
      expect(fake.fetched).toEqual(["c1/d"]);
    });
  });
}

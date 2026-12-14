import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { docxBytes } from "../test-zip";
import type { CaptureOutcome, CaptureStore, CaptureWrite } from "./capture-store";
import { createSourceContext } from "./context";
import { fakeSource } from "./fake-source";
import { runSource } from "./runner";
import type { SourceId } from "./types";

export interface StoreHarness {
  store: CaptureStore;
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
    let store: CaptureStore;

    beforeEach(async () => {
      harness = await open();
      store = harness.store;
    });

    afterEach(async () => {
      await harness.close();
    });

    const outcomeOf = async (itemKey: string, collection = "2026-01") =>
      (await store.priorCaptures("pmc", collection, [itemKey])).here.get(itemKey);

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
        storage: {
          writeIfNotExists: async (key) => {
            written.push(key);
            return true;
          },
        },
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

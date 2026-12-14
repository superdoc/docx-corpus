import { describe, expect, test } from "bun:test";
import {
  type CaptureOutcome,
  type CaptureWrite,
  isRetryableFailure,
  memoryCaptureStore,
  replaces,
} from "./capture-store";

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

describe("the capture rank", () => {
  test("lets the latest attempt replace an unsettled capture, but never lets a skip replace an attempt", () => {
    const outcomes: CaptureOutcome[] = [
      "skipped",
      "failed",
      "interrupted",
      "stored",
      "duplicate",
      "removed",
    ];
    const table = Object.fromEntries(
      outcomes.map((current) => [
        current,
        outcomes.filter((next) => replaces(next, current)).join(" "),
      ]),
    );
    expect(table).toEqual({
      skipped: "skipped failed interrupted stored duplicate removed",
      failed: "failed interrupted stored duplicate removed",
      interrupted: "failed interrupted stored duplicate removed",
      stored: "",
      duplicate: "",
      removed: "",
    });
  });

  test("retries a failure only when its code says a retry may pass", () => {
    expect(isRetryableFailure("warc_throttled")).toBe(true);
    expect(isRetryableFailure("invalid_not_zip")).toBe(false);
    expect(isRetryableFailure("invalid_too_large")).toBe(false);
    expect(isRetryableFailure("checksum_mismatch")).toBe(true);
  });
});

describe("the in-memory capture store", () => {
  test("keeps a settled outcome, counts attempts and splits this collection from others", async () => {
    const store = memoryCaptureStore();
    await store.recordCaptures([write("failed")]);
    await store.recordCaptures([write("stored", { documentId: "d" })]);
    await store.recordCaptures([write("failed")]);
    await store.recordCaptures([
      write("failed", { collection: "2025-12", failureReason: "invalid_not_zip" }),
      write("failed", { collection: "2025-11" }),
      write("skipped", { collection: "2025-10", itemKey: "other" }),
      write("interrupted", { collection: "2025-09", itemKey: "other" }),
      write("skipped", { collection: "2025-08", itemKey: "other" }),
    ]);
    expect([...store.captures.values()].map((c) => [c.collection, c.outcome, c.attempts])).toEqual([
      ["2026-01", "stored", 3],
      ["2025-12", "failed", 1],
      ["2025-11", "failed", 1],
      ["2025-10", "skipped", 0],
      ["2025-09", "interrupted", 1],
      ["2025-08", "skipped", 0],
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

  test("finds removals by item, by URL and by content", async () => {
    const store = memoryCaptureStore();
    store.removeItem("pmc", "a", "Owner request");
    store.remove({ kind: "url", value: "https://x.example/b.docx", reason: "Author request" });
    store.remove({ kind: "content", value: "f".repeat(64), reason: "Owner request" });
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
    expect(await store.removedContent("f".repeat(64))).toEqual({
      match: "content",
      reason: "Owner request",
    });
  });

  test("inserts a document once and resumes a collection from its cursor until it completes, and reopens it on the next cursor", async () => {
    const store = memoryCaptureStore();
    expect(await store.insertDocument({ id: "a".repeat(64), sizeBytes: 1 })).toBe(true);
    expect(await store.insertDocument({ id: "a".repeat(64), sizeBytes: 1 })).toBe(false);
    expect(await store.findDocument("a".repeat(64))).toEqual({ id: "a".repeat(64) });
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
    expect(typeof completed?.completedAt).toBe("string");
    await store.saveCursor("pmc", "2026-01", 1, null);
    expect(await store.collectionState("pmc", "2026-01")).toEqual({
      version: 1,
      cursor: null,
      completedAt: null,
    });
  });
});

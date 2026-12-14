import { describe, expect, test } from "bun:test";
import {
  type CaptureOutcome,
  type CaptureWrite,
  isRetryableFailure,
  memoryCaptureStore,
  replaces,
} from "./capture-store";
import { describeCaptureStore } from "./capture-store-contract";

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
});

describeCaptureStore("the in-memory capture store", async () => {
  const store = memoryCaptureStore();
  return {
    store,
    removeContent: async (value, reason) => store.remove({ kind: "content", value, reason }),
    removeUrl: async (value, reason) => store.remove({ kind: "url", value, reason }),
    removeItem: async (source, itemKey, reason) => store.removeItem(source, itemKey, reason),
    close: async () => {},
  };
});

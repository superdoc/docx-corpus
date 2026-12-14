import { describe, expect, test } from "bun:test";
import { type LegacyRow, mapLegacyRow } from "./commands/capture-mapping";

const FILE = "a".repeat(64);
const KEPT = "b".repeat(64);
const row = (id: string, status: string, error_message: string | null = null): LegacyRow => ({
  id,
  status,
  error_message,
  is_valid_docx: null,
});
const map = (r: LegacyRow) => {
  const { rowClass, capture } = mapLegacyRow(r, (id) => (id === KEPT ? "stored" : "missing"));
  return { rowClass, outcome: capture?.outcome ?? null, document: capture?.document_id ?? null };
};

describe("mapLegacyRow", () => {
  test("records no capture for an id or status the scraper never wrote", () => {
    expect(map(row("odd-1", "failed"))).toEqual({
      rowClass: "unexpected: failed row",
      outcome: null,
      document: null,
    });
    expect(map(row("dup-1", "uploaded")).outcome).toBeNull();
    expect(map(row(FILE, "pending")).outcome).toBeNull();
  });

  test("a taken-down duplicate is removed and keeps the document it names", () => {
    expect(map(row("dup-1", "removed", `duplicate content of ${KEPT}`))).toEqual({
      rowClass: "dup- removed",
      outcome: "removed",
      document: KEPT,
    });
  });

  test("a stored id is stored even when the document it duplicates is gone", () => {
    expect(map(row(FILE, "duplicate", `duplicate content of ${"c".repeat(64)}`))).toEqual({
      rowClass: "sha256 duplicate, retired copy of no stored document",
      outcome: "stored",
      document: FILE,
    });
    expect(map(row(FILE, "duplicate", "cross-crawl duplicate")).outcome).toBe("seen_url");
  });

  test("a file already quarantined or retired keeps its stored capture", () => {
    expect(map(row(FILE, "quarantined")).outcome).toBe("stored");
    expect(map(row(FILE, "retired", `duplicate content of ${KEPT}`)).document).toBe(FILE);
  });

  test("a row naming itself is not linked to itself", () => {
    expect(map(row("dup-1", "duplicate", "duplicate content of dup-1")).document).toBeNull();
  });
});

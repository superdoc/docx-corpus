import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  DEMO_DOCUMENTS,
  type DemoDocument,
  demoUrl,
  describeDocument,
  editedName,
  isDemoMode,
  nextIndex,
} from "./hero-demo.ts";

const DOC: DemoDocument = {
  file: "report.docx",
  type: "Reports",
  topic: "Government",
  language: "French",
  source: "EU Publications Office",
};

describe("nextIndex", () => {
  test("advances and wraps to the first document", () => {
    expect([0, 1, 2].map((index) => nextIndex(index, 3))).toEqual([1, 2, 0]);
  });

  test("stays at zero when there are no documents", () => {
    expect(nextIndex(0, 0)).toBe(0);
  });
});

test("editedName drops the docx extension in any case and marks the copy", () => {
  expect(editedName("report.docx")).toBe("report-edited");
  expect(editedName("REPORT.DOCX")).toBe("REPORT-edited");
  expect(editedName("notes.docx.docx")).toBe("notes.docx-edited");
});

test("describeDocument joins type, language and source", () => {
  expect(describeDocument(DOC)).toBe("Reports · French · EU Publications Office");
});

test("isDemoMode accepts only the three SuperDoc modes", () => {
  expect(["editing", "suggesting", "viewing"].every(isDemoMode)).toBe(true);
  expect([undefined, "", "Editing", "comment", 1].some(isDemoMode)).toBe(false);
});

test("demoUrl points at the public demo folder", () => {
  expect(demoUrl(DOC)).toBe("/demo/report.docx");
});

test("every demo document ships in public/demo", () => {
  expect(DEMO_DOCUMENTS.length).toBeGreaterThan(1);
  const missing = DEMO_DOCUMENTS.filter(
    (doc) => !existsSync(new URL(`../../public${demoUrl(doc)}`, import.meta.url)),
  );
  expect(missing).toEqual([]);
});

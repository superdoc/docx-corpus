import { expect, test } from "bun:test";
import taxonomy from "../../../scripts/classification/taxonomy.json";
import { DOCUMENT_TYPES, isDocumentType, isTopic, TOPICS } from "../taxonomy";

test("document types match taxonomy.json in order", () => {
  expect<string[]>([...DOCUMENT_TYPES]).toEqual(taxonomy.document_types.map((t) => t.id));
});

test("topics match taxonomy.json in order", () => {
  expect<string[]>([...TOPICS]).toEqual(taxonomy.topics.map((t) => t.id));
});

test("type guards accept only taxonomy IDs", () => {
  expect(isDocumentType("legal")).toBe(true);
  expect(isDocumentType("general")).toBe(false);
  expect(isDocumentType("__proto__")).toBe(false);
  expect(isTopic("legal_judicial")).toBe(true);
  expect(isTopic("legal")).toBe(false);
});

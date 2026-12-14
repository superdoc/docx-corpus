import { expect, test } from "bun:test";
import {
  documentKey,
  documentKeys,
  documentUrl,
  everyDocumentKey,
  extractedJsonKey,
  extractedTextKey,
  PRIVATE_PREFIX,
  promotionCopies,
  publicUrl,
} from "./keys";

const ID = "a".repeat(64);
const SERVED_PREFIXES = ["documents/", "extracted/", "manifest.txt", "data/", "keys/api/"];

test("a public document keeps the keys every reader serves", () => {
  expect(documentKeys(ID, "public")).toEqual({
    document: documentKey(ID),
    text: extractedTextKey(ID),
    json: extractedJsonKey(ID),
  });
  expect(documentKeys(ID, "public")).toEqual({
    document: `documents/${ID}.docx`,
    text: `extracted/${ID}.txt`,
    json: `extracted/${ID}.json`,
  });
});

test("a private document's keys are all under private/, outside every served prefix", () => {
  const { document, text, json } = documentKeys(ID, "private");
  const keys = [document, text, json];
  expect(keys).toEqual([
    `private/documents/${ID}.docx`,
    `private/extracted/${ID}.txt`,
    `private/extracted/${ID}.json`,
  ]);
  for (const key of keys) {
    expect(key.startsWith(PRIVATE_PREFIX)).toBe(true);
    expect(SERVED_PREFIXES.filter((prefix) => key.startsWith(prefix))).toEqual([]);
  }
});

test("a private key has no public URL", () => {
  expect(() => publicUrl(documentKeys(ID, "private").document)).toThrow("is private");
  expect(documentUrl(ID)).toBe(`https://docxcorp.us/documents/${ID}.docx`);
});

test("promotion copies each private file to its public key", () => {
  expect(promotionCopies(ID)).toEqual([
    { from: `private/documents/${ID}.docx`, to: `documents/${ID}.docx` },
    { from: `private/extracted/${ID}.txt`, to: `extracted/${ID}.txt` },
    { from: `private/extracted/${ID}.json`, to: `extracted/${ID}.json` },
  ]);
});

test("every key of a document covers both visibilities", () => {
  expect(everyDocumentKey(ID)).toEqual([
    `documents/${ID}.docx`,
    `extracted/${ID}.txt`,
    `extracted/${ID}.json`,
    `private/documents/${ID}.docx`,
    `private/extracted/${ID}.txt`,
    `private/extracted/${ID}.json`,
  ]);
});

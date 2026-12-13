import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { CATALOG, UPLOADED } from "../document-sets";

const python = await Bun.file(resolve(import.meta.dir, "../../../ml/document_sets.py")).text();
const pythonSet = (name: string) => python.match(new RegExp(`^${name} = "(.*)"$`, "m"))?.[1];

test("ml/document_sets.py defines the same document sets", () => {
  expect(pythonSet("UPLOADED")).toBe(UPLOADED);
  expect(pythonSet("CATALOG")).toBe(CATALOG);
});

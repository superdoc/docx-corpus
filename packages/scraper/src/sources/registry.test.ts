import { expect, test } from "bun:test";
import { findSource, listSources, SOURCES } from "./registry";
import { SOURCE_IDS } from "./types";

test("registers one entry for every source id, under its own id", () => {
  expect(Object.keys(SOURCES).sort()).toEqual([...SOURCE_IDS].sort());
  for (const entry of listSources()) expect(SOURCES[entry.id]).toBe(entry);
  expect(findSource("zenodo")?.name).toBe("Zenodo");
  expect(findSource("nope")).toBeUndefined();
});

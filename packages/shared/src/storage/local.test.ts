import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLocalStorage } from "./local";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "local-storage-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

test("copies a file into a new folder, and reports a missing source as false", async () => {
  const storage = createLocalStorage(dir);
  await storage.write("private/documents/a.docx", "kept");
  expect(await storage.exists("documents/a.docx")).toBe(false);
  expect(await storage.copy("private/documents/a.docx", "documents/a.docx")).toBe(true);
  expect(await storage.exists("documents/a.docx")).toBe(true);
  expect(new TextDecoder().decode((await storage.read("documents/a.docx")) ?? undefined)).toBe(
    "kept",
  );
  expect(await storage.copy("private/documents/missing.docx", "documents/b.docx")).toBe(false);
  expect(await storage.exists("documents/b.docx")).toBe(false);
});

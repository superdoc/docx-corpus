import { expect, test } from "bun:test";

const saved = process.env.DATABASE_URL;
process.env.DATABASE_URL = "postgres://test:test@db.localtest.me/unused";
const { isSampleDocument } = await import("./data.ts");
if (saved === undefined) delete process.env.DATABASE_URL;
else process.env.DATABASE_URL = saved;

const sample = { id: "a", filename: null, type: "legal", topic: "government", language: "en" };

test("a sample row may have no classification confidence", () => {
  expect(isSampleDocument({ ...sample, confidence: 0.91 })).toBe(true);
  expect(isSampleDocument({ ...sample, confidence: null })).toBe(true);
  expect(isSampleDocument({ ...sample, confidence: "0.91" })).toBe(false);
});

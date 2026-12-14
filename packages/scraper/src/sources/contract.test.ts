import { describe, expect, test } from "bun:test";
import { docxBytes } from "../test-zip";
import { createSourceContext } from "./context";
import { checkSourceContract, describeSourceContract } from "./contract";
import { type FakeItem, fakeSource } from "./fake-source";
import { defineSource } from "./types";

const storage = { writeIfNotExists: async () => true };
const context = () => createSourceContext({ storage, env: {} });
const NOT_A_DOCX = new TextEncoder().encode("not a docx ".repeat(20));

const items: FakeItem[] = [
  { itemKey: "a", bytes: docxBytes("a") },
  { itemKey: "b", bytes: NOT_A_DOCX },
  { itemKey: "c", fails: "warc_throttled" },
  { itemKey: "d", bytes: docxBytes("d") },
  { itemKey: "e", fails: "source_unavailable", interrupted: true },
];

describe("the source contract", () => {
  describeSourceContract(fakeSource({ collections: { "2026-01": items } }).entry, () => ({
    context: context(),
  }));

  test("is not met by an adapter that names a collection nothing lives in", async () => {
    const { entry } = fakeSource({ collections: { empty: [] } });
    expect(await checkSourceContract(entry, { context: context() })).toEqual([
      "empty enumerated no candidates",
    ]);
  });

  test("is not met when an item key repeats within a collection", async () => {
    const { entry } = fakeSource({
      collections: {
        c: [
          { itemKey: "a", fails: "warc_network" },
          { itemKey: "a", bytes: docxBytes() },
        ],
      },
    });
    expect(await checkSourceContract(entry, { context: context() })).toEqual([
      "a is enumerated twice in c",
    ]);
  });

  test("is not met when the locator does not survive JSON or the cursor does not resume", async () => {
    const { adapter } = fakeSource({ collections: { c: items } });
    const broken = defineSource({
      ...adapter,
      parseLocator: (value) => {
        const parsed = adapter.parseLocator(value);
        return parsed && parsed.index > 0 ? null : parsed;
      },
      enumerate: (collection, _cursor, ctx) => adapter.enumerate(collection, null, ctx),
    });
    expect(await checkSourceContract(broken, { context: context() })).toEqual([
      ...["b", "c", "d", "e"].map(
        (key) => `${key}: parseLocator does not read back the locator saved as JSON`,
      ),
      "resuming c from the first page's cursor did not give the next pages",
    ]);
  });
});

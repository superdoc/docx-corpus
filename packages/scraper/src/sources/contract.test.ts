import { createMemoryStorage } from "@docx-corpus/shared";
import { describe, expect, test } from "bun:test";
import { docxBytes } from "../test-zip";
import { createSourceContext } from "./context";
import { checkSourceContract, describeSourceContract } from "./contract";
import { type FakeItem, type FakeLocator, fakeSource } from "./fake-source";
import { type Candidate, defineSource } from "./types";

const storage = createMemoryStorage();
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
    fetchSample: items.length,
  }));

  test("is not met by a source that lists no collections", async () => {
    const { entry } = fakeSource({ collections: {} });
    expect(await checkSourceContract(entry, { context: context() })).toEqual([
      "collections() listed no collection",
    ]);
  });

  test("is not met by a spaced collection, an empty item key, a stray candidate or an unknown failure code", async () => {
    const { adapter } = fakeSource({
      collections: {
        "c 1": [
          { itemKey: "", fails: "warc_network" },
          { itemKey: "b", fails: "warc_network" },
        ],
      },
    });
    const broken = defineSource({
      ...adapter,
      async *enumerate(collection, cursor, ctx) {
        for await (const page of adapter.enumerate(collection, cursor, ctx)) {
          yield {
            ...page,
            candidates: page.candidates.map((c) =>
              c.itemKey === "b"
                ? {
                    ...c,
                    collection: "elsewhere",
                    locator: Object.assign({ ...c.locator }, { v: 0 }),
                  }
                : c,
            ),
          };
        }
      },
      open: (ctx) => {
        const fetcher = adapter.open(ctx);
        return {
          ...fetcher,
          fetch: async (candidate, signal) =>
            Object.assign(await fetcher.fetch(candidate, signal), { reason: "made_up" }),
        };
      },
    });
    expect(await checkSourceContract(broken, { context: context(), fetchSample: 1 })).toEqual([
      'collection "c 1" is not 1-200 non-space characters',
      "a candidate has an empty itemKey",
      "b says collection elsewhere, not c 1",
      "b: locator.v must be a positive integer",
      "b: parseLocator does not read back the locator saved as JSON",
      ": made_up is not a failure_reasons code",
    ]);
  });

  test("is not met by an adapter that names a collection nothing lives in", async () => {
    const { entry } = fakeSource({ collections: { empty: [] } });
    expect(await checkSourceContract(entry, { context: context() })).toEqual([
      "empty enumerated no candidates",
    ]);
  });

  test("is not met when an item key repeats within a page", async () => {
    const { entry } = fakeSource({
      collections: {
        c: [
          { itemKey: "a", fails: "warc_network" },
          { itemKey: "a", bytes: docxBytes() },
        ],
      },
    });
    expect(await checkSourceContract(entry, { context: context() })).toEqual([
      "a is enumerated twice in one page of c",
    ]);
  });

  test("is met when one candidate object is yielded on two pages", async () => {
    const { adapter } = fakeSource({ collections: { c: items } });
    const reused = defineSource<FakeLocator>({
      ...adapter,
      async *enumerate(collection) {
        const candidate = {
          collection,
          itemKey: "a",
          locator: { v: 1, index: 0 },
        } satisfies Candidate<FakeLocator>;
        yield { candidates: [candidate], cursor: "1" };
        yield { candidates: [candidate], cursor: null };
      },
    });
    expect(await checkSourceContract(reused, { context: context() })).toEqual([]);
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
      "resuming c from page 1's cursor did not give the pages after it",
      "resuming c from page 2's cursor did not give the pages after it",
    ]);
  });

  test("is not met unless every page boundary has a cursor that resumes there", async () => {
    const { adapter } = fakeSource({ collections: { c: items.slice(0, 3) }, pageSize: 1 });
    const withoutCursors = defineSource({
      ...adapter,
      async *enumerate(collection, cursor, ctx) {
        for await (const page of adapter.enumerate(collection, cursor, ctx)) {
          yield { ...page, cursor: null };
        }
      },
    });
    const restartsLate = defineSource({
      ...adapter,
      enumerate: (collection, cursor, ctx) =>
        adapter.enumerate(collection, cursor === "2" ? null : cursor, ctx),
    });
    expect(await checkSourceContract(withoutCursors, { context: context() })).toEqual([
      "page 1 of c has no cursor, but more pages follow it",
      "page 2 of c has no cursor, but more pages follow it",
    ]);
    expect(await checkSourceContract(restartsLate, { context: context() })).toEqual([
      "resuming c from page 2's cursor did not give the pages after it",
    ]);
  });

  test("is not met by a loose locator parser, a shifting order, bad pacing or a malformed docx", async () => {
    const { adapter } = fakeSource({ collections: { c: items } });
    let runs = 0;
    const broken = defineSource<FakeLocator>({
      ...adapter,
      enumeratorVersion: 0,
      pacing: { "https://fake.example": { rps: 1 }, "fake.example": { rps: 0 } },
      parseLocator: (value) => adapter.parseLocator(value) ?? { v: 1, index: 0 },
      async *enumerate(collection, cursor, ctx) {
        runs++;
        for await (const page of adapter.enumerate(collection, cursor, ctx)) {
          yield {
            ...page,
            candidates: runs === 2 ? [...page.candidates].reverse() : page.candidates,
          };
        }
      },
      open: (ctx) => {
        const fetcher = adapter.open(ctx);
        return {
          concurrency: 0,
          fetch: async (candidate, signal) => {
            const outcome = await fetcher.fetch(candidate, signal);
            return outcome.kind === "docx"
              ? { ...outcome, sha256: outcome.sha256.toUpperCase() }
              : outcome;
          },
        };
      },
    });
    expect(await checkSourceContract(broken, { context: context(), fetchSample: 1 })).toEqual([
      "enumeratorVersion must be a positive integer",
      "parseLocator accepted null",
      "parseLocator accepted undefined",
      'parseLocator accepted "x"',
      "parseLocator accepted 1",
      "parseLocator accepted []",
      "parseLocator accepted {}",
      'parseLocator accepted {"v":"1"}',
      'pacing names "https://fake.example", which is not a host',
      "pacing for fake.example needs positive requests per second",
      "enumerating c twice gave different item keys",
      "the fetcher's concurrency must be a positive integer",
      "a: a docx outcome needs a lowercase SHA-256 and a size",
    ]);
  });

  test("stops the fetcher when a fetch throws", async () => {
    const { adapter } = fakeSource({ collections: { c: [{ itemKey: "a", halts: "blocked" }] } });
    let stops = 0;
    const halting = defineSource({
      ...adapter,
      open: (ctx) => ({ ...adapter.open(ctx), stop: () => stops++ }),
    });
    await expect(checkSourceContract(halting, { context: context() })).rejects.toThrow("blocked");
    expect(stops).toBe(1);
  });

  test("prepares a collection before enumerating it and stops when it is not ready", async () => {
    const { adapter } = fakeSource({ collections: { c: items } });
    const calls: string[] = [];
    const waiting = defineSource({
      ...adapter,
      prepare: async (collection) => {
        calls.push(`prepare ${collection}`);
        return { ready: false, reason: "the index is not built" };
      },
      enumerate: (collection, cursor, ctx) => {
        calls.push(`enumerate ${collection}`);
        return adapter.enumerate(collection, cursor, ctx);
      },
    });
    expect(await checkSourceContract(waiting, { context: context() })).toEqual([
      "c is not ready: the index is not built",
    ]);
    expect(calls).toEqual(["prepare c"]);
  });
});

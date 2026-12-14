import { describe, expect, test } from "bun:test";
import {
  type Candidate,
  defineSource,
  memoryCaptureStore,
  type SourceAdapter,
  SourceHalt,
} from "@docx-corpus/scraper";
import { ConfigError } from "@docx-corpus/shared";
import { testDatabaseUrl } from "@docx-corpus/shared/test-database";
import { SQL } from "bun";
import { openPostgresStore, runEnumerate, runSourceCommand, runSources } from "./sources";

const R2 = { accountId: "a", accessKeyId: "k", secretAccessKey: "s", bucket: "b" };

type FakeLocator = { readonly v: 1; readonly n: number };

const ITEMS: Record<string, number> = { a: 3, b: 1, empty: 0, closed: 1 };

function fakeRegistry({
  halt = false,
  onFetch = () => {},
  storeWhileEnumerating = false,
  publishable = (_candidate: Candidate<FakeLocator>): boolean => true,
} = {}) {
  const log: string[] = [];
  const candidate = (collection: string, n: number): Candidate<FakeLocator> => ({
    collection,
    itemKey: `${collection}-${n}`,
    locator: { v: 1, n },
    sourceUrl: `https://fake.example/${collection}/${n}.docx`,
  });
  const adapter: SourceAdapter<FakeLocator> = {
    id: "pmc",
    name: "Fake",
    enumeratorVersion: 1,
    urlSkip: "collection",
    publishable,
    parseLocator: () => null,
    collections: async () => Object.keys(ITEMS),
    async prepare(collection) {
      return collection === "closed"
        ? { ready: false, reason: "Nothing is there yet." }
        : { ready: true };
    },
    async *enumerate(collection, cursor, ctx) {
      if (storeWhileEnumerating) await ctx.storage.writeIfNotExists("stray", new Uint8Array(1));
      const total = ITEMS[collection] ?? 0;
      for (let at = cursor === null ? 0 : Number(cursor); at < total; at += 2) {
        log.push(`page ${collection} ${at}`);
        const end = Math.min(at + 2, total);
        yield {
          candidates: Array.from({ length: end - at }, (_, i) => candidate(collection, at + i)),
          cursor: end < total ? String(end) : null,
        };
      }
    },
    open(ctx) {
      log.push("open");
      return {
        concurrency: 1,
        async fetch(wanted) {
          onFetch();
          if (halt) throw new SourceHalt("the archive refused");
          if (wanted.locator.n > 0) {
            return { kind: "failed", reason: "warc_not_found", detail: "HTTP 404" };
          }
          const sha256 = wanted.itemKey.padEnd(64, "0").replace(/[^0-9a-f]/g, "0");
          return {
            kind: "docx",
            sha256,
            sizeBytes: 10,
            save: () => ctx.storage.writeIfNotExists(sha256, new Uint8Array(10)),
            discard: async () => {},
          };
        },
      };
    },
  };
  const entry = defineSource(adapter);
  return { log, entry, find: (id: string) => (id === "fake" ? entry : undefined) };
}

describe("corpus sources", () => {
  test("lists every registered source with its status", () => {
    const lines: string[] = [];
    runSources([], (line) => lines.push(line));
    expect(lines).toHaveLength(8);
    expect(lines.find((line) => line.startsWith("figshare"))).toBe(
      "figshare     planned  Figshare (https://figshare.com)",
    );
  });

  test("lists a ready source without its homepage", () => {
    const lines: string[] = [];
    runSources([], (line) => lines.push(line), [fakeRegistry().entry]);
    expect(lines).toEqual(["pmc          ready    Fake"]);
  });
});

describe("corpus enumerate", () => {
  const enumerate = async (args: string[], registry = fakeRegistry()) => {
    const lines: string[] = [];
    const warnings: string[] = [];
    await runEnumerate(args, {
      find: registry.find,
      r2: () => null,
      write: (line) => lines.push(line),
      warn: (line) => warnings.push(line),
    });
    return { lines, warnings, log: registry.log };
  };

  test("prints the first collection's candidates as JSON lines without opening a fetcher", async () => {
    const { lines, warnings, log } = await enumerate(["fake"]);
    expect(lines).toEqual(
      [0, 1, 2].map((n) =>
        JSON.stringify({
          collection: "a",
          itemKey: `a-${n}`,
          locator: { v: 1, n },
          sourceUrl: `https://fake.example/a/${n}.docx`,
        }),
      ),
    );
    expect(warnings).toEqual([]);
    expect(log).toEqual(["page a 0", "page a 2"]);
  });

  test("stops enumerating once --limit candidates are printed, without asking for another page", async () => {
    const { lines, log } = await enumerate(["fake", "--limit", "2"]);
    expect(lines).toHaveLength(2);
    expect(log).toEqual(["page a 0"]);
    expect((await enumerate(["fake", "--limit", "1"])).log).toEqual(["page a 0"]);
  });

  test("enumerates the --collection named, and says so when it lists nothing", async () => {
    expect((await enumerate(["fake", "--collection", "b"])).lines).toHaveLength(1);
    expect(await enumerate(["fake", "--collection", "empty"])).toEqual({
      lines: [],
      warnings: ["empty listed no candidates."],
      log: [],
    });
  });

  test("refuses a collection that is not ready without enumerating it", async () => {
    const registry = fakeRegistry();
    await expect(enumerate(["fake", "--collection", "closed"], registry)).rejects.toThrow(
      new ConfigError("closed is not ready: Nothing is there yet."),
    );
    expect(registry.log).toEqual([]);
  });

  test("refuses to store anything while it enumerates", async () => {
    await expect(
      enumerate(["fake"], fakeRegistry({ storeWhileEnumerating: true })),
    ).rejects.toThrow("corpus enumerate does not store files, but was asked to store stray");
  });

  test("refuses an unknown source, a planned one, a missing name and a bad limit", async () => {
    const real = (args: string[]) => runEnumerate(args, { r2: () => null, write: () => {} });
    await expect(real(["nope"])).rejects.toThrow('Unknown source "nope"');
    await expect(real(["figshare"])).rejects.toThrow(
      "Figshare is planned, but its adapter is not built yet.",
    );
    await expect(real(["--limit", "2"])).rejects.toBeInstanceOf(ConfigError);
    await expect(enumerate(["fake", "--limit", "0"])).rejects.toBeInstanceOf(ConfigError);
  });
});

describe("corpus run", () => {
  interface Signals {
    subscribed: number;
    unsubscribed: number;
    stop: () => void;
  }
  const newSignals = (): Signals => ({ subscribed: 0, unsubscribed: 0, stop: () => {} });

  const run = (args: string[], registry = fakeRegistry(), signals = newSignals()) => {
    const lines: string[] = [];
    const warnings: string[] = [];
    const stored: string[] = [];
    const opened: string[] = [];
    const result = runSourceCommand(args, {
      find: registry.find,
      openStore: async () => {
        opened.push("open");
        return { store: memoryCaptureStore(), close: async () => void opened.push("close") };
      },
      r2: () => R2,
      storage: () => ({
        writeIfNotExists: async (key) => {
          stored.push(key);
          return true;
        },
      }),
      onStopSignal: (stop) => {
        signals.subscribed++;
        signals.stop = stop;
        return () => signals.unsubscribed++;
      },
      write: (line) => lines.push(line),
      warn: (line) => warnings.push(line),
    });
    return { result, lines, warnings, signals, stored, opened };
  };

  test("runs each collection, says why one is not ready, and lets go of the stop signals", async () => {
    const { result, lines, signals, stored } = run(["fake"]);
    await result;
    expect(lines).toEqual([
      "  a          complete: 1 stored, 0 duplicate, 0 removed, 0 skipped, 2 failed, 0 interrupted",
      "  b          complete: 1 stored, 0 duplicate, 0 removed, 0 skipped, 0 failed, 0 interrupted",
      "  empty      complete: 0 stored, 0 duplicate, 0 removed, 0 skipped, 0 failed, 0 interrupted",
      "  closed     not-ready: 0 stored, 0 duplicate, 0 removed, 0 skipped, 0 failed, 0 interrupted. Nothing is there yet.",
    ]);
    expect(stored).toHaveLength(2);
    expect(signals).toMatchObject({ subscribed: 1, unsubscribed: 1 });
  });

  test("runs only the comma-separated --collection list", async () => {
    const { result, lines } = run(["fake", "--collection", " b, ,a "]);
    await result;
    expect(lines.map((line) => line.trim().split(" ")[0])).toEqual(["b", "a"]);
    await expect(run(["fake", "--collection", " , "]).result).rejects.toThrow(
      "--collection needs at least one name",
    );
  });

  test("finishes the fetch in flight, starts no other, and stops when the stop signal fires", async () => {
    const signals = newSignals();
    const registry = fakeRegistry({ onFetch: () => signals.stop() });
    const { result, lines, warnings } = run(["fake"], registry, signals);
    await result;
    expect(warnings).toEqual([
      "Stopping after the page in flight is recorded. Press Ctrl-C again to quit now.",
    ]);
    expect(lines).toEqual([
      "  a          stopped: 1 stored, 0 duplicate, 0 removed, 0 skipped, 0 failed, 0 interrupted",
    ]);
    expect(registry.log).toEqual(["open", "page a 0"]);
    expect(signals.unsubscribed).toBe(1);
  });

  test("lets go of the stop signals and closes the capture store when the source halts", async () => {
    const { result, signals, opened } = run(["fake"], fakeRegistry({ halt: true }));
    await expect(result).rejects.toBeInstanceOf(SourceHalt);
    expect(signals).toMatchObject({ subscribed: 1, unsubscribed: 1 });
    expect(opened).toEqual(["open", "close"]);
  });

  test("stops before fetching a candidate its source may not publish, recording the rest of the page", async () => {
    const registry = fakeRegistry({
      publishable: (candidate) => candidate.itemKey !== "a-1",
    });
    const { result, stored, opened } = run(["fake", "--collection", "a"], registry);
    await expect(result).rejects.toThrow("a-1 in a may not be published");
    expect(stored).toEqual([`a-0`.padEnd(64, "0").replace(/[^0-9a-f]/g, "0")]);
    expect(opened).toEqual(["open", "close"]);
  });

  test("refuses a planned source, and opens no capture store without R2 credentials", async () => {
    await expect(runSourceCommand(["figshare"])).rejects.toThrow("is planned");
    const opened: string[] = [];
    await expect(
      runSourceCommand(["fake"], {
        find: fakeRegistry().find,
        r2: () => null,
        openStore: async () => {
          opened.push("open");
          return { store: memoryCaptureStore(), close: async () => {} };
        },
      }),
    ).rejects.toThrow("needs R2 credentials");
    expect(opened).toEqual([]);
  });
});

describe.skipIf(!testDatabaseUrl())("corpus run's capture store", () => {
  test("opens on a database with migration 025's tables, and names them on one without", async () => {
    const url = testDatabaseUrl() ?? "";
    const { store, close } = await openPostgresStore(url);
    expect(await store.interruptedCount("pmc", "none")).toBe(0);
    await close();

    const admin = new SQL({ url, max: 1 });
    const name = `corpus_run_bare_${process.pid}`;
    const bare = new URL(url);
    bare.pathname = `/${name}`;
    try {
      await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await admin.unsafe(`CREATE DATABASE ${name}`);
      await expect(openPostgresStore(bare.toString())).rejects.toThrow(
        "the database has no captures, removals, source_collections. Run 'corpus db migrate'.",
      );
    } finally {
      await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await admin.close();
    }
  });
});

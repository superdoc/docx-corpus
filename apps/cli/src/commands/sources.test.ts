import { describe, expect, test } from "bun:test";
import {
  type Candidate,
  defineSource,
  memoryCaptureStore,
  type SourceAdapter,
  SourceHalt,
} from "@docx-corpus/scraper";
import { ConfigError, createMemoryStorage, isTransientDbError } from "@docx-corpus/shared";
import { cuttableProxy, testDatabaseUrl } from "@docx-corpus/shared/test-database";
import { SQL } from "bun";
import {
  openPostgresStore,
  runEnumerate,
  runSourceCommand,
  runSources,
  sourceLockUrl,
} from "./sources";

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
            save: (key) => ctx.storage.writeIfNotExists(key, new Uint8Array(10)),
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
    ).rejects.toThrow("Read-only command cannot access stray");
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
        return {
          store: memoryCaptureStore(),
          anyStoredId: async () => null,
          close: async () => void opened.push("close"),
        };
      },
      r2: () => R2,
      storage: () => {
        const files = createMemoryStorage();
        return {
          ...files,
          writeIfNotExists: async (key, content) => {
            stored.push(key);
            return files.writeIfNotExists(key, content);
          },
        };
      },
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

  test("logs bounded progress even when a refresh skips everything", async () => {
    const registry = fakeRegistry();
    const store = memoryCaptureStore();
    const logs: string[] = [];
    const collect = (...flags: string[]) =>
      runSourceCommand(["fake", "--collection", "a", ...flags], {
        find: registry.find,
        openStore: async () => ({ store, anyStoredId: async () => null, close: async () => {} }),
        r2: () => R2,
        storage: createMemoryStorage,
        warn: (line) => logs.push(line),
        write: () => {},
      });
    await collect();
    expect(logs).toEqual([]);
    await collect("--refresh", "--progress");
    expect(logs).toHaveLength(2);
    expect(JSON.parse(logs[0] ?? "")).toMatchObject({
      source: "pmc",
      collection: "a",
      status: "running",
      pages: 1,
      reviewed: 2,
      tally: { stored: 0, failed: 0 },
    });
    expect(JSON.parse(logs[1] ?? "")).toMatchObject({
      collection: "a",
      status: "complete",
      pages: 2,
      reviewed: 3,
      tally: { stored: 0, failed: 0 },
    });
    expect(logs.join("")).not.toContain("fake.example");
  });

  test("a refresh walks a completed catalog and leaves retryable failures alone", async () => {
    const registry = fakeRegistry();
    const store = memoryCaptureStore();
    const files = createMemoryStorage();
    const lines: string[] = [];
    const collect = (...flags: string[]) =>
      runSourceCommand(["fake", "--collection", "a", ...flags], {
        find: registry.find,
        openStore: async () => ({ store, anyStoredId: async () => null, close: async () => {} }),
        r2: () => R2,
        storage: () => files,
        write: (line) => lines.push(line),
      });
    await collect();
    await collect();
    await collect("--refresh");
    expect(lines[0]).toContain("complete: 1 stored");
    expect(lines[1]).toContain("done-before");
    expect(lines[2]).toContain("complete: 0 stored, 0 duplicate, 0 removed, 0 skipped, 0 failed");
    expect(registry.log).toEqual(["open", "page a 0", "page a 2", "open", "page a 0", "page a 2"]);
  });

  test("reports an unavailable collection as an unsuccessful refresh and closes the store", async () => {
    const { result, lines, opened } = run(["fake", "--collection", "closed", "--refresh"]);
    await expect(result).rejects.toBeInstanceOf(ConfigError);
    await expect(result).rejects.toThrow("Refresh of pmc did not finish.");
    expect(lines[0]).toContain("not-ready");
    expect(opened).toEqual(["open", "close"]);
  });

  test("reports a stopped refresh as unsuccessful even when every collection it reached completed", async () => {
    const signals = newSignals();
    const registry = fakeRegistry({ onFetch: () => signals.stop() });
    const { result, lines } = run(["fake", "--collection", "b,a", "--refresh"], registry, signals);
    await expect(result).rejects.toBeInstanceOf(ConfigError);
    await expect(result).rejects.toThrow("Refresh of pmc did not finish.");
    expect(lines).toEqual([
      "  b          complete: 1 stored, 0 duplicate, 0 removed, 0 skipped, 0 failed, 0 interrupted",
    ]);
    expect(registry.log).toEqual(["open", "page b 0"]);
  });

  test("finishes the fetch in flight, starts no other, and stops when the stop signal fires", async () => {
    const signals = newSignals();
    const registry = fakeRegistry({ onFetch: () => signals.stop() });
    const { result, lines, warnings } = run(["fake"], registry, signals);
    await result;
    expect(warnings).toEqual([
      "Stopping after in-flight captures are recorded. Press Ctrl-C again to quit now.",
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

  test("keeps a file its source may not publish under private/, not documents/", async () => {
    const registry = fakeRegistry({ publishable: () => false });
    const { result, stored } = run(["fake", "--collection", "a"], registry);
    await result;
    expect(stored).toEqual([`private/documents/a${"0".repeat(63)}.docx`]);
  });

  test("--local stores documents in the local folder without R2 credentials", async () => {
    const files = createMemoryStorage();
    const lines: string[] = [];
    await runSourceCommand(["fake", "--collection", "a", "--local"], {
      find: fakeRegistry().find,
      openStore: async () => ({
        store: memoryCaptureStore(),
        anyStoredId: async () => null,
        close: async () => {},
      }),
      r2: () => null,
      localStorage: () => files,
      write: (line) => lines.push(line),
    });
    expect(lines[0]).toContain("complete: 1 stored");
    const id = `a${"0".repeat(63)}`;
    expect([...files.objects.keys()].toSorted()).toEqual([
      `documents/${id}.docx`,
      `private/documents/${id}.docx`,
    ]);
  });

  test("--local refuses a database whose files are not in the folder", async () => {
    const id = "c".repeat(64);
    const files = createMemoryStorage();
    const collect = () => {
      const registry = fakeRegistry();
      const result = runSourceCommand(["fake", "--collection", "a", "--local"], {
        find: registry.find,
        openStore: async () => ({
          store: memoryCaptureStore(),
          anyStoredId: async () => id,
          close: async () => {},
        }),
        r2: () => null,
        localStorage: () => files,
        write: () => {},
      });
      return { result, log: registry.log };
    };
    const refused = collect();
    await expect(refused.result).rejects.toThrow("Give a local run its own database");
    expect(refused.log).toEqual([]);
    await files.write(`private/documents/${id}.docx`, new Uint8Array(1));
    const accepted = collect();
    await accepted.result;
    expect(accepted.log).toContain("open");
  });

  test("--local refuses R2 credentials before it opens the database or a store", async () => {
    const refused = runSourceCommand(["fake", "--local"], {
      find: fakeRegistry().find,
      openStore: () => Promise.reject(new Error("opened the database")),
      r2: () => R2,
      storage: () => {
        throw new Error("opened R2");
      },
      localStorage: () => {
        throw new Error("opened the folder");
      },
    });
    await expect(refused).rejects.toThrow("--local needs the R2 credentials unset");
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
          return {
            store: memoryCaptureStore(),
            anyStoredId: async () => null,
            close: async () => {},
          };
        },
      }),
    ).rejects.toThrow("needs R2 credentials");
    expect(opened).toEqual([]);
  });
});

test("the lock uses a direct Neon host and preserves the rest of the database URL", () => {
  const direct = "postgres://worker@ep-test.us-east-2.aws.neon.tech/db?sslmode=require";
  expect(sourceLockUrl(direct.replace("ep-test.", "ep-test-pooler."))).toBe(direct);
  const other = "postgres://worker@db-pooler.example.com:5432/db?application_name=a-pooler.b";
  expect(sourceLockUrl(other)).toBe(other);
});

describe.skipIf(!testDatabaseUrl())("corpus run's capture store", () => {
  test("a manual run excludes a simultaneous refresh of the same source only", async () => {
    const url = testDatabaseUrl() ?? "";
    const first = await openPostgresStore("pmc", url);
    const registry = fakeRegistry();
    const refresh = () =>
      runSourceCommand(["fake", "--collection", "empty", "--refresh"], {
        find: registry.find,
        openStore: (source) => openPostgresStore(source, url),
        r2: () => R2,
        storage: () => createMemoryStorage(),
        write: () => {},
      });
    try {
      await expect(refresh()).rejects.toThrow("Another run of pmc is already active");
      expect(registry.log).toEqual([]);
      const other = await openPostgresStore("dataverse", url);
      await other.close();
    } finally {
      await first.close();
    }
    await refresh();
    expect(registry.log).toEqual(["open"]);
  });

  test("losing the lock session signals the worker to stop", async () => {
    const proxy = cuttableProxy(testDatabaseUrl() ?? "");
    const lost = Promise.withResolvers<void>();
    try {
      const worker = await openPostgresStore("dataverse", proxy.url, lost.resolve);
      try {
        proxy.cut();
        await lost.promise;
      } finally {
        await worker.close();
      }
    } finally {
      proxy.stop();
    }
  });

  test("gives up taking the lock when the database never answers", async () => {
    const proxy = cuttableProxy(testDatabaseUrl() ?? "");
    let losses = 0;
    try {
      void proxy.dropReplies();
      const opened = openPostgresStore("dataverse", proxy.url, () => losses++, {
        intervalMs: 20,
        timeoutMs: 200,
        openMs: 200,
      }).catch((err: unknown) => err);
      const result = await Promise.race([opened, Bun.sleep(3000).then(() => "still waiting")]);
      expect(isTransientDbError(result)).toBe(true);
      expect(losses).toBe(0);
    } finally {
      proxy.stop();
    }
  });

  test("a silent lock connection trips the heartbeat once, even if the socket closes later", async () => {
    const proxy = cuttableProxy(testDatabaseUrl() ?? "");
    const lost = Promise.withResolvers<void>();
    let losses = 0;
    try {
      const worker = await openPostgresStore(
        "dataverse",
        proxy.url,
        () => {
          losses++;
          lost.resolve();
        },
        { intervalMs: 20, timeoutMs: 200 },
      );
      try {
        await Bun.sleep(100);
        expect(losses).toBe(0);
        const dropped = proxy.dropReplies();
        const observed = await Promise.race([
          dropped.then(() => "heartbeat"),
          lost.promise.then(() => "lost"),
          Bun.sleep(1500).then(() => "no heartbeat"),
        ]);
        expect(observed).toBe("heartbeat");
        await lost.promise;
        proxy.cut();
        await Bun.sleep(40);
        expect(losses).toBe(1);
      } finally {
        await worker.close();
      }
    } finally {
      proxy.stop();
    }
  });

  test("normal shutdown cancels an unanswered heartbeat and releases the source", async () => {
    const url = testDatabaseUrl() ?? "";
    const proxy = cuttableProxy(url);
    let losses = 0;
    try {
      const worker = await openPostgresStore("dataverse", proxy.url, () => losses++, {
        intervalMs: 20,
        timeoutMs: 200,
      });
      try {
        await proxy.dropReplies();
      } finally {
        await worker.close();
      }
    } finally {
      proxy.stop();
    }
    const next = await openPostgresStore("dataverse", url);
    await next.close();
    await Bun.sleep(250);
    expect(losses).toBe(0);
  });

  test("opens on a database with the tables it needs, and names them on one without", async () => {
    const url = testDatabaseUrl() ?? "";
    const { store, close } = await openPostgresStore("pmc", url);
    expect(await store.interruptedCount("pmc", "none")).toBe(0);
    await close();

    const admin = new SQL({ url, max: 1 });
    const name = `corpus_run_bare_${process.pid}`;
    const bare = new URL(url);
    bare.pathname = `/${name}`;
    try {
      await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await admin.unsafe(`CREATE DATABASE ${name}`);
      await expect(openPostgresStore("pmc", bare.toString())).rejects.toThrow(
        "the database has no captures, removals, source_collections, pending_publications, upstream_deletions. Run 'corpus db migrate'.",
      );
    } finally {
      await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await admin.close();
    }
  });
});

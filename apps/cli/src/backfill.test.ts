import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CDX_FILTER_VERSION,
  type CrawlDeps,
  lambdaSource,
  ScrapeInterrupted,
  type ScrapeResult,
} from "@docx-corpus/scraper";
import { ConfigError, createDb, INTERRUPTED_PREFIX } from "@docx-corpus/shared";
import { failureReasonOf } from "@docx-corpus/shared/failure-reasons";
import { rows, text } from "@docx-corpus/shared/rows";
import { testDatabaseUrl } from "@docx-corpus/shared/test-database";
import { SQL } from "bun";
import {
  type BackfillDeps,
  type BackfillOptions,
  type BackfillScrapeDeps,
  type BackfillState,
  closingWhatItOpens,
  FAILURE_BACKOFF_MS,
  type FilterResult,
  failureBackoff,
  fileStateStore,
  filterCrawl,
  MAX_FAILURE_BACKOFF_MS,
  memoryStateStore,
  PASS_INTERVAL_MS,
  runBackfill,
  runBackfillLoop,
  type StateStore,
  scrapeCrawl,
  stopControl,
} from "./commands/backfill";

const testUrl = testDatabaseUrl() ?? "";

const CRAWLS = ["CC-MAIN-2026-12", "CC-MAIN-2026-08", "CC-MAIN-2026-04", "CC-MAIN-2025-51"];
const [NEWEST = "", SECOND = "", THIRD = "", OLDEST = ""] = CRAWLS;

interface HarnessOptions {
  crawls?: () => Promise<string[]>;
  filter?: (crawlId: string, call: number) => Promise<FilterResult>;
  scrape?: (
    crawlId: string,
    onStopSignal: (stop: () => void) => () => void,
  ) => Promise<ScrapeResult | void>;
  state?: StateStore;
  passesBeforeStop?: number;
}

function harness(options: HarnessOptions = {}) {
  const events: string[] = [];
  const sleeps: number[] = [];
  const lines: string[] = [];
  const errors: string[] = [];
  const filterCalls = new Map<string, number>();
  const stop = stopControl();
  const state = options.state ?? memoryStateStore();
  let clock = Date.UTC(2026, 11, 13);
  let passes = 0;
  const deps: BackfillDeps = {
    listCrawls: options.crawls ?? (async () => [...CRAWLS]),
    async filter(crawlId) {
      events.push(`filter ${crawlId}`);
      const call = (filterCalls.get(crawlId) ?? 0) + 1;
      filterCalls.set(crawlId, call);
      return options.filter ? options.filter(crawlId, call) : { shards: 3, missing: 0 };
    },
    async scrape(crawlId, onStopSignal) {
      events.push(`scrape ${crawlId}`);
      return (await options.scrape?.(crawlId, onStopSignal)) ?? scraped();
    },
    state,
    stop,
    async sleep(ms) {
      sleeps.push(ms);
      clock += ms;
      if (ms === PASS_INTERVAL_MS && ++passes >= (options.passesBeforeStop ?? 1)) stop.stop();
    },
    now: () => clock,
    log: (line) => lines.push(line),
    logError: (line) => errors.push(line),
  };
  const run = (runOptions: BackfillOptions = {}) => runBackfillLoop(runOptions, deps);
  return { deps, events, sleeps, lines, errors, stop, state, run };
}

const scraped = (retryable = 0): ScrapeResult => ({
  saved: 1,
  skipped: 0,
  failed: retryable,
  retryable,
});

const steps = (...crawls: string[]) => crawls.flatMap((id) => [`filter ${id}`, `scrape ${id}`]);
const completedIds = async (state: StateStore) => Object.keys((await state.load()).completed);

const dirs: string[] = [];
async function tempDir() {
  const dir = await mkdtemp(join(tmpdir(), "backfill-test-"));
  dirs.push(dir);
  return dir;
}
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("runBackfillLoop", () => {
  test("filters and then scrapes every crawl, newest first, and records each one complete", async () => {
    const { run, events, state, lines } = harness();
    expect(await run({ once: true })).toBe("complete");
    expect(events).toEqual(steps(...CRAWLS));
    const { completed } = await state.load();
    expect(Object.keys(completed)).toEqual(CRAWLS);
    expect(completed[NEWEST]).toEqual({
      filterVersion: CDX_FILTER_VERSION,
      completedAt: "2026-12-13T00:00:00.000Z",
    });
    expect(lines).toContain(
      `2026-12-13T00:00:00.000Z backfill: ${NEWEST} complete in 0s: 3 CDX shards filtered, scraped`,
    );
    expect(lines.at(-1)).toBe(
      "2026-12-13T00:00:00.000Z backfill: pass 1 done: 4 completed, 0 incomplete, 0 failed, " +
        "0 already complete",
    );
  });

  test("skips crawls recorded complete under the current filter version and redoes older ones", async () => {
    const state = memoryStateStore();
    await state.save({
      completed: {
        [NEWEST]: { filterVersion: CDX_FILTER_VERSION, completedAt: "2026-12-01T00:00:00.000Z" },
        [SECOND]: {
          filterVersion: CDX_FILTER_VERSION - 1,
          completedAt: "2026-01-01T00:00:00.000Z",
        },
        [OLDEST]: { filterVersion: CDX_FILTER_VERSION, completedAt: "2026-12-01T00:00:00.000Z" },
      },
    });
    const { run, events } = harness({ state });
    expect(await run({ once: true })).toBe("complete");
    expect(events).toEqual(steps(SECOND, THIRD));
    expect((await state.load()).completed[SECOND]?.filterVersion).toBe(CDX_FILTER_VERSION);
  });

  test("resumes from the state file after a restart, redoing only crawls that did not complete", async () => {
    const path = join(await tempDir(), "nested", "state.json");
    const first = harness({
      state: fileStateStore(path),
      scrape: async (crawlId) => {
        if (crawlId === THIRD) throw new Error("3 records were not fetched");
      },
    });
    expect(await first.run({ once: true })).toBe("failed");
    expect(first.events).toEqual(steps(...CRAWLS));

    const second = harness({ state: fileStateStore(path) });
    expect(await second.run({ once: true })).toBe("complete");
    expect(second.events).toEqual(steps(THIRD));
    expect(await completedIds(fileStateStore(path))).toEqual([NEWEST, SECOND, OLDEST, THIRD]);
    expect(await readdir(join(path, ".."))).toEqual(["state.json"]);
  });

  test("a state file it cannot write stops the run before the first crawl", async () => {
    const dir = await tempDir();
    await Bun.write(join(dir, "file"), "");
    const { run, events } = harness({ state: fileStateStore(join(dir, "file", "state.json")) });
    const err = await run({ once: true }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConfigError);
    expect(String(err)).toContain("The backfill state cannot be saved");
    expect(events).toEqual([]);
  });

  test("a save that fails after the start is logged, and the run goes on", async () => {
    const saved = memoryStateStore();
    let saves = 0;
    const state: StateStore = {
      load: saved.load,
      async save(next) {
        if (++saves === 2) throw new Error("ENOSPC: no space left on device");
        await saved.save(next);
      },
    };
    const { run, events, errors } = harness({ state });
    expect(await run({ once: true })).toBe("complete");
    expect(events).toEqual(steps(...CRAWLS));
    expect(await completedIds(saved)).toEqual(CRAWLS);
    expect(errors).toEqual([
      "2026-12-13T00:00:00.000Z backfill: saving the backfill state failed: ENOSPC: no space " +
        `left on device. ${NEWEST} counts as complete for this run, but a restart before the ` +
        "next successful save does it again.",
    ]);
  });

  test("a crawl left with missing shards is not scraped or recorded, and is retried next pass", async () => {
    const { run, events, sleeps, state, errors } = harness({
      passesBeforeStop: 2,
      filter: async (crawlId, call) => ({
        shards: 3,
        missing: crawlId === SECOND && call === 1 ? 2 : 0,
      }),
    });
    expect(await run()).toBe("stopped");
    expect(events).toEqual([
      ...steps(NEWEST),
      `filter ${SECOND}`,
      ...steps(THIRD, OLDEST),
      ...steps(SECOND),
    ]);
    expect(sleeps).toEqual([FAILURE_BACKOFF_MS, PASS_INTERVAL_MS, PASS_INTERVAL_MS]);
    expect(await completedIds(state)).toEqual([NEWEST, THIRD, OLDEST, SECOND]);
    expect(errors).toEqual([
      `2026-12-13T00:00:00.000Z backfill: ${SECOND} failed after 0s: 2 of 3 CDX shards are ` +
        "still missing after filtering, so it was not scraped. It is retried next pass.",
    ]);
  });

  test("a failed filter or scrape backs off longer with each failure in a row and goes on", async () => {
    const { run, events, sleeps, state } = harness({
      filter: async (crawlId) => {
        if (crawlId === NEWEST) throw new Error("cc-index.paths.gz returned 503");
        return { shards: 3, missing: 0 };
      },
      scrape: async (crawlId) => {
        if (crawlId === SECOND) throw new Error("CDX stream failed");
      },
    });
    expect(await run({ once: true })).toBe("failed");
    expect(events).toEqual([`filter ${NEWEST}`, ...steps(SECOND, THIRD, OLDEST)]);
    expect(sleeps).toEqual([FAILURE_BACKOFF_MS, 2 * FAILURE_BACKOFF_MS]);
    expect(await completedIds(state)).toEqual([THIRD, OLDEST]);
  });

  test("each pass starts its backoff over, since the sleep between passes is longer", async () => {
    const { run, sleeps } = harness({
      passesBeforeStop: 2,
      crawls: async () => [NEWEST, SECOND],
      scrape: async () => {
        throw new Error("CDX stream failed");
      },
    });
    expect(await run()).toBe("stopped");
    expect(sleeps).toEqual([
      FAILURE_BACKOFF_MS,
      PASS_INTERVAL_MS,
      FAILURE_BACKOFF_MS,
      PASS_INTERVAL_MS,
    ]);
  });

  test("a crawl left with records that failed for a retryable reason is not recorded, and is scraped again next pass", async () => {
    let calls = 0;
    const { run, events, sleeps, state, errors, lines } = harness({
      passesBeforeStop: 2,
      crawls: async () => [NEWEST, SECOND],
      scrape: async (crawlId) => (crawlId === NEWEST && ++calls === 1 ? scraped(2) : undefined),
    });
    expect(await run()).toBe("stopped");
    expect(events).toEqual([...steps(NEWEST, SECOND), ...steps(NEWEST)]);
    expect(sleeps).toEqual([FAILURE_BACKOFF_MS, PASS_INTERVAL_MS, PASS_INTERVAL_MS]);
    expect(await completedIds(state)).toEqual([SECOND, NEWEST]);
    expect(errors).toEqual([
      `2026-12-13T00:00:00.000Z backfill: ${NEWEST} is incomplete after 0s: 2 records failed ` +
        "for a reason that may pass, such as Common Crawl throttling. It is retried next pass.",
    ]);
    expect(lines).toContain(
      "2026-12-13T00:01:00.000Z backfill: pass 1 done: 1 completed, " +
        `1 incomplete (${NEWEST}), 0 failed, 0 already complete`,
    );
  });

  test("an incomplete crawl fails a --once run; records that failed for good do not", async () => {
    const incomplete = harness({ scrape: async () => scraped(1) });
    expect(await incomplete.run({ once: true })).toBe("failed");
    expect(await completedIds(incomplete.state)).toEqual([]);

    const permanent = harness({
      scrape: async () => ({ saved: 0, skipped: 0, failed: 3, retryable: 0 }),
    });
    expect(await permanent.run({ once: true })).toBe("complete");
    expect(await completedIds(permanent.state)).toEqual(CRAWLS);
  });

  test("the backoff after failures in a row doubles up to its cap", () => {
    expect([1, 2, 3, 4, 5, 6, 7].map(failureBackoff)).toEqual([
      60_000, 120_000, 240_000, 480_000, 960_000, 1_800_000, 1_800_000,
    ]);
    expect(MAX_FAILURE_BACKOFF_MS).toBe(1_800_000);
  });

  test.each([
    ["listing crawls", { crawls: () => Promise.reject(new ConfigError("bad")) }, []],
    [
      "filtering",
      {
        filter: async (crawlId: string) => {
          if (crawlId === SECOND) throw new ConfigError("bad");
          return { shards: 3, missing: 0 };
        },
      },
      [...steps(NEWEST), `filter ${SECOND}`],
    ],
    [
      "scraping",
      {
        scrape: async (crawlId: string) => {
          if (crawlId === SECOND) throw new ConfigError("bad");
        },
      },
      steps(NEWEST, SECOND),
    ],
  ])("a configuration error while %s stops the whole run", async (_, options, expected) => {
    const { run, events, state, sleeps } = harness(options);
    await expect(run()).rejects.toBeInstanceOf(ConfigError);
    expect(events).toEqual(expected);
    expect(sleeps).toEqual([]);
    expect(await completedIds(state)).toEqual(expected.length > 0 ? [NEWEST] : []);
  });

  test("--from starts the first pass at that crawl, and later passes cover every crawl", async () => {
    const { run, events } = harness({ passesBeforeStop: 2 });
    expect(await run({ from: THIRD })).toBe("stopped");
    expect(events).toEqual([...steps(THIRD, OLDEST), ...steps(NEWEST, SECOND)]);
  });

  test("--from a crawl Common Crawl does not list is a configuration error", async () => {
    const { run, events } = harness();
    await expect(run({ from: "CC-MAIN-1999-01", once: true })).rejects.toThrow(
      "--from CC-MAIN-1999-01 is not a crawl Common Crawl lists",
    );
    expect(events).toEqual([]);
  });

  test("without --once, sleeps between passes and picks up a crawl Common Crawl added", async () => {
    const lists = [CRAWLS.slice(1), CRAWLS];
    const { run, events, sleeps } = harness({
      passesBeforeStop: 2,
      crawls: async () => lists.shift() ?? CRAWLS,
    });
    expect(await run()).toBe("stopped");
    expect(events).toEqual([...steps(SECOND, THIRD, OLDEST), ...steps(NEWEST)]);
    expect(sleeps).toEqual([PASS_INTERVAL_MS, PASS_INTERVAL_MS]);
  });

  test("a failed crawl list is retried after a backoff, but ends a --once run", async () => {
    let calls = 0;
    const flaky = async () => {
      if (++calls === 1) throw new Error("collinfo.json returned 502");
      return [NEWEST];
    };
    const { run, events, sleeps } = harness({ crawls: flaky });
    expect(await run()).toBe("stopped");
    expect(events).toEqual(steps(NEWEST));
    expect(sleeps).toEqual([FAILURE_BACKOFF_MS, PASS_INTERVAL_MS]);

    calls = 0;
    const once = harness({ crawls: flaky });
    await expect(once.run({ once: true })).rejects.toThrow("collinfo.json returned 502");
  });

  test("a stop during a scrape reaches the scrape, and no further crawl starts", async () => {
    let scrapeStopped = false;
    const { run, events, state, stop } = harness({
      scrape: async (_, onStopSignal) => {
        onStopSignal(() => {
          scrapeStopped = true;
        });
        stop.stop();
        throw new ScrapeInterrupted("Stopped. Records in flight finished and were recorded.");
      },
    });
    expect(await run()).toBe("stopped");
    expect(scrapeStopped).toBe(true);
    expect(events).toEqual(steps(NEWEST));
    expect(await completedIds(state)).toEqual([]);
  });

  test("a stop during filtering leaves the filter's invocations to finish and scrapes nothing", async () => {
    const { run, events, stop } = harness({
      filter: () => {
        setTimeout(() => stop.stop(), 1);
        return new Promise(() => {});
      },
    });
    expect(await run()).toBe("stopped");
    expect(events).toEqual([`filter ${NEWEST}`]);
  });

  test("a stop that comes before the scrape subscribes still reaches it", () => {
    const stop = stopControl();
    stop.stop();
    let reached = false;
    stop.onStop(() => {
      reached = true;
    });
    expect(reached).toBe(true);
  });
});

describe("closingWhatItOpens", () => {
  function opener() {
    const closed: string[] = [];
    const open = async (url: string) => ({
      close: async () => {
        closed.push(url);
      },
    });
    return { open, closed };
  }

  test("closes every client the run opened once the run finishes", async () => {
    const { open, closed } = opener();
    const result = await closingWhatItOpens(open, async (openDb) => {
      await openDb("postgres://a");
      await openDb("postgres://b");
      expect(closed).toEqual([]);
      return "scraped";
    });
    expect(result).toBe("scraped");
    expect(closed).toEqual(["postgres://a", "postgres://b"]);
  });

  test("closes them when the run fails too, and rethrows its error", async () => {
    const { open, closed } = opener();
    const run = closingWhatItOpens(open, async (openDb) => {
      await openDb("postgres://a");
      throw new ScrapeInterrupted("Stopped.");
    });
    await expect(run).rejects.toBeInstanceOf(ScrapeInterrupted);
    expect(closed).toEqual(["postgres://a"]);
  });
});

describe("fileStateStore", () => {
  test("starts empty when the file does not exist", async () => {
    const store = fileStateStore(join(await tempDir(), "state.json"));
    expect(await store.load()).toEqual({ completed: {} });
  });

  test("a save that cannot replace the file leaves no partial file behind", async () => {
    const dir = await tempDir();
    const path = join(dir, "state.json");
    await mkdir(join(path, "in-the-way"), { recursive: true });
    await expect(fileStateStore(path).save({ completed: {} })).rejects.toThrow();
    expect(await readdir(dir)).toEqual(["state.json"]);
  });

  test("refuses a file that is not a backfill state file", async () => {
    const dir = await tempDir();
    for (const [name, text] of [
      ["broken.json", "{"],
      ["wrong.json", JSON.stringify({ completed: { [NEWEST]: { filterVersion: "2" } } })],
    ] as const) {
      await Bun.write(join(dir, name), text);
      await expect(fileStateStore(join(dir, name)).load()).rejects.toBeInstanceOf(ConfigError);
    }
  });
});

describe("runBackfill", () => {
  async function withEnv(env: Record<string, string | undefined>, run: () => Promise<void>) {
    const saved = Object.keys(env).map((k) => [k, process.env[k]] as const);
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    try {
      await run();
    } finally {
      for (const [k, v] of saved) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  }

  test("rejects a --from that is not a crawl ID before reading any config", async () => {
    await expect(runBackfill(["--from", "../CC-MAIN-2026-08"])).rejects.toThrow(
      new ConfigError('--from got an invalid crawl ID "../CC-MAIN-2026-08"'),
    );
  });

  test("refuses an R2_ENDPOINT, since the Lambdas write to their own bucket", async () => {
    await withEnv(
      {
        DATABASE_URL: "postgres://unused",
        R2_ACCESS_KEY_ID: "key",
        R2_SECRET_ACCESS_KEY: "secret",
        R2_ENDPOINT: "http://localhost:9000",
      },
      async () => {
        await expect(runBackfill(["--once"])).rejects.toThrow("unset R2_ENDPOINT to backfill");
      },
    );
  });

  test("refuses to start without R2 credentials", async () => {
    await withEnv(
      {
        DATABASE_URL: "postgres://unused",
        CLOUDFLARE_ACCOUNT_ID: undefined,
        R2_ACCESS_KEY_ID: undefined,
        R2_SECRET_ACCESS_KEY: undefined,
        R2_ENDPOINT: undefined,
      },
      async () => {
        await expect(runBackfill(["--once"])).rejects.toThrow("backfill needs R2 credentials");
      },
    );
  });

  test.each([
    ["complete", 0],
    ["failed", 1],
    ["stopped", 130],
  ] as const)("runs the loop with the flags given and exits for a %s run", async (result, code) => {
    const path = join(await tempDir(), "state.json");
    const runs: { options: BackfillOptions; state: BackfillState }[] = [];
    class Exited extends Error {}
    await withEnv(
      {
        DATABASE_URL: "postgres://unused",
        CLOUDFLARE_ACCOUNT_ID: "account",
        R2_ACCESS_KEY_ID: "key",
        R2_SECRET_ACCESS_KEY: "secret",
        R2_ENDPOINT: undefined,
      },
      async () => {
        const exited = await runBackfill(["--once", "--from", NEWEST, "--state", path], {
          loop: async (options, deps) => {
            await deps.state.save({
              completed: { [NEWEST]: { filterVersion: 1, completedAt: "2026-12-13T00:00:00Z" } },
            });
            runs.push({ options, state: await fileStateStore(path).load() });
            return result;
          },
          exit: (exitCode) => {
            throw new Exited(String(exitCode));
          },
        }).catch((e: unknown) => e);
        expect(exited).toEqual(new Exited(String(code)));
      },
    );
    expect(runs).toEqual([
      {
        options: { from: NEWEST, once: true },
        state: {
          completed: { [NEWEST]: { filterVersion: 1, completedAt: "2026-12-13T00:00:00Z" } },
        },
      },
    ]);
  });

  test("rejects a concurrency that is not a positive integer", async () => {
    await expect(runBackfill(["--filter-concurrency", "0"])).rejects.toThrow(
      "--filter-concurrency must be a positive integer",
    );
  });
});

describe("filterCrawl", () => {
  const shard = (n: number) => `cc-index/collections/C/indexes/cdx-0000${n}.gz`;

  test("filters the missing shards and reports how many are still missing", async () => {
    const present = new Set(["cdx-filtered/v2/C/cdx-00001.jsonl"]);
    const deps: CrawlDeps = {
      fetch: async () =>
        new Response(Bun.gzipSync(new TextEncoder().encode([0, 1, 2].map(shard).join("\n")))),
      listObjects: async () => [...present].map((key) => ({ key, size: 1 })),
    };
    const invoked: string[] = [];
    const filter = filterCrawl(
      deps,
      async ({ cdxPath, crawlId }) => {
        invoked.push(cdxPath);
        if (cdxPath === shard(2)) throw new Error("throttled");
        const outputKey = `cdx-filtered/v2/${crawlId}/cdx-00000.jsonl`;
        present.add(outputKey);
        return {
          filterVersion: CDX_FILTER_VERSION,
          cdxPath,
          outputKey,
          records: 2,
          docx: 1,
          ooxml: 1,
          invalid: 0,
        };
      },
      2,
    );
    expect(await filter("C")).toEqual({ shards: 3, missing: 1 });
    expect(invoked).toContain(shard(0));
    expect(invoked).not.toContain(shard(1));
  });
});

describe.skipIf(!testUrl)("backfill with the real scraper and a stub cc-fetch Lambda", () => {
  const CRAWL = "CC-MAIN-2026-12";
  const URL = "https://throttled.example/backfill.docx";
  const SHA = "b".repeat(64);
  const STAGED = `incoming/${SHA}/00000000-0000-0000-0000-000000000001.docx`;
  const THROTTLED = {
    status: "fetch_failed",
    error: "S3 GetObject failed after 6 attempts: SlowDown: Please reduce your request rate.",
  };
  const STAGED_RESULT = { status: "staged", sha256: SHA, sizeBytes: 10, stagingKey: STAGED };
  const config = {
    crawl: { id: "", concurrency: 1, rateLimitRps: 1, maxRps: 1, minRps: 1, timeoutMs: 1000 },
    storage: { localPath: "/nonexistent" },
    database: { url: testUrl },
    r2: { accountId: "test", accessKeyId: "test", secretAccessKey: "test", bucket: "bucket" },
  };
  let sql: SQL | undefined;
  const db = () => (sql ??= new SQL({ url: testUrl }));
  afterAll(async () => {
    await db()`DELETE FROM documents WHERE source_url = ${URL}`;
    await sql?.close();
  });

  function scrapeDeps(respond: (call: number) => object) {
    const invoked: string[] = [];
    const opened: string[] = [];
    const deps: BackfillScrapeDeps = {
      createDb: async (url) => {
        opened.push(url);
        return createDb(url);
      },
      createStorage: () => ({
        read: async () => null,
        write: async () => {},
        writeIfNotExists: async () => true,
        exists: async () => false,
        copy: async () => false,
        delete: async () => {},
      }),
      createSource: () =>
        lambdaSource({
          invoke: async ({ records }) => ({
            results: records.map(({ url }) => {
              invoked.push(url);
              return { url, ...respond(invoked.length) };
            }),
          }),
          staging: { promote: async () => true, drop: async () => {} },
          invocations: 1,
          lingerMs: 1,
        }),
      streamCdx: async function* () {
        yield {
          url: URL,
          mime: "",
          status: "200",
          digest: "",
          length: 50,
          offset: 100,
          filename: `crawl-data/${CRAWL}/segments/1/warc/f.warc.gz`,
        };
      },
      crawlCompleteness: async () => ({
        crawlId: CRAWL,
        status: "complete",
        expected: [],
        present: [],
        missing: [],
      }),
      generateManifest: async () => null,
    };
    return { deps, invoked, opened };
  }

  test("a one-record crawl throttled on the first pass is fetched again and completed on the next", async () => {
    await db()`DELETE FROM documents WHERE source_url = ${URL}`;
    const { deps, invoked } = scrapeDeps((call) => (call === 1 ? THROTTLED : STAGED_RESULT));
    const { run, state, errors } = harness({
      passesBeforeStop: 2,
      crawls: async () => [CRAWL],
      scrape: scrapeCrawl(config, { region: "us-east-1", invocations: 1 }, deps),
    });

    expect(await run()).toBe("stopped");
    expect(invoked).toEqual([URL, URL]);
    expect(errors).toEqual([
      `2026-12-13T00:00:00.000Z backfill: ${CRAWL} is incomplete after 0s: 1 record failed for ` +
        "a reason that may pass, such as Common Crawl throttling. It is retried next pass.",
    ]);
    expect(await completedIds(state)).toEqual([CRAWL]);
    const statuses = rows(
      "statuses",
      { status: text },
      await db()`SELECT status FROM documents WHERE source_url = ${URL}`,
    );
    expect(statuses).toEqual([{ status: "uploaded" }]);
  });

  test("a crawl whose record is not a docx is complete and not fetched again", async () => {
    await db()`DELETE FROM documents WHERE source_url = ${URL}`;
    const { deps, invoked, opened } = scrapeDeps(() => ({
      status: "invalid",
      sizeBytes: 50,
      error: "File too small to be valid docx",
    }));
    const { run, state } = harness({
      crawls: async () => [CRAWL],
      scrape: scrapeCrawl(config, { region: "us-east-1", invocations: 1 }, deps),
    });

    expect(await run({ once: true })).toBe("complete");
    expect(await completedIds(state)).toEqual([CRAWL]);
    await state.save({ completed: {} });
    expect(await run({ once: true })).toBe("complete");
    expect(invoked).toEqual([URL]);
    expect(opened).toEqual([testUrl, testUrl]);
  });

  describe.each([
    {
      refusal: "a 403",
      earlier: "WARC fetch HTTP 403",
      error: "S3 GetObject failed after 1 attempts: AccessDenied: Access Denied",
      reason: "warc_forbidden",
      settled: "warc_forbidden_again",
    },
    {
      refusal: "a missing WARC file",
      earlier: "WARC fetch failed: 404 Not Found",
      error: "S3 GetObject failed after 1 attempts: NoSuchKey: The specified key does not exist.",
      reason: "warc_not_found",
      settled: "warc_not_found_again",
    },
  ])("$refusal that cc-fetch returns again", ({ earlier, error, reason, settled }) => {
    const REFUSED = { status: "fetch_failed", error, reason };
    const failure = async () =>
      rows(
        "failure",
        { id: text, error_message: text },
        await db()`
          SELECT id, error_message FROM documents WHERE source_url = ${URL} ORDER BY id COLLATE "C"
        `,
      ).map((row) => ({ id: row.id, code: failureReasonOf(row.error_message, null) }));
    const scopedId = new Bun.CryptoHasher("sha256").update(URL + CRAWL).digest("hex");

    test("settles a record an earlier scrape left failed, so the crawl completes and no pass fetches it again", async () => {
      await db()`DELETE FROM documents WHERE source_url = ${URL}`;
      await db()`
        INSERT INTO documents (id, source_url, crawl_id, status, error_message)
        VALUES (${`failed-${scopedId}`}, ${URL}, ${CRAWL}, 'failed', ${earlier})
      `;
      const { deps, invoked } = scrapeDeps(() => REFUSED);
      const { run, state } = harness({
        crawls: async () => [CRAWL],
        scrape: scrapeCrawl(config, { region: "us-east-1", invocations: 1 }, deps),
      });

      expect(await run({ once: true })).toBe("complete");
      expect(await failure()).toEqual([{ id: `failed-${scopedId}`, code: settled }]);
      await state.save({ completed: {} });
      expect(await run({ once: true })).toBe("complete");
      expect(invoked).toEqual([URL]);
    });

    test("fetches a record refused on its first fetch once more, then settles it", async () => {
      await db()`DELETE FROM documents WHERE source_url = ${URL}`;
      const { deps, invoked } = scrapeDeps(() => REFUSED);
      const { run, state } = harness({
        crawls: async () => [CRAWL],
        scrape: scrapeCrawl(config, { region: "us-east-1", invocations: 1 }, deps),
      });

      expect(await run({ once: true })).toBe("failed");
      expect(await failure()).toEqual([{ id: `failed-${scopedId}`, code: reason }]);
      expect(await run({ once: true })).toBe("complete");
      expect(await failure()).toEqual([{ id: `failed-${scopedId}`, code: settled }]);
      await state.save({ completed: {} });
      expect(await run({ once: true })).toBe("complete");
      expect(invoked).toEqual([URL, URL]);
    });

    test("settles a record refused twice after an earlier pass timed out on it", async () => {
      await db()`DELETE FROM documents WHERE source_url = ${URL}`;
      const { deps, invoked } = scrapeDeps((call) => {
        if (call === 1)
          throw new Error("cc-fetch Lambda failed: Task timed out after 300.00 seconds");
        return REFUSED;
      });
      const { run, state } = harness({
        crawls: async () => [CRAWL],
        scrape: scrapeCrawl(config, { region: "us-east-1", invocations: 1 }, deps),
      });
      const interrupted = {
        id: `${INTERRUPTED_PREFIX}${scopedId}`,
        code: "source_unavailable" as const,
      };

      expect(await run({ once: true })).toBe("failed");
      expect(await failure()).toEqual([interrupted]);
      expect(await run({ once: true })).toBe("failed");
      expect(await failure()).toEqual([{ id: `failed-${scopedId}`, code: reason }, interrupted]);
      expect(await run({ once: true })).toBe("complete");
      expect(await failure()).toEqual([{ id: `failed-${scopedId}`, code: settled }, interrupted]);
      await state.save({ completed: {} });
      expect(await run({ once: true })).toBe("complete");
      expect(invoked).toEqual([URL, URL, URL]);
    });
  });

  test("an Unknown error cc-fetch reports as HTTP 400 after a 403 leaves the crawl to retry it", async () => {
    const scopedId = new Bun.CryptoHasher("sha256").update(URL + CRAWL).digest("hex");
    await db()`DELETE FROM documents WHERE source_url = ${URL}`;
    await db()`
      INSERT INTO documents (id, source_url, crawl_id, status, error_message)
      VALUES (${`failed-${scopedId}`}, ${URL}, ${CRAWL}, 'failed', 'WARC fetch HTTP 403')
    `;
    const { deps, invoked } = scrapeDeps(() => ({
      status: "fetch_failed",
      error: "S3 GetObject failed after 1 attempts: Unknown: UnknownError",
      reason: "warc_http_error",
      httpStatus: 400,
    }));
    const { run } = harness({
      crawls: async () => [CRAWL],
      scrape: scrapeCrawl(config, { region: "us-east-1", invocations: 1 }, deps),
    });

    expect(await run({ once: true })).toBe("failed");
    expect(await run({ once: true })).toBe("failed");
    expect(invoked).toEqual([URL, URL]);
  });
});

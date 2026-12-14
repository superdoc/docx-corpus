import { describe, expect, spyOn, test } from "bun:test";
import { EventEmitter } from "node:events";
import { ConfigError, createDb, type DbClient, isTransientDbError } from "@docx-corpus/shared";
import { failureReasonOf } from "@docx-corpus/shared/failure-reasons";
import { SQL } from "bun";
import { ccFetchInvoker, lambdaSource } from "./commoncrawl/cc-fetch";
import type { CdxRecord } from "./commoncrawl/cdx-filter-protocol";
import type { CrawlCompleteness } from "./commoncrawl/crawls";
import type { Config } from "./config";
import { createRateLimiter } from "./rate-limiter";
import {
  processRecord,
  processStopSignals,
  type ScrapeDeps,
  ScrapeInterrupted,
  scrape,
} from "./scraper";
import { type FetchWarcRecord, httpsSource, SourceError } from "./source";
import { cuttableProxy, testDatabaseUrl } from "@docx-corpus/shared/test-database";
import { docxBytes } from "./test-zip";

const r2 = { accountId: "test", accessKeyId: "test", secretAccessKey: "test", bucket: "bucket" };
const config: Config = {
  crawl: { id: "", concurrency: 1, rateLimitRps: 1, maxRps: 1, minRps: 1, timeoutMs: 1000 },
  storage: { localPath: "/nonexistent" },
  database: { url: "postgres://unused" },
  r2,
};

const record = (url: string): CdxRecord => ({
  url,
  mime: "",
  status: "200",
  digest: "",
  length: 1,
  offset: 0,
  filename: "f",
});

const completeness = (status: CrawlCompleteness["status"]): CrawlCompleteness => ({
  crawlId: "C",
  status,
  expected: ["cdx-00000", "cdx-00001"],
  present: status === "partial" ? ["cdx-00000"] : [],
  missing: status === "partial" ? ["cdx-00001"] : [],
});

function fakeDeps(
  overrides: Partial<ScrapeDeps> & {
    processedUrls?: string[];
    permanentUrls?: string[];
    db?: Partial<Awaited<ReturnType<ScrapeDeps["createDb"]>>>;
  } = {},
) {
  const outcomes: Parameters<DbClient["recordOutcome"]>[0][] = [];
  const duplicates: string[] = [];
  const calls = { createDb: 0, manifest: 0, duplicates, outcomes };
  const md5 = (url: string) => new Bun.CryptoHasher("md5").update(url).digest("hex");
  const processed = new Set((overrides.processedUrls ?? []).map(md5));
  const permanent = new Set((overrides.permanentUrls ?? []).map(md5));
  const deps: ScrapeDeps = {
    createDb: async () => {
      calls.createDb++;
      return {
        recordOutcome: async (doc) => {
          outcomes.push(doc);
        },
        getDocument: async () => null,
        findRemoved: async () => null,
        getProcessedUrlHashes: async () => new Set(processed),
        getPermanentlyFailedUrlHashes: async () => permanent,
        getUrlsForCrawl: async () => new Set(),
        getFetchFailures: async () => new Map(),
        upsertDuplicateBatch: async (batch) => {
          calls.duplicates.push(...batch.map((d) => d.sourceUrl));
        },
        ...overrides.db,
      };
    },
    createStorage: () => ({
      read: async () => null,
      write: async () => {},
      writeIfNotExists: async () => true,
      exists: async () => false,
      copy: async () => false,
      delete: async () => {},
    }),
    createSource: (storage) => httpsSource(storage, 1),
    streamCdx: async function* () {},
    crawlCompleteness: async () => completeness("complete"),
    generateManifest: async () => {
      calls.manifest++;
      return null;
    },
    ...overrides,
  };
  return { deps, calls };
}

const options = { config, crawlIds: ["C"], version: "test" };

async function selectRows(query: Promise<unknown>): Promise<unknown[]> {
  const rows = await query;
  if (!Array.isArray(rows)) throw new Error("Query did not return rows");
  return Array.from<unknown>(rows);
}

describe("scrape", () => {
  test("refuses a partially filtered crawl before touching the database", async () => {
    const { deps, calls } = fakeDeps({ crawlCompleteness: async () => completeness("partial") });
    await expect(scrape(options, deps)).rejects.toThrow(
      "C is partially filtered (1 of 2 CDX shards missing)",
    );
    expect(calls.createDb).toBe(0);
  });

  test("refuses an unfiltered crawl even with --allow-partial", async () => {
    const { deps } = fakeDeps({ crawlCompleteness: async () => completeness("unfiltered") });
    await expect(scrape({ ...options, allowPartial: true }, deps)).rejects.toThrow(
      "C has not been filtered",
    );
  });

  test("scrapes a partially filtered crawl with --allow-partial", async () => {
    const { deps, calls } = fakeDeps({ crawlCompleteness: async () => completeness("partial") });
    await scrape({ ...options, allowPartial: true }, deps);
    expect(calls.manifest).toBe(1);
  });

  test("malformed CDX lines are skipped, counted and do not block the manifest", async () => {
    const { deps, calls } = fakeDeps({
      streamCdx: async function* (_r2, _crawlId, onInvalid) {
        onInvalid();
        onInvalid();
        yield* [];
      },
    });
    const written: string[] = [];
    const write = spyOn(console, "log").mockImplementation((line: string) => {
      written.push(line);
    });
    try {
      await scrape(options, deps);
    } finally {
      write.mockRestore();
    }
    expect(calls.manifest).toBe(1);
    expect(written.join("")).toContain("Bad CDX    2 lines skipped");
  });

  test("a failed save leaves a retryable outcome and fails the run without publishing", async () => {
    const url = "https://a.example/x.docx";
    const { deps, calls } = fakeDeps({
      streamCdx: async function* () {
        yield record(url);
      },
      createSource: () => ({
        concurrency: 1,
        fetch: async () => ({
          kind: "docx",
          sha256: "a".repeat(64),
          sizeBytes: 1024,
          save: async () => {
            throw new Error("write unavailable");
          },
          discard: async () => {},
        }),
      }),
    });
    await expect(scrape(options, deps)).rejects.toThrow("write unavailable");
    expect(calls.manifest).toBe(0);
    expect(calls.outcomes).toHaveLength(1);
    expect(calls.outcomes[0]).toMatchObject({
      status: "failed",
      source_url: url,
      crawl_id: "C",
      error_message: "R2 upload failed: write unavailable",
      is_valid_docx: true,
    });
    expect(calls.outcomes[0]?.id).toStartWith("failed-");
  });

  test("R2 refusing the keys on save stops the run without marking the record failed", async () => {
    const { deps, calls } = fakeDeps({
      streamCdx: async function* () {
        yield record("https://a.example/x.docx");
      },
      createSource: () => ({
        concurrency: 1,
        fetch: async () => ({
          kind: "docx",
          sha256: "a".repeat(64),
          sizeBytes: 1024,
          save: async () => {
            throw Object.assign(new Error("UnknownError"), {
              name: "Unknown",
              $metadata: { httpStatusCode: 403 },
            });
          },
          discard: async () => {},
        }),
      }),
    });
    const err = await scrape(options, deps).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConfigError);
    expect(String(err)).toContain(`R2 refused the upload of ${"a".repeat(64)}: HTTP 403.`);
    expect(calls.manifest).toBe(0);
    expect(calls.outcomes).toEqual([]);
  });

  test("leaves the manifest alone when asked to", async () => {
    const { deps, calls } = fakeDeps({
      streamCdx: async function* () {
        yield record("https://a.example/x.docx");
      },
      createSource: () => ({
        concurrency: 1,
        fetch: async () => ({ kind: "invalid", sizeBytes: 1, error: "too small" }),
      }),
    });
    await scrape({ ...options, skipManifest: true }, deps);
    expect(calls.manifest).toBe(0);
  });

  describe("a store R2 fails with a transient error", () => {
    const r2Internal = () =>
      Object.assign(new Error("We encountered an internal error. Please try again."), {
        name: "InternalError",
        $metadata: { httpStatusCode: 500 },
      });
    const docxSource =
      (
        save: (url: string) => Promise<boolean>,
        discarded: string[] = [],
      ): ScrapeDeps["createSource"] =>
      () => ({
        concurrency: 1,
        fetch: async (item) => ({
          kind: "docx",
          sha256: new Bun.CryptoHasher("sha256").update(item.url).digest("hex"),
          sizeBytes: 1024,
          save: () => save(item.url),
          discard: async () => void discarded.push(item.url),
        }),
      });
    const urls = [
      "https://a.example/1.docx",
      "https://a.example/2.docx",
      "https://a.example/3.docx",
    ];
    const streamCdx: ScrapeDeps["streamCdx"] = async function* () {
      for (const url of urls) yield record(url);
    };

    test("is retried, and the record is stored", async () => {
      const slept: number[] = [];
      let calls = 0;
      const { deps, calls: seen } = fakeDeps({
        streamCdx,
        storeRetry: { sleep: async (ms) => void slept.push(ms) },
        createSource: docxSource(async () => {
          if (++calls % 2 === 1) throw r2Internal();
          return true;
        }),
      });
      const result = await scrape(options, deps);
      expect(result).toMatchObject({ saved: 3, failed: 0, retryable: 0 });
      expect(seen.outcomes.map((o) => o.status)).toEqual(["uploaded", "uploaded", "uploaded"]);
      expect(slept).toHaveLength(3);
      expect(seen.manifest).toBe(1);
    });

    test("that does not pass is left retryable, and the crawl goes on and publishes", async () => {
      const discarded: string[] = [];
      const { deps, calls: seen } = fakeDeps({
        streamCdx,
        storeRetry: { sleep: async () => {} },
        createSource: docxSource(async (url) => {
          if (url.endsWith("/2.docx")) throw r2Internal();
          return true;
        }, discarded),
      });
      const result = await scrape(options, deps);
      expect(result).toMatchObject({ saved: 2, failed: 1, retryable: 1 });
      const failed = seen.outcomes.filter((o) => o.status === "failed");
      expect(failed).toHaveLength(1);
      expect(failed[0]).toMatchObject({
        source_url: urls[1],
        error_message: "R2 upload failed: We encountered an internal error. Please try again.",
        is_valid_docx: true,
      });
      expect(failed[0]?.id).toStartWith("failed-infra-");
      expect(discarded).toEqual(["https://a.example/2.docx"]);
      expect(seen.manifest).toBe(1);
    });

    test("that does not pass leaves the URL to be tried in the next crawl", async () => {
      const url = urls[0] ?? "";
      let calls = 0;
      const { deps, calls: seen } = fakeDeps({
        streamCdx: async function* () {
          yield record(url);
        },
        storeRetry: { sleep: async () => {}, attempts: 2 },
        createSource: docxSource(async () => {
          if (++calls <= 2) throw r2Internal();
          return true;
        }),
      });
      const result = await scrape({ ...options, crawlIds: ["C", "D"] }, deps);
      expect(result).toMatchObject({ saved: 1, failed: 1, retryable: 1 });
      expect(seen.outcomes.map((o) => [o.crawl_id, o.status])).toEqual([
        ["C", "failed"],
        ["D", "uploaded"],
      ]);
      expect(seen.duplicates).toEqual([]);
    });

    test("on every record pauses stores instead of failing the crawl", async () => {
      const { deps, calls: seen } = fakeDeps({
        streamCdx,
        storeRetry: { sleep: async () => {}, breakerThreshold: 2 },
        createSource: docxSource(async () => {
          throw r2Internal();
        }),
      });
      const written: string[] = [];
      const errors = spyOn(console, "error").mockImplementation((line: string) => {
        written.push(line);
      });
      try {
        const result = await scrape(options, deps);
        expect(result).toMatchObject({ saved: 0, failed: 3, retryable: 3 });
      } finally {
        errors.mockRestore();
      }
      const pauses = written.filter((line) => line.includes("pausing stores"));
      expect(pauses).toHaveLength(1);
      expect(pauses[0]).toMatch(
        /^2 stores in a row failed with a transient R2 error; pausing stores for \d+s$/,
      );
      expect(seen.outcomes.map((o) => o.id.startsWith("failed-infra-"))).toEqual([
        true,
        true,
        true,
      ]);
    });

    test("a stop ends a pause, records the paused record and stops cleanly", async () => {
      let stop = () => {};
      const { deps, calls: seen } = fakeDeps({
        onStopSignal: (handler) => {
          stop = handler;
          return () => {};
        },
        streamCdx,
        storeRetry: {
          breakerThreshold: 2,
          breakerPauseMs: 60_000,
          sleep: (ms) => {
            if (ms < 30_000) return Promise.resolve();
            stop();
            return new Promise(() => {});
          },
        },
        createSource: docxSource(async () => {
          throw r2Internal();
        }),
      });
      const errors = spyOn(console, "error").mockImplementation(() => {});
      let err: unknown;
      try {
        err = await scrape(options, deps).catch((e: unknown) => e);
      } finally {
        errors.mockRestore();
      }
      expect(err).toBeInstanceOf(ScrapeInterrupted);
      expect(String(err)).toContain("Records in flight finished and were recorded");
      expect(seen.outcomes.map((o) => o.source_url)).toEqual(urls);
      expect(seen.outcomes.every((o) => o.id.startsWith("failed-infra-"))).toBe(true);
      expect(seen.manifest).toBe(0);
    });
  });

  describe("a database call fails with a transient error", () => {
    const closed = () =>
      new SQL.PostgresError("Connection closed", { code: "ERR_POSTGRES_CONNECTION_CLOSED" });
    const urls = [
      "https://a.example/1.docx",
      "https://a.example/2.docx",
      "https://a.example/3.docx",
    ];
    const streamCdx: ScrapeDeps["streamCdx"] = async function* () {
      for (const url of urls) yield record(url);
    };
    const docxSource =
      (urlsToSave: string[] = []): ScrapeDeps["createSource"] =>
      () => ({
        concurrency: 1,
        fetch: async (item) => ({
          kind: "docx",
          sha256: new Bun.CryptoHasher("sha256").update(item.url).digest("hex"),
          sizeBytes: 1024,
          save: async () => {
            urlsToSave.push(item.url);
            return true;
          },
          discard: async () => {},
        }),
      });
    const quietly = async <T>(work: () => Promise<T>) => {
      const written: string[] = [];
      const capture = (line: string) => void written.push(line);
      const spies = [
        spyOn(console, "error").mockImplementation(capture),
        spyOn(console, "log").mockImplementation(capture),
      ];
      try {
        return { result: await work(), written };
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
    };

    test("is retried, and the record lands", async () => {
      const slept: number[] = [];
      let calls = 0;
      const { deps, calls: seen } = fakeDeps({
        streamCdx,
        createSource: docxSource(),
        dbRetry: { sleep: async (ms) => void slept.push(ms) },
        db: {
          recordOutcome: async (doc) => {
            if (doc.source_url === urls[1] && ++calls === 1) throw closed();
            seen.outcomes.push(doc);
          },
        },
      });
      const result = await scrape(options, deps);
      expect(result).toMatchObject({ saved: 3, failed: 0, retryable: 0 });
      expect(seen.outcomes.map((o) => o.status)).toEqual(["uploaded", "uploaded", "uploaded"]);
      expect(slept).toHaveLength(1);
      expect(seen.manifest).toBe(1);
    });

    test("that does not pass leaves the record interrupted as record_failed, and the crawl goes on", async () => {
      const { deps, calls: seen } = fakeDeps({
        streamCdx,
        createSource: docxSource(),
        dbRetry: { sleep: async () => {} },
        db: {
          recordOutcome: async (doc) => {
            if (doc.source_url === urls[1] && doc.status === "uploaded") throw closed();
            seen.outcomes.push(doc);
          },
        },
      });
      const result = await scrape(options, deps);
      expect(result).toMatchObject({ saved: 2, failed: 1, retryable: 1 });
      const failed = seen.outcomes.filter((o) => o.status === "failed");
      expect(failed).toHaveLength(1);
      expect(failed[0]).toMatchObject({
        source_url: urls[1],
        error_message: "Recording upload failed: Connection closed",
        is_valid_docx: true,
      });
      expect(failed[0]?.id).toStartWith("failed-infra-");
      expect(failureReasonOf(failed[0]?.error_message ?? "", true)).toBe("record_failed");
      expect(seen.manifest).toBe(1);
    });

    test("on every call pauses database calls instead of failing the crawl", async () => {
      const { deps, calls: seen } = fakeDeps({
        streamCdx,
        createSource: docxSource(),
        dbRetry: { sleep: async () => {}, breakerThreshold: 2 },
        db: {
          recordOutcome: async () => {
            throw closed();
          },
        },
      });
      const { result, written } = await quietly(() => scrape(options, deps));
      expect(result).toMatchObject({ saved: 0, failed: 3, retryable: 3 });
      expect(written.filter((line) => line.includes("Recording https://a.example/"))).toHaveLength(
        3,
      );
      const pauses = written.filter((line) => line.includes("pausing database calls"));
      expect(pauses.length).toBeGreaterThan(0);
      expect(pauses[0]).toMatch(
        /^2 database calls in a row failed with a transient error; pausing database calls for \d+s$/,
      );
      expect(seen.manifest).toBe(1);
    });

    test("recording a cross-crawl duplicate leaves it to the rerun", async () => {
      const { deps, calls: seen } = fakeDeps({
        processedUrls: [urls[0] ?? ""],
        streamCdx: async function* () {
          yield record(urls[0] ?? "");
        },
        dbRetry: { sleep: async () => {} },
        db: {
          upsertDuplicateBatch: async () => {
            throw closed();
          },
        },
      });
      const { result } = await quietly(() => scrape(options, deps));
      expect(result).toMatchObject({ skipped: 1, retryable: 1 });
      expect(seen.manifest).toBe(1);
    });

    test("recording a fetch failure still stops the crawl when the source said to stop", async () => {
      const fetched: string[] = [];
      const { deps, calls: seen } = fakeDeps({
        streamCdx,
        dbRetry: { sleep: async () => {} },
        createSource: () => ({
          concurrency: 1,
          fetch: async ({ url }) => {
            fetched.push(url);
            throw new SourceError("Common Crawl kept refusing WARC requests");
          },
        }),
        db: {
          recordOutcome: async () => {
            throw closed();
          },
        },
      });
      const { result } = await quietly(() =>
        scrape(options, deps).catch((err: unknown) => String(err)),
      );
      expect(result).toContain("Common Crawl kept refusing");
      expect(fetched).toEqual(["https://a.example/1.docx"]);
      expect(seen.manifest).toBe(0);
    });

    test("recording a deferred fetch failure still blocks the manifest", async () => {
      const { deps, calls: seen } = fakeDeps({
        streamCdx,
        dbRetry: { sleep: async () => {} },
        createSource: () => ({
          concurrency: 1,
          fetch: async ({ url }) => {
            if (url === urls[1]) throw new SourceError("Lambda unavailable", { deferred: true });
            return { kind: "invalid", sizeBytes: 1, error: "too small" };
          },
        }),
        db: {
          recordOutcome: async (doc) => {
            if (doc.source_url === urls[1]) throw closed();
            seen.outcomes.push(doc);
          },
        },
      });
      const { result } = await quietly(() =>
        scrape(options, deps).catch((err: unknown) => String(err)),
      );
      expect(result).toContain("1 records were not fetched");
      expect(seen.outcomes.map((o) => o.source_url)).toEqual(urls.filter((_, i) => i !== 1));
      expect(seen.manifest).toBe(0);
    });

    test("other than a dropped connection still fails the crawl without retrying", async () => {
      const slept: number[] = [];
      const { deps, calls: seen } = fakeDeps({
        streamCdx,
        createSource: docxSource(),
        dbRetry: { sleep: async (ms) => void slept.push(ms) },
        db: {
          recordOutcome: async () => {
            throw new SQL.PostgresError('relation "documents" does not exist', {
              code: "ERR_POSTGRES_SERVER_ERROR",
              errno: "42P01",
            });
          },
        },
      });
      const { result } = await quietly(() =>
        scrape(options, deps).catch((err: unknown) => String(err)),
      );
      expect(result).toContain('relation "documents" does not exist');
      expect(slept).toEqual([]);
      expect(seen.manifest).toBe(0);
    });

    test("recording the interruption keeps a fatal store error that came before it", async () => {
      const { deps, calls: seen } = fakeDeps({
        streamCdx,
        dbRetry: { sleep: async () => {} },
        storeRetry: { sleep: async () => {} },
        createSource: () => ({
          concurrency: 1,
          fetch: async (item) => ({
            kind: "docx",
            sha256: new Bun.CryptoHasher("sha256").update(item.url).digest("hex"),
            sizeBytes: 1024,
            save: async () => {
              throw new Error("disk is read-only");
            },
            discard: async () => {},
          }),
        }),
        db: {
          recordOutcome: async () => {
            throw closed();
          },
        },
      });
      const { result } = await quietly(() =>
        scrape(options, deps).catch((err: unknown) => String(err)),
      );
      expect(result).toContain("disk is read-only");
      expect(result).not.toContain("Connection closed");
      expect(seen.manifest).toBe(0);
    });

    test("a valid capture whose lookups and interruption drop keeps a later crawl's invalid capture of its URL unrecorded", async () => {
      const url = urls[0] ?? "";
      const { deps, calls: seen } = fakeDeps({
        streamCdx: async function* () {
          yield record(url);
        },
        dbRetry: { sleep: async () => {} },
        createSource: () => ({
          concurrency: 1,
          fetch: async (item, { crawlId }) =>
            crawlId === "A"
              ? {
                  kind: "docx",
                  sha256: new Bun.CryptoHasher("sha256").update(item.url).digest("hex"),
                  sizeBytes: 1024,
                  save: async () => true,
                  discard: async () => {},
                }
              : { kind: "invalid", sizeBytes: 1, error: "too small" },
        }),
        db: {
          findRemoved: async () => {
            throw closed();
          },
          recordOutcome: async (doc) => {
            if (doc.is_valid_docx) throw closed();
            seen.outcomes.push(doc);
          },
        },
      });
      const { result } = await quietly(() => scrape({ ...options, crawlIds: ["A", "B"] }, deps));
      expect(result).toMatchObject({ saved: 0, failed: 2, retryable: 1 });
      expect(seen.outcomes).toEqual([]);
    });

    describe.skipIf(!testDatabaseUrl())("against Postgres", () => {
      const databaseUrl = testDatabaseUrl() ?? "";
      const unique = () => {
        const base = `https://example.org/${crypto.randomUUID()}`;
        return [`${base}/1.docx`, `${base}/2.docx`, `${base}/3.docx`];
      };
      const statuses = async (sql: SQL, base: string) =>
        selectRows(
          sql`SELECT source_url, status, error_message FROM documents
              WHERE source_url LIKE ${`${base}%`} ORDER BY source_url, status`,
        );

      test("a backend terminated mid-transaction is retried, and the crawl goes on", async () => {
        const crawlUrls = unique();
        const base = (crawlUrls[0] ?? "").replace(/\/1\.docx$/, "");
        const target = crawlUrls[1] ?? "";
        const db = await createDb(databaseUrl);
        const admin = new SQL({ url: databaseUrl, max: 2 });
        const holder = await admin.reserve();
        const errors: unknown[] = [];
        let killed: Promise<void> = Promise.resolve();
        const [holding] = await selectRows(holder`SELECT pg_backend_pid() AS pid`);
        const holderPid: unknown = Reflect.get(Object(holding), "pid");
        const killWaitingBackend = async () => {
          try {
            for (let polls = 0; ; polls++) {
              if (polls === 100) throw new Error("no backend waited on the held advisory lock");
              const [waiting] = await selectRows(
                admin`SELECT pid FROM pg_stat_activity
                      WHERE ${holderPid}::int = ANY(pg_blocking_pids(pid))`,
              );
              if (waiting) {
                await admin`SELECT pg_terminate_backend(${Reflect.get(Object(waiting), "pid")})`;
                return;
              }
              await Bun.sleep(20);
            }
          } finally {
            await holder`SELECT pg_advisory_unlock(hashtext(${target}), hashtext(${"C"}))`;
          }
        };
        const { deps } = fakeDeps({
          streamCdx: async function* () {
            for (const url of crawlUrls) yield record(url);
          },
          dbRetry: { sleep: async () => {} },
          createDb: async () => ({
            ...db,
            async recordOutcome(doc) {
              await db.recordOutcome(doc).catch((err: unknown) => {
                errors.push(err);
                throw err;
              });
            },
          }),
          createSource: () => ({
            concurrency: 1,
            fetch: async (item) => ({
              kind: "docx",
              sha256: new Bun.CryptoHasher("sha256").update(item.url).digest("hex"),
              sizeBytes: 1024,
              save: async () => {
                if (item.url === target) {
                  await holder`SELECT pg_advisory_lock(hashtext(${target}), hashtext(${"C"}))`;
                  killed = killWaitingBackend();
                }
                return true;
              },
              discard: async () => {},
            }),
          }),
        });
        try {
          const result = await scrape(options, deps);
          await killed;
          expect(
            errors.map((err): unknown[] => [
              Reflect.get(Object(err), "errno"),
              isTransientDbError(err),
            ]),
          ).toEqual([["57P01", true]]);
          expect(result).toMatchObject({ saved: 3, failed: 0, retryable: 0 });
          expect(await statuses(admin, base)).toEqual(
            crawlUrls.map((source_url) => ({
              source_url,
              status: "uploaded",
              error_message: null,
            })),
          );
        } finally {
          holder.release();
          await admin`DELETE FROM documents WHERE source_url LIKE ${`${base}%`}`;
          await admin.close();
          await db.close();
        }
      });

      test.each(["lands", "drops too"])(
        "a valid capture whose lookups drop stays retryable after an invalid capture of its URL, when its interruption %s",
        async (interruption) => {
          const url = `https://example.org/${crypto.randomUUID()}.docx`;
          const db = await createDb(databaseUrl);
          const admin = new SQL({ url: databaseUrl, max: 1 });
          let down = true;
          const { deps } = fakeDeps({
            streamCdx: async function* () {
              yield record(url);
              yield { ...record(url), offset: 1 };
            },
            dbRetry: { sleep: async () => {} },
            createDb: async () => ({
              ...db,
              async findRemoved(sha256, sourceUrl) {
                if (down) throw closed();
                return db.findRemoved(sha256, sourceUrl);
              },
              async recordOutcome(doc) {
                if (down && interruption === "drops too" && doc.is_valid_docx) throw closed();
                await db.recordOutcome(doc);
              },
            }),
            createSource: () => ({
              concurrency: 1,
              fetch: async (item) =>
                item.offset === 1
                  ? { kind: "invalid", sizeBytes: 1, error: "too small" }
                  : {
                      kind: "docx",
                      sha256: new Bun.CryptoHasher("sha256").update(url).digest("hex"),
                      sizeBytes: 1024,
                      save: async () => true,
                      discard: async () => {},
                    },
            }),
          });
          const md5 = new Bun.CryptoHasher("md5").update(url).digest("hex");
          try {
            const { result } = await quietly(() => scrape(options, deps));
            expect(result).toMatchObject({ saved: 0, retryable: 1 });
            expect(
              await selectRows(
                admin`SELECT status, error_message FROM documents WHERE source_url = ${url}`,
              ),
            ).toEqual(
              interruption === "lands"
                ? [
                    {
                      status: "failed",
                      error_message: "Recording upload failed: Connection closed",
                    },
                  ]
                : [],
            );
            expect((await db.getPermanentlyFailedUrlHashes()).has(md5)).toBe(false);
            expect((await db.getProcessedUrlHashes({ excludeFailed: true })).has(md5)).toBe(false);

            down = false;
            const rerun = await quietly(() => scrape({ ...options, retryFailed: true }, deps));
            expect(rerun.result).toMatchObject({ saved: 1, retryable: 0 });
            expect(
              await db.getDocument(new Bun.CryptoHasher("sha256").update(url).digest("hex")),
            ).toMatchObject({
              source_url: url,
            });
          } finally {
            await admin`DELETE FROM documents WHERE source_url = ${url}`;
            await admin.close();
            await db.close();
          }
        },
      );

      test("a dropped connection and a database that stays down pause the crawl, and the rerun lands the record", async () => {
        const crawlUrls = unique();
        const base = (crawlUrls[0] ?? "").replace(/\/1\.docx$/, "");
        const target = crawlUrls[1] ?? "";
        const proxy = cuttableProxy(databaseUrl);
        const db = await createDb(proxy.url);
        const admin = new SQL({ url: databaseUrl, max: 1 });
        let down = true;
        const codes: unknown[] = [];
        const { deps } = fakeDeps({
          streamCdx: async function* () {
            for (const url of crawlUrls) yield record(url);
          },
          dbRetry: {
            breakerThreshold: 1,
            sleep: async (ms) => {
              if (ms >= 15_000) proxy.accept();
            },
          },
          createDb: async () => ({
            ...db,
            async recordOutcome(doc) {
              await db.recordOutcome(doc).catch((err: unknown) => {
                codes.push(Reflect.get(Object(err), "code"));
                throw err;
              });
            },
          }),
          createSource: () => ({
            concurrency: 1,
            fetch: async (item) => ({
              kind: "docx",
              sha256: new Bun.CryptoHasher("sha256").update(item.url).digest("hex"),
              sizeBytes: 1024,
              save: async () => {
                if (item.url === target && down) {
                  down = false;
                  proxy.refuse();
                  proxy.cut();
                }
                return true;
              },
              discard: async () => {},
            }),
          }),
        });
        try {
          const { result, written } = await quietly(() => scrape(options, deps));
          expect(result).toMatchObject({ saved: 2, failed: 1, retryable: 1 });
          expect(written.some((line) => line.includes("pausing database calls"))).toBe(true);
          expect(codes).toHaveLength(4);
          expect(
            codes.every(
              (code) =>
                code === "ERR_POSTGRES_CONNECTION_CLOSED" ||
                code === "ERR_POSTGRES_CONNECTION_REFUSED",
            ),
          ).toBe(true);
          expect(await statuses(admin, base)).toEqual([
            { source_url: crawlUrls[0], status: "uploaded", error_message: null },
            {
              source_url: target,
              status: "failed",
              error_message: "Recording upload failed: Failed to connect",
            },
            { source_url: crawlUrls[2], status: "uploaded", error_message: null },
          ]);

          const rerun = await scrape(options, deps);
          expect(rerun).toMatchObject({ saved: 1, failed: 0, retryable: 0 });
          expect(await statuses(admin, base)).toEqual(
            crawlUrls.map((source_url) => ({
              source_url,
              status: "uploaded",
              error_message: null,
            })),
          );
        } finally {
          await admin`DELETE FROM documents WHERE source_url LIKE ${`${base}%`}`;
          await admin.close();
          await db.close();
          proxy.stop();
        }
      });
    });
  });

  test.skipIf(!testDatabaseUrl()).each(["save", "source"])(
    "a plain rerun recovers a %s failure before publishing and skips ordinary failures",
    async (failure) => {
      const databaseUrl = testDatabaseUrl() ?? "";
      const db = await createDb(databaseUrl);
      const sql = new SQL(databaseUrl);
      const url = `https://example.org/${crypto.randomUUID()}.docx`;
      const hash = new Bun.CryptoHasher("sha256").update(url).digest("hex");
      const events: string[] = [];
      let recovered = false;
      const { deps } = fakeDeps({
        createDb: async () => db,
        streamCdx: async function* () {
          yield record(`${url}/404`);
          yield record(`${url}/invalid`);
          yield record(url);
        },
        createSource: () => ({
          concurrency: 1,
          fetch: async (item) => {
            if (item.url !== url) {
              events.push("ordinary");
              if (item.url.endsWith("/404")) throw new Error("404");
              return { kind: "invalid", sizeBytes: 1, error: "too small" };
            }
            events.push("fetch");
            if (!recovered && failure === "source") throw new SourceError("Lambda unavailable");
            return {
              kind: "docx",
              sha256: hash,
              sizeBytes: 1024,
              save: async () => {
                if (!recovered) throw new Error("write unavailable");
                events.push("saved");
                return true;
              },
              discard: async () => {},
            };
          },
        }),
        generateManifest: async () => {
          events.push("published");
          return null;
        },
      });
      try {
        const retryFailed = failure === "source";
        if (retryFailed) {
          await db.recordOutcome({
            id: `failed-${hash}`,
            source_url: url,
            crawl_id: "earlier",
            status: "failed",
            error_message: "404",
          });
        }
        await expect(scrape({ ...options, retryFailed }, deps)).rejects.toThrow("unavailable");
        recovered = true;
        await scrape(options, deps);
        expect(events).toEqual(["ordinary", "ordinary", "fetch", "fetch", "saved", "published"]);
        expect(await db.getDocument(hash)).toMatchObject({ source_url: url });
      } finally {
        await sql`DELETE FROM documents WHERE source_url LIKE ${`${url}%`}`;
        await sql.close();
        await db.close();
      }
    },
  );

  test.skipIf(!testDatabaseUrl()).each(["save", "database"])(
    "queued invalid captures and a broken recovery scan preserve an interrupted %s write",
    async (failure) => {
      const databaseUrl = testDatabaseUrl() ?? "";
      const db = await createDb(databaseUrl);
      const sql = new SQL(databaseUrl);
      const url = `https://example.org/${crypto.randomUUID()}.docx`;
      const hash = new Bun.CryptoHasher("sha256").update(url).digest("hex");
      const events: string[] = [];
      let attempt = 0;
      const { deps, calls } = fakeDeps({
        createDb: async () => ({
          ...db,
          async recordOutcome(doc) {
            if (failure === "database" && attempt === 1 && doc.status === "uploaded") {
              throw new Error("write unavailable");
            }
            await db.recordOutcome(doc);
          },
        }),
        streamCdx: async function* () {
          const invalid = { ...record(url), offset: 1 };
          if (++attempt === 2) {
            yield invalid;
            throw new Error("CDX unavailable");
          }
          if (attempt === 3) {
            yield invalid;
            yield invalid;
          }
          yield record(url);
          if (attempt === 1) yield invalid;
        },
        createSource: () => ({
          concurrency: 1,
          fetch: async (item) => {
            if (item.offset === 1) {
              events.push("invalid");
              return { kind: "invalid", sizeBytes: 1, error: "too small" };
            }
            return {
              kind: "docx",
              sha256: hash,
              sizeBytes: 1024,
              save: async () => {
                events.push("save");
                if (failure === "save" && attempt === 1) throw new Error("write unavailable");
                return true;
              },
              discard: async () => {},
            };
          },
        }),
      });
      try {
        await expect(scrape(options, deps)).rejects.toThrow("write unavailable");
        expect(events).toEqual(["save"]);
        const [interruption] = await selectRows(
          sql`SELECT error_message FROM documents WHERE source_url = ${url}`,
        );
        expect(interruption).toMatchObject({
          error_message:
            failure === "save"
              ? "R2 upload failed: write unavailable"
              : "Recording upload failed: write unavailable",
        });
        expect(calls.manifest).toBe(0);
        await expect(scrape(options, deps)).rejects.toThrow("CDX unavailable");
        expect(calls.manifest).toBe(0);
        await scrape(options, deps);
        expect(events).toEqual(["save", "invalid", "invalid", "invalid", "save"]);
        const rows = await selectRows(
          sql`SELECT id, status FROM documents WHERE source_url = ${url}`,
        );
        expect(rows).toEqual([{ id: hash, status: "uploaded" }]);
        expect(calls.manifest).toBe(1);
      } finally {
        await sql`DELETE FROM documents WHERE source_url = ${url}`;
        await sql.close();
        await db.close();
      }
    },
  );

  test.skipIf(!testDatabaseUrl())(
    "a fetch failure gives way to its URL's interruption in the same run, and a later run records it beside the interruption",
    async () => {
      const databaseUrl = testDatabaseUrl() ?? "";
      const db = await createDb(databaseUrl);
      const sql = new SQL(databaseUrl);
      const url = `https://example.org/${crypto.randomUUID()}.docx`;
      const missing =
        "WARC fetch via Lambda failed: S3 GetObject failed after 1 attempts: NoSuchKey: gone";
      const scopedId = new Bun.CryptoHasher("sha256").update(`${url}C`).digest("hex");
      const interruption = { id: `failed-infra-${scopedId}`, error_message: "Lambda unavailable" };
      let pass = 0;
      const { deps } = fakeDeps({
        createDb: async () => db,
        streamCdx: async function* () {
          if (++pass === 1) yield record(url);
          yield { ...record(url), offset: 1 };
        },
        createSource: () => ({
          concurrency: 1,
          fetch: async ({ offset }) => {
            if (offset === 0) throw new SourceError("Lambda unavailable", { deferred: true });
            throw new Error(missing);
          },
        }),
      });
      const failures = () =>
        selectRows(
          sql`SELECT id, error_message FROM documents WHERE source_url = ${url} ORDER BY id COLLATE "C"`,
        );
      try {
        await expect(scrape(options, deps)).rejects.toThrow("1 records were not fetched");
        expect(await failures()).toEqual([interruption]);
        expect(await scrape(options, deps)).toMatchObject({ failed: 1, retryable: 1 });
        expect(await failures()).toEqual([
          { id: `failed-${scopedId}`, error_message: missing },
          interruption,
        ]);
      } finally {
        await sql`DELETE FROM documents WHERE source_url = ${url}`;
        await sql.close();
        await db.close();
      }
    },
  );

  test("a run stopped by one record fetches none of the records queued behind it", async () => {
    const fetched: string[] = [];
    const { deps, calls } = fakeDeps({
      streamCdx: async function* () {
        yield record("https://example.org/refused.docx");
        yield record("https://example.org/queued.docx");
      },
      createSource: () => ({
        concurrency: 1,
        fetch: async ({ url }) => {
          fetched.push(url);
          throw new SourceError("Common Crawl kept refusing WARC requests");
        },
      }),
    });
    await expect(scrape(options, deps)).rejects.toThrow("Common Crawl kept refusing");
    expect(fetched).toEqual(["https://example.org/refused.docx"]);
    expect(calls.outcomes.map((outcome) => outcome.source_url)).toEqual([
      "https://example.org/refused.docx",
    ]);
    expect(calls.manifest).toBe(0);
  });

  test("an in-flight ordinary failure stays out of the way if recording the interruption fails", async () => {
    const url = "https://example.org/interrupted.docx";
    const otherStarted = Promise.withResolvers<void>();
    const interruptionFailed = Promise.withResolvers<void>();
    const { deps, calls } = fakeDeps({
      streamCdx: async function* () {
        yield record(url);
        yield { ...record(url), offset: 1 };
      },
      createSource: () => ({
        concurrency: 2,
        fetch: async ({ offset }) => {
          if (offset === 0) {
            await otherStarted.promise;
            throw new SourceError("Lambda unavailable");
          }
          otherStarted.resolve();
          await interruptionFailed.promise;
          return { kind: "invalid", sizeBytes: 1, error: "too small" };
        },
      }),
    });
    const db = await deps.createDb(config.database.url);
    const recordOutcome = db.recordOutcome;
    db.recordOutcome = async (doc) => {
      if (doc.error_message === "Lambda unavailable") {
        interruptionFailed.resolve();
        throw new Error("database unavailable");
      }
      await recordOutcome(doc);
    };
    deps.createDb = async () => db;
    await expect(scrape(options, deps)).rejects.toThrow("database unavailable");
    expect(calls.outcomes).toEqual([]);
    expect(calls.manifest).toBe(0);
  });

  test.each([
    { StatusCode: 500 },
    { StatusCode: 200, Payload: new TextEncoder().encode('{"results":null}') },
    { StatusCode: 200, Payload: new TextEncoder().encode("[]") },
  ])("a failed Lambda or a malformed response blocks publication (%#)", async (response) => {
    const url = "https://a.example/x.docx";
    const { deps, calls } = fakeDeps({
      streamCdx: async function* () {
        yield record(url);
      },
      createSource: () =>
        lambdaSource({
          invoke: async (request) =>
            request.records.length === 0
              ? { results: [] }
              : ccFetchInvoker(async () => response)(request),
          staging: { promote: async () => true, drop: async () => {} },
          invocations: 1,
          batchSize: 1,
        }),
    });
    await expect(scrape(options, deps)).rejects.toThrow("manifest was not regenerated");
    expect(calls.manifest).toBe(0);
    expect(calls.outcomes).toMatchObject([{ source_url: url, status: "failed" }]);
  });

  const badUrl = "https://b.example/x.docx";
  const sha = "b".repeat(64);
  test.each([
    null,
    { url: badUrl, status: "fetch_failed", error: 42 },
    { url: badUrl, status: "exists", sha256: sha, sizeBytes: -1 },
    { url: badUrl, status: "exists", sha256: sha, sizeBytes: 1.5 },
    { url: badUrl, status: "exists", sha256: sha, sizeBytes: 2_147_483_648 },
    { url: badUrl, status: "invalid", sizeBytes: 2_147_483_648 },
    { url: badUrl, status: "exists", sha256: "not-a-sha", sizeBytes: 10 },
    { url: badUrl, status: "staged", sha256: sha, sizeBytes: 10, stagingKey: `documents/${sha}` },
  ])("a malformed cc-fetch result fails only its own record (%#)", async (bad) => {
    const good = "https://a.example/x.docx";
    const payload = {
      results: [{ url: good, status: "exists", sha256: "a".repeat(64), sizeBytes: 1024 }, bad],
    };
    const { deps, calls } = fakeDeps({
      streamCdx: async function* () {
        yield record(good);
        yield record(badUrl);
      },
      createSource: () =>
        lambdaSource({
          invoke: ccFetchInvoker(async () => ({
            StatusCode: 200,
            Payload: new TextEncoder().encode(JSON.stringify(payload)),
          })),
          staging: { promote: async () => true, drop: async () => {} },
          invocations: 1,
          batchSize: 2,
        }),
    });
    await scrape(options, deps);
    expect(calls.manifest).toBe(1);
    const byUrl = new Map(calls.outcomes.map((outcome) => [outcome.source_url, outcome]));
    expect(byUrl.get(good)).toMatchObject({ status: "uploaded" });
    expect(byUrl.get(badUrl)).toMatchObject({ status: "failed" });
    expect(byUrl.get(badUrl)?.error_message).toStartWith("Unexpected cc-fetch result");
    expect(byUrl.get(badUrl)?.id).toStartWith("failed-");
  });

  test("a failed database write fails the run without publishing", async () => {
    const { deps, calls } = fakeDeps({
      streamCdx: async function* () {
        yield record("https://a.example/x.docx");
      },
      createSource: () => ({
        concurrency: 1,
        fetch: async () => ({ kind: "invalid", sizeBytes: 1, error: "too small" }),
      }),
    });
    const db = await deps.createDb(config.database.url);
    db.recordOutcome = async () => {
      throw new Error("connection refused");
    };
    deps.createDb = async () => db;
    await expect(scrape(options, deps)).rejects.toThrow("connection refused");
    expect(calls.manifest).toBe(0);
  });

  test("ordinary WARC and validation failures still let the run publish", async () => {
    const { deps, calls } = fakeDeps({
      streamCdx: async function* () {
        yield record("https://a.example/x.docx");
        yield record("https://a.example/y.docx");
      },
      createSource: () => ({
        concurrency: 1,
        fetch: async ({ url }) => {
          if (url.endsWith("x.docx")) throw new Error("WARC unavailable");
          return { kind: "invalid", sizeBytes: 1, error: "too small" };
        },
      }),
    });
    await scrape(options, deps);
    expect(calls.outcomes.map((doc) => doc.error_message)).toEqual([
      "WARC unavailable",
      "too small",
    ]);
    expect(calls.manifest).toBe(1);
  });

  test("a full duplicate batch failure drains queued work and stops before the next crawl", async () => {
    const crawls: string[] = [];
    const processedUrls = Array.from({ length: 100 }, (_, i) => `https://example.org/${i}.docx`);
    const pending = Promise.withResolvers<void>();
    const { deps, calls } = fakeDeps({
      processedUrls,
      streamCdx: async function* (_, crawlId) {
        crawls.push(crawlId);
        yield record("https://example.org/pending.docx");
        for (const url of processedUrls) yield record(url);
      },
      createSource: () => ({
        concurrency: 1,
        fetch: async () => {
          await pending.promise;
          return { kind: "invalid", sizeBytes: 1, error: "too small" };
        },
      }),
    });
    const db = await deps.createDb(config.database.url);
    db.upsertDuplicateBatch = async () => {
      pending.resolve();
      throw new Error("batch unavailable");
    };
    deps.createDb = async () => db;
    await expect(scrape({ ...options, crawlIds: ["C1", "C2"] }, deps)).rejects.toThrow(
      "Recording duplicates for C1 failed: batch unavailable",
    );
    expect(crawls).toEqual(["C1"]);
    expect(calls.outcomes).toMatchObject([{ crawl_id: "C1", error_message: "too small" }]);
    expect(calls.manifest).toBe(0);
  });

  test("--retry-failed fetches retryable failures again, skips permanent ones, and says how many", async () => {
    const retryable = "https://a.example/throttled.docx";
    const permanent = "https://a.example/not-a-docx.docx";
    const fetched: string[] = [];
    const { deps, calls } = fakeDeps({
      permanentUrls: [permanent],
      streamCdx: async function* () {
        yield record(permanent);
        yield record(retryable);
      },
      createSource: () => ({
        concurrency: 1,
        fetch: async ({ url }) => {
          fetched.push(url);
          return { kind: "invalid", sizeBytes: 1, error: "too small" };
        },
      }),
    });
    const written: string[] = [];
    const write = spyOn(console, "log").mockImplementation((line: string) => {
      written.push(line);
    });
    try {
      await scrape({ ...options, retryFailed: true }, deps);
    } finally {
      write.mockRestore();
    }
    expect(fetched).toEqual([retryable]);
    expect(calls.duplicates).toEqual([]);
    const output = written.join("\n");
    expect(output).toContain("Permanent  1 failed URLs will not be retried");
    expect(output).toContain(
      "Not retried 1 permanent failures (not a docx, truncated or corrupt, or refused through cc-fetch twice)",
    );
  });

  test("--verbose logs each fetch error with its URL", async () => {
    const url = "https://a.example/x.docx";
    const { deps } = fakeDeps({
      streamCdx: async function* () {
        yield record(url);
      },
      createSource: () => ({
        concurrency: 1,
        fetch: async (_record, { onError }) => {
          onError?.(503, url, "Slow down");
          return { kind: "invalid", sizeBytes: 1, error: "too small" };
        },
      }),
    });
    const written: string[] = [];
    const write = spyOn(console, "log").mockImplementation((line: string) => {
      written.push(line);
    });
    try {
      await scrape({ ...options, verbose: true }, deps);
    } finally {
      write.mockRestore();
    }
    expect(written.join("\n")).toContain(`Slow down - ${url}`);
  });

  describe("on a stop signal", () => {
    const urls = ["a", "b", "c", "d", "e", "f"].map((x) => `https://${x}.example/x.docx`);

    test("finishes and records the records in flight, starts no new ones, and skips the manifest", async () => {
      let stop = () => {};
      const started: string[] = [];
      const scanned: string[] = [];
      const { deps, calls } = fakeDeps({
        onStopSignal: (handler) => {
          stop = handler;
          return () => {};
        },
        streamCdx: async function* () {
          for (const url of urls) {
            scanned.push(url);
            yield record(url);
          }
        },
        createSource: () => ({
          concurrency: 2,
          fetch: async ({ url }) => {
            started.push(url);
            if (started.length === 2) stop();
            await Bun.sleep(5);
            return { kind: "invalid", sizeBytes: 1, error: "too small" };
          },
        }),
      });
      const err = await scrape(options, deps).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ScrapeInterrupted);
      expect(String(err)).toContain("Records in flight finished and were recorded");
      expect(started).toEqual(urls.slice(0, 2));
      expect(calls.outcomes.map((o) => o.source_url)).toEqual(urls.slice(0, 2));
      expect(scanned.length).toBeLessThan(urls.length);
      expect(calls.manifest).toBe(0);
    });

    test("gives up on records still in flight after the timeout and says how to clean up", async () => {
      let stop = () => {};
      const { deps, calls } = fakeDeps({
        onStopSignal: (handler) => {
          stop = handler;
          return () => {};
        },
        streamCdx: async function* () {
          yield record(urls[0] ?? "");
        },
        createSource: () => ({
          concurrency: 1,
          fetch: () => {
            stop();
            return new Promise(() => {});
          },
        }),
      });
      const err = await scrape({ ...options, stopTimeoutMs: 20 }, deps).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ScrapeInterrupted);
      expect(String(err)).toContain("with 1 records still in flight");
      expect(String(err)).toContain("`corpus incoming`");
      expect(calls.manifest).toBe(0);
    });

    test("gives up on time while the scan waits for a free worker", async () => {
      let stop = () => {};
      const started: string[] = [];
      const { deps } = fakeDeps({
        onStopSignal: (handler) => {
          stop = handler;
          return () => {};
        },
        streamCdx: async function* () {
          for (const url of urls) yield record(url);
        },
        createSource: () => ({
          concurrency: 1,
          fetch: ({ url }) => {
            started.push(url);
            setTimeout(() => stop(), 10);
            return new Promise(() => {});
          },
        }),
      });
      const err = await scrape({ ...options, stopTimeoutMs: 20 }, deps).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ScrapeInterrupted);
      expect(String(err)).toContain("with 1 records still in flight");
      expect(started).toEqual(urls.slice(0, 1));
    }, 2000);

    test("scans no crawl when the signal came while loading", async () => {
      let stop = () => {};
      const scanned: string[] = [];
      const { deps, calls } = fakeDeps({
        onStopSignal: (handler) => {
          stop = handler;
          return () => {};
        },
        crawlCompleteness: async () => {
          stop();
          return completeness("complete");
        },
        streamCdx: async function* (_r2, crawlId) {
          scanned.push(crawlId);
          yield record(urls[0] ?? "");
        },
      });
      const err = await scrape({ ...options, crawlIds: ["C", "D"] }, deps).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ScrapeInterrupted);
      expect(scanned).toEqual([]);
      expect(calls.outcomes).toEqual([]);
      expect(calls.manifest).toBe(0);
    });

    test("opens no CDX stream when the signal came while loading the crawl's URLs", async () => {
      let stop = () => {};
      const scanned: string[] = [];
      const { deps, calls } = fakeDeps({
        onStopSignal: (handler) => {
          stop = handler;
          return () => {};
        },
        db: {
          getUrlsForCrawl: async () => {
            stop();
            return new Set();
          },
        },
        streamCdx: async function* (_r2, crawlId) {
          scanned.push(crawlId);
          yield record(urls[0] ?? "");
        },
      });
      const err = await scrape(options, deps).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ScrapeInterrupted);
      expect(String(err)).toContain("Records in flight finished and were recorded");
      expect(scanned).toEqual([]);
      expect(calls.manifest).toBe(0);
    });

    test("stops at once while the CDX stream is waiting for its next record", async () => {
      let stop = () => {};
      const { deps, calls } = fakeDeps({
        onStopSignal: (handler) => {
          stop = handler;
          return () => {};
        },
        streamCdx: async function* () {
          yield record(urls[0] ?? "");
          setTimeout(() => stop(), 5);
          await new Promise(() => {});
        },
        createSource: () => ({
          concurrency: 1,
          fetch: async () => ({ kind: "invalid", sizeBytes: 1, error: "too small" }),
        }),
      });
      const err = await scrape(options, deps).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ScrapeInterrupted);
      expect(String(err)).toContain("Records in flight finished and were recorded");
      expect(calls.outcomes.map((o) => o.source_url)).toEqual(urls.slice(0, 1));
      expect(calls.manifest).toBe(0);
    }, 2000);

    test("gives up on time when a database call hangs after the signal", async () => {
      let stop = () => {};
      const { deps, calls } = fakeDeps({
        onStopSignal: (handler) => {
          stop = handler;
          return () => {};
        },
        db: {
          getProcessedUrlHashes: () => {
            stop();
            return new Promise(() => {});
          },
        },
      });
      const err = await scrape({ ...options, stopTimeoutMs: 20 }, deps).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ScrapeInterrupted);
      expect(String(err)).toContain("Stopped after waiting");
      expect(calls.manifest).toBe(0);
    }, 2000);
  });

  test("a CDX stream error fails the run, keeps processed results, and skips the manifest", async () => {
    const url = "https://a.example/x.docx";
    const { deps, calls } = fakeDeps({
      processedUrls: [url],
      streamCdx: async function* () {
        yield record(url);
        throw new Error("R2 connection reset");
      },
    });
    await expect(scrape(options, deps)).rejects.toThrow("C: R2 connection reset");
    expect(calls.duplicates).toEqual([url]);
    expect(calls.manifest).toBe(0);
  });
});

describe("processStopSignals", () => {
  class Exited extends Error {
    constructor(readonly code: number) {
      super(`exit ${code}`);
    }
  }
  const exit = (code: number): never => {
    throw new Exited(code);
  };

  test("stops on the first SIGINT or SIGTERM and exits 130 on the second", () => {
    const signals = new EventEmitter();
    let stops = 0;
    processStopSignals(() => stops++, signals, exit);
    signals.emit("SIGTERM");
    expect(stops).toBe(1);
    expect(() => signals.emit("SIGINT")).toThrow(new Exited(130));
    expect(stops).toBe(1);
  });

  test("stops listening once unsubscribed", () => {
    const signals = new EventEmitter();
    let stops = 0;
    const unsubscribe = processStopSignals(() => stops++, signals, exit);
    expect(signals.listenerCount("SIGINT")).toBe(1);
    expect(signals.listenerCount("SIGTERM")).toBe(1);
    unsubscribe();
    signals.emit("SIGINT");
    expect(stops).toBe(0);
    expect(signals.listenerCount("SIGINT")).toBe(0);
    expect(signals.listenerCount("SIGTERM")).toBe(0);
  });
});

describe("processRecord filenames", () => {
  const DOCX = docxBytes();
  const word = "https://www.legislation.gov.au/F2020L01234/latest/word";

  async function filenameFor(url: string, fetch: FetchWarcRecord) {
    const filenames: (string | null | undefined)[] = [];
    await processRecord(record(url), {
      db: {
        recordOutcome: async (doc) => {
          filenames.push(doc.original_filename);
        },
        getDocument: async () => null,
        findRemoved: async () => null,
      },
      source: httpsSource({ writeIfNotExists: async () => true }, 1, fetch),
      config,
      crawlId: "C",
      stats: { saved: 0, skipped: 0, failed: 0, retryable: 0 },
      rateLimiter: createRateLimiter({ initialRps: 1000, minRps: 1, maxRps: 1000 }),
      processedHashes: new Set(),
    });
    return filenames;
  }

  test("come from the response's Content-Disposition", async () => {
    const fetch = async () => ({
      content: DOCX,
      contentLength: DOCX.length,
      contentDisposition: 'attachment; filename="F2020L01234.docx"',
    });
    expect(await filenameFor(word, fetch)).toEqual(["F2020L01234.docx"]);
  });

  test("are unknown.docx when neither the response nor the URL names the file", async () => {
    const fetch = async () => ({ content: DOCX, contentLength: DOCX.length });
    expect(await filenameFor(word, fetch)).toEqual(["unknown.docx"]);
  });
});

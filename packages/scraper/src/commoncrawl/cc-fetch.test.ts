import { describe, expect, test } from "bun:test";
import type { InvokeCommand } from "@aws-sdk/client-lambda";
import { HeadObjectCommand } from "@aws-sdk/client-s3";
import { ConfigError, createDb, type DbClient, INTERRUPTED_PREFIX } from "@docx-corpus/shared";
import { testDatabaseUrl } from "@docx-corpus/shared/test-database";
import { SQL } from "bun";
import { createAdmission } from "../admission";
import {
  ccFetchInvoker,
  congestionOf,
  FAILED_INVOCATIONS_BEFORE_STOPPING,
  type InvokeCcFetch,
  lambdaSource,
  r2Staging,
  type SendInvoke,
  type SendR2,
  type Staging,
} from "./cc-fetch";
import { type CcFetchRequest, type CcFetchResult, parseCcFetchResult } from "./cc-fetch-protocol";
import type { CdxRecord } from "./cdx-filter-protocol";
import type { Config } from "../config";
import { createRateLimiter } from "../rate-limiter";
import { processRecord, type ScrapeDeps, ScrapeInterrupted, scrape } from "../scraper";
import { SourceError, StoreInterrupted } from "../source";

const SHA = "a".repeat(64);
const config = {
  crawl: { id: "", concurrency: 1, rateLimitRps: 1, maxRps: 1, minRps: 1, timeoutMs: 1000 },
  storage: { localPath: "/nonexistent" },
  database: { url: "postgres://unused" },
  r2: { accountId: "test", accessKeyId: "test", secretAccessKey: "test", bucket: "bucket" },
} satisfies Config;

const record = (url: string, offset = 100, length = 50): CdxRecord => ({
  url,
  mime: "",
  status: "200",
  digest: "",
  length,
  offset,
  filename: "crawl-data/C/segments/1/warc/f.warc.gz",
});

const R2_INTERNAL =
  "R2 upload failed: InternalError: We encountered an internal error. Please try again.";
const NO_SUCH_BUCKET = "R2 upload failed: NoSuchBucket: The specified bucket does not exist.";

const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

describe("ccFetchInvoker", () => {
  test("invokes cc-fetch synchronously with the batch and returns its results", async () => {
    const sent: InvokeCommand[] = [];
    const send: SendInvoke = async (command) => {
      sent.push(command);
      return { StatusCode: 200, Payload: encode({ results: [] }) };
    };
    const request: CcFetchRequest = { crawlId: "C", records: [] };
    expect(await ccFetchInvoker(send)(request)).toEqual({ results: [] });
    expect(sent[0]?.input).toMatchObject({
      FunctionName: "cc-fetch",
      InvocationType: "RequestResponse",
      Payload: JSON.stringify(request),
    });
  });

  test("throws the function's error message when the function fails", async () => {
    const send: SendInvoke = async () => ({
      StatusCode: 200,
      FunctionError: "Unhandled",
      Payload: encode({ errorType: "Error", errorMessage: "Task timed out after 300.00 seconds" }),
    });
    await expect(ccFetchInvoker(send)({ crawlId: "C", records: [] })).rejects.toThrow(
      "cc-fetch Lambda failed: Task timed out after 300.00 seconds",
    );
  });
});

const awsError = (name: string, message: string) => Object.assign(new Error(message), { name });

describe("ccFetchInvoker with credentials or a function AWS refuses", () => {
  test.each([
    [
      "AccessDeniedException",
      "User: arn:aws:iam::1:user/u is not authorized to perform: lambda:InvokeFunction",
    ],
    ["UnrecognizedClientException", "The security token included in the request is invalid."],
    ["InvalidClientTokenId", "The security token included in the request is invalid."],
    [
      "ResourceNotFoundException",
      "Function not found: arn:aws:lambda:us-east-1:1:function:cc-fetch",
    ],
    ["CredentialsProviderError", "Could not load credentials from any providers"],
  ])("%s is a configuration error that names the fix", async (name, message) => {
    const invoke = ccFetchInvoker(async () => {
      throw awsError(name, message);
    });
    const err = await invoke({ crawlId: "C", records: [] }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConfigError);
    expect(String(err)).toContain(`AWS refused to run the cc-fetch Lambda: ${message}`);
    expect(String(err)).toContain("AWS_PROFILE");
  });

  test("a throttled invocation is not a configuration error", async () => {
    const invoke = ccFetchInvoker(async () => {
      throw awsError("TooManyRequestsException", "Rate exceeded");
    });
    const err = await invoke({ crawlId: "C", records: [] }).catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(ConfigError);
    expect(String(err)).toContain("Rate exceeded");
  });

  test("a function missing its environment is a configuration error", async () => {
    const send: SendInvoke = async () => ({
      StatusCode: 200,
      FunctionError: "Unhandled",
      Payload: encode({ errorType: "Error", errorMessage: "R2_ACCOUNT_ID is not set" }),
    });
    const err = await ccFetchInvoker(send)({ crawlId: "C", records: [] }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConfigError);
    expect(String(err)).toContain("The cc-fetch Lambda is misconfigured: R2_ACCOUNT_ID is not set");
    expect(String(err)).toContain(
      "Set R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY and R2_BUCKET_NAME in its environment variables.",
    );
  });
});

const STAGED = `incoming/${SHA}/00000000-0000-0000-0000-000000000001.docx`;
const STAGED_2 = `incoming/${SHA}/00000000-0000-0000-0000-000000000002.docx`;

function fakeBucket(keys: string[] = []) {
  const objects = new Set(keys);
  const log: string[] = [];
  const staging: Staging = {
    async promote(stagingKey, key) {
      await Bun.sleep(1);
      if (!objects.has(stagingKey)) throw new Error(`NoSuchKey: ${stagingKey}`);
      const copied = !objects.has(key);
      if (copied) {
        objects.add(key);
        log.push(`copy ${stagingKey} ${key}`);
      }
      objects.delete(stagingKey);
      log.push(`delete ${stagingKey}`);
      return copied;
    },
    async drop(stagingKey) {
      objects.delete(stagingKey);
      log.push(`delete ${stagingKey}`);
    },
  };
  return { objects, log, staging };
}

describe("r2Staging", () => {
  function recordingSend(existing: string[] = []) {
    const sent: unknown[] = [];
    const send: SendR2 = async (command) => {
      sent.push([command.constructor.name, command.input]);
      if (command instanceof HeadObjectCommand && !existing.includes(command.input.Key ?? "")) {
        throw Object.assign(new Error("NotFound"), {
          name: "NotFound",
          $metadata: { httpStatusCode: 404 },
        });
      }
    };
    return { sent, send };
  }

  test("promotes with a server-side copy and then deletes only the staged object", async () => {
    const { sent, send } = recordingSend();
    const staging = r2Staging(send, "bucket");
    expect(await staging.promote(STAGED, `documents/${SHA}.docx`)).toBe(true);
    await staging.drop(STAGED_2);
    expect(sent).toEqual([
      ["HeadObjectCommand", { Bucket: "bucket", Key: `documents/${SHA}.docx` }],
      [
        "CopyObjectCommand",
        { Bucket: "bucket", Key: `documents/${SHA}.docx`, CopySource: `bucket/${STAGED}` },
      ],
      ["DeleteObjectCommand", { Bucket: "bucket", Key: STAGED }],
      ["DeleteObjectCommand", { Bucket: "bucket", Key: STAGED_2 }],
    ]);
  });

  test("does not copy over a document that is already there and reports it as not stored", async () => {
    const { sent, send } = recordingSend([`documents/${SHA}.docx`]);
    const staging = r2Staging(send, "bucket");
    expect(await staging.promote(STAGED, `documents/${SHA}.docx`)).toBe(false);
    expect(sent).toEqual([
      ["HeadObjectCommand", { Bucket: "bucket", Key: `documents/${SHA}.docx` }],
      ["DeleteObjectCommand", { Bucket: "bucket", Key: STAGED }],
    ]);
  });
});

describe("lambdaSource", () => {
  function recordingInvoke(respond: (request: CcFetchRequest) => { results: CcFetchResult[] }) {
    const requests: CcFetchRequest[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const invoke: InvokeCcFetch = async (request) => {
      requests.push(request);
      maxInFlight = Math.max(maxInFlight, ++inFlight);
      await Bun.sleep(5);
      inFlight--;
      return respond(request);
    };
    return { invoke, requests, maxInFlight: () => maxInFlight };
  }

  const existsAll = (request: CcFetchRequest): { results: CcFetchResult[] } => ({
    results: request.records.map(({ url }) => ({
      url,
      status: "exists",
      sha256: SHA,
      sizeBytes: 10,
    })),
  });

  const fetchOptions = { crawlId: "C" };
  const { staging } = fakeBucket();

  test("sends records in batches of batchSize with numeric offsets, a few invocations at a time", async () => {
    const { invoke, requests, maxInFlight } = recordingInvoke(existsAll);
    const source = lambdaSource({ invoke, staging, invocations: 2, batchSize: 2, lingerMs: 1 });
    expect(source.concurrency).toBe(4);
    const exampleUrl = (x: string) => `https://${x}.example/x.docx`;
    const urls = ["a", "b", "c", "d", "e", "f", "g"].map(exampleUrl);
    await Promise.all(urls.map((url) => source.fetch(record(url), fetchOptions)));
    expect(requests.map((r) => r.records.length)).toEqual([2, 2, 2, 1]);
    expect(requests[0]).toEqual({
      crawlId: "C",
      records: [
        { url: exampleUrl("a"), warcFilename: record("").filename, offset: 100, length: 50 },
        { url: exampleUrl("b"), warcFilename: record("").filename, offset: 100, length: 50 },
      ],
    });
    expect(maxInFlight()).toBe(2);
  });

  test("never mixes crawls in one batch", async () => {
    const { invoke, requests } = recordingInvoke(existsAll);
    const source = lambdaSource({ invoke, staging, invocations: 1, lingerMs: 1 });
    await Promise.all([
      source.fetch(record("https://a.example/x.docx"), { crawlId: "C1" }),
      source.fetch(record("https://b.example/x.docx"), { crawlId: "C2" }),
    ]);
    expect(requests.map((r) => [r.crawlId, r.records.length])).toEqual([
      ["C1", 1],
      ["C2", 1],
    ]);
  });

  test("defers every record of a batch whose invocation fails", async () => {
    const source = lambdaSource({
      invoke: async () => {
        throw new Error("cc-fetch Lambda failed: Task timed out after 300.00 seconds");
      },
      staging,
      invocations: 1,
      lingerMs: 1,
      admission: createAdmission({ max: 1 }),
    });
    const settled = await Promise.allSettled([
      source.fetch(record("https://a.example/x.docx"), fetchOptions),
      source.fetch(record("https://b.example/x.docx"), fetchOptions),
    ]);
    const reasons = settled.map((s): unknown => (s.status === "rejected" ? s.reason : s.value));
    for (const reason of reasons) {
      expect(reason).toBeInstanceOf(SourceError);
      expect(reason).toMatchObject({
        deferred: true,
        message: "cc-fetch Lambda failed: Task timed out after 300.00 seconds",
      });
    }
  });

  test("keeps invoking after a failed batch and stops after five failures in a row", async () => {
    const outcomes: string[] = [];
    const stoppedWith: string[] = [];
    let calls = 0;
    const source = lambdaSource({
      invoke: async (request) => {
        calls++;
        if (calls === 1 || calls > 2) throw new Error(`invocation ${calls} failed`);
        return existsAll(request);
      },
      staging,
      invocations: 1,
      batchSize: 1,
      lingerMs: 1,
      admission: createAdmission({ max: 1 }),
    });
    const urls = Array.from({ length: 9 }, (_, i) => `https://a.example/${i}.docx`);
    await Promise.all(
      urls.map((url) =>
        source.fetch(record(url), fetchOptions).then(
          () => outcomes.push("fetched"),
          (err: unknown) => {
            if (err instanceof SourceError && err.deferred) return outcomes.push("deferred");
            stoppedWith.push(String(err));
            return outcomes.push("stopped");
          },
        ),
      ),
    );
    expect(FAILED_INVOCATIONS_BEFORE_STOPPING).toBe(5);
    expect(outcomes).toEqual([
      "deferred",
      "fetched",
      "deferred",
      "deferred",
      "deferred",
      "deferred",
      "stopped",
      "deferred",
      "deferred",
    ]);
    expect(stoppedWith).toEqual([
      "Error: 5 cc-fetch invocations in a row failed, the last with: invocation 7 failed",
    ]);
    expect(calls).toBe(7);
    await expect(source.fetch(record("https://z.example/"), fetchOptions)).rejects.toMatchObject({
      deferred: true,
    });
  });

  test("runs fewer invocations at once after records fail under throttling, and recovers slowly", async () => {
    const admission = createAdmission({ max: 4, backOffOn: "overloaded" });
    let failing = true;
    const source = lambdaSource({
      invoke: async (request) => {
        await Bun.sleep(1);
        if (!failing) return existsAll(request);
        return {
          results: request.records.map(({ url }) => ({
            url,
            status: "fetch_failed",
            error: "S3 GetObject failed after 13 attempts, with no time left to retry: SlowDown",
          })),
          throttles: 13,
        };
      },
      staging,
      invocations: 4,
      batchSize: 1,
      lingerMs: 1,
      admission,
    });
    const fetchAll = (n: number) =>
      Promise.allSettled(
        Array.from({ length: n }, (_, i) =>
          source.fetch(record(`https://a.example/${i}.docx`), fetchOptions),
        ),
      );
    await fetchAll(4);
    expect(admission.state().limit).toBe(2);
    failing = false;
    await fetchAll(2);
    expect(admission.state().limit).toBe(3);
  });

  test("after records fail under throttling, recovers through invocations the Lambda retried past throttling", async () => {
    const admission = createAdmission({ max: 4, backOffOn: "overloaded" });
    let failing = true;
    const source = lambdaSource({
      invoke: async (request) => {
        await Bun.sleep(1);
        if (!failing) return { ...existsAll(request), throttles: 7 };
        return {
          results: request.records.map(({ url }) => ({
            url,
            status: "fetch_failed",
            error: "S3 GetObject failed after 13 attempts, with no time left to retry: SlowDown",
          })),
          throttles: 13,
        };
      },
      staging,
      invocations: 4,
      batchSize: 1,
      lingerMs: 1,
      admission,
    });
    const fetchAll = (n: number) =>
      Promise.allSettled(
        Array.from({ length: n }, (_, i) =>
          source.fetch(record(`https://a.example/${i}.docx`), fetchOptions),
        ),
      );
    await fetchAll(4);
    expect(admission.state().limit).toBe(2);
    failing = false;
    await fetchAll(2);
    expect(admission.state().limit).toBe(3);
    await fetchAll(3);
    expect(admission.state().limit).toBe(4);
  });

  test("keeps every invocation in flight when the Lambda retried past throttling", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const source = lambdaSource({
      invoke: async (request) => {
        maxInFlight = Math.max(maxInFlight, ++inFlight);
        await Bun.sleep(5);
        inFlight--;
        return { ...existsAll(request), throttles: 18 };
      },
      staging,
      invocations: 4,
      batchSize: 1,
      lingerMs: 1,
    });
    const fetchAll = async () => {
      maxInFlight = 0;
      await Promise.all(
        Array.from({ length: 4 }, (_, i) =>
          source.fetch(record(`https://a.example/${i}.docx`), fetchOptions),
        ),
      );
      return maxInFlight;
    };
    expect([await fetchAll(), await fetchAll()]).toEqual([4, 4]);
  });

  test("pauses every invocation after records fail under throttling", async () => {
    const clock = { now: 0 };
    const admission = createAdmission({
      max: 2,
      pauseMs: 15_000,
      now: () => clock.now,
      sleep: async (ms) => {
        clock.now += ms;
      },
      random: () => 1,
    });
    const started: number[] = [];
    const source = lambdaSource({
      invoke: async ({ records }) => {
        started.push(clock.now);
        return {
          results: records.map(({ url }) => ({
            url,
            status: "fetch_failed",
            error: "S3 GetObject failed after 13 attempts, with no time left to retry: SlowDown",
          })),
        };
      },
      staging,
      invocations: 2,
      batchSize: 1,
      lingerMs: 1,
      admission,
    });
    await source.fetch(record("https://a.example/1.docx"), fetchOptions).catch(() => {});
    await source.fetch(record("https://a.example/2.docx"), fetchOptions).catch(() => {});
    expect(started).toEqual([0, 15_000]);
  });

  test("on stop, defers records whose invocation has not started and invokes nothing more", async () => {
    const admission = createAdmission({ max: 1 });
    const release = Promise.withResolvers<void>();
    const invoked: string[] = [];
    const source = lambdaSource({
      invoke: async (request) => {
        invoked.push(...request.records.map((r) => r.url));
        await release.promise;
        return existsAll(request);
      },
      staging,
      invocations: 1,
      batchSize: 1,
      lingerMs: 1,
      admission,
    });
    const first = source.fetch(record("https://a.example/1.docx"), fetchOptions);
    const second = source.fetch(record("https://a.example/2.docx"), fetchOptions);
    await Bun.sleep(5);
    source.stop?.();
    release.resolve();
    expect(await first).toMatchObject({ kind: "docx" });
    expect(await second.catch((e: unknown) => e)).toMatchObject({ deferred: true });
    expect(invoked).toEqual(["https://a.example/1.docx"]);
  });

  test("after five failures in a row, rejects batches waiting behind a pause at once", async () => {
    const paused: number[] = [];
    const admission = createAdmission({
      max: FAILED_INVOCATIONS_BEFORE_STOPPING,
      pauseMs: 15_000,
      sleep: (ms) => {
        paused.push(ms);
        return new Promise(() => {});
      },
    });
    let calls = 0;
    const source = lambdaSource({
      invoke: async () => {
        calls++;
        await Bun.sleep(1);
        throw new Error("cc-fetch Lambda failed: Task timed out after 300.00 seconds");
      },
      staging,
      invocations: FAILED_INVOCATIONS_BEFORE_STOPPING,
      batchSize: 1,
      lingerMs: 1,
      admission,
    });
    const settled = await Promise.allSettled(
      Array.from({ length: FAILED_INVOCATIONS_BEFORE_STOPPING + 1 }, (_, i) =>
        source.fetch(record(`https://a.example/${i}.docx`), fetchOptions),
      ),
    );
    expect(calls).toBe(FAILED_INVOCATIONS_BEFORE_STOPPING);
    expect(paused.length).toBeGreaterThan(0);
    expect(settled.at(-1)).toMatchObject({ status: "rejected", reason: { deferred: true } });
  });

  test("after a result that stops the run, invokes no batch that has not started", async () => {
    const invoked: string[] = [];
    const source = lambdaSource({
      invoke: async ({ records }) => {
        invoked.push(...records.map((r) => r.url));
        return {
          results: records.map(({ url }) => ({
            url,
            status: "storage_failed",
            error: NO_SUCH_BUCKET,
          })),
        };
      },
      staging,
      invocations: 1,
      batchSize: 1,
      lingerMs: 1,
      admission: createAdmission({ max: 1 }),
    });
    const [first, second] = await Promise.allSettled([
      source.fetch(record("https://a.example/1.docx"), fetchOptions),
      source.fetch(record("https://a.example/2.docx"), fetchOptions),
    ]);
    expect(first).toMatchObject({
      status: "rejected",
      reason: { deferred: false, message: NO_SUCH_BUCKET },
    });
    expect(second).toMatchObject({ status: "rejected", reason: { deferred: true } });
    expect(invoked).toEqual(["https://a.example/1.docx"]);
  });

  test("a transient R2 failure inside the Lambda interrupts its record, pauses, and keeps going", async () => {
    const invoked: string[] = [];
    const paused: number[] = [];
    let clock = 0;
    const source = lambdaSource({
      invoke: async ({ records }) => {
        invoked.push(...records.map((r) => r.url));
        return {
          results: records.map(({ url }) =>
            url.endsWith("1.docx")
              ? { url, status: "storage_failed", error: R2_INTERNAL, httpStatus: 500 }
              : { url, status: "exists", sha256: SHA, sizeBytes: 10 },
          ),
        };
      },
      staging,
      invocations: 1,
      batchSize: 1,
      lingerMs: 1,
      admission: createAdmission({
        max: 1,
        backOffOn: "overloaded",
        pauseMs: 1000,
        now: () => clock,
        sleep: async (ms) => {
          paused.push(ms);
          clock += ms;
        },
      }),
    });
    const first = source.fetch(record("https://a.example/1.docx"), fetchOptions);
    const second = source.fetch(record("https://a.example/2.docx"), fetchOptions);
    await expect(first).rejects.toBeInstanceOf(StoreInterrupted);
    await expect(first).rejects.toThrow(R2_INTERNAL);
    expect(await second).toMatchObject({ kind: "docx" });
    expect(invoked).toEqual(["https://a.example/1.docx", "https://a.example/2.docx"]);
    expect(paused).toHaveLength(1);
  });

  test("preflight sends an empty batch", async () => {
    const { invoke, requests } = recordingInvoke(existsAll);
    await lambdaSource({ invoke, staging, invocations: 1, lingerMs: 1 }).preflight?.();
    expect(requests).toEqual([{ crawlId: "preflight", records: [] }]);
  });

  test("after a configuration error, rejects every record without invoking again", async () => {
    let invocations = 0;
    const refused = new ConfigError("AWS refused to run the cc-fetch Lambda");
    const source = lambdaSource({
      invoke: async () => {
        invocations++;
        throw refused;
      },
      staging,
      invocations: 1,
      batchSize: 1,
      lingerMs: 1,
    });
    const first = await Promise.allSettled([
      source.fetch(record("https://a.example/x.docx"), fetchOptions),
      source.fetch(record("https://b.example/x.docx"), fetchOptions),
    ]);
    const later = await source
      .fetch(record("https://c.example/x.docx"), fetchOptions)
      .catch((e: unknown) => e);
    expect(first).toEqual([
      { status: "rejected", reason: refused },
      { status: "rejected", reason: refused },
    ]);
    expect(later).toBe(refused);
    expect(invocations).toBe(1);
  });

  test.each([
    [
      "well-formed",
      { url: "https://other.example/", status: "exists", sha256: SHA, sizeBytes: 10 },
    ],
    ["malformed", { url: "https://other.example/", status: "exists", sha256: SHA }],
  ])("stops on a %s result that does not line up with the record sent", async (_, result) => {
    let invocations = 0;
    const source = lambdaSource({
      invoke: async () => {
        invocations++;
        return { results: [result] };
      },
      staging,
      invocations: 1,
      batchSize: 1,
    });
    const first = source.fetch(record("https://a.example/x.docx"), fetchOptions);
    await expect(first).rejects.toThrow("is for https://other.example/");
    await expect(first).rejects.toBeInstanceOf(SourceError);
    await expect(source.fetch(record("https://b.example/x.docx"), fetchOptions)).rejects.toThrow(
      "stopped",
    );
    expect(invocations).toBe(1);
  });

  test.each(["staged", "exists"] as const)(
    "rejects %s results with missing or zero bytes",
    async (status) => {
      for (const sizeBytes of [undefined, 0]) {
        const source = lambdaSource({
          invoke: async ({ records }) => ({
            results: records.map(({ url }) => ({
              url,
              status,
              sha256: SHA,
              sizeBytes,
              stagingKey: STAGED,
            })),
          }),
          staging,
          invocations: 1,
          batchSize: 1,
        });
        await expect(
          source.fetch(record("https://a.example/x.docx"), fetchOptions),
        ).rejects.toThrow("Unexpected cc-fetch result");
      }
    },
  );

  test("rejects a staging key outside incoming/{sha256}/", async () => {
    const source = lambdaSource({
      invoke: async ({ records }) => ({
        results: records.map(({ url }) => ({
          url,
          status: "staged",
          sha256: SHA,
          sizeBytes: 10,
          stagingKey: `documents/${SHA}.docx`,
        })),
      }),
      staging,
      invocations: 1,
      lingerMs: 1,
    });
    await expect(source.fetch(record("https://a.example/x.docx"), fetchOptions)).rejects.toThrow(
      "Unexpected cc-fetch result",
    );
  });
});

describe("processRecord with cc-fetch results", () => {
  type Outcome = Parameters<DbClient["recordOutcome"]>[0];
  const WORD = "https://www.legislation.gov.au/F2020L01234/latest/word";

  function run(
    url: string,
    result: object,
    staging: Staging,
    db: Partial<Pick<DbClient, "getDocument" | "findRemoved">> = {},
    onOutcome: (doc: Outcome) => void = () => {},
  ) {
    const outcomes: Outcome[] = [];
    const stats = { saved: 0, skipped: 0, failed: 0, retryable: 0 };
    const source = lambdaSource({
      invoke: async ({ records }) => ({ results: records.map(() => ({ url, ...result })) }),
      staging,
      invocations: 1,
      lingerMs: 1,
    });
    const done = processRecord(record(url), {
      db: {
        recordOutcome: async (doc) => {
          outcomes.push(doc);
          onOutcome(doc);
        },
        getDocument: db.getDocument ?? (async () => null),
        findRemoved: db.findRemoved ?? (async () => null),
      },
      source,
      config,
      crawlId: "C",
      stats,
      rateLimiter: createRateLimiter({ initialRps: 1000, minRps: 1, maxRps: 1000 }),
      processedHashes: new Set(),
    });
    return done.then(() => ({ outcomes, stats }));
  }

  const staged = (stagingKey = STAGED) => ({
    status: "staged" as const,
    sha256: SHA,
    sizeBytes: 1234,
    stagingKey,
  });

  test("an accepted document is copied to documents/ and its staged copy deleted", async () => {
    const bucket = fakeBucket([STAGED]);
    const { outcomes, stats } = await run(
      WORD,
      { ...staged(), contentDisposition: 'attachment; filename="F2020L01234.docx"' },
      bucket.staging,
    );
    expect(outcomes).toMatchObject([
      {
        id: SHA,
        status: "uploaded",
        file_size_bytes: 1234,
        is_valid_docx: true,
        original_filename: "F2020L01234.docx",
      },
    ]);
    expect(stats).toEqual({ saved: 1, skipped: 0, failed: 0, retryable: 0 });
    expect(bucket.log).toEqual([`copy ${STAGED} documents/${SHA}.docx`, `delete ${STAGED}`]);
    expect([...bucket.objects]).toEqual([`documents/${SHA}.docx`]);
  });

  test("a document the Lambda trimmed is recorded with the bytes it cut and the fetched hash", async () => {
    const bucket = fakeBucket([STAGED]);
    const repair = { kind: "trimmed_appended_bytes", bytes: 4, fetchedSha256: "f".repeat(64) };
    const { outcomes } = await run(WORD, { ...staged(), repair }, bucket.staging);
    expect(outcomes).toMatchObject([
      {
        id: SHA,
        status: "uploaded",
        file_size_bytes: 1234,
        repair: "trimmed_appended_bytes",
        repair_bytes: 4,
        fetched_sha256: "f".repeat(64),
      },
    ]);
    expect(bucket.log).toEqual([`copy ${STAGED} documents/${SHA}.docx`, `delete ${STAGED}`]);
  });

  test("a trimmed copy of another URL's document is a duplicate row that keeps the trim", async () => {
    const bucket = fakeBucket([STAGED]);
    const repair = { kind: "trimmed_appended_bytes", bytes: 2, fetchedSha256: "f".repeat(64) };
    const { outcomes } = await run(WORD, { ...staged(), repair }, bucket.staging, {
      getDocument: async () => ({ id: SHA, source_url: "https://b.example/x.docx" }),
    });
    expect(outcomes).toMatchObject([
      {
        status: "duplicate",
        error_message: `duplicate content of ${SHA}`,
        file_size_bytes: 1234,
        repair: "trimmed_appended_bytes",
        repair_bytes: 2,
        fetched_sha256: "f".repeat(64),
      },
    ]);
    expect(bucket.log).toEqual([`delete ${STAGED}`]);
  });

  test("a document stored as fetched clears any trim an earlier capture of its row recorded", async () => {
    const { outcomes } = await run(WORD, staged(), fakeBucket([STAGED]).staging);
    expect(outcomes).toMatchObject([
      { id: SHA, repair: null, repair_bytes: null, fetched_sha256: null },
    ]);
  });

  test("a document already in documents/ is recorded as uploaded, skipped, and not copied", async () => {
    const bucket = fakeBucket();
    const { outcomes, stats } = await run(
      WORD,
      { status: "exists", sha256: SHA, sizeBytes: 1234 },
      bucket.staging,
    );
    expect(outcomes).toMatchObject([
      { id: SHA, status: "uploaded", original_filename: "unknown.docx" },
    ]);
    expect(stats).toEqual({ saved: 0, skipped: 1, failed: 0, retryable: 0 });
    expect(bucket.log).toEqual([]);
  });

  test("an invalid body is a failed row with the validation error", async () => {
    const bucket = fakeBucket();
    const { outcomes, stats } = await run(
      WORD,
      { status: "invalid", sizeBytes: 50, error: "File too small to be valid docx" },
      bucket.staging,
    );
    expect(outcomes).toMatchObject([
      {
        status: "failed",
        is_valid_docx: false,
        file_size_bytes: 50,
        error_message: "File too small to be valid docx",
      },
    ]);
    expect(outcomes[0]?.id).toStartWith("failed-");
    expect(stats).toEqual({ saved: 0, skipped: 0, failed: 1, retryable: 0 });
    expect(bucket.log).toEqual([]);
  });

  test("a record the Lambda could not fetch is a failed row that names the cause, and retryable", async () => {
    const { outcomes, stats } = await run(
      WORD,
      {
        status: "fetch_failed",
        error: "S3 GetObject failed after 6 attempts: SlowDown: Please reduce your request rate.",
      },
      fakeBucket().staging,
    );
    expect(outcomes).toMatchObject([
      {
        status: "failed",
        error_message:
          "WARC fetch via Lambda failed: S3 GetObject failed after 6 attempts: SlowDown: Please reduce your request rate.",
        is_valid_docx: null,
      },
    ]);
    expect(stats).toEqual({ saved: 0, skipped: 0, failed: 1, retryable: 1 });
  });

  test.each(["storage_failed", "fetch_failed"] as const)(
    "a transient Lambda staging failure (%s) leaves the URL interrupted and retryable",
    async (status) => {
      const { outcomes, stats } = await run(
        WORD,
        { status, error: "R2 upload failed: socket hang up" },
        fakeBucket().staging,
      );
      expect(outcomes).toMatchObject([
        {
          source_url: WORD,
          status: "failed",
          error_message: "R2 upload failed: socket hang up",
          is_valid_docx: null,
        },
      ]);
      expect(outcomes[0]?.id).toStartWith(INTERRUPTED_PREFIX);
      expect(stats).toEqual({ saved: 0, skipped: 0, failed: 1, retryable: 1 });
    },
  );

  test.each(["storage_failed", "fetch_failed"] as const)(
    "a permanent Lambda staging failure (%s) records the failed URL and rejects",
    async (status) => {
      const outcomes: Outcome[] = [];
      const error = NO_SUCH_BUCKET;
      await expect(
        run(WORD, { status, error }, fakeBucket().staging, {}, (doc) => outcomes.push(doc)),
      ).rejects.toThrow(error);
      expect(outcomes).toMatchObject([
        { source_url: WORD, status: "failed", error_message: error },
      ]);
    },
  );

  test("a failed promotion records the failure and cleans up the staged copy", async () => {
    const bucket = fakeBucket([STAGED]);
    const outcomes: Outcome[] = [];
    bucket.staging.promote = async () => {
      throw new Error("copy failed");
    };
    await expect(
      run(WORD, staged(), bucket.staging, {}, (doc) => outcomes.push(doc)),
    ).rejects.toThrow("copy failed");
    expect(outcomes).toMatchObject([
      { source_url: WORD, status: "failed", error_message: "R2 upload failed: copy failed" },
    ]);
    expect(bucket.objects.has(STAGED)).toBe(false);
  });

  describe("a rejected document deletes only its staged copy", () => {
    const other = "https://other.example/x.docx";

    test("as a duplicate of another URL's document", async () => {
      const bucket = fakeBucket([STAGED, `documents/${SHA}.docx`]);
      const { outcomes } = await run(WORD, staged(), bucket.staging, {
        getDocument: async () => ({ id: SHA, source_url: other }),
      });
      expect(outcomes).toMatchObject([
        { status: "duplicate", error_message: `duplicate content of ${SHA}` },
      ]);
      expect(bucket.log).toEqual([`delete ${STAGED}`]);
      expect([...bucket.objects]).toEqual([`documents/${SHA}.docx`]);
    });

    test("as the served correction of an earlier document", async () => {
      const bucket = fakeBucket([STAGED]);
      const { outcomes } = await run(WORD, staged(), bucket.staging, {
        getDocument: async () => ({ id: "raw-id", source_url: other }),
      });
      expect(outcomes).toMatchObject([{ status: "duplicate" }]);
      expect(bucket.log).toEqual([`delete ${STAGED}`]);
    });

    test("as a removed document", async () => {
      const bucket = fakeBucket([STAGED]);
      const { outcomes } = await run(WORD, staged(), bucket.staging, {
        findRemoved: async () => ({
          id: SHA,
          removal_reason: "Owner request",
          match: "content" as const,
        }),
      });
      expect(outcomes).toMatchObject([{ status: "removed", removal_reason: "Owner request" }]);
      expect(bucket.log).toEqual([`delete ${STAGED}`]);
      expect([...bucket.objects]).toEqual([]);
    });
  });

  describe("a database error before the document is kept or rejected deletes its staged copy", () => {
    const down = async () => {
      throw new Error("connection refused");
    };

    test("in the takedown lookup", async () => {
      const bucket = fakeBucket([STAGED]);
      await expect(run(WORD, staged(), bucket.staging, { findRemoved: down })).rejects.toThrow(
        "connection refused",
      );
      expect(bucket.log).toEqual([`delete ${STAGED}`]);
      expect([...bucket.objects]).toEqual([]);
    });

    test("in the duplicate lookup", async () => {
      const bucket = fakeBucket([STAGED]);
      await expect(run(WORD, staged(), bucket.staging, { getDocument: down })).rejects.toThrow(
        "connection refused",
      );
      expect(bucket.log).toEqual([`delete ${STAGED}`]);
      expect([...bucket.objects]).toEqual([]);
    });
  });

  describe("two URLs with the same bytes at once", () => {
    const urlA = "https://a.example/x.docx";
    const urlB = "https://b.example/x.docx";

    test("new bytes: the first is uploaded, the second a duplicate of it, and both staged copies are gone", async () => {
      const bucket = fakeBucket([STAGED, STAGED_2]);
      const rows = new Map<string, string>();
      const db = {
        getDocument: async (sha256: string) => {
          await Bun.sleep(1);
          const source_url = rows.get(sha256);
          return source_url === undefined ? null : { id: sha256, source_url };
        },
      };
      const tracked = (url: string, key: string) =>
        run(url, staged(key), bucket.staging, db, (o) => {
          if (o.status === "uploaded") rows.set(o.id, o.source_url);
        });
      const [a, b] = await Promise.all([tracked(urlA, STAGED), tracked(urlB, STAGED_2)]);
      expect([...a.outcomes, ...b.outcomes].map((o) => o.status)).toEqual([
        "uploaded",
        "duplicate",
      ]);
      expect(b.outcomes[0]).toMatchObject({ error_message: `duplicate content of ${SHA}` });
      expect(rows).toEqual(new Map([[SHA, urlA]]));
      expect([a.stats, b.stats].map((s) => s.saved)).toEqual([1, 0]);
      expect([...bucket.objects]).toEqual([`documents/${SHA}.docx`]);
      expect(bucket.log.filter((l) => l.includes(" documents/") && l.startsWith("delete"))).toEqual(
        [],
      );
    });

    test("one accepted, one a duplicate: the accepted copy still lands in documents/", async () => {
      const bucket = fakeBucket([STAGED, STAGED_2]);
      const [a, b] = await Promise.all([
        run(urlA, staged(STAGED), bucket.staging),
        run(urlB, staged(STAGED_2), bucket.staging, {
          getDocument: async () => ({ id: SHA, source_url: urlA }),
        }),
      ]);
      expect(a.outcomes.map((o) => o.status)).toEqual(["uploaded"]);
      expect(b.outcomes.map((o) => o.status)).toEqual(["duplicate"]);
      expect([...bucket.objects]).toEqual([`documents/${SHA}.docx`]);
      expect(bucket.log.some((l) => l === `delete documents/${SHA}.docx`)).toBe(false);
    });
  });
});

describe("scrape --fetch lambda --retry-failed", () => {
  test("fetches previously failed URLs again through the Lambda", async () => {
    const failedUrl = "https://failed.example/x.docx";
    const md5 = (u: string) => new Bun.CryptoHasher("md5").update(u).digest("hex");
    const invoked: string[] = [];
    const statuses: string[] = [];
    const deps: ScrapeDeps = {
      createDb: async () => ({
        recordOutcome: async (doc) => {
          statuses.push(`${doc.status} ${doc.source_url}`);
        },
        getDocument: async () => null,
        findRemoved: async () => null,
        getProcessedUrlHashes: async (opts) => new Set(opts?.excludeFailed ? [] : [md5(failedUrl)]),
        getPermanentlyFailedUrlHashes: async () => new Set(),
        getUrlsForCrawl: async () => new Set([failedUrl]),
        getFetchFailures: async () => new Map(),
        upsertDuplicateBatch: async () => {},
      }),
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
          invoke: async ({ records }) => {
            invoked.push(...records.map((r) => r.url));
            return { results: records.map(({ url }) => ({ url, ...stagedResult })) };
          },
          staging: fakeBucket([STAGED]).staging,
          invocations: 1,
          lingerMs: 1,
        }),
      streamCdx: async function* () {
        yield record(failedUrl);
      },
      crawlCompleteness: async () => ({
        crawlId: "C",
        status: "complete",
        expected: [],
        present: [],
        missing: [],
      }),
      generateManifest: async () => null,
    };
    const stagedResult = {
      status: "staged" as const,
      sha256: SHA,
      sizeBytes: 10,
      stagingKey: STAGED,
    };
    const options = {
      config,
      crawlIds: ["C"],
      version: "test",
      lambda: { region: "r", invocations: 1 },
    };

    await scrape(options, deps);
    expect(invoked).toEqual([]);

    await scrape({ ...options, retryFailed: true }, deps);
    expect(invoked).toEqual([failedUrl]);
    expect(statuses).toEqual([`uploaded ${failedUrl}`]);
  });
});

describe("scrape --fetch lambda result", () => {
  test("counts records that failed under throttling as retryable, and invalid ones as not", async () => {
    const throttled = "https://throttled.example/x.docx";
    const invalid = "https://invalid.example/x.docx";
    const saved = "https://saved.example/x.docx";
    const results: Record<string, object> = {
      [throttled]: {
        status: "fetch_failed",
        error: "S3 GetObject failed after 6 attempts: SlowDown: Please reduce your request rate.",
      },
      [invalid]: { status: "invalid", sizeBytes: 50, error: "File too small to be valid docx" },
      [saved]: { status: "staged", sha256: SHA, sizeBytes: 10, stagingKey: STAGED },
    };
    const deps: ScrapeDeps = {
      createDb: async () => ({
        recordOutcome: async () => {},
        getDocument: async () => null,
        findRemoved: async () => null,
        getProcessedUrlHashes: async () => new Set(),
        getPermanentlyFailedUrlHashes: async () => new Set(),
        getUrlsForCrawl: async () => new Set(),
        getFetchFailures: async () => new Map(),
        upsertDuplicateBatch: async () => {},
      }),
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
            results: records.map(({ url }) => ({ url, ...results[url] })),
          }),
          staging: fakeBucket([STAGED]).staging,
          invocations: 1,
          lingerMs: 1,
          admission: createAdmission({ max: 1, backOffOn: "overloaded", pauseMs: 1 }),
        }),
      streamCdx: async function* () {
        for (const url of Object.keys(results)) yield record(url);
      },
      crawlCompleteness: async () => ({
        crawlId: "C",
        status: "complete",
        expected: [],
        present: [],
        missing: [],
      }),
      generateManifest: async () => null,
    };
    const result = await scrape(
      { config, crawlIds: ["C"], version: "test", lambda: { region: "r", invocations: 1 } },
      deps,
    );
    expect(result).toEqual({ saved: 1, skipped: 0, failed: 2, retryable: 1 });
  });

  test("a transient R2 failure inside the Lambda interrupts its record and the run finishes", async () => {
    const urls = ["https://a.example/1.docx", "https://a.example/2.docx"];
    const outcomes: string[] = [];
    let manifests = 0;
    let batches = 0;
    const deps: ScrapeDeps = {
      createDb: async () => ({
        recordOutcome: async ({ id, status, source_url }) => {
          outcomes.push(
            `${id.startsWith(INTERRUPTED_PREFIX) ? "interrupted" : status} ${source_url}`,
          );
        },
        getDocument: async () => null,
        findRemoved: async () => null,
        getProcessedUrlHashes: async () => new Set(),
        getPermanentlyFailedUrlHashes: async () => new Set(),
        getUrlsForCrawl: async () => new Set(),
        getFetchFailures: async () => new Map(),
        upsertDuplicateBatch: async () => {},
      }),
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
            results: records.map(({ url }) =>
              batches++ === 0
                ? { url, status: "storage_failed", error: R2_INTERNAL, httpStatus: 500 }
                : { url, status: "staged", sha256: SHA, sizeBytes: 10, stagingKey: STAGED },
            ),
          }),
          staging: fakeBucket([STAGED]).staging,
          invocations: 1,
          batchSize: 1,
          lingerMs: 1,
          admission: createAdmission({ max: 1, backOffOn: "overloaded", pauseMs: 1 }),
        }),
      streamCdx: async function* () {
        for (const url of urls) yield record(url);
      },
      crawlCompleteness: async () => ({
        crawlId: "C",
        status: "complete",
        expected: [],
        present: [],
        missing: [],
      }),
      generateManifest: async () => {
        manifests++;
        return null;
      },
    };
    const result = await scrape(
      { config, crawlIds: ["C"], version: "test", lambda: { region: "r", invocations: 1 } },
      deps,
    );
    expect(result).toEqual({ saved: 1, skipped: 0, failed: 1, retryable: 1 });
    expect(outcomes).toEqual([`interrupted ${urls[0]}`, `uploaded ${urls[1]}`]);
    expect(manifests).toBe(1);
  });
});

describe("scrape --fetch lambda with credentials AWS or R2 refuses", () => {
  const refused = () =>
    awsError(
      "AccessDeniedException",
      "User: arn:aws:iam::1:user/u is not authorized to perform: lambda:InvokeFunction",
    );

  function lambdaDeps(invoke: InvokeCcFetch, urls: string[]) {
    const outcomes: string[] = [];
    const calls = { outcomes, loaded: 0, scanned: 0, manifest: 0 };
    const deps: ScrapeDeps = {
      createDb: async () => ({
        recordOutcome: async (doc) => {
          calls.outcomes.push(`${doc.status} ${doc.source_url}`);
        },
        getDocument: async () => null,
        findRemoved: async () => null,
        getProcessedUrlHashes: async () => {
          calls.loaded++;
          return new Set();
        },
        getPermanentlyFailedUrlHashes: async () => new Set(),
        getUrlsForCrawl: async () => new Set(),
        getFetchFailures: async () => new Map(),
        upsertDuplicateBatch: async () => {},
      }),
      createStorage: () => ({
        read: async () => null,
        write: async () => {},
        writeIfNotExists: async () => true,
        exists: async () => false,
        copy: async () => false,
        delete: async () => {},
      }),
      createSource: () =>
        lambdaSource({ invoke, staging: fakeBucket().staging, invocations: 2, lingerMs: 1 }),
      streamCdx: async function* () {
        for (const url of urls) {
          calls.scanned++;
          yield record(url);
        }
      },
      crawlCompleteness: async () => ({
        crawlId: "C",
        status: "complete",
        expected: [],
        present: [],
        missing: [],
      }),
      generateManifest: async () => {
        calls.manifest++;
        return null;
      },
    };
    return { deps, calls };
  }

  const options = {
    config,
    crawlIds: ["C"],
    version: "test",
    lambda: { region: "us-east-1", invocations: 2 },
  };
  const urls = Array.from({ length: 120 }, (_, i) => `https://a.example/${i}.docx`);

  test("refused credentials stop the run before it loads or scans anything", async () => {
    const invoke = ccFetchInvoker(async () => {
      throw refused();
    });
    const { deps, calls } = lambdaDeps(invoke, urls);
    const err = await scrape(options, deps).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConfigError);
    expect(String(err)).toContain("not authorized to perform: lambda:InvokeFunction");
    expect(calls).toEqual({ outcomes: [], loaded: 0, scanned: 0, manifest: 0 });
  });

  test("credentials refused mid-run stop it without marking a record failed", async () => {
    const invoke = ccFetchInvoker(async (command) => {
      const payload = command.input.Payload;
      if (typeof payload === "string" && payload.includes('"crawlId":"preflight"')) {
        return { StatusCode: 200, Payload: encode({ results: [] }) };
      }
      throw refused();
    });
    const { deps, calls } = lambdaDeps(invoke, urls);
    await expect(scrape(options, deps)).rejects.toBeInstanceOf(ConfigError);
    expect(calls.outcomes).toEqual([]);
    expect(calls.manifest).toBe(0);
    expect(calls.scanned).toBeLessThan(urls.length);
  });

  const lambdaUploadRefusals: [CcFetchResult["status"], string][] = [
    [
      "storage_failed",
      "R2 upload failed: InvalidAccessKeyId: The AWS Access Key Id you provided does not exist",
    ],
    ["storage_failed", "R2 upload failed: Forbidden: UnknownError"],
    ["fetch_failed", "R2 upload failed: AccessDenied: Access Denied"],
  ];

  test.each(lambdaUploadRefusals)(
    "R2 refusing the Lambda's upload (%s %s) stops the run without marking the record failed",
    async (status, error) => {
      const invoke: InvokeCcFetch = async ({ records }) => ({
        results: records.map(({ url }) => ({ url, status, error })),
      });
      const { deps, calls } = lambdaDeps(invoke, urls.slice(0, 1));
      const err = await scrape(options, deps).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ConfigError);
      expect(String(err)).toContain("R2 refused the cc-fetch Lambda's upload to incoming/");
      expect(calls.outcomes).toEqual([]);
      expect(calls.manifest).toBe(0);
    },
  );

  test("R2 refusing the promotion to documents/ stops the run without marking the record failed", async () => {
    const invoke: InvokeCcFetch = async ({ records }) => ({
      results: records.map(({ url }) => ({
        url,
        status: "staged",
        sha256: SHA,
        sizeBytes: 10,
        stagingKey: STAGED,
      })),
    });
    const { deps, calls } = lambdaDeps(invoke, urls.slice(0, 1));
    deps.createSource = () =>
      lambdaSource({
        invoke,
        staging: {
          promote: async () => {
            throw awsError("AccessDenied", "Access Denied");
          },
          drop: async () => {},
        },
        invocations: 1,
        lingerMs: 1,
      });
    const err = await scrape(options, deps).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConfigError);
    expect(String(err)).toContain(`R2 refused the upload of ${SHA}: Access Denied`);
    expect(calls.outcomes).toEqual([]);
  });

  test("a promotion R2 refuses stops the run without invoking the batches still queued", async () => {
    const invoked: string[] = [];
    const invoke: InvokeCcFetch = async ({ records }) => {
      invoked.push(...records.map((r) => r.url));
      await Bun.sleep(5);
      return {
        results: records.map(({ url }) => ({
          url,
          status: "staged",
          sha256: SHA,
          sizeBytes: 10,
          stagingKey: STAGED,
        })),
      };
    };
    const { deps, calls } = lambdaDeps(invoke, urls.slice(0, 4));
    deps.createSource = () =>
      lambdaSource({
        invoke,
        staging: {
          promote: async () => {
            throw awsError("AccessDenied", "Access Denied");
          },
          drop: async () => {},
        },
        invocations: 4,
        batchSize: 1,
        lingerMs: 1,
        admission: createAdmission({ max: 1 }),
      });
    const err = await scrape(options, deps).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConfigError);
    expect(invoked).toEqual(urls.slice(0, 2));
    expect(calls.manifest).toBe(0);
  });

  test("a 403 with no body from R2's HeadObject before the promotion stops the run", async () => {
    const invoke: InvokeCcFetch = async ({ records }) => ({
      results: records.map(({ url }) => ({
        url,
        status: "staged",
        sha256: SHA,
        sizeBytes: 10,
        stagingKey: STAGED,
      })),
    });
    const { deps, calls } = lambdaDeps(invoke, urls.slice(0, 1));
    deps.createSource = () =>
      lambdaSource({
        invoke,
        staging: r2Staging(async () => {
          throw Object.assign(awsError("Unknown", "UnknownError"), {
            $metadata: { httpStatusCode: 403 },
          });
        }, "bucket"),
        invocations: 1,
        lingerMs: 1,
      });
    const err = await scrape(options, deps).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConfigError);
    expect(String(err)).toContain(`R2 refused the upload of ${SHA}: HTTP 403.`);
    expect(calls.outcomes).toEqual([]);
  });
});

describe("scrape --fetch lambda stopped mid-batch", () => {
  test("promotes or drops every staged copy in flight before it exits", async () => {
    const urls = Array.from({ length: 6 }, (_, i) => `https://a.example/${i}.docx`);
    const { objects, staging } = fakeBucket();
    let stop = () => {};
    let batches = 0;
    const invoke: InvokeCcFetch = async ({ records }) => {
      if (records.length === 0) return { results: [] };
      batches++;
      stop();
      await Bun.sleep(5);
      return {
        results: records.map(({ url }, i) => {
          const stagingKey = `incoming/${SHA}/00000000-0000-0000-0000-00000000000${i}.docx`;
          objects.add(stagingKey);
          return { url, status: "staged", sha256: SHA, sizeBytes: 10, stagingKey };
        }),
      };
    };
    const outcomes: string[] = [];
    const deps: ScrapeDeps = {
      createDb: async () => ({
        recordOutcome: async (doc) => {
          outcomes.push(doc.status);
        },
        getDocument: async () => null,
        findRemoved: async () => null,
        getProcessedUrlHashes: async () => new Set(),
        getPermanentlyFailedUrlHashes: async () => new Set(),
        getUrlsForCrawl: async () => new Set(),
        getFetchFailures: async () => new Map(),
        upsertDuplicateBatch: async () => {},
      }),
      createStorage: () => ({
        read: async () => null,
        write: async () => {},
        writeIfNotExists: async () => true,
        exists: async () => false,
        copy: async () => false,
        delete: async () => {},
      }),
      createSource: () =>
        lambdaSource({ invoke, staging, invocations: 1, batchSize: 2, lingerMs: 1 }),
      streamCdx: async function* () {
        for (const url of urls) yield record(url);
      },
      crawlCompleteness: async () => ({
        crawlId: "C",
        status: "complete",
        expected: [],
        present: [],
        missing: [],
      }),
      generateManifest: async () => null,
      onStopSignal: (handler) => {
        stop = handler;
        return () => {};
      },
    };
    const options = {
      config,
      crawlIds: ["C"],
      version: "test",
      lambda: { region: "r", invocations: 1 },
    };
    await expect(scrape(options, deps)).rejects.toBeInstanceOf(ScrapeInterrupted);
    expect(batches).toBe(1);
    expect(outcomes).toEqual(["uploaded", "uploaded"]);
    expect([...objects].filter((key) => key.startsWith("incoming/"))).toEqual([]);
  });
});

describe("congestionOf", () => {
  const failed = (error: string) => [
    parseCcFetchResult({ url: "u", status: "fetch_failed", error }),
  ];

  test.each([
    "S3 GetObject failed after 6 attempts: SlowDown: Please reduce your request rate.",
    "S3 GetObject failed after 3 attempts, with no time left to retry: Unknown: 503",
    "The invocation ran out of time before this record",
  ])("a record that failed under throttling overloads: %s", (error) => {
    expect(congestionOf(failed(error), 0)).toBe("overloaded");
  });

  test("throttled reads that were retried successfully only congest", () => {
    expect(congestionOf([], 2)).toBe("congested");
  });

  test("a transient R2 failure inside the Lambda overloads, and a permanent one does not", () => {
    const staging = (error: string, httpStatus?: number) => [
      parseCcFetchResult({ url: "u", status: "storage_failed", error, httpStatus }),
    ];
    expect(congestionOf(staging(R2_INTERNAL, 500), 0)).toBe("overloaded");
    expect(congestionOf(failed("R2 upload failed: socket hang up"), 0)).toBe("overloaded");
    expect(congestionOf(staging(NO_SUCH_BUCKET, 404), 0)).toBe("clear");
  });

  test("other failures, and results that do not parse, are clear", () => {
    const missing =
      "S3 GetObject failed after 1 attempts: NoSuchKey: The specified key does not exist.";
    expect(congestionOf(failed(missing), 0)).toBe("clear");
    expect(congestionOf([parseCcFetchResult({ url: "u", status: "fetch_failed" })], 0)).toBe(
      "clear",
    );
    expect(congestionOf([], 0)).toBe("clear");
  });
});

describe("scrape --fetch lambda with a failed invocation", () => {
  const url = (i: number) => `https://a.example/${i}.docx`;

  async function scrapeTwoCrawls(invoke: InvokeCcFetch, c1Records: number) {
    const outcomes: { id: string; status: string; url: string; crawl: string }[] = [];
    const invoked: string[] = [];
    let manifests = 0;
    const deps: ScrapeDeps = {
      createDb: async () => ({
        recordOutcome: async (doc) => {
          outcomes.push({
            id: doc.id,
            status: doc.status,
            url: doc.source_url,
            crawl: doc.crawl_id,
          });
        },
        getDocument: async () => null,
        findRemoved: async () => null,
        getProcessedUrlHashes: async () => new Set(),
        getPermanentlyFailedUrlHashes: async () => new Set(),
        getUrlsForCrawl: async () => new Set(),
        getFetchFailures: async () => new Map(),
        upsertDuplicateBatch: async () => {},
      }),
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
          invoke: async (request) => {
            invoked.push(...request.records.map((r) => r.url));
            return invoke(request);
          },
          staging: fakeBucket().staging,
          invocations: 1,
          batchSize: 2,
          lingerMs: 1,
          admission: createAdmission({ max: 1 }),
        }),
      streamCdx: async function* (_, crawlId) {
        const urls = Array.from({ length: c1Records }, (_, i) => url(i));
        for (const each of crawlId === "C1" ? urls : ["https://b.example/x.docx"]) {
          yield record(each);
        }
      },
      crawlCompleteness: async (_, crawlId) => ({
        crawlId,
        status: "complete",
        expected: [],
        present: [],
        missing: [],
      }),
      generateManifest: async () => {
        manifests++;
        return null;
      },
    };
    const err = await scrape(
      {
        config,
        crawlIds: ["C1", "C2"],
        version: "test",
        lambda: { region: "us-east-1", invocations: 1 },
      },
      deps,
    ).catch((e: unknown) => e);
    return { err, outcomes, invoked, manifests };
  }

  test("fails only that batch: the run goes on, leaves the batch to a rerun, and skips the manifest", async () => {
    const { err, outcomes, manifests } = await scrapeTwoCrawls(async ({ crawlId, records }) => {
      if (records.length === 0) return { results: [] };
      if (crawlId === "C1" && records.some((r) => r.url === url(2))) {
        throw new Error("cc-fetch Lambda failed: Task timed out after 300.00 seconds");
      }
      return {
        results: records.map(({ url }) => ({ url, status: "exists", sha256: SHA, sizeBytes: 10 })),
      };
    }, 6);
    expect(String(err)).toContain(
      "2 records were not fetched because their cc-fetch invocation failed " +
        "(first error: cc-fetch Lambda failed: Task timed out after 300.00 seconds)",
    );
    expect(String(err)).toContain("The manifest was not regenerated.");
    expect(err).not.toBeInstanceOf(ScrapeInterrupted);
    expect(manifests).toBe(0);
    const interrupted = outcomes.filter((o) => o.id.startsWith(INTERRUPTED_PREFIX));
    expect(interrupted.map((o) => [o.status, o.url])).toEqual([
      ["failed", url(2)],
      ["failed", url(3)],
    ]);
    expect(outcomes.filter((o) => o.status === "uploaded").map((o) => o.url)).toEqual([
      url(0),
      url(1),
      url(4),
      url(5),
      "https://b.example/x.docx",
    ]);
  });

  test("five failed invocations in a row stop the run before the next crawl", async () => {
    const { err, outcomes, invoked, manifests } = await scrapeTwoCrawls(async ({ records }) => {
      if (records.length === 0) return { results: [] };
      throw new Error("cc-fetch Lambda failed: Task timed out after 300.00 seconds");
    }, 14);
    expect(String(err)).toContain(
      "5 cc-fetch invocations in a row failed, the last with: cc-fetch Lambda failed",
    );
    expect(String(err)).toContain("The manifest was not regenerated.");
    expect(manifests).toBe(0);
    expect(invoked).toEqual(Array.from({ length: 10 }, (_, i) => url(i)));
    expect(outcomes.every((o) => o.id.startsWith(INTERRUPTED_PREFIX))).toBe(true);
    expect(invoked.filter((u) => !outcomes.some((o) => o.url === u))).toEqual([]);
  });
});

describe.skipIf(!testDatabaseUrl())("scrape --fetch lambda failures in the database", () => {
  const slowDown =
    "S3 GetObject failed after 13 attempts, with no time left to retry: SlowDown: Please reduce your request rate.";

  async function scrapeWith(
    db: DbClient,
    url: string,
    respond: () => "throttled" | "timed out" | "exists",
    retryFailed = false,
  ) {
    const fetched: string[] = [];
    const deps: ScrapeDeps = {
      createDb: async () => db,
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
          invoke: async ({ records }) => {
            if (records.length === 0) return { results: [] };
            fetched.push(...records.map((r) => r.url));
            const outcome = respond();
            if (outcome === "timed out") {
              throw new Error("cc-fetch Lambda failed: Task timed out after 300.00 seconds");
            }
            return {
              results: records.map((r) =>
                outcome === "throttled"
                  ? { url: r.url, status: "fetch_failed" as const, error: slowDown }
                  : { url: r.url, status: "exists" as const, sha256: SHA, sizeBytes: 10 },
              ),
              throttles: outcome === "throttled" ? 13 : 0,
            };
          },
          staging: fakeBucket().staging,
          invocations: 1,
          lingerMs: 1,
          admission: createAdmission({ max: 1 }),
        }),
      streamCdx: async function* () {
        yield record(url);
      },
      crawlCompleteness: async (_, crawlId) => ({
        crawlId,
        status: "complete",
        expected: [],
        present: [],
        missing: [],
      }),
      generateManifest: async () => null,
    };
    const options = {
      config,
      crawlIds: ["C"],
      version: "test",
      lambda: { region: "us-east-1", invocations: 1 },
      retryFailed,
    };
    const error = await scrape(options, deps).then(
      () => undefined,
      (e: unknown) => e,
    );
    return { fetched, error };
  }

  const md5 = (u: string) => new Bun.CryptoHasher("md5").update(u).digest("hex");

  async function selectRows(query: Promise<unknown>): Promise<unknown[]> {
    const rows = await query;
    if (!Array.isArray(rows)) throw new Error("Query did not return rows");
    return Array.from<unknown>(rows);
  }

  test("a record throttled until the Lambda gave up is never permanent and --retry-failed fetches it again", async () => {
    const databaseUrl = testDatabaseUrl() ?? "";
    const db = await createDb(databaseUrl);
    const sql = new SQL(databaseUrl);
    const url = `https://example.org/${crypto.randomUUID()}.docx`;
    try {
      expect((await scrapeWith(db, url, () => "throttled")).fetched).toEqual([url]);
      const [row] = await selectRows(
        sql`SELECT status, is_valid_docx, error_message FROM documents WHERE source_url = ${url}`,
      );
      expect(row).toMatchObject({
        status: "failed",
        is_valid_docx: null,
        error_message: `WARC fetch via Lambda failed: ${slowDown}`,
      });
      expect((await db.getPermanentlyFailedUrlHashes()).has(md5(url))).toBe(false);
      expect((await scrapeWith(db, url, () => "exists")).fetched).toEqual([]);
      expect((await scrapeWith(db, url, () => "exists", true)).fetched).toEqual([url]);
      const rows = await selectRows(sql`SELECT status FROM documents WHERE source_url = ${url}`);
      expect(rows).toEqual([{ status: "uploaded" }]);
    } finally {
      await sql`DELETE FROM documents WHERE source_url = ${url}`;
      await sql.close();
      await db.close();
    }
  });

  test("a record in a timed-out invocation is interrupted, and a plain rerun fetches it again", async () => {
    const databaseUrl = testDatabaseUrl() ?? "";
    const db = await createDb(databaseUrl);
    const sql = new SQL(databaseUrl);
    const url = `https://example.org/${crypto.randomUUID()}.docx`;
    try {
      const first = await scrapeWith(db, url, () => "timed out");
      expect(String(first.error)).toContain("The manifest was not regenerated.");
      const [row] = await selectRows(
        sql`SELECT id, status FROM documents WHERE source_url = ${url}`,
      );
      expect(row).toMatchObject({ status: "failed" });
      expect(JSON.stringify(row)).toContain(`"id":"${INTERRUPTED_PREFIX}`);
      const rerun = await scrapeWith(db, url, () => "exists");
      expect(rerun).toEqual({ fetched: [url], error: undefined });
      const rows = await selectRows(sql`SELECT status FROM documents WHERE source_url = ${url}`);
      expect(rows).toEqual([{ status: "uploaded" }]);
    } finally {
      await sql`DELETE FROM documents WHERE source_url = ${url}`;
      await sql.close();
      await db.close();
    }
  });
});

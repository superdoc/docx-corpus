import { describe, expect, test } from "bun:test";
import {
  type CcFetchRecord,
  type CcFetchResult,
  computeHash,
  isThrottleError,
  parseCcFetchResult,
} from "@docx-corpus/scraper/core";
import { type FailureReason, failureReasonOf } from "@docx-corpus/shared/failure-reasons";
import { awsDeps, createHandler, type Deps } from "./index";
import { declaringInflatedBytes, docxBytes } from "@docx-corpus/scraper/test-zip";

function first<T>(items: T[]): T {
  const [item] = items;
  if (item === undefined) throw new Error("Expected at least one item");
  return item;
}

const DOCX = docxBytes();

const errorOf = (result: CcFetchResult) => ("error" in result ? result.error : undefined);

function gzippedWarc(body: Uint8Array, httpHeaders = "", warcHeaders = "") {
  const http = new Uint8Array([
    ...new TextEncoder().encode(
      `HTTP/1.1 200 OK\r\n${httpHeaders}Content-Length: ${body.length}\r\n\r\n`,
    ),
    ...body,
  ]);
  const warc = new Uint8Array([
    ...new TextEncoder().encode(
      `WARC/1.0\r\nWARC-Type: response\r\n${warcHeaders}Content-Length: ${http.length}\r\n\r\n`,
    ),
    ...http,
    13,
    10,
    13,
    10,
  ]);
  return Bun.gzipSync(warc);
}

const slowDown = () =>
  Object.assign(new Error("Please reduce your request rate."), {
    name: "SlowDown",
    $metadata: { httpStatusCode: 503 },
  });

function fakeDeps(overrides: Partial<Deps> = {}) {
  const calls: {
    gets: string[];
    puts: { key: string; body: Uint8Array }[];
    sleeps: number;
    delays: number[];
    clock: number;
  } = {
    gets: [],
    puts: [],
    sleeps: 0,
    delays: [],
    clock: 0,
  };
  const deps: Deps = {
    getRange: async (key, range) => {
      calls.gets.push(`${key} ${range}`);
      return gzippedWarc(DOCX);
    },
    exists: async () => false,
    put: async (key, body) => {
      calls.puts.push({ key, body });
    },
    sleep: async (ms) => {
      calls.sleeps++;
      calls.delays.push(ms);
      calls.clock += ms;
    },
    now: () => calls.clock,
    random: () => 0,
    ...overrides,
  };
  return { deps, calls };
}

const record = (overrides: Partial<CcFetchRecord> = {}): CcFetchRecord => ({
  url: "https://a.example/x.docx",
  warcFilename: "crawl-data/CC-MAIN-2026-12/segments/1/warc/f.warc.gz",
  offset: 1000,
  length: 500,
  ...overrides,
});

const run = (deps: Deps, records: CcFetchRecord[] = [record()], remainingMs?: number) =>
  createHandler(deps)(
    { crawlId: "CC-MAIN-2026-12", records },
    remainingMs === undefined ? undefined : { getRemainingTimeInMillis: () => remainingMs },
  );

describe("cc-fetch", () => {
  test("reads each record's byte range from its WARC file and stages a new docx under incoming/", async () => {
    const { deps, calls } = fakeDeps();
    const sha256 = await computeHash(DOCX);
    const { results } = await run(deps);
    expect(results).toEqual([
      {
        url: record().url,
        status: "staged",
        sha256,
        sizeBytes: DOCX.length,
        stagingKey: first(calls.puts).key,
      },
    ]);
    expect(calls.gets).toEqual([`${record().warcFilename} bytes=1000-1499`]);
    expect(first(calls.puts).key).toMatch(new RegExp(`^incoming/${sha256}/[0-9a-f-]{36}\\.docx$`));
    expect(first(calls.puts).body).toEqual(DOCX);
  });

  test("stages two captures of the same bytes under different keys and never writes documents/", async () => {
    const { deps, calls } = fakeDeps();
    const { results } = await run(deps, [record(), record({ url: "https://b.example/x.docx" })]);
    expect(results.map((r) => r.status)).toEqual(["staged", "staged"]);
    expect(new Set(results.map((r) => ("stagingKey" in r ? r.stagingKey : undefined))).size).toBe(
      2,
    );
    expect(calls.puts.every((p) => p.key.startsWith("incoming/"))).toBe(true);
  });

  test("returns the response's Content-Disposition", async () => {
    const header = 'Content-Disposition: attachment; filename="a.docx"\r\n';
    const { deps } = fakeDeps({ getRange: async () => gzippedWarc(DOCX, header) });
    const { results } = await run(deps);
    expect(first(results)).toMatchObject({ contentDisposition: 'attachment; filename="a.docx"' });
  });

  test("stages a docx a website sent with bytes after it as the trimmed file, and says so", async () => {
    const served = new Uint8Array([...DOCX, ...new TextEncoder().encode("\n<!-- footer -->\n")]);
    const { deps, calls } = fakeDeps({ getRange: async () => gzippedWarc(served) });
    const sha256 = await computeHash(DOCX);
    const { results } = await run(deps);
    expect(results).toEqual([
      {
        url: record().url,
        status: "staged",
        sha256,
        sizeBytes: DOCX.length,
        repair: {
          kind: "trimmed_appended_bytes",
          bytes: served.length - DOCX.length,
          fetchedSha256: await computeHash(served),
        },
        stagingKey: first(calls.puts).key,
      },
    ]);
    expect(first(calls.puts).body).toEqual(DOCX);
    expect(parseCcFetchResult(JSON.parse(JSON.stringify(first(results))))).toEqual(first(results));
  });

  test("stages a docx a server sent 1 byte short of its end record as the completed file", async () => {
    const short = DOCX.subarray(0, -1);
    const { deps, calls } = fakeDeps({ getRange: async () => gzippedWarc(short) });
    expect(first((await run(deps)).results)).toMatchObject({
      status: "staged",
      sha256: await computeHash(DOCX),
      sizeBytes: DOCX.length,
      repair: { kind: "padded_end_record", bytes: 1, fetchedSha256: await computeHash(short) },
    });
    expect(first(calls.puts).body).toEqual(DOCX);
  });

  test("checks R2 for the trimmed file's key and reports the trim on a file it already has", async () => {
    const served = new Uint8Array([...DOCX, 0, 0, 0]);
    const asked: string[] = [];
    const { deps, calls } = fakeDeps({
      getRange: async () => gzippedWarc(served),
      exists: async (key) => {
        asked.push(key);
        return true;
      },
    });
    const sha256 = await computeHash(DOCX);
    expect(first((await run(deps)).results)).toEqual({
      url: record().url,
      status: "exists",
      sha256,
      sizeBytes: DOCX.length,
      repair: {
        kind: "trimmed_appended_bytes",
        bytes: 3,
        fetchedSha256: await computeHash(served),
      },
    });
    expect(asked).toEqual([`documents/${sha256}.docx`]);
    expect(calls.puts).toEqual([]);
  });

  test("does not upload a document R2 already has", async () => {
    const { deps, calls } = fakeDeps({ exists: async () => true });
    const { results } = await run(deps);
    expect(first(results)).toMatchObject({ status: "exists", sha256: await computeHash(DOCX) });
    expect(calls.puts).toEqual([]);
  });

  test("reports a body that is not a docx as invalid and uploads nothing", async () => {
    const html = new TextEncoder().encode("<html>Not found</html>");
    const { deps, calls } = fakeDeps({ getRange: async () => gzippedWarc(html) });
    expect((await run(deps)).results).toEqual([
      {
        url: record().url,
        status: "invalid",
        sizeBytes: html.length,
        error: "File too small to be valid docx",
        reason: "invalid_too_small",
      },
    ]);
    expect(calls.puts).toEqual([]);
  });

  test("reports a docx cut off before its central directory as invalid and uploads nothing", async () => {
    const cut = DOCX.subarray(0, DOCX.length - 10);
    const { deps, calls } = fakeDeps({ getRange: async () => gzippedWarc(cut) });
    expect((await run(deps)).results).toEqual([
      {
        url: record().url,
        status: "invalid",
        sizeBytes: cut.length,
        error: "File is truncated: no end of central directory",
        reason: "invalid_truncated",
      },
    ]);
    expect(calls.puts).toEqual([]);
  });

  test("reports a docx that inflates past the limit as invalid and uploads nothing", async () => {
    const bomb = declaringInflatedBytes(DOCX, 600 * 1024 * 1024);
    const { deps, calls } = fakeDeps({ getRange: async () => gzippedWarc(bomb) });
    expect(first((await run(deps)).results)).toMatchObject({
      status: "invalid",
      sizeBytes: bomb.length,
      reason: "invalid_inflate_limit",
    });
    expect(calls.puts).toEqual([]);
  });

  test("stages a whole docx from a record Common Crawl marked truncated", async () => {
    const { deps, calls } = fakeDeps({
      getRange: async () => gzippedWarc(DOCX, "", "WARC-Truncated: length\r\n"),
    });
    expect(first((await run(deps)).results)).toMatchObject({
      status: "staged",
      sizeBytes: DOCX.length,
    });
    expect(calls.puts.map(({ body }) => body)).toEqual([DOCX]);
  });

  test("reports a docx Common Crawl cut short as invalid and uploads nothing", async () => {
    const { deps, calls } = fakeDeps({
      getRange: async () => gzippedWarc(DOCX.subarray(0, -30), "", "WARC-Truncated: length\r\n"),
    });
    expect(first((await run(deps)).results)).toMatchObject({
      status: "invalid",
      error: "File is truncated: Common Crawl cut the record short (WARC-Truncated: length)",
      reason: "invalid_warc_truncated",
    });
    expect(calls.puts).toEqual([]);
  });

  test("retries SlowDown with backoff", async () => {
    let attempts = 0;
    const { deps, calls } = fakeDeps({
      getRange: async () => {
        if (++attempts <= 2) throw slowDown();
        return gzippedWarc(DOCX);
      },
    });
    expect(first((await run(deps)).results).status).toBe("staged");
    expect(calls.sleeps).toBe(2);
  });

  test("backs off exponentially from 1-2 s, with jitter, up to a 30-60 s cap", async () => {
    const delays = async (random: number) => {
      const { deps, calls } = fakeDeps({
        getRange: async () => {
          throw slowDown();
        },
        random: () => random,
      });
      await run(deps);
      return calls.delays.slice(0, 8);
    };
    expect(await delays(0)).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000]);
    expect(await delays(1)).toEqual([2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000, 60_000]);
  });

  test("without a deadline, gives up after 20 attempts and reports why", async () => {
    let attempts = 0;
    const { deps } = fakeDeps({
      getRange: async () => {
        attempts++;
        throw slowDown();
      },
    });
    expect(await run(deps)).toEqual({
      results: [
        {
          url: record().url,
          status: "fetch_failed",
          error:
            "S3 GetObject failed after 20 attempts: SlowDown: Please reduce your request rate.",
          reason: "warc_throttled",
          httpStatus: 503,
        },
      ],
      throttles: 20,
    });
    expect(attempts).toBe(20);
  });

  test.each([
    ["a 503 with no error name", { name: "Unknown", $metadata: { httpStatusCode: 503 } }],
    ["a 429", { name: "TooManyRequests", $metadata: { httpStatusCode: 429 } }],
    ["ThrottlingException", { name: "ThrottlingException", $metadata: { httpStatusCode: 400 } }],
  ])("counts %s as throttling and retries it", async (_, shape) => {
    let attempts = 0;
    const { deps } = fakeDeps({
      getRange: async () => {
        if (++attempts === 1) throw Object.assign(new Error("throttled"), shape);
        return gzippedWarc(DOCX);
      },
    });
    const response = await run(deps);
    expect(first(response.results).status).toBe("staged");
    expect(response.throttles).toBe(1);
  });

  test.each<[number, number | undefined, string, FailureReason]>([
    [
      503,
      undefined,
      "S3 GetObject failed after 20 attempts: Unknown: UnknownError (HTTP 503)",
      "warc_throttled",
    ],
    [
      429,
      35_000,
      "S3 GetObject failed after 3 attempts, with no time left to retry: Unknown: UnknownError (HTTP 429)",
      "deadline_exceeded",
    ],
  ])(
    "keeps the status of a nameless %d in the record's error so clients see the throttling",
    async (status, remainingMs, error, reason) => {
      const { deps } = fakeDeps({
        getRange: async () => {
          throw Object.assign(new Error("UnknownError"), {
            name: "Unknown",
            $metadata: { httpStatusCode: status },
          });
        },
      });
      const response = await run(deps, [record()], remainingMs);
      const result = first(response.results);
      expect(result).toEqual({
        url: record().url,
        status: "fetch_failed",
        error,
        reason,
        httpStatus: status,
      });
      expect(isThrottleError(errorOf(result) ?? "")).toBe(true);
      expect(response.throttles).toBeGreaterThan(0);
    },
  );

  test("adds no status to a read error that already names its throttling", async () => {
    const { deps } = fakeDeps({
      getRange: async () => {
        throw Object.assign(new Error("Service Unavailable"), {
          name: "ServiceUnavailable",
          $metadata: { httpStatusCode: 503 },
        });
      },
    });
    expect(errorOf(first((await run(deps)).results))).toBe(
      "S3 GetObject failed after 20 attempts: ServiceUnavailable: Service Unavailable",
    );
  });

  test("retries a timed-out read without counting it as throttling", async () => {
    let attempts = 0;
    const { deps } = fakeDeps({
      getRange: async () => {
        if (++attempts === 1) {
          throw Object.assign(new Error("The operation was aborted due to timeout"), {
            name: "TimeoutError",
          });
        }
        return gzippedWarc(DOCX);
      },
    });
    const response = await run(deps);
    expect(first(response.results).status).toBe("staged");
    expect(response.throttles).toBe(0);
  });

  test("bounds each read by the time left before the deadline, at most 60 s", async () => {
    const timeouts: number[] = [];
    const { deps } = fakeDeps({
      getRange: async (_key, _range, timeoutMs) => {
        timeouts.push(timeoutMs);
        return gzippedWarc(DOCX);
      },
    });
    await run(deps, [record()], 300_000);
    await run(deps, [record()], 70_000);
    expect(timeouts).toEqual([60_000, 40_000]);
  });

  test("bounds each R2 call by the time left in the invocation, at most 60 s", async () => {
    const storageTimeouts = async (remainingMs: number) => {
      const timeouts: number[] = [];
      const { deps, calls } = fakeDeps({
        getRange: async () => {
          calls.clock += 15_000;
          return gzippedWarc(DOCX);
        },
        exists: async (_key, timeoutMs) => {
          timeouts.push(timeoutMs);
          calls.clock += 5_000;
          return false;
        },
        put: async (_key, _body, timeoutMs) => {
          timeouts.push(timeoutMs);
        },
      });
      await run(deps, [record()], remainingMs);
      return timeouts;
    };
    expect(await storageTimeouts(300_000)).toEqual([60_000, 60_000]);
    expect(await storageTimeouts(50_000)).toEqual([30_000, 25_000]);
  });

  describe("with the invocation's remaining time", () => {
    const alwaysSlowDown = async () => {
      throw slowDown();
    };

    test("stops retrying when the next backoff would leave under 30 seconds", async () => {
      const { deps, calls } = fakeDeps({ getRange: alwaysSlowDown });
      expect(first((await run(deps, [record()], 35_000)).results)).toEqual({
        url: record().url,
        status: "fetch_failed",
        error:
          "S3 GetObject failed after 3 attempts, with no time left to retry: SlowDown: Please reduce your request rate.",
        reason: "deadline_exceeded",
        httpStatus: 503,
      });
      expect(calls.clock).toBeLessThan(5_000);
    });

    test("fails records it has not started once that time is used up", async () => {
      const { deps, calls } = fakeDeps();
      expect(first((await run(deps, [record()], 30_000)).results)).toEqual({
        url: record().url,
        status: "fetch_failed",
        error: "The invocation ran out of time before this record",
        reason: "deadline_exceeded",
      });
      expect(calls.gets).toEqual([]);
    });

    test("keeps retrying a throttled read for most of a 300-second invocation", async () => {
      const { deps, calls } = fakeDeps({ getRange: alwaysSlowDown });
      expect(await run(deps, [record()], 300_000)).toEqual({
        results: [
          {
            url: record().url,
            status: "fetch_failed",
            error:
              "S3 GetObject failed after 13 attempts, with no time left to retry: SlowDown: Please reduce your request rate.",
            reason: "deadline_exceeded",
            httpStatus: 503,
          },
        ],
        throttles: 13,
      });
      expect(calls.clock).toBe(241_000);
    });

    test("records that ran out of time do not lower the next invocation's parallelism", async () => {
      const { deps } = fakeDeps();
      const handle = createHandler(deps);
      const late = Array.from({ length: 20 }, (_, i) => record({ url: `https://a.example/${i}` }));
      const { results } = await handle(
        { crawlId: "C", records: late },
        { getRemainingTimeInMillis: () => 30_000 },
      );
      expect(new Set(results.map(errorOf))).toEqual(
        new Set(["The invocation ran out of time before this record"]),
      );
      let inFlight = 0;
      let peak = 0;
      deps.getRange = async () => {
        peak = Math.max(peak, ++inFlight);
        await Bun.sleep(1);
        inFlight--;
        return gzippedWarc(DOCX);
      };
      await handle({ crawlId: "C", records: late });
      expect(peak).toBe(8);
    });

    test("returns a result for every record of a fully throttled batch inside a 300-second timeout", async () => {
      const { deps, calls } = fakeDeps({ getRange: alwaysSlowDown });
      const records = Array.from({ length: 50 }, (_, i) =>
        record({ url: `https://a.example/${i}` }),
      );
      const { results } = await run(deps, records, 300_000);
      expect(results.map((r) => r.status)).toEqual(records.map(() => "fetch_failed"));
      expect(calls.clock).toBeLessThan(270_000);
    });
  });

  test.each<[string, number | undefined, number, FailureReason]>([
    ["NoSuchKey", 404, 1, "warc_not_found"],
    ["InvalidRange", 416, 1, "warc_not_found"],
    ["AccessDenied", 403, 1, "warc_forbidden"],
    ["Unknown", 403, 1, "warc_forbidden"],
    ["InternalError", 500, 20, "warc_http_error"],
    ["TimeoutError", undefined, 20, "warc_network"],
  ])(
    "reports a %s read error (HTTP %p) after %d attempts as %s, as the CLI would classify its message",
    async (name, httpStatusCode, attempts, reason) => {
      const { deps } = fakeDeps({
        getRange: async () => {
          throw Object.assign(new Error("failed"), { name, $metadata: { httpStatusCode } });
        },
      });
      const result = first((await run(deps)).results);
      expect(result).toEqual({
        url: record().url,
        status: "fetch_failed",
        error: `S3 GetObject failed after ${attempts} attempts: ${name === "Unknown" ? "Forbidden" : name}: failed`,
        reason,
        httpStatus: httpStatusCode,
      });
      expect<string>(
        failureReasonOf(`WARC fetch via Lambda failed: ${errorOf(result)}`, null),
      ).toBe(reason);
    },
  );

  test("does not retry a missing WARC file", async () => {
    let attempts = 0;
    const { deps } = fakeDeps({
      getRange: async () => {
        attempts++;
        throw Object.assign(new Error("The specified key does not exist."), {
          name: "NoSuchKey",
          $metadata: { httpStatusCode: 404 },
        });
      },
    });
    expect(errorOf(first((await run(deps)).results))).toBe(
      "S3 GetObject failed after 1 attempts: NoSuchKey: The specified key does not exist.",
    );
    expect(attempts).toBe(1);
  });

  test("fails a record with a bad byte range without reading S3", async () => {
    const { deps, calls } = fakeDeps();
    const { results } = await run(deps, [record({ length: 0 })]);
    expect(first(results)).toMatchObject({ status: "fetch_failed", reason: "warc_unparseable" });
    expect(errorOf(first(results))).toContain("Invalid WARC byte range");
    expect(calls.gets).toEqual([]);
  });

  test("reports an R2 failure per record", async () => {
    const { deps } = fakeDeps({
      put: async () => {
        throw new Error("socket hang up");
      },
    });
    expect(first((await run(deps)).results)).toEqual({
      url: record().url,
      status: "storage_failed",
      error: "R2 upload failed: socket hang up",
      reason: "stage_upload_failed",
    });
  });

  test("names a 403 from R2's HeadObject, which has no body, Forbidden", async () => {
    const { deps } = fakeDeps({
      exists: async () => {
        throw Object.assign(new Error("UnknownError"), {
          name: "Unknown",
          $metadata: { httpStatusCode: 403 },
        });
      },
    });
    expect(first((await run(deps)).results)).toMatchObject({
      status: "storage_failed",
      error: "R2 upload failed: Forbidden: UnknownError",
      reason: "stage_upload_failed",
      httpStatus: 403,
    });
  });

  test("answers in request order and refuses batches over 50 records", async () => {
    const { deps } = fakeDeps();
    const urls = ["https://a.example/1", "https://a.example/2", "https://a.example/3"];
    const { results } = await run(
      deps,
      urls.map((url) => record({ url })),
    );
    expect(results.map((r) => r.url)).toEqual(urls);
    await expect(
      run(
        deps,
        Array.from({ length: 51 }, () => record()),
      ),
    ).rejects.toThrow("at most 50 records");
  });
});

describe("cc-fetch's event", () => {
  test.each([
    ["no event", null],
    ["an event with no crawlId", { records: [record()] }],
    ["a record with no warcFilename", { crawlId: "C", records: [record(), { url: "u" }] }],
    ["a record with a string offset", { crawlId: "C", records: [{ ...record(), offset: "1000" }] }],
  ])("rejects %s before reading anything", async (_, event) => {
    const { deps, calls } = fakeDeps();
    await expect(createHandler(deps)(event)).rejects.toThrow();
    expect(calls.gets).toEqual([]);
    expect(calls.puts).toEqual([]);
  });

  test("answers the CLI's preflight, an empty batch, without reading anything", async () => {
    const { deps, calls } = fakeDeps();
    expect(await createHandler(deps)({ crawlId: "preflight", records: [] })).toEqual({
      results: [],
      throttles: 0,
    });
    expect(calls.gets).toEqual([]);
  });

  test("returns only results the CLI reads back unchanged", async () => {
    const html = new TextEncoder().encode("<html>Not found</html>");
    const header = 'Content-Disposition: attachment; filename="a.docx"\r\n';
    const scenarios: Partial<Deps>[] = [
      { getRange: async () => gzippedWarc(DOCX, header) },
      { exists: async () => true },
      { getRange: async () => gzippedWarc(html) },
      { getRange: async () => Promise.reject(new Error("socket hang up")) },
      {
        getRange: async () =>
          Promise.reject(
            Object.assign(new Error("Access Denied"), {
              name: "AccessDenied",
              $metadata: { httpStatusCode: 403 },
            }),
          ),
      },
      {
        put: async () => {
          throw new Error("socket hang up");
        },
      },
    ];
    const results: CcFetchResult[] = [];
    for (const overrides of scenarios) {
      results.push(...(await run(fakeDeps(overrides).deps)).results);
    }
    expect(results.map((r) => r.status)).toEqual([
      "staged",
      "exists",
      "invalid",
      "fetch_failed",
      "fetch_failed",
      "storage_failed",
    ]);
    for (const result of results) {
      const wire = JSON.stringify(result);
      expect(JSON.stringify(parseCcFetchResult(JSON.parse(wire)))).toBe(wire);
    }
  });
});

describe("cc-fetch under sustained throttling", () => {
  function concurrentReads(throttleFirst: number) {
    let reads = 0;
    let inFlight = 0;
    let peak = 0;
    const getRange = async () => {
      const read = ++reads;
      peak = Math.max(peak, ++inFlight);
      await Bun.sleep(1);
      inFlight--;
      if (read <= throttleFirst) throw slowDown();
      return gzippedWarc(DOCX);
    };
    return { getRange, peak: () => peak, resetPeak: () => (peak = 0) };
  }

  const records = (n: number) =>
    Array.from({ length: n }, (_, i) => record({ url: `https://a.example/${i}` }));

  test("reads at most 8 records at once", async () => {
    const reads = concurrentReads(0);
    const { deps } = fakeDeps({ getRange: reads.getRange });
    await run(deps, records(30));
    expect(reads.peak()).toBe(8);
  });

  test("after throttling, the same container reads fewer records at once and recovers slowly", async () => {
    const reads = concurrentReads(8);
    const { deps } = fakeDeps({ getRange: reads.getRange });
    const handle = createHandler(deps);
    const first = await handle({ crawlId: "C", records: records(8) });
    expect(first.throttles).toBe(8);
    expect(first.results.map((r) => r.status)).toEqual(records(8).map(() => "staged"));
    reads.resetPeak();
    await handle({ crawlId: "C", records: records(8) });
    expect(reads.peak()).toBe(4);
  });
});

describe("awsDeps", () => {
  function client(
    send: (
      command: { input: unknown },
      options?: { abortSignal?: AbortSignal },
    ) => Promise<{ Body?: { transformToByteArray(): Promise<Uint8Array> } }>,
  ) {
    return { send };
  }

  test("reads ranges from the commoncrawl bucket, aborting a read that outlives its timeout", async () => {
    const inputs: unknown[] = [];
    const signals: (AbortSignal | undefined)[] = [];
    const commoncrawl = client(async (command, options) => {
      inputs.push(command.input);
      signals.push(options?.abortSignal);
      return { Body: { transformToByteArray: async () => new Uint8Array([1, 2]) } };
    });
    const deps = awsDeps(
      commoncrawl,
      client(async () => ({})),
      "bucket",
    );
    expect(await deps.getRange("crawl-data/f.warc.gz", "bytes=0-1", 1)).toEqual(
      new Uint8Array([1, 2]),
    );
    expect(inputs).toEqual([
      { Bucket: "commoncrawl", Key: "crawl-data/f.warc.gz", Range: "bytes=0-1" },
    ]);
    await Bun.sleep(5);
    expect(signals[0]?.aborted).toBe(true);
  });

  test("aborts an R2 call that outlives its timeout", async () => {
    const signals: (AbortSignal | undefined)[] = [];
    const r2 = client(async (_command, options) => {
      signals.push(options?.abortSignal);
      return {};
    });
    const deps = awsDeps(
      client(async () => ({})),
      r2,
      "bucket",
    );
    await deps.exists("documents/x.docx", 1);
    await deps.put("incoming/x.docx", new Uint8Array([1]), 60_000);
    await Bun.sleep(5);
    expect(signals.map((signal) => signal?.aborted)).toEqual([true, false]);
  });

  test("treats a 404 from R2's HeadObject as absent and rethrows anything else", async () => {
    const notFound = Object.assign(new Error("NotFound"), {
      name: "NotFound",
      $metadata: { httpStatusCode: 404 },
    });
    const absent = awsDeps(
      client(async () => ({})),
      client(async () => Promise.reject(notFound)),
      "b",
    );
    expect(await absent.exists("documents/x.docx", 1_000)).toBe(false);

    const present = awsDeps(
      client(async () => ({})),
      client(async () => ({})),
      "b",
    );
    expect(await present.exists("documents/x.docx", 1_000)).toBe(true);

    const denied = Object.assign(new Error("Forbidden"), { $metadata: { httpStatusCode: 403 } });
    const broken = awsDeps(
      client(async () => ({})),
      client(async () => Promise.reject(denied)),
      "b",
    );
    await expect(broken.exists("documents/x.docx", 1_000)).rejects.toThrow("Forbidden");
  });
});

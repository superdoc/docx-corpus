import { describe, expect, test } from "bun:test";
import { type CcFetchRecord, computeHash } from "@docx-corpus/scraper/core";
import { awsDeps, createHandler, type Deps } from "./index";
import { docxBytes } from "@docx-corpus/scraper/test-zip";

function first<T>(items: T[]): T {
  const [item] = items;
  if (item === undefined) throw new Error("Expected at least one item");
  return item;
}

const DOCX = docxBytes();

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
    clock: number;
  } = {
    gets: [],
    puts: [],
    sleeps: 0,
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
      calls.clock += ms;
    },
    now: () => calls.clock,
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
    expect(new Set(results.map((r) => r.stagingKey)).size).toBe(2);
    expect(calls.puts.every((p) => p.key.startsWith("incoming/"))).toBe(true);
  });

  test("returns the response's Content-Disposition", async () => {
    const header = 'Content-Disposition: attachment; filename="a.docx"\r\n';
    const { deps } = fakeDeps({ getRange: async () => gzippedWarc(DOCX, header) });
    const { results } = await run(deps);
    expect(first(results).contentDisposition).toBe('attachment; filename="a.docx"');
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
      },
    ]);
    expect(calls.puts).toEqual([]);
  });

  test("reports a record Common Crawl marked truncated as invalid and uploads nothing", async () => {
    const { deps, calls } = fakeDeps({
      getRange: async () => gzippedWarc(DOCX, "", "WARC-Truncated: length\r\n"),
    });
    expect(first((await run(deps)).results)).toMatchObject({
      status: "invalid",
      error: "File is truncated: Common Crawl cut the record short (WARC-Truncated: length)",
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

  test("gives up after five retries and reports why", async () => {
    let attempts = 0;
    const { deps } = fakeDeps({
      getRange: async () => {
        attempts++;
        throw slowDown();
      },
    });
    expect(first((await run(deps)).results)).toEqual({
      url: record().url,
      status: "fetch_failed",
      error: "S3 GetObject failed after 6 attempts: SlowDown: Please reduce your request rate.",
    });
    expect(attempts).toBe(6);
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
      });
      expect(calls.clock).toBeLessThan(5_000);
    });

    test("fails records it has not started once that time is used up", async () => {
      const { deps, calls } = fakeDeps();
      expect(first((await run(deps, [record()], 30_000)).results)).toEqual({
        url: record().url,
        status: "fetch_failed",
        error: "The invocation ran out of time before this record",
      });
      expect(calls.gets).toEqual([]);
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
    expect(first((await run(deps)).results).error).toBe(
      "S3 GetObject failed after 1 attempts: NoSuchKey: The specified key does not exist.",
    );
    expect(attempts).toBe(1);
  });

  test("fails a record with a bad byte range without reading S3", async () => {
    const { deps, calls } = fakeDeps();
    const { results } = await run(deps, [record({ length: 0 })]);
    expect(first(results)).toMatchObject({ status: "fetch_failed" });
    expect(first(results).error).toContain("Invalid WARC byte range");
    expect(calls.gets).toEqual([]);
  });

  test("reports an R2 failure per record", async () => {
    const { deps } = fakeDeps({
      put: async () => {
        throw new Error("socket hang up");
      },
    });
    expect(first((await run(deps)).results)).toMatchObject({
      status: "storage_failed",
      error: "R2 upload failed: socket hang up",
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

describe("awsDeps", () => {
  function client(
    send: (command: {
      input: unknown;
    }) => Promise<{ Body?: { transformToByteArray(): Promise<Uint8Array> } }>,
  ) {
    return { send };
  }

  test("reads ranges from the commoncrawl bucket", async () => {
    const inputs: unknown[] = [];
    const commoncrawl = client(async (command) => {
      inputs.push(command.input);
      return { Body: { transformToByteArray: async () => new Uint8Array([1, 2]) } };
    });
    const deps = awsDeps(
      commoncrawl,
      client(async () => ({})),
      "bucket",
    );
    expect(await deps.getRange("crawl-data/f.warc.gz", "bytes=0-1")).toEqual(
      new Uint8Array([1, 2]),
    );
    expect(inputs).toEqual([
      { Bucket: "commoncrawl", Key: "crawl-data/f.warc.gz", Range: "bytes=0-1" },
    ]);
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
    expect(await absent.exists("documents/x.docx")).toBe(false);

    const present = awsDeps(
      client(async () => ({})),
      client(async () => ({})),
      "b",
    );
    expect(await present.exists("documents/x.docx")).toBe(true);

    const denied = Object.assign(new Error("Forbidden"), { $metadata: { httpStatusCode: 403 } });
    const broken = awsDeps(
      client(async () => ({})),
      client(async () => Promise.reject(denied)),
      "b",
    );
    await expect(broken.exists("documents/x.docx")).rejects.toThrow("Forbidden");
  });
});

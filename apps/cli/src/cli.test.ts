import { describe, expect, spyOn, test } from "bun:test";
import {
  CDX_FILTER_VERSION,
  type CrawlDeps,
  ScrapeInterrupted,
  type scrape,
} from "@docx-corpus/scraper";
import { ConfigError } from "@docx-corpus/shared";
import { testDatabaseUrl } from "@docx-corpus/shared/test-database";
import { SQL } from "bun";
import { filterMissingShards, runCdxFilter } from "./commands/cdx-filter";
import { runClassify } from "./commands/classify";
import { runCrawls } from "./commands/crawls";
import { retryKind } from "./commands/extract";
import { parseCrawlSpec, parseFetchFlags, runScrape } from "./commands/scrape";
import { parseFlags } from "./flags";
import { version } from "../../../package.json";

const testUrl = testDatabaseUrl() ?? "";

describe("filterMissingShards", () => {
  const shard = (n: number) => `cc-index/collections/C/indexes/cdx-0000${n}.gz`;
  const deps: CrawlDeps = {
    fetch: async () =>
      new Response(Bun.gzipSync(new TextEncoder().encode([0, 1, 2].map(shard).join("\n")))),
    listObjects: async () => [{ key: "cdx-filtered/v2/C/cdx-00001.jsonl", size: 1 }],
  };

  test("invokes the Lambda only for a partial crawl's missing shards and returns those that failed", async () => {
    const invoked: string[] = [];
    const failed = await filterMissingShards(
      "C",
      deps,
      async ({ cdxPath, crawlId }) => {
        invoked.push(cdxPath);
        if (cdxPath === shard(2)) throw new Error("throttled");
        return {
          filterVersion: CDX_FILTER_VERSION,
          cdxPath,
          outputKey: `cdx-filtered/v2/${crawlId}/cdx-00000.jsonl`,
          records: 2,
          docx: 1,
          ooxml: 1,
          invalid: 0,
        };
      },
      { concurrency: 10, attempts: 2, sleep: async () => {} },
    );
    expect(invoked).toEqual([shard(0), shard(2), shard(2)]);
    expect(failed).toEqual([shard(2)]);
  });
});

describe("runCdxFilter", () => {
  test("rejects a --crawl that is not a crawl ID before reading any config", async () => {
    await expect(runCdxFilter(["--crawl", "../CC-MAIN-2026-08"])).rejects.toThrow(
      new ConfigError('--crawl got an invalid crawl ID "../CC-MAIN-2026-08"'),
    );
  });

  test("refuses to queue the Lambda when R2_ENDPOINT points at another store", async () => {
    const env = {
      R2_ACCESS_KEY_ID: "key",
      R2_SECRET_ACCESS_KEY: "secret",
      R2_ENDPOINT: "http://localhost:9000",
    };
    const saved = Object.entries(env).map(([k]) => [k, process.env[k]] as const);
    Object.assign(process.env, env);
    try {
      for (const flags of [["--crawl", "C"], ["--all"], ["--latest", "1"]]) {
        await expect(runCdxFilter(flags)).rejects.toThrow("unset R2_ENDPOINT to filter crawls");
      }
    } finally {
      for (const [k, v] of saved) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  test("the header names the CLI version", async () => {
    const env = {
      R2_ACCESS_KEY_ID: "key",
      R2_SECRET_ACCESS_KEY: "secret",
      R2_ENDPOINT: "http://localhost:9000",
    };
    const saved = Object.entries(env).map(([k]) => [k, process.env[k]] as const);
    Object.assign(process.env, env);
    const lines: string[] = [];
    const log = spyOn(console, "log").mockImplementation((line: string) => {
      lines.push(line);
    });
    const crawlList = spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("", { status: 503 }),
    );
    try {
      await expect(runCdxFilter([])).rejects.toThrow("Failed to fetch crawl list: 503");
      expect(lines[0]).toBe(`\ndocx-corpus v${version}\n`);
    } finally {
      crawlList.mockRestore();
      log.mockRestore();
      for (const [k, v] of saved) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});

describe("runCrawls", () => {
  test("the header names the CLI version", async () => {
    const server = Bun.serve({
      port: 0,
      hostname: "localhost",
      fetch: () =>
        new Response(
          `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>bucket</Name><IsTruncated>false</IsTruncated></ListBucketResult>`,
          { headers: { "content-type": "application/xml" } },
        ),
    });
    const keys = [
      "CLOUDFLARE_ACCOUNT_ID",
      "R2_ACCESS_KEY_ID",
      "R2_SECRET_ACCESS_KEY",
      "R2_BUCKET_NAME",
      "R2_ENDPOINT",
    ];
    const saved = keys.map((k) => [k, process.env[k]] as const);
    for (const k of keys) delete process.env[k];
    Object.assign(process.env, {
      R2_ACCESS_KEY_ID: "key",
      R2_SECRET_ACCESS_KEY: "secret",
      R2_BUCKET_NAME: "bucket",
      R2_ENDPOINT: `http://localhost:${server.port}`,
    });
    const lines: string[] = [];
    const log = spyOn(console, "log").mockImplementation((line: string) => {
      lines.push(line);
    });
    const exit = spyOn(process, "exit").mockImplementation((code): never => {
      throw new Error(`exit ${code}`);
    });
    try {
      await expect(runCrawls([])).rejects.toThrow("exit 0");
      expect(lines[0]).toBe(`\ndocx-corpus v${version}\n`);
    } finally {
      exit.mockRestore();
      log.mockRestore();
      await server.stop(true);
      for (const [k, v] of saved) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});

describe.skipIf(!testUrl)("runClassify", () => {
  test("the header names the CLI version", async () => {
    const sql = new SQL({ url: testUrl });
    await sql`DELETE FROM documents`;
    await sql.close();
    const saved = process.env.DATABASE_URL;
    process.env.DATABASE_URL = testUrl;
    const lines: string[] = [];
    const log = spyOn(console, "log").mockImplementation((line: string) => {
      lines.push(line);
    });
    try {
      await runClassify([]);
      expect(lines[0]).toBe(`\ndocx-corpus v${version}\n`);
      expect(lines).toContain("All documents are already classified.");
    } finally {
      log.mockRestore();
      if (saved === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = saved;
    }
  });
});

describe("parseCrawlSpec", () => {
  test("a bare number is a count of the latest crawls", () => {
    expect(parseCrawlSpec("3")).toEqual({ count: 3 });
    expect(parseCrawlSpec("0")).toEqual({ count: 0 });
  });

  test("anything else is a single ID or a comma-separated list", () => {
    expect(parseCrawlSpec("CC-MAIN-2025-51")).toEqual({ ids: ["CC-MAIN-2025-51"] });
    expect(parseCrawlSpec("CC-MAIN-2025-51 , CC-MAIN-2025-48,")).toEqual({
      ids: ["CC-MAIN-2025-51", "CC-MAIN-2025-48"],
    });
  });

  test("a list of only commas has no IDs", () => {
    expect(parseCrawlSpec(",,,")).toEqual({ ids: [] });
  });

  test("rejects an ID that is not a crawl ID", () => {
    expect(() => parseCrawlSpec("CC-MAIN-2025-51,CC MAIN")).toThrow(
      new ConfigError('--crawl got an invalid crawl ID "CC MAIN"'),
    );
  });
});

describe("parseFetchFlags", () => {
  test("fetches over HTTPS by default", () => {
    expect(parseFetchFlags({})).toBeUndefined();
    expect(parseFetchFlags({ fetch: "https" })).toBeUndefined();
  });

  test("--fetch lambda defaults to us-east-1 and 5 invocations", () => {
    expect(parseFetchFlags({ fetch: "lambda" })).toEqual({ region: "us-east-1", invocations: 5 });
    expect(
      parseFetchFlags({ fetch: "lambda", region: "us-west-2", "lambda-concurrency": "4" }),
    ).toEqual({ region: "us-west-2", invocations: 4 });
  });

  test("rejects other sources and Lambda settings without --fetch lambda", () => {
    expect(() => parseFetchFlags({ fetch: "s3" })).toThrow(
      '--fetch must be https or lambda, got "s3"',
    );
    expect(() => parseFetchFlags({ "lambda-concurrency": "4" })).toThrow("need --fetch lambda");
    expect(() => parseFetchFlags({ fetch: "lambda", "lambda-concurrency": "0" })).toThrow(
      "--lambda-concurrency must be a positive integer",
    );
  });
});

describe("parseFlags", () => {
  const options = {
    crawl: { type: "string" },
    force: { type: "boolean", short: "f" },
  } as const;

  test("reads long and short flags, and the last repeated value wins", () => {
    expect(parseFlags(["--crawl", "3", "-f", "--crawl", "X"], "", options)).toEqual({
      crawl: "X",
      force: true,
    });
  });

  test("rejects unknown flags and missing values", () => {
    expect(() => parseFlags(["--crawll", "3"], "", options)).toThrow("Unknown option '--crawll'");
    expect(() => parseFlags(["--crawl"], "", options)).toThrow("argument missing");
  });

  test("reports multi-line parseArgs errors on one line", () => {
    expect(() => parseFlags(["--crawl", "--force"], "", options)).toThrow(/^[^\n]*$/);
  });
});

describe("retryKind", () => {
  test("accepts the retryable error kinds and passes through an absent value", () => {
    expect(retryKind("worker")).toBe("worker");
    expect(retryKind("timeout")).toBe("timeout");
    expect(retryKind(undefined)).toBeUndefined();
  });

  test("rejects other kinds", () => {
    for (const value of ["", "docling", "all", "toString"]) {
      expect(() => retryKind(value)).toThrow("--retry-errors must be one of worker, timeout");
    }
  });
});

describe("runScrape", () => {
  class Exited extends Error {
    constructor(readonly code: number) {
      super(`exit ${code}`);
    }
  }
  const exit = (code: number): never => {
    throw new Exited(code);
  };

  async function scrapeWith(run: typeof scrape, args = ["--crawl", "C"]) {
    const saved = process.env.DATABASE_URL;
    process.env.DATABASE_URL = "postgres://localhost/unused";
    const errors: string[] = [];
    const writeError = spyOn(console, "error").mockImplementation((line: string) => {
      errors.push(line);
    });
    try {
      const outcome = await runScrape(args, { run, exit }).catch((e: unknown) => e);
      return { outcome, errors };
    } finally {
      writeError.mockRestore();
      if (saved === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = saved;
    }
  }

  test("exits 0 after a finished scrape of the requested crawls", async () => {
    const scraped: (string[] | undefined)[] = [];
    const { outcome, errors } = await scrapeWith(async (options) => {
      scraped.push(options.crawlIds);
      return { saved: 0, skipped: 0, failed: 0, retryable: 0 };
    });
    expect(scraped).toEqual([["C"]]);
    expect(outcome).toEqual(new Exited(0));
    expect(errors).toEqual([]);
  });

  test("regenerates the manifest unless --no-manifest is passed", async () => {
    const skipped: (boolean | undefined)[] = [];
    const run: typeof scrape = async (options) => {
      skipped.push(options.skipManifest);
      return { saved: 0, skipped: 0, failed: 0, retryable: 0 };
    };
    await scrapeWith(run);
    await scrapeWith(run, ["--crawl", "C", "--no-manifest"]);
    expect(skipped).toEqual([undefined, true]);
  });

  test("prints why a stopped scrape ended and exits 130", async () => {
    const { outcome, errors } = await scrapeWith(async () => {
      throw new ScrapeInterrupted("Stopped. Rerun the same command to continue.");
    });
    expect(outcome).toEqual(new Exited(130));
    expect(errors).toEqual(["Stopped. Rerun the same command to continue."]);
  });

  test("lets any other failure propagate without exiting", async () => {
    const { outcome, errors } = await scrapeWith(async () => {
      throw new Error("R2 refused the keys");
    });
    expect(outcome).not.toBeInstanceOf(Exited);
    expect(String(outcome)).toContain("R2 refused the keys");
    expect(errors).toEqual([]);
  });
});

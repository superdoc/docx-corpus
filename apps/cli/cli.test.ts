import { describe, expect, spyOn, test } from "bun:test";
import { type CrawlDeps, ScrapeInterrupted, type scrape } from "@docx-corpus/scraper";
import { filterMissingShards, runCdxFilter } from "./commands/cdx-filter";
import { retryKind } from "./commands/extract";
import { parseCrawlSpec, parseFetchFlags, runScrape } from "./commands/scrape";
import { parseFlags, positiveInt } from "./flags";

describe("filterMissingShards", () => {
  const shard = (n: number) => `cc-index/collections/C/indexes/cdx-0000${n}.gz`;
  const deps: CrawlDeps = {
    fetch: async () =>
      new Response(Bun.gzipSync(new TextEncoder().encode([0, 1, 2].map(shard).join("\n")))),
    listObjects: async () => [{ key: "cdx-filtered/C/cdx-00001.jsonl", size: 1 }],
  };

  test("invokes the Lambda only for a partial crawl's missing shards and returns those that failed", async () => {
    const invoked: string[] = [];
    const failed = await filterMissingShards(
      "C",
      deps,
      async ({ cdxPath }) => {
        invoked.push(cdxPath);
        if (cdxPath === shard(2)) throw new Error("throttled");
      },
      10,
    );
    expect(invoked).toEqual([shard(0), shard(2)]);
    expect(failed).toEqual([shard(2)]);
  });
});

describe("runCdxFilter", () => {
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
});

describe("parseFetchFlags", () => {
  test("fetches over HTTPS by default", () => {
    expect(parseFetchFlags({})).toBeUndefined();
    expect(parseFetchFlags({ fetch: "https" })).toBeUndefined();
  });

  test("--fetch lambda defaults to us-east-1 and 10 invocations", () => {
    expect(parseFetchFlags({ fetch: "lambda" })).toEqual({ region: "us-east-1", invocations: 10 });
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

describe("positiveInt", () => {
  test("parses positive integers and passes through an absent value", () => {
    expect(positiveInt("50", "--batch")).toBe(50);
    expect(positiveInt(undefined, "--batch")).toBeUndefined();
  });

  test("rejects empty, zero, negatives, and non-numbers", () => {
    for (const value of ["", "0", "-1", "abc", "1.5"]) {
      expect(() => positiveInt(value, "--batch")).toThrow("--batch must be a positive integer");
    }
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

  async function scrapeWith(run: typeof scrape) {
    const saved = process.env.DATABASE_URL;
    process.env.DATABASE_URL = "postgres://localhost/unused";
    const errors: string[] = [];
    const writeError = spyOn(console, "error").mockImplementation((line: string) => {
      errors.push(line);
    });
    try {
      const outcome = await runScrape(["--crawl", "C"], { run, exit }).catch((e: unknown) => e);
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
    });
    expect(scraped).toEqual([["C"]]);
    expect(outcome).toEqual(new Exited(0));
    expect(errors).toEqual([]);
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

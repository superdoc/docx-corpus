import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { ConfigError } from "@docx-corpus/shared";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  type CrawlDeps,
  defaultShardPathsCacheDir,
  fileShardPathsCache,
  getCrawlCompleteness,
  listFilteredCrawls,
  planCdxFilter,
  r2CrawlDeps,
} from "./crawls";

const shardPath = (crawlId: string, n: number) =>
  `cc-index/collections/${crawlId}/indexes/cdx-${String(n).padStart(5, "0")}.gz`;

function pathsFile(crawlId: string, shards: number) {
  const lines = Array.from({ length: shards }, (_, n) => shardPath(crawlId, n));
  lines.push(
    `cc-index/collections/${crawlId}/indexes/cluster.idx`,
    `cc-index/collections/${crawlId}/metadata.yaml`,
  );
  return Bun.gzipSync(new TextEncoder().encode(`${lines.join("\n")}\n`));
}

function fakeDeps(shardsPerCrawl: Record<string, number>, keys: string[]): CrawlDeps {
  return {
    fetch: async (url) => {
      const crawlId = url.split("/").at(-2) ?? "";
      const shards = shardsPerCrawl[crawlId];
      return shards === undefined
        ? new Response(null, { status: 404 })
        : new Response(pathsFile(crawlId, shards));
    },
    listObjects: async (prefix) =>
      keys.filter((key) => key.startsWith(prefix)).map((key) => ({ key, size: 10 })),
  };
}

describe("crawl completeness", () => {
  test("a crawl with every CDX shard filtered is complete; cluster.idx and metadata are not shards", async () => {
    const deps = fakeDeps({ C: 2 }, [
      "cdx-filtered/v2/C/cdx-00000.jsonl",
      "cdx-filtered/v2/C/cdx-00001.jsonl",
    ]);
    expect(await getCrawlCompleteness("C", deps)).toEqual({
      crawlId: "C",
      status: "complete",
      expected: ["cdx-00000", "cdx-00001"],
      present: ["cdx-00000", "cdx-00001"],
      missing: [],
    });
  });

  test("a crawl missing some shards is partial and names them", async () => {
    const deps = fakeDeps({ C: 3 }, [
      "cdx-filtered/v2/C/cdx-00001.jsonl",
      "cdx-filtered/v2/C/other.txt",
    ]);
    expect(await getCrawlCompleteness("C", deps)).toMatchObject({
      status: "partial",
      present: ["cdx-00001"],
      missing: ["cdx-00000", "cdx-00002"],
    });
  });

  test("shards written by an older filter version do not count", async () => {
    const deps = fakeDeps({ C: 2 }, [
      "cdx-filtered/C/cdx-00000.jsonl",
      "cdx-filtered/C/cdx-00001.jsonl",
      "cdx-filtered/v2/C/cdx-00001.jsonl",
    ]);
    expect(await getCrawlCompleteness("C", deps)).toMatchObject({
      status: "partial",
      present: ["cdx-00001"],
      missing: ["cdx-00000"],
    });
    expect((await listFilteredCrawls(deps)).map((c) => [c.id, c.files])).toEqual([["C", 1]]);
  });

  test("shards the previous filter version wrote still count, so its crawls are not filtered again", async () => {
    const deps = fakeDeps({ C: 3 }, [
      "cdx-filtered/v2/C/cdx-00000.jsonl",
      "cdx-filtered/v2/C/cdx-00001.jsonl",
      "cdx-filtered/v3/C/cdx-00001.jsonl",
      "cdx-filtered/v3/C/cdx-00002.jsonl",
    ]);
    expect(await planCdxFilter("C", deps)).toMatchObject({
      completeness: { status: "complete", missing: [] },
      shardPaths: [],
    });
    expect((await listFilteredCrawls(deps)).map((c) => [c.id, c.files, c.totalSize])).toEqual([
      ["C", 3, 30],
    ]);
  });

  test("a crawl with no shards is unfiltered", async () => {
    expect(await getCrawlCompleteness("C", fakeDeps({ C: 2 }, []))).toMatchObject({
      status: "unfiltered",
      missing: ["cdx-00000", "cdx-00001"],
    });
  });

  test("fails when Common Crawl's paths file cannot be fetched", async () => {
    await expect(getCrawlCompleteness("X", fakeDeps({}, []))).rejects.toThrow(
      "Failed to fetch CDX paths for X: 404",
    );
  });

  test("retries Common Crawl's paths file through 503s and network errors", async () => {
    const delays: number[] = [];
    const unavailable = new Response("Service Unavailable", { status: 503 });
    const responses = [
      async () => unavailable,
      async (): Promise<Response> => {
        throw new TypeError("fetch failed");
      },
      async () => new Response(pathsFile("C", 1)),
    ];
    const deps: CrawlDeps = {
      ...fakeDeps({}, ["cdx-filtered/v2/C/cdx-00000.jsonl"]),
      fetch: () => {
        const respond = responses.shift();
        if (!respond) throw new Error("Fetched the paths file more often than expected");
        return respond();
      },
      sleep: async (ms) => {
        delays.push(ms);
      },
    };
    expect((await getCrawlCompleteness("C", deps)).status).toBe("complete");
    expect(delays).toHaveLength(2);
    expect(delays[0]).toBeGreaterThanOrEqual(1000);
    expect(delays[1]).toBeGreaterThanOrEqual(2000);
    expect(unavailable.bodyUsed).toBe(true);
  });

  test("retries Common Crawl's paths file when reading its body fails", async () => {
    const delays: number[] = [];
    const reset = new ReadableStream({
      start(controller) {
        controller.error(new TypeError("connection reset"));
      },
    });
    const responses = [new Response(reset), new Response(pathsFile("C", 1))];
    const deps: CrawlDeps = {
      ...fakeDeps({}, ["cdx-filtered/v2/C/cdx-00000.jsonl"]),
      fetch: async () => responses.shift() ?? Response.error(),
      sleep: async (ms) => {
        delays.push(ms);
      },
    };
    expect((await getCrawlCompleteness("C", deps)).status).toBe("complete");
    expect(delays).toHaveLength(1);
  });

  test("gives up on a paths file that stays unavailable", async () => {
    let calls = 0;
    const deps: CrawlDeps = {
      ...fakeDeps({}, []),
      fetch: async () => {
        calls++;
        return new Response(null, { status: 503 });
      },
      sleep: async () => {},
    };
    await expect(getCrawlCompleteness("C", deps)).rejects.toThrow(
      "Failed to fetch CDX paths for C: 503",
    );
    expect(calls).toBe(9);
  });

  test("treats a 403 or 429 from Common Crawl as a request to slow down, not a refusal", async () => {
    const delays: number[] = [];
    const replies = [403, 429, 200];
    const deps: CrawlDeps = {
      ...fakeDeps({}, ["cdx-filtered/v2/C/cdx-00000.jsonl"]),
      fetch: async () => {
        const status = replies.shift() ?? 200;
        return status === 200 ? new Response(pathsFile("C", 1)) : new Response(null, { status });
      },
      sleep: async (ms) => {
        delays.push(ms);
      },
    };
    expect((await getCrawlCompleteness("C", deps)).status).toBe("complete");
    expect(delays).toHaveLength(2);
  });

  test("does not retry a paths file Common Crawl does not have", async () => {
    let calls = 0;
    const deps = fakeDeps({}, []);
    const counting: CrawlDeps = {
      ...deps,
      fetch: (url) => {
        calls++;
        return deps.fetch(url);
      },
    };
    await expect(getCrawlCompleteness("X", counting)).rejects.toThrow("404");
    expect(calls).toBe(1);
  });

  test("listFilteredCrawls fetches one paths file at a time", async () => {
    const ids = ["A", "B", "C", "D"];
    const deps = fakeDeps(
      Object.fromEntries(ids.map((id) => [id, 1])),
      ids.map((id) => `cdx-filtered/v2/${id}/cdx-00000.jsonl`),
    );
    let inFlight = 0;
    let most = 0;
    const crawls = await listFilteredCrawls({
      ...deps,
      fetch: async (url) => {
        most = Math.max(most, ++inFlight);
        await Bun.sleep(1);
        inFlight--;
        return deps.fetch(url);
      },
    });
    expect(crawls.map((c) => c.id)).toEqual(["D", "C", "B", "A"]);
    expect(most).toBe(1);
  });

  test("listFilteredCrawls reports each crawl in R2 with its completeness, newest first", async () => {
    const deps = fakeDeps({ A: 1, B: 2 }, [
      "cdx-filtered/v2/A/cdx-00000.jsonl",
      "cdx-filtered/v2/B/cdx-00001.jsonl",
    ]);
    const crawls = await listFilteredCrawls(deps);
    expect(crawls.map((c) => [c.id, c.files, c.totalSize, c.completeness.status])).toEqual([
      ["B", 1, 10, "partial"],
      ["A", 1, 10, "complete"],
    ]);
  });
});

describe("shard paths cache", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "cc-index-paths-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const ID = "CC-MAIN-2026-17";

  function countingDeps(keys: string[]) {
    const deps = fakeDeps({ [ID]: 2, other: 1 }, keys);
    const fetched: string[] = [];
    const counting: CrawlDeps = {
      ...deps,
      shardPathsCache: fileShardPathsCache(dir),
      fetch: (url) => {
        fetched.push(url.split("/").at(-2) ?? "");
        return deps.fetch(url);
      },
    };
    return { deps: counting, fetched };
  }

  test("fetches a published crawl's paths file once, then reads it from disk", async () => {
    const { deps, fetched } = countingDeps([`cdx-filtered/v2/${ID}/cdx-00000.jsonl`]);
    const first = await getCrawlCompleteness(ID, deps);
    const second = await getCrawlCompleteness(ID, deps);
    expect(second).toEqual(first);
    expect(first.missing).toEqual(["cdx-00001"]);
    expect(fetched).toEqual([ID]);
    expect(await Bun.file(join(dir, `${ID}.txt`)).text()).toBe(
      `2\n${shardPath(ID, 0)}\n${shardPath(ID, 1)}\n`,
    );
  });

  test("ignores an empty cache file, and never caches an id that is not a crawl ID", async () => {
    await Bun.write(join(dir, `${ID}.txt`), "");
    const { deps, fetched } = countingDeps([]);
    await getCrawlCompleteness(ID, deps);
    await getCrawlCompleteness("../other", deps);
    await getCrawlCompleteness("../other", deps);
    expect(fetched).toEqual([ID, "other", "other"]);
    expect(await readdir(dir)).toEqual([`${ID}.txt`]);
    expect(await Bun.file(join(dir, "..", "other.txt")).exists()).toBe(false);
  });

  test.each(["CC-MAIN-2012", "CC-MAIN-2009-2010", "other"])(
    "caches %s like any other crawl ID",
    async (crawlId) => {
      const cache = fileShardPathsCache(dir);
      await cache.write(crawlId, [shardPath(crawlId, 0)]);
      expect(await cache.read(crawlId)).toEqual([shardPath(crawlId, 0)]);
    },
  );

  test("refetches a cache file that was cut short or holds anything but shard paths", async () => {
    const { deps, fetched } = countingDeps([]);
    const texts = [
      `${shardPath(ID, 0)}\n`,
      "2\n",
      `2\n${shardPath(ID, 0)}\n`,
      `2\n${shardPath(ID, 0)}`,
      `2\n${shardPath(ID, 0)}\ncc-index/coll`,
      `3\n${shardPath(ID, 0)}\n${shardPath(ID, 1)}\n`,
      `2\n${shardPath(ID, 0)}\nnot a shard\n`,
    ];
    for (const text of texts) {
      await Bun.write(join(dir, `${ID}.txt`), text);
      expect((await getCrawlCompleteness(ID, deps)).expected).toEqual(["cdx-00000", "cdx-00001"]);
    }
    expect(fetched).toEqual(texts.map(() => ID));
  });

  test("keeps the cache under XDG_CACHE_HOME only when it is an absolute path", () => {
    const saved = process.env.XDG_CACHE_HOME;
    try {
      process.env.XDG_CACHE_HOME = dir;
      expect(defaultShardPathsCacheDir()).toBe(join(dir, "docx-corpus", "cc-index-paths"));
      process.env.XDG_CACHE_HOME = "relative";
      expect(defaultShardPathsCacheDir()).toBe(
        join(homedir(), ".cache", "docx-corpus", "cc-index-paths"),
      );
    } finally {
      if (saved === undefined) delete process.env.XDG_CACHE_HOME;
      else process.env.XDG_CACHE_HOME = saved;
    }
  });

  test("still answers when the cache cannot be written", async () => {
    const { deps } = countingDeps([]);
    const unwritable: CrawlDeps = {
      ...deps,
      shardPathsCache: fileShardPathsCache(join(dir, "file", "below")),
    };
    await Bun.write(join(dir, "file"), "not a directory");
    expect((await getCrawlCompleteness(ID, unwritable)).status).toBe("unfiltered");
  });

  test("leaves no partial file behind when the cache file cannot be replaced", async () => {
    await mkdir(join(dir, `${ID}.txt`, "in-the-way"), { recursive: true });
    await expect(fileShardPathsCache(dir).write(ID, [shardPath(ID, 0)])).rejects.toThrow();
    expect((await readdir(dir)).sort()).toEqual([`${ID}.txt`]);
  });
});

describe("planCdxFilter", () => {
  test("selects only the missing shard paths of a partial crawl", async () => {
    const deps = fakeDeps({ C: 3 }, ["cdx-filtered/v2/C/cdx-00001.jsonl"]);
    expect((await planCdxFilter("C", deps)).shardPaths).toEqual([
      shardPath("C", 0),
      shardPath("C", 2),
    ]);
  });

  test("selects every shard of an unfiltered crawl and none of a complete one", async () => {
    expect((await planCdxFilter("C", fakeDeps({ C: 2 }, []))).shardPaths).toEqual([
      shardPath("C", 0),
      shardPath("C", 1),
    ]);
    const complete = fakeDeps({ C: 1 }, ["cdx-filtered/v2/C/cdx-00000.jsonl"]);
    expect((await planCdxFilter("C", complete)).shardPaths).toEqual([]);
  });
});

describe("r2CrawlDeps listObjects", () => {
  async function listFrom(status: number, code: string) {
    using server = Bun.serve({
      port: 0,
      fetch: () =>
        new Response(
          `<?xml version="1.0"?><Error><Code>${code}</Code><Message>${code}</Message></Error>`,
          {
            status,
            headers: { "content-type": "application/xml" },
          },
        ),
    });
    const deps = r2CrawlDeps({
      accountId: "",
      accessKeyId: "key",
      secretAccessKey: "secret",
      bucket: "bucket",
      endpoint: server.url.origin,
    });
    return await deps.listObjects("cdx-filtered/v2/").catch((e: unknown) => e);
  }

  test("a listing R2 refuses is a configuration error", async () => {
    const err = await listFrom(403, "AccessDenied");
    expect(err).toBeInstanceOf(ConfigError);
    expect(String(err)).toContain("R2 refused to list cdx-filtered/v2/: AccessDenied");
  });

  test("any other failed listing is not", async () => {
    const err = await listFrom(404, "NoSuchBucket");
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(ConfigError);
  });
});

import { describe, expect, test } from "bun:test";
import { invokeCdxFilter } from "../commoncrawl/cdx-filter";
import {
  type CrawlDeps,
  getCrawlCompleteness,
  listFilteredCrawls,
  planCdxFilter,
} from "../commoncrawl/crawls";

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
      "cdx-filtered/C/cdx-00000.jsonl",
      "cdx-filtered/C/cdx-00001.jsonl",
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
    const deps = fakeDeps({ C: 3 }, ["cdx-filtered/C/cdx-00001.jsonl", "cdx-filtered/C/other.txt"]);
    expect(await getCrawlCompleteness("C", deps)).toMatchObject({
      status: "partial",
      present: ["cdx-00001"],
      missing: ["cdx-00000", "cdx-00002"],
    });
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
      ...fakeDeps({}, ["cdx-filtered/C/cdx-00000.jsonl"]),
      fetch: () => (responses.shift() as () => Promise<Response>)(),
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
      ...fakeDeps({}, ["cdx-filtered/C/cdx-00000.jsonl"]),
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
    expect(calls).toBe(6);
  });

  test("listFilteredCrawls reports each crawl in R2 with its completeness, newest first", async () => {
    const deps = fakeDeps({ A: 1, B: 2 }, [
      "cdx-filtered/A/cdx-00000.jsonl",
      "cdx-filtered/B/cdx-00001.jsonl",
    ]);
    const crawls = await listFilteredCrawls(deps);
    expect(crawls.map((c) => [c.id, c.files, c.totalSize, c.completeness.status])).toEqual([
      ["B", 1, 10, "partial"],
      ["A", 1, 10, "complete"],
    ]);
  });
});

describe("planCdxFilter", () => {
  test("selects only the missing shard paths of a partial crawl", async () => {
    const deps = fakeDeps({ C: 3 }, ["cdx-filtered/C/cdx-00001.jsonl"]);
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
    const complete = fakeDeps({ C: 1 }, ["cdx-filtered/C/cdx-00000.jsonl"]);
    expect((await planCdxFilter("C", complete)).shardPaths).toEqual([]);
  });
});

describe("invokeCdxFilter", () => {
  test("keeps invoking after a failure and reports queued and failed shards", async () => {
    const paths = [0, 1, 2, 3, 4].map((n) => shardPath("C", n));
    const result = await invokeCdxFilter("C", paths, {
      concurrency: 2,
      invoke: async ({ cdxPath }) => {
        if (cdxPath === paths[1]) throw new Error("Rate exceeded");
      },
    });
    expect(result).toEqual({
      queued: [paths[0], paths[2], paths[3], paths[4]],
      failed: [{ path: paths[1], error: "Rate exceeded" }],
    });
  });
});

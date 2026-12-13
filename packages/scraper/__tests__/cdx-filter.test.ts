import { describe, expect, test } from "bun:test";
import { InvocationType, InvokeCommand } from "@aws-sdk/client-lambda";
import { ConfigError } from "@docx-corpus/shared";
import {
  cdxFilterInvoker,
  cdxFilterLambdaClient,
  type InvokeCdxShard,
  invokeCdxFilter,
  type SendCdxInvoke,
} from "../commoncrawl/cdx-filter";
import type { CdxFilterResponse } from "../commoncrawl/cdx-filter-protocol";

const shardPath = (n: number) =>
  `cc-index/collections/C/indexes/cdx-${String(n).padStart(5, "0")}.gz`;

const response = (cdxPath: string, records = 1): CdxFilterResponse => ({
  filterVersion: 2,
  cdxPath,
  outputKey: `cdx-filtered/v2/C/${cdxPath.slice(-12, -3)}.jsonl`,
  records,
  docx: records,
  ooxml: 0,
  invalid: 0,
});

const noSleep = async () => {};

describe("invokeCdxFilter", () => {
  test("never runs more Lambdas at once than the concurrency allows", async () => {
    let running = 0;
    let peak = 0;
    const invoke: InvokeCdxShard = async ({ cdxPath }) => {
      running++;
      peak = Math.max(peak, running);
      await new Promise((resolve) => setTimeout(resolve, 2));
      running--;
      return response(cdxPath);
    };
    const paths = Array.from({ length: 10 }, (_, n) => shardPath(n));
    const result = await invokeCdxFilter("C", paths, { invoke, concurrency: 3 });
    expect(peak).toBe(3);
    expect(result.filtered.map((r) => r.cdxPath).sort()).toEqual(paths);
    expect(result.failed).toEqual([]);
  });

  test("retries a failed shard, then reports it once its attempts run out", async () => {
    const calls = new Map<string, number>();
    const delays: number[] = [];
    const invoke: InvokeCdxShard = async ({ cdxPath }) => {
      const n = (calls.get(cdxPath) ?? 0) + 1;
      calls.set(cdxPath, n);
      if (cdxPath === shardPath(1) && n < 3) throw new Error("Task timed out after 900.00 seconds");
      if (cdxPath === shardPath(2)) throw new Error("SlowDown");
      return response(cdxPath);
    };
    const progress: string[] = [];
    const result = await invokeCdxFilter("C", [0, 1, 2].map(shardPath), {
      invoke,
      concurrency: 1,
      attempts: 3,
      maxBackoffMs: 1000,
      sleep: async (ms) => {
        delays.push(ms);
      },
      onProgress: (done, total) => progress.push(`${done}/${total}`),
    });
    expect(result.filtered.map((r) => r.cdxPath)).toEqual([shardPath(0), shardPath(1)]);
    expect(result.failed).toEqual([{ path: shardPath(2), error: "SlowDown" }]);
    expect([...calls.values()]).toEqual([1, 3, 3]);
    expect(delays).toHaveLength(4);
    expect(progress).toEqual(["1/3", "2/3", "3/3"]);
  });

  test("stops starting shards after a configuration error and rethrows it", async () => {
    const invoked: string[] = [];
    const invoke: InvokeCdxShard = async ({ cdxPath }) => {
      invoked.push(cdxPath);
      throw new ConfigError("The deployed cdx-filter Lambda is not filter version 2");
    };
    await expect(
      invokeCdxFilter("C", [0, 1, 2, 3].map(shardPath), { invoke, concurrency: 2, sleep: noSleep }),
    ).rejects.toThrow("is not filter version 2");
    expect(invoked).toEqual([shardPath(0), shardPath(1)]);
  });

  test("does not retry a shard after another shard's configuration error", async () => {
    const invoked: string[] = [];
    const invoke: InvokeCdxShard = async ({ cdxPath }) => {
      invoked.push(cdxPath);
      if (cdxPath === shardPath(0)) throw new Error("Task timed out after 900.00 seconds");
      throw new ConfigError("The cdx-filter Lambda is misconfigured: R2_BUCKET_NAME is not set");
    };
    await expect(
      invokeCdxFilter("C", [0, 1].map(shardPath), {
        invoke,
        concurrency: 2,
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 5))),
      }),
    ).rejects.toBeInstanceOf(ConfigError);
    expect(invoked).toEqual([shardPath(0), shardPath(1)]);
  });
});

describe("cdxFilterInvoker", () => {
  const request = { cdxPath: shardPath(4), crawlId: "C" };
  const reply =
    (value: { StatusCode?: number; FunctionError?: string; payload: unknown }): SendCdxInvoke =>
    async () => ({
      StatusCode: value.StatusCode ?? 200,
      FunctionError: value.FunctionError,
      Payload: new TextEncoder().encode(JSON.stringify(value.payload)),
    });

  test("waits for the shard with a RequestResponse invocation and returns its counts", async () => {
    const sent: InvokeCommand[] = [];
    const invoke = cdxFilterInvoker(async (command) => {
      sent.push(command);
      return reply({ payload: response(shardPath(4), 7) })(command);
    });
    expect(await invoke(request)).toEqual(response(shardPath(4), 7));
    expect(sent.map((c) => [c.input.FunctionName, c.input.InvocationType])).toEqual([
      ["cdx-filter", InvocationType.RequestResponse],
    ]);
  });

  test("asks for a deploy when the Lambda still runs an older filter", async () => {
    const old = reply({ payload: { statusCode: 200, body: "{}" } });
    await expect(cdxFilterInvoker(old)(request)).rejects.toBeInstanceOf(ConfigError);
    const elsewhere = reply({
      payload: { ...response(shardPath(4)), outputKey: "cdx-filtered/C/cdx-00004.jsonl" },
    });
    await expect(cdxFilterInvoker(elsewhere)(request)).rejects.toThrow(
      "wrote cdx-filtered/C/cdx-00004.jsonl",
    );
    const text: SendCdxInvoke = async () => ({
      StatusCode: 200,
      Payload: new TextEncoder().encode("Queued shard"),
    });
    const notJson = cdxFilterInvoker(text)(request);
    await expect(notJson).rejects.toBeInstanceOf(ConfigError);
    await expect(notJson).rejects.toThrow("it returned Queued shard");
  });

  test("surfaces Lambda errors so the shard is retried, and stops on missing configuration", async () => {
    const timedOut = reply({
      FunctionError: "Unhandled",
      payload: { errorMessage: "Task timed out after 900.00 seconds" },
    });
    const failure = cdxFilterInvoker(timedOut)(request);
    await expect(failure).rejects.toThrow("cdx-filter Lambda failed: Task timed out");
    await expect(failure).rejects.not.toBeInstanceOf(ConfigError);

    const unset = reply({
      FunctionError: "Unhandled",
      payload: { errorMessage: "R2_BUCKET_NAME is not set" },
    });
    await expect(cdxFilterInvoker(unset)(request)).rejects.toBeInstanceOf(ConfigError);
  });

  test("stops when AWS refuses the invocation", async () => {
    const denied: SendCdxInvoke = async () => {
      throw Object.assign(new Error("User is not authorized to perform: lambda:InvokeFunction"), {
        name: "AccessDeniedException",
      });
    };
    await expect(cdxFilterInvoker(denied)(request)).rejects.toBeInstanceOf(ConfigError);
  });
});

describe("cdxFilterLambdaClient", () => {
  const localClient = (server: { url: URL }, requestTimeout?: number) =>
    cdxFilterLambdaClient(
      {
        region: "us-east-1",
        endpoint: server.url.origin,
        credentials: { accessKeyId: "key", secretAccessKey: "secret" },
      },
      requestTimeout,
    );

  test("leaves retries to the shard's attempts, so a throttled shard is invoked once per attempt", async () => {
    let requests = 0;
    const server = Bun.serve({
      port: 0,
      fetch: () => {
        requests++;
        return Response.json(
          { message: "Rate Exceeded.", Reason: "ConcurrentInvocationLimitExceeded" },
          { status: 429, headers: { "x-amzn-errortype": "TooManyRequestsException" } },
        );
      },
    });
    try {
      const client = localClient(server);
      const invoke = cdxFilterInvoker((command) => client.send(command));
      const run = (attempts?: number) =>
        invokeCdxFilter("C", [shardPath(4)], { invoke, attempts, sleep: noSleep });

      const byDefault = await run();
      expect(requests).toBe(3);
      expect(byDefault.failed.map((f) => f.path)).toEqual([shardPath(4)]);

      requests = 0;
      const once = await run(1);
      expect(requests).toBe(1);
      expect(once.failed.map((f) => f.path)).toEqual([shardPath(4)]);
    } finally {
      await server.stop(true);
    }
  });

  test("fails an invocation that outlasts the request timeout instead of only warning", async () => {
    const server = Bun.serve({
      port: 0,
      fetch: async () => {
        await Bun.sleep(2000);
        return Response.json(response(shardPath(4)));
      },
    });
    try {
      const client = localClient(server, 100);
      const sent = client.send(new InvokeCommand({ FunctionName: "cdx-filter", Payload: "{}" }));
      await expect(sent).rejects.toThrow("exceeded the configured 100 ms requestTimeout");
    } finally {
      await server.stop(true);
    }
  });
});

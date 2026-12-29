import { afterEach, describe, expect, test } from "bun:test";
import { createServer, type Socket } from "node:net";
import { describeR2, loadR2Config, loadStorage } from "./config";
import { createR2Client, createR2Storage } from "./storage/r2";

const KEYS = [
  "CLOUDFLARE_ACCOUNT_ID",
  "R2_ACCESS_KEY_ID",
  "R2_SECRET_ACCESS_KEY",
  "R2_BUCKET_NAME",
  "R2_ENDPOINT",
] as const;
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));

function setEnv(values: Partial<Record<(typeof KEYS)[number], string>>) {
  for (const k of KEYS) delete process.env[k];
  Object.assign(process.env, values);
}

afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe("loadR2Config", () => {
  const keys = { R2_ACCESS_KEY_ID: "key", R2_SECRET_ACCESS_KEY: "secret" };

  test("is null without both keys and either an account ID or an endpoint", () => {
    setEnv({ CLOUDFLARE_ACCOUNT_ID: "acct", R2_ACCESS_KEY_ID: "key" });
    expect(loadR2Config()).toBeNull();
    setEnv(keys);
    expect(loadR2Config()).toBeNull();
  });

  test("uses the account's R2 endpoint unless R2_ENDPOINT is set", () => {
    setEnv({ ...keys, CLOUDFLARE_ACCOUNT_ID: "acct" });
    expect(loadR2Config()).toEqual({
      accountId: "acct",
      accessKeyId: "key",
      secretAccessKey: "secret",
      bucket: "docx-corpus",
    });
    expect(loadStorage().location).toBe("R2 (docx-corpus)");
  });

  test("R2_ENDPOINT alone is enough for a local store", () => {
    setEnv({ ...keys, R2_ENDPOINT: "http://localhost:9000", R2_BUCKET_NAME: "local" });
    expect(loadR2Config()).toMatchObject({ endpoint: "http://localhost:9000", bucket: "local" });
    expect(loadStorage().location).toBe("R2 (local at http://localhost:9000)");
  });

  test("describeR2 names the endpoint only when it replaces R2", () => {
    const base = { accountId: "acct", accessKeyId: "key", secretAccessKey: "secret", bucket: "b" };
    expect(describeR2(base)).toBe("R2 (b)");
    expect(describeR2({ ...base, endpoint: "http://localhost:8333" })).toBe(
      "R2 (b at http://localhost:8333)",
    );
  });
});

describe("createR2Storage with an endpoint", () => {
  test("sends path-style requests to that endpoint", async () => {
    const objects = new Map<string, ArrayBuffer>();
    const requests: string[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: "localhost",
      async fetch(req) {
        const { pathname } = new URL(req.url);
        requests.push(`${req.method} ${req.headers.get("host")}${pathname}`);
        if (req.method === "PUT") {
          objects.set(pathname, await req.arrayBuffer());
          return new Response(null, { status: 200 });
        }
        const body = objects.get(pathname);
        return body ? new Response(body) : new Response(null, { status: 404 });
      },
    });
    try {
      const host = `localhost:${server.port}`;
      const storage = createR2Storage({
        accountId: "",
        accessKeyId: "key",
        secretAccessKey: "secret",
        bucket: "corpus",
        endpoint: `http://${host}`,
      });
      await storage.write("extracted/abc.txt", "hello");
      expect(new TextDecoder().decode((await storage.read("extracted/abc.txt")) ?? undefined)).toBe(
        "hello",
      );
      expect(await storage.read("extracted/missing.txt")).toBeNull();
      expect(requests).toEqual([
        `PUT ${host}/corpus/extracted/abc.txt`,
        `GET ${host}/corpus/extracted/abc.txt`,
        `GET ${host}/corpus/extracted/missing.txt`,
      ]);
    } finally {
      await server.stop(true);
    }
  });

  test("copies inside the bucket, and reports a missing source or key as false", async () => {
    const objects = new Map<string, ArrayBuffer>();
    const server = Bun.serve({
      port: 0,
      hostname: "localhost",
      async fetch(req) {
        const pathname = decodeURIComponent(new URL(req.url).pathname);
        const source = req.headers.get("x-amz-copy-source");
        if (req.method === "PUT" && source !== null) {
          const body = objects.get(`/${decodeURIComponent(source)}`);
          if (!body) {
            return new Response("<Error><Code>NoSuchKey</Code></Error>", { status: 404 });
          }
          objects.set(pathname, body);
          return new Response("<CopyObjectResult><ETag>x</ETag></CopyObjectResult>");
        }
        if (req.method === "PUT") {
          objects.set(pathname, await req.arrayBuffer());
          return new Response(null, { status: 200 });
        }
        const body = objects.get(pathname);
        if (!body) return new Response(null, { status: 404 });
        return new Response(req.method === "HEAD" ? null : body);
      },
    });
    try {
      const storage = createR2Storage({
        accountId: "",
        accessKeyId: "key",
        secretAccessKey: "secret",
        bucket: "corpus",
        endpoint: `http://localhost:${server.port}`,
      });
      await storage.write("private/documents/a.docx", "kept");
      expect(await storage.exists("documents/a.docx")).toBe(false);
      expect(await storage.copy("private/documents/a.docx", "documents/a.docx")).toBe(true);
      expect(await storage.exists("documents/a.docx")).toBe(true);
      expect(new TextDecoder().decode((await storage.read("documents/a.docx")) ?? undefined)).toBe(
        "kept",
      );
      expect(await storage.copy("private/documents/missing.docx", "documents/b.docx")).toBe(false);
      expect(await storage.exists("documents/b.docx")).toBe(false);
      await storage.write("private/100% kept+.docx", "odd");
      expect(await storage.copy("private/100% kept+.docx", "documents/odd.docx")).toBe(true);
      expect(
        new TextDecoder().decode((await storage.read("documents/odd.docx")) ?? undefined),
      ).toBe("odd");
    } finally {
      await server.stop(true);
    }
  });
});

describe("createR2Storage when the store goes quiet", () => {
  const IDLE_MS = 500;
  const UPLOAD_IDLE_MS = 3 * IDLE_MS;
  const TIMED_OUT = { name: "TimeoutError" };
  const BODY = "0123456789";
  const CHECKSUM = "x-amz-checksum-crc32: poTHxg==\r\n";

  const CONTINUE = "HTTP/1.1 100 Continue\r\n\r\n";

  async function against(
    onData: (socket: Socket, received: number) => void,
    check: (storage: ReturnType<typeof createR2Storage>) => Promise<void>,
  ) {
    const sockets = new Set<Socket>();
    const server = createServer((socket) => {
      let received = 0;
      sockets.add(socket);
      socket.on("error", () => {});
      socket.on("data", (data) => onData(socket, (received += data.length)));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("no port");
    const config = {
      accountId: "",
      accessKeyId: "key",
      secretAccessKey: "secret",
      bucket: "corpus",
      endpoint: `http://127.0.0.1:${address.port}`,
    };
    try {
      await check(
        createR2Storage(
          config,
          createR2Client(config, { idleMs: IDLE_MS, uploadIdleMs: UPLOAD_IDLE_MS }),
        ),
      );
    } finally {
      for (const socket of sockets) socket.destroy();
      server.close();
    }
  }

  const head = (length: number, headers = "") =>
    `HTTP/1.1 200 OK\r\nContent-Length: ${length}\r\n${headers}\r\n`;

  const expectFailure = async (work: Promise<unknown>, expected: object) => {
    const outcome = await work.then(
      () => "it finished",
      (err: unknown) => err,
    );
    expect(outcome).toMatchObject(expected);
  };

  const drain = async (keys: AsyncIterable<unknown>) => {
    for await (const key of keys) expect(key).toBeUndefined();
  };

  test("gives up on requests that are never answered", async () => {
    await against(
      () => {},
      async (storage) => {
        await Promise.all([
          expectFailure(storage.exists("a"), TIMED_OUT),
          expectFailure(storage.write("a", "text"), TIMED_OUT),
          expectFailure(storage.copy("a", "b"), TIMED_OUT),
          expectFailure(storage.read("a"), TIMED_OUT),
        ]);
      },
    );
  }, 20_000);

  test.each([
    ["without a checksum", ""],
    ["with a checksum", CHECKSUM],
  ])("gives up on a file %s that stops partway", async (_, headers) => {
    await against(
      (socket) => socket.write(head(100, headers) + BODY),
      async (storage) => {
        await expectFailure(storage.read("a"), TIMED_OUT);
      },
    );
  });

  test("reports a file with a checksum whose connection drops partway", async () => {
    await against(
      (socket) => {
        socket.write(head(100, CHECKSUM) + BODY);
        setTimeout(() => socket.destroy(), 50);
      },
      async (storage) => {
        await expectFailure(storage.read("a"), { code: "ECONNRESET" });
      },
    );
  });

  test("gives up on a listing or copy whose reply stops partway", async () => {
    await against(
      (socket) => socket.write(`${head(100)}<?xml `),
      async (storage) => {
        await Promise.all([
          expectFailure(drain(storage.list("a")), TIMED_OUT),
          expectFailure(storage.copy("a", "b"), TIMED_OUT),
        ]);
      },
    );
  }, 20_000);

  test("gives up on an upload the store stops reading", async () => {
    await against(
      (socket, received) => {
        if (received < 2000) socket.write(CONTINUE);
        else if (received > 1 << 20) socket.pause();
      },
      async (storage) => {
        await expectFailure(storage.write("a", new Uint8Array(32 << 20)), TIMED_OUT);
      },
    );
  }, 40_000);

  test("waits longer for a large upload that may still be leaving the socket buffer", async () => {
    const size = 1 << 20;
    await against(
      (socket, received) => {
        if (received < 2000) socket.write(CONTINUE);
        if (received >= size) setTimeout(() => socket.write(head(0)), 2 * IDLE_MS);
      },
      async (storage) => {
        const startedAt = performance.now();
        await storage.write("a", new Uint8Array(size));
        expect(performance.now() - startedAt).toBeLessThan(2 * UPLOAD_IDLE_MS);
      },
    );
  }, 20_000);

  test("lets a slow file finish while bytes keep arriving", async () => {
    await against(
      (socket) => {
        socket.write(head(BODY.length, CHECKSUM));
        BODY.split("").forEach((char, i) => setTimeout(() => socket.write(char), i * 100));
      },
      async (storage) => {
        expect(new TextDecoder().decode((await storage.read("a")) ?? undefined)).toBe(BODY);
      },
    );
  });

  test("lets a slow upload finish while the store keeps reading", async () => {
    const size = 128 << 20;
    const starts: number[] = [];
    await against(
      (socket, received) => {
        if (received < 2000) {
          starts.push(performance.now());
          socket.write(CONTINUE);
        }
        if (received >= size) {
          socket.write(head(0));
          return;
        }
        const dueAt = (starts.at(-1) ?? 0) + (received / size) * 2 * UPLOAD_IDLE_MS;
        socket.pause();
        setTimeout(() => socket.resume(), Math.max(0, dueAt - performance.now()));
      },
      async (storage) => {
        await storage.write("a", new Uint8Array(size));
        expect(starts).toHaveLength(1);
        expect(performance.now() - (starts[0] ?? 0)).toBeGreaterThan(1.5 * UPLOAD_IDLE_MS);
      },
    );
  }, 40_000);
});

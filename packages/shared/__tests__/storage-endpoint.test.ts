import { afterEach, describe, expect, test } from "bun:test";
import { describeR2, loadR2Config, loadStorage } from "../config";
import { createR2Storage } from "../storage/r2";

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
});

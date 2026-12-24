import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SQL } from "bun";
import { eachManifestPage, generateManifest, publishManifest } from "./manifest";
import { cuttableProxy, testDatabaseUrl } from "./test-database";

const url = testDatabaseUrl() ?? "";

describe.skipIf(!url)("publishManifest", () => {
  let sql: SQL;
  const puts: string[] = [];
  let server: ReturnType<typeof Bun.serve> | undefined;
  let refuse = false;
  const r2 = () => ({
    accountId: "test",
    accessKeyId: "test",
    secretAccessKey: "test",
    bucket: "bucket",
    endpoint: `http://localhost:${server?.port}`,
  });

  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      hostname: "localhost",
      async fetch(req) {
        const path = new URL(req.url).pathname.slice(1);
        if (req.method !== "PUT") {
          puts.push(`unexpected ${req.method} ${path}`);
          return new Response(null, { status: 400 });
        }
        const body = await req.text();
        if (refuse) return new Response(null, { status: 403 });
        puts.push(`${path} ${JSON.stringify(body)}`);
        return new Response(null, { status: 200 });
      },
    });
  });

  beforeEach(async () => {
    sql ??= new SQL({ url });
    await sql`DELETE FROM documents`;
    puts.length = 0;
    refuse = false;
  });

  afterAll(async () => {
    await server?.stop(true);
    await sql?.close();
  });

  test("lists public uploaded documents only, in id order", async () => {
    await sql`
      INSERT INTO documents (id, source_url, crawl_id, status) VALUES
        ('b', 'https://example.com/b.docx', 'C', 'uploaded'),
        ('a', 'https://example.com/a.docx', 'C', 'uploaded'),
        ('c', 'https://example.com/c.docx', 'C', 'failed')
    `;
    await sql`
      INSERT INTO documents (id, source_url, crawl_id, status, visibility)
      VALUES ('d', 'https://example.com/d.docx', 'pmc/c1', 'uploaded', 'private')
    `;
    expect(await publishManifest(url, r2())).toBe(2);
    expect(puts).toEqual(['bucket/manifest.txt "a\\nb\\n"']);
  });

  test("empties the manifest when no document is left, where generateManifest leaves it alone", async () => {
    expect(await generateManifest(url, "/nonexistent", r2())).toBeNull();
    expect(await publishManifest(url, r2())).toBe(0);
    expect(puts).toEqual(['bucket/manifest.txt ""']);
  });

  const upload = (...ids: string[]) =>
    sql`INSERT INTO documents ${sql(
      ids.map((id) => ({
        id,
        source_url: `https://example.com/${id}.docx`,
        crawl_id: "C",
        status: "uploaded",
      })),
    )}`;

  test("reads the ids a page at a time, in order", async () => {
    await upload("e", "b", "d", "a", "c");
    const pages: string[][] = [];
    await eachManifestPage(url, async (ids) => void pages.push(ids), 2);
    expect(pages).toEqual([["a", "b"], ["c", "d"], ["e"]]);
  });

  test("waits for the page being written before reporting a lost connection", async () => {
    await upload("a", "b", "c");
    const proxy = cuttableProxy(url);
    const written: string[][] = [];
    try {
      const reading = eachManifestPage(
        proxy.url,
        async (ids) => {
          proxy.cut();
          await Bun.sleep(100);
          written.push(ids);
        },
        2,
      );
      await expect(reading).rejects.toThrow("Connection closed");
      expect(written).toEqual([["a", "b"]]);
    } finally {
      proxy.stop();
    }
  });

  test("writes the same list locally and to R2, and keeps the old one when the upload fails", async () => {
    const dir = await mkdtemp(join(tmpdir(), "manifest-"));
    const path = join(dir, "corpus", "manifest.txt");
    try {
      await upload("b", "a");
      expect(await generateManifest(url, join(dir, "corpus"), r2())).toEqual({ count: 2, path });
      expect(await Bun.file(path).text()).toBe("a\nb\n");
      expect(puts).toEqual(['bucket/manifest.txt "a\\nb\\n"']);

      await upload("c");
      refuse = true;
      await expect(generateManifest(url, join(dir, "corpus"), r2())).rejects.toThrow();
      expect(await Bun.file(path).text()).toBe("a\nb\n");
      expect(await readdir(join(dir, "corpus"))).toEqual(["manifest.txt"]);
    } finally {
      await rm(dir, { recursive: true });
    }
  });
});

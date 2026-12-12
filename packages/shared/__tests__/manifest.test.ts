import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { generateManifest, publishManifest } from "../manifest";

// Needs a database with db/schema.sql applied. Deletes every row in `documents`, so never point
// TEST_DATABASE_URL at real data. Skips when it is unset.
const url = process.env.TEST_DATABASE_URL ?? "";

describe.skipIf(!url)("publishManifest", () => {
  let sql: SQL;
  const puts: string[] = [];
  let server: ReturnType<typeof Bun.serve> | undefined;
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
        puts.push(`${path} ${JSON.stringify(await req.text())}`);
        return new Response(null, { status: 200 });
      },
    });
  });

  beforeEach(async () => {
    sql ??= new SQL({ url });
    await sql`DELETE FROM documents`;
    puts.length = 0;
  });

  afterAll(async () => {
    await server?.stop(true);
    await sql?.close();
  });

  test("lists uploaded documents only, in id order", async () => {
    await sql`
      INSERT INTO documents (id, source_url, crawl_id, status) VALUES
        ('b', 'https://example.com/b.docx', 'C', 'uploaded'),
        ('a', 'https://example.com/a.docx', 'C', 'uploaded'),
        ('c', 'https://example.com/c.docx', 'C', 'failed')
    `;
    expect(await publishManifest(url, r2())).toBe(2);
    expect(puts).toEqual(['bucket/manifest.txt "a\\nb\\n"']);
  });

  test("empties the manifest when no document is left, where generateManifest leaves it alone", async () => {
    expect(await generateManifest(url, "/nonexistent", r2())).toBeNull();
    expect(await publishManifest(url, r2())).toBe(0);
    expect(puts).toEqual(['bucket/manifest.txt ""']);
  });
});

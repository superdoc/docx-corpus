import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { SQL } from "bun";
import { generateManifest, publishManifest } from "../manifest";

// Needs a database with db/schema.sql applied. Deletes every row in `documents`, so never point
// TEST_DATABASE_URL at real data. Skips when it is unset.
const url = process.env.TEST_DATABASE_URL;
const r2 = { accountId: "test", accessKeyId: "test", secretAccessKey: "test", bucket: "bucket" };

describe.skipIf(!url)("publishManifest", () => {
  let sql: SQL;
  const puts: string[] = [];
  const original = S3Client.prototype.send;

  beforeEach(async () => {
    sql ??= new SQL({ url: url as string });
    await sql`DELETE FROM documents`;
    puts.length = 0;
    S3Client.prototype.send = (async (command: unknown) => {
      if (!(command instanceof PutObjectCommand)) throw new Error("unexpected command");
      puts.push(
        `${command.input.Bucket}/${command.input.Key} ${JSON.stringify(command.input.Body)}`,
      );
      return {};
    }) as typeof original;
  });

  afterAll(async () => {
    S3Client.prototype.send = original;
    await sql?.close();
  });

  test("lists uploaded documents only, in id order", async () => {
    await sql`
      INSERT INTO documents (id, source_url, crawl_id, status) VALUES
        ('b', 'https://example.com/b.docx', 'C', 'uploaded'),
        ('a', 'https://example.com/a.docx', 'C', 'uploaded'),
        ('c', 'https://example.com/c.docx', 'C', 'failed')
    `;
    expect(await publishManifest(url as string, r2)).toBe(2);
    expect(puts).toEqual(['bucket/manifest.txt "a\\nb\\n"']);
  });

  test("empties the manifest when no document is left, where generateManifest leaves it alone", async () => {
    expect(await generateManifest(url as string, "/nonexistent", r2)).toBeNull();
    expect(await publishManifest(url as string, r2)).toBe(0);
    expect(puts).toEqual(['bucket/manifest.txt ""']);
  });
});

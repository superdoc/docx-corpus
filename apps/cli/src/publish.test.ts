import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { ConfigError, createDb, createMemoryStorage, type DbClient } from "@docx-corpus/shared";
import { testDatabaseUrl } from "@docx-corpus/shared/test-database";
import { SQL } from "bun";
import { type PublishDeps, runPublish } from "./commands/publish";

const url = testDatabaseUrl() ?? "";
const PUBLIC = "a".repeat(64);
const KEPT = "b".repeat(64);
const REMOVED = "c".repeat(64);
const SERVED = "d".repeat(64);
const CORRECTED = "e".repeat(64);
const STRAY = "f".repeat(64);

describe("corpus publish", () => {
  test("needs --repair", async () => {
    const deps: PublishDeps = {
      openDb: async () => {
        throw new Error("unreachable");
      },
      openStorage: () => createMemoryStorage(),
      log: () => {},
    };
    await expect(runPublish([], deps)).rejects.toThrow(ConfigError);
  });
});

describe.skipIf(!url)("corpus publish --repair", () => {
  let sql: SQL;
  let db: DbClient;

  beforeEach(async () => {
    db ??= await createDb(url);
    sql ??= new SQL({ url });
    await sql`DELETE FROM captures`;
    await sql`DELETE FROM removals`;
    await sql`DELETE FROM source_collections`;
    await sql`DELETE FROM documents`;
    await sql`
      INSERT INTO documents (id, source_url, crawl_id, status, served_sha256, visibility,
                             removed_at, removal_reason)
      VALUES
        (${PUBLIC}, 'https://x.example/a.docx', 'pmc/oa', 'uploaded', ${PUBLIC}, 'public', NULL, NULL),
        (${KEPT}, 'https://x.example/b.docx', 'pmc/oa', 'uploaded', ${KEPT}, 'private', NULL, NULL),
        (${REMOVED}, 'https://x.example/c.docx', 'pmc/oa', 'removed', ${REMOVED}, 'public',
         now(), 'Owner request'),
        (${SERVED}, 'https://x.example/d.docx', 'C1', 'uploaded', ${CORRECTED}, 'public', NULL, NULL)
    `;
  });

  afterAll(async () => {
    await db?.close();
    await sql?.close();
  });

  async function bucket() {
    const files = createMemoryStorage();
    for (const key of [
      `private/documents/${PUBLIC}.docx`,
      `private/extracted/${PUBLIC}.txt`,
      `extracted/${PUBLIC}.txt`,
      `documents/${KEPT}.docx`,
      `extracted/${KEPT}.json`,
      `private/extracted/${KEPT}.json`,
      `documents/${REMOVED}.docx`,
      `documents/${SERVED}.docx`,
      `documents/${CORRECTED}.docx`,
      `documents/${STRAY}.docx`,
      "documents/readme.txt",
    ]) {
      await files.write(key, key);
    }
    return files;
  }

  const repair = async (files: ReturnType<typeof createMemoryStorage>, args: string[]) => {
    const output: string[] = [];
    await runPublish(["--repair", ...args], {
      openDb: () => createDb(url),
      openStorage: () => files,
      log: (line) => output.push(line),
      batchSize: 2,
    });
    return output;
  };

  test("by default lists what it would change and changes nothing", async () => {
    const files = await bucket();
    const before = [...files.objects.keys()].sort();
    const output = await repair(files, []);
    expect([...files.objects.keys()].sort()).toEqual(before);
    expect(output.filter((line) => line.startsWith("  "))).toEqual([
      `  publish documents/${PUBLIC}.docx`,
      `  withdraw documents/${KEPT}.docx (private)`,
      `  withdraw documents/${REMOVED}.docx (gone)`,
      `  withdraw documents/${STRAY}.docx (gone)`,
      "  skip documents/readme.txt: not a document file",
      `  withdraw extracted/${KEPT}.json (private)`,
    ]);
    expect(output).toContain("Would withdraw 4 public files of documents that are not public.");
    expect(output).toContain("Would publish 1 private files of public documents.");
  });

  test("with --apply publishes what a public document is missing and withdraws the rest", async () => {
    const files = await bucket();
    await repair(files, ["--apply"]);
    expect([...files.objects.keys()].sort()).toEqual([
      `documents/${PUBLIC}.docx`,
      `documents/${SERVED}.docx`,
      `documents/${CORRECTED}.docx`,
      "documents/readme.txt",
      `extracted/${PUBLIC}.txt`,
      `private/documents/${PUBLIC}.docx`,
      `private/documents/${KEPT}.docx`,
      `private/extracted/${PUBLIC}.txt`,
      `private/extracted/${KEPT}.json`,
    ]);
    expect(new TextDecoder().decode(files.objects.get(`private/extracted/${KEPT}.json`))).toBe(
      `private/extracted/${KEPT}.json`,
    );
    expect(await repair(files, [])).toContain(
      "Would withdraw 0 public files of documents that are not public.",
    );
  });
});

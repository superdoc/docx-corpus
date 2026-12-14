import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import {
  createSourceContext,
  defineSource,
  postgresCaptureStore,
  runSource,
  type SourceAdapter,
} from "@docx-corpus/scraper";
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
const QUARANTINED = "1".repeat(64);
const CONTENT_REMOVED = "2".repeat(64);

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
        (${SERVED}, 'https://x.example/d.docx', 'C1', 'uploaded', ${CORRECTED}, 'public', NULL, NULL),
        (${QUARANTINED}, 'https://x.example/q.docx', 'C1', 'failed', ${QUARANTINED}, 'public',
         NULL, NULL),
        (${CONTENT_REMOVED}, 'https://x.example/r.docx', 'pmc/oa', 'uploaded', ${CONTENT_REMOVED},
         'private', NULL, NULL)
    `;
    await sql`
      INSERT INTO removals (match, value, reason) VALUES ('content', ${CONTENT_REMOVED}, 'Owner request')
    `;
  });

  afterAll(async () => {
    await sql?.unsafe("DELETE FROM captures; DELETE FROM source_collections");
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
      `documents/${QUARANTINED}.docx`,
      `documents/${CONTENT_REMOVED}.docx`,
      `private/extracted/${CORRECTED}.txt`,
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
      `  withdraw documents/${QUARANTINED}.docx (private)`,
      `  withdraw documents/${CONTENT_REMOVED}.docx (gone)`,
      `  publish documents/${PUBLIC}.docx`,
      `  withdraw documents/${KEPT}.docx (private)`,
      `  withdraw documents/${REMOVED}.docx (gone)`,
      "  skip documents/readme.txt: not a document file",
      `  withdraw documents/${STRAY}.docx (gone)`,
      `  leave extracted/${PUBLIC}.txt: no recorded extraction to check private/extracted/${PUBLIC}.txt against`,
      `  withdraw extracted/${KEPT}.json (private)`,
    ]);
    expect(output).toContain("Would withdraw 6 public files of documents that are not public.");
    expect(output).toContain("Would publish 1 private files of public documents.");
  });

  test("keeps the newer copy of what it withdraws, and leaves the extracted files of a document with no recorded extraction", async () => {
    const files = createMemoryStorage();
    await files.write(`extracted/${PUBLIC}.json`, "old json");
    await files.write(`private/extracted/${PUBLIC}.txt`, "new text");
    await files.write(`private/extracted/${PUBLIC}.json`, "new json");
    await files.copy(`private/extracted/${PUBLIC}.txt`, `extracted/${PUBLIC}.txt`);
    await files.write(`private/extracted/${KEPT}.txt`, "old text");
    await files.write(`extracted/${KEPT}.txt`, "current text");
    await files.write(`extracted/${KEPT}.json`, "unpublished json");
    await files.write(`private/extracted/${KEPT}.json`, "current json");

    const dryRun = await repair(files, []);
    const left = `  leave extracted/${PUBLIC}.json: no recorded extraction to check private/extracted/${PUBLIC}.json against`;
    expect(dryRun.filter((line) => line.startsWith("  "))).toEqual([
      left,
      `  withdraw extracted/${KEPT}.json (private)`,
      `  withdraw extracted/${KEPT}.txt (private)`,
    ]);
    expect(dryRun).toContain(
      "Left alone 1 extracted files of public documents extracted before the database recorded their hashes; extract them again to publish them.",
    );

    await repair(files, ["--apply"]);
    const contents = Object.fromEntries(
      [...files.objects].map(([key, bytes]) => [key, new TextDecoder().decode(bytes)]),
    );
    expect(contents).toEqual({
      [`extracted/${PUBLIC}.json`]: "old json",
      [`extracted/${PUBLIC}.txt`]: "new text",
      [`private/extracted/${PUBLIC}.json`]: "new json",
      [`private/extracted/${PUBLIC}.txt`]: "new text",
      [`private/extracted/${KEPT}.json`]: "current json",
      [`private/extracted/${KEPT}.txt`]: "current text",
    });
    expect((await repair(files, [])).filter((line) => line.startsWith("  "))).toEqual([left]);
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
      `private/documents/${QUARANTINED}.docx`,
      `private/documents/${PUBLIC}.docx`,
      `private/documents/${KEPT}.docx`,
      `private/extracted/${PUBLIC}.txt`,
      `private/extracted/${KEPT}.json`,
      `private/extracted/${CORRECTED}.txt`,
    ]);
    expect(new TextDecoder().decode(files.objects.get(`private/extracted/${KEPT}.json`))).toBe(
      `private/extracted/${KEPT}.json`,
    );
    expect(await repair(files, [])).toContain(
      "Would withdraw 0 public files of documents that are not public.",
    );
  });

  test("repairs a promotion that crashed after it committed and before it copied the file", async () => {
    await sql`DELETE FROM documents`;
    const collections: Record<string, { itemKey: string; licensed: boolean }> = {
      kept: { itemKey: "kept", licensed: false },
      licensed: { itemKey: "licensed", licensed: true },
    };
    const adapter: SourceAdapter<{ readonly v: 1 }> = {
      id: "zenodo",
      name: "Stub",
      enumeratorVersion: 1,
      urlSkip: "collection",
      publishable: (candidate) => candidate.license !== undefined,
      parseLocator: () => null,
      collections: async () => Object.keys(collections),
      async *enumerate(collection) {
        const item = collections[collection];
        if (!item) return;
        yield {
          candidates: [
            {
              collection,
              itemKey: item.itemKey,
              locator: { v: 1 },
              sourceUrl: `https://x.example/${item.itemKey}.docx`,
              ...(item.licensed ? { license: { id: "CC0-1.0" } } : {}),
            },
          ],
          cursor: null,
        };
      },
      open: (ctx) => ({
        concurrency: 1,
        fetch: async () => ({
          kind: "docx",
          sha256: PUBLIC,
          sizeBytes: 10,
          save: (key) => ctx.storage.writeIfNotExists(key, new Uint8Array(10)),
          discard: async () => {},
        }),
      }),
    };
    const files = createMemoryStorage();
    const store = postgresCaptureStore(url, { max: 2 });
    try {
      const entry = defineSource(adapter);
      await runSource(entry, {
        store,
        context: createSourceContext({ env: {}, storage: files }),
        collections: ["kept"],
      });
      const crashed = await runSource(entry, {
        store,
        context: createSourceContext({
          env: {},
          storage: {
            ...files,
            copy: async () => {
              throw new Error("killed");
            },
          },
        }),
        collections: ["licensed"],
      }).catch((err: unknown) => err);
      expect(crashed).toMatchObject({ name: "PublicationFailed", cause: new Error("killed") });
    } finally {
      await store.close();
    }
    expect(await db.isPublic(PUBLIC)).toBe(true);
    expect([...files.objects.keys()]).toEqual([`private/documents/${PUBLIC}.docx`]);

    const output = await repair(files, ["--apply"]);

    expect(output).toContain(`  publish documents/${PUBLIC}.docx`);
    expect([...files.objects.keys()].sort()).toEqual([
      `documents/${PUBLIC}.docx`,
      `private/documents/${PUBLIC}.docx`,
    ]);
  });
});

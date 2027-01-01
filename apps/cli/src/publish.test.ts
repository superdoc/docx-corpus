import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import {
  createSourceContext,
  defineSource,
  postgresCaptureStore,
  runSource,
  type SourceAdapter,
} from "@docx-corpus/scraper";
import {
  ConfigError,
  createDb,
  createMemoryStorage,
  type DbClient,
  type MemoryStorage,
} from "@docx-corpus/shared";
import { rows, text } from "@docx-corpus/shared/rows";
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
    await files.write(`documents/${PUBLIC}.docx`, "docx");
    await files.write(`documents/${SERVED}.docx`, "docx");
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
      "Left alone 1 extracted files of public documents extracted before the database recorded their hashes.",
    );

    await repair(files, ["--apply"]);
    const contents = Object.fromEntries(
      [...files.objects].map(([key, bytes]) => [key, new TextDecoder().decode(bytes)]),
    );
    expect(contents).toEqual({
      [`documents/${PUBLIC}.docx`]: "docx",
      [`documents/${SERVED}.docx`]: "docx",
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
    const store = postgresCaptureStore(url, adapter.id, { max: 2 });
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

describe.skipIf(!url)("corpus publish --repair, from the database", () => {
  let sql: SQL;
  const TEXT = "7".repeat(64);
  const JSON_SHA = "8".repeat(64);

  beforeEach(async () => {
    sql ??= new SQL({ url });
    await sql`DELETE FROM captures`;
    await sql`DELETE FROM removals`;
    await sql`DELETE FROM source_collections`;
    await sql`DELETE FROM documents`;
  });

  afterAll(async () => {
    await sql?.close();
  });

  const insert = async (
    id: string,
    {
      visibility = "public",
      extracted = true,
      recorded = false,
    }: { visibility?: string; extracted?: boolean; recorded?: boolean } = {},
  ) => {
    await sql`
      INSERT INTO documents (id, source_url, crawl_id, status, served_sha256, visibility,
                             extracted_at, extracted_text_sha256, extracted_json_sha256)
      VALUES (${id}, ${`https://x.example/${id}.docx`}, 'pmc/oa', 'uploaded', ${id}, ${visibility},
              ${extracted ? new Date() : null}, ${recorded ? TEXT : null},
              ${recorded ? JSON_SHA : null})
    `;
  };

  const repair = async (files: MemoryStorage, args: string[] = [], batchSize = 2) => {
    const output: string[] = [];
    await runPublish(["--repair", ...args], {
      openDb: () => createDb(url),
      openStorage: () => files,
      log: (line) => output.push(line),
      batchSize,
    });
    return output;
  };

  const findingsLine = (output: string[]) => output.at(-1);
  const details = (output: string[]) => output.filter((line) => line.startsWith("  "));
  const commands = (output: string[]) => output.filter((line) => line.startsWith("corpus "));

  test("names the missing JSON of a public document extracted before its hashes were recorded", async () => {
    await insert(PUBLIC);
    const files = createMemoryStorage();
    await files.write(`documents/${PUBLIC}.docx`, "docx");
    await files.write(`extracted/${PUBLIC}.txt`, "text");

    const output = await repair(files);

    expect(details(output)).toEqual([
      `  missing extracted/${PUBLIC}.json: no recorded extraction to publish it from`,
    ]);
    expect(commands(output)).toEqual([`corpus extract --ids ${PUBLIC}`]);
    expect(findingsLine(output)).toStartWith("1 findings.");
  });

  test("names a public document extracted before its hashes were recorded whose files are in no listing", async () => {
    await insert(PUBLIC);
    const files = createMemoryStorage();
    await files.write(`documents/${PUBLIC}.docx`, "docx");

    const output = await repair(files);

    expect(details(output)).toEqual([
      `  unextracted ${PUBLIC}: no recorded extraction to publish its text and JSON from`,
    ]);
    expect(commands(output)).toEqual([`corpus extract --ids ${PUBLIC}`]);
    expect(findingsLine(output)).toStartWith("1 findings.");
  });

  test("names the recorded files missing from every listing, of public and private documents", async () => {
    await insert(PUBLIC, { recorded: true });
    await insert(KEPT, { visibility: "private", recorded: true });
    const files = createMemoryStorage();
    await files.write(`documents/${PUBLIC}.docx`, "docx");

    const output = await repair(files, ["--apply"]);

    expect(details(output)).toEqual([
      `  missing private/extracted/${PUBLIC}/${TEXT}.txt: the recorded extraction, so ${PUBLIC} is left as it is`,
      `  missing private/extracted/${PUBLIC}/${JSON_SHA}.json: the recorded extraction, so ${PUBLIC} is left as it is`,
      `  missing private/extracted/${KEPT}/${TEXT}.txt: the recorded extraction, so ${KEPT} is left as it is`,
      `  missing private/extracted/${KEPT}/${JSON_SHA}.json: the recorded extraction, so ${KEPT} is left as it is`,
    ]);
    expect(commands(output)).toEqual([`corpus extract --ids ${PUBLIC},${KEPT}`]);
    expect([...files.objects.keys()]).toEqual([`documents/${PUBLIC}.docx`]);
  });

  test("with --apply publishes a recorded pair whose public copies are in no listing", async () => {
    await insert(PUBLIC, { recorded: true });
    const files = createMemoryStorage();
    await files.write(`documents/${PUBLIC}.docx`, "docx");
    await files.write(`private/extracted/${PUBLIC}/${TEXT}.txt`, "text");
    await files.write(`private/extracted/${PUBLIC}/${JSON_SHA}.json`, "{}");

    expect(details(await repair(files, ["--apply"]))).toEqual([
      `  publish extracted/${PUBLIC}.txt`,
      `  publish extracted/${PUBLIC}.json`,
    ]);
    expect(new TextDecoder().decode(files.objects.get(`extracted/${PUBLIC}.json`))).toBe("{}");
    expect(findingsLine(await repair(files))).toStartWith("0 findings:");
  });

  test("names a public document with no DOCX in any listing", async () => {
    await insert(PUBLIC, { extracted: false });

    const output = await repair(createMemoryStorage());

    expect(details(output)).toEqual([
      `  lost documents/${PUBLIC}.docx: nothing under private/documents/ to publish it from`,
    ]);
    expect(output).toContain(
      "1 public documents have no DOCX under documents/ or private/documents/ to publish.",
    );
    expect(findingsLine(output)).toStartWith("1 findings.");
  });

  test("names a private document with a successful extraction and no recorded hashes", async () => {
    await insert(KEPT, { visibility: "private" });
    await insert(REMOVED, { visibility: "private", extracted: false });

    const output = await repair(createMemoryStorage());

    expect(details(output)).toEqual([
      `  unrecorded ${KEPT}: extracted while private, and no text and JSON recorded`,
    ]);
    expect(output).toContain(
      "1 private documents have a successful extraction and no recorded text and JSON.",
    );
    expect(commands(output)).toEqual([`corpus extract --ids ${KEPT}`]);
  });

  test("names at most 500 documents in each extract command", async () => {
    await sql`
      INSERT INTO documents (id, source_url, crawl_id, status, served_sha256, visibility, extracted_at)
      SELECT h, 'https://x.example/' || h || '.docx', 'pmc/oa', 'uploaded', h, 'private', now()
      FROM (SELECT encode(sha256(i::text::bytea), 'hex') AS h FROM generate_series(1, 1001) i) ids
    `;
    const expected = rows("ids", { id: text }, await sql`SELECT id FROM documents`)
      .map((row) => row.id)
      .sort();

    const output = await repair(createMemoryStorage(), [], 7);

    const printed = commands(output).map((line) => {
      const [, , flag, ids = ""] = line.split(" ");
      expect(flag).toBe("--ids");
      return ids.split(",");
    });
    expect(printed.map((ids) => ids.length)).toEqual([500, 500, 1]);
    expect(printed.flat()).toEqual(expected);
  });

  test("reports 0 in every check for a corpus whose files match the database", async () => {
    await insert(PUBLIC, { recorded: true });
    await insert(KEPT, { visibility: "private", recorded: true });
    await insert(SERVED);
    await insert(STRAY, { extracted: false });
    const files = createMemoryStorage();
    for (const id of [PUBLIC, SERVED, STRAY]) await files.write(`documents/${id}.docx`, "docx");
    await files.write(`private/documents/${KEPT}.docx`, "docx");
    for (const id of [PUBLIC, KEPT]) {
      await files.write(`private/extracted/${id}/${TEXT}.txt`, "text");
      await files.write(`private/extracted/${id}/${JSON_SHA}.json`, "{}");
    }
    await files.copy(`private/extracted/${PUBLIC}/${TEXT}.txt`, `extracted/${PUBLIC}.txt`);
    await files.copy(`private/extracted/${PUBLIC}/${JSON_SHA}.json`, `extracted/${PUBLIC}.json`);
    await files.write(`extracted/${SERVED}.txt`, "legacy text");
    await files.write(`extracted/${SERVED}.json`, "{}");

    const output = await repair(files);

    expect(details(output)).toEqual([]);
    expect(commands(output)).toEqual([]);
    expect(output.slice(1)).toEqual([
      "",
      "Would withdraw 0 public files of documents that are not public.",
      "Would publish 0 private files of public documents.",
      "Would republish 0 public files older than their private copies.",
      "Would replace 0 public extracted files that are not the recorded extraction.",
      "0 public documents have no DOCX under documents/ or private/documents/ to publish.",
      "0 documents with a successful extraction miss text or JSON that has no recorded copy to publish.",
      "0 private documents have a successful extraction and no recorded text and JSON.",
      "0 findings: no file to withdraw, publish, republish or replace, no missing file and no unrecorded extraction.",
    ]);
  });
});

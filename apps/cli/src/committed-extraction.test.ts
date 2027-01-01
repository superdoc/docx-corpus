import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { type ExtractConfig, processDirectory } from "@docx-corpus/extractor";
import {
  createSourceContext,
  defineSource,
  postgresCaptureStore,
  runSource,
  type SourceAdapter,
} from "@docx-corpus/scraper";
import {
  createDb,
  createMemoryStorage,
  type DbClient,
  type MemoryStorage,
  type Storage,
} from "@docx-corpus/shared";
import { rows, text } from "@docx-corpus/shared/rows";
import { testDatabaseUrl } from "@docx-corpus/shared/test-database";
import { SQL } from "bun";
import { documentIds } from "./commands/extract";
import { runPublish } from "./commands/publish";

const url = testDatabaseUrl() ?? "";
const ID = "a".repeat(64);
const FACETS = {
  hasTrackedChanges: false,
  hasMergedCells: false,
  hasNestedTables: false,
  hasContentControls: false,
  hasFields: false,
  hasTextBoxes: false,
  hasFootnotes: false,
  hasComments: false,
  hasRtl: false,
  hasEquations: false,
  isProtected: false,
};

const extraction = (version: number) => ({
  txt: `text of extraction ${version}`,
  json: JSON.stringify({ version }),
});

const extractor = (version: number): NonNullable<ExtractConfig["startWorker"]> => {
  const name = `fake/${version}`;
  return async () => ({
    extractor: name,
    extract: async () => ({
      success: true,
      text: extraction(version).txt,
      wordCount: 4,
      charCount: 22,
      tableCount: 0,
      imageCount: 0,
      pageCount: 1,
      sectionCount: 1,
      language: "en",
      languageConfidence: 0.9,
      extraction: { version },
      facets: FACETS,
      docProps: {},
      extractor: name,
    }),
    stop: async () => {},
  });
};

const failingJsonWrites = (files: Storage): Storage => ({
  ...files,
  write: async (key, content) => {
    if (key.endsWith(".json")) throw new Error("R2 timed out");
    await files.write(key, content);
  },
});

const pausedAt = <S extends Storage>(files: S, key: string) => {
  let reach = () => {};
  const reached = new Promise<void>((resolve) => {
    reach = resolve;
  });
  let release = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let paused = false;
  const storage: S = {
    ...files,
    copy: async (from, to) => {
      if (to === key && !paused) {
        paused = true;
        reach();
        await released;
      }
      return files.copy(from, to);
    },
  };
  return { storage, reached, release };
};

const vanishing = <S extends Storage>(files: S, key: string): S => ({
  ...files,
  copy: async (from, to) => {
    if (from === key) await files.delete(key);
    return files.copy(from, to);
  },
});

const recordedKey = (files: MemoryStorage, extension: ".txt" | ".json") =>
  [...files.objects.keys()].find(
    (key) => key.startsWith(`private/extracted/${ID}/`) && key.endsWith(extension),
  ) ?? "";

const decode = (bytes: Uint8Array | undefined) =>
  bytes === undefined ? undefined : new TextDecoder().decode(bytes);

const publicPair = (files: MemoryStorage) => ({
  txt: decode(files.objects.get(`extracted/${ID}.txt`)),
  json: decode(files.objects.get(`extracted/${ID}.json`)),
});

describe.skipIf(!url)("the public text and JSON are the extraction the database recorded", () => {
  let sql: SQL;
  let db: DbClient;
  let quiet: { mockRestore(): void }[] = [];

  beforeEach(async () => {
    quiet = [
      spyOn(process.stdout, "write").mockImplementation(() => true),
      spyOn(process.stderr, "write").mockImplementation(() => true),
      spyOn(console, "log").mockImplementation(() => {}),
      spyOn(console, "error").mockImplementation(() => {}),
    ];
    db ??= await createDb(url);
    sql ??= new SQL({ url });
    await sql`DELETE FROM captures`;
    await sql`DELETE FROM removals`;
    await sql`DELETE FROM source_collections`;
    await sql`DELETE FROM documents`;
  });

  afterEach(() => {
    for (const spy of quiet) spy.mockRestore();
  });

  afterAll(async () => {
    await sql?.unsafe("DELETE FROM captures; DELETE FROM source_collections");
    await db?.close();
    await sql?.close();
  });

  const publicDocument = async () => {
    await sql`
      INSERT INTO documents (id, source_url, crawl_id, status, served_sha256, visibility)
      VALUES (${ID}, 'https://x.example/a.docx', 'pmc/oa', 'uploaded', ${ID}, 'public')
    `;
    const files = createMemoryStorage();
    await files.write(`documents/${ID}.docx`, "docx");
    return files;
  };

  const extract = (
    version: number,
    storage: Storage,
    {
      recordExtraction,
      ...target
    }: Partial<Pick<DbClient, "recordExtraction"> & Pick<ExtractConfig, "ids" | "unrecorded">> = {},
  ) =>
    processDirectory({
      db: recordExtraction ? { ...db, recordExtraction } : db,
      storage,
      workers: 1,
      startWorker: extractor(version),
      ...(version > 1 ? { reextract: `fake/${version}` } : {}),
      ...target,
      timeouts: { checkMs: 2_000 },
    }).catch(() => {});

  const refusedRecord = async () => {
    throw new Error("connection reset before the commit");
  };

  const repairOutput = async (files: MemoryStorage, ...args: string[]) => {
    const output: string[] = [];
    await runPublish(["--repair", ...args], {
      openDb: () => createDb(url),
      openStorage: () => files,
      log: (line) => output.push(line),
    });
    return output;
  };

  const repair = async (files: MemoryStorage, ...args: string[]) =>
    (await repairOutput(files, ...args)).filter((line) => line.startsWith("  "));

  const recoveryCommand = async (files: MemoryStorage) =>
    (await repairOutput(files)).filter((line) => line.startsWith("corpus extract"));

  const runRecovery = async (command: string | undefined, files: Storage) => {
    const [, , flag, value] = command?.split(" ") ?? [];
    expect(flag).toBe("--ids");
    await extract(1, files, { ids: documentIds(value) });
  };

  const committed = async () => (await db.committedExtractions([ID])).get(ID);

  const makeLegacy = async (files: MemoryStorage) => {
    await sql`
      UPDATE documents SET extracted_text_sha256 = NULL, extracted_json_sha256 = NULL
      WHERE id = ${ID}
    `;
    for (const key of files.objects.keys()) {
      if (key.startsWith(`private/extracted/${ID}/`)) await files.delete(key);
    }
    await files.write(`private/extracted/${ID}.txt`, extraction(1).txt);
    await files.write(`private/extracted/${ID}.json`, extraction(1).json);
  };

  const recordedExtractor = async () =>
    rows(
      "recorded extraction",
      { extractor: text },
      await sql`SELECT extractor FROM extractions WHERE document_id = ${ID}`,
    )[0]?.extractor;

  test("a run whose JSON write fails after its text write leaves the recorded pair public, and the repair keeps it", async () => {
    const files = await publicDocument();
    await extract(1, files);
    expect(publicPair(files)).toEqual(extraction(1));

    await extract(2, failingJsonWrites(files));
    expect(await recordedExtractor()).toBe("fake/1");

    await repair(files, "--apply");
    expect(publicPair(files)).toEqual(extraction(1));
    expect(await repair(files)).toEqual([]);
  });

  test("a run whose record the database never commits leaves the recorded pair public, and the repair keeps it", async () => {
    const files = await publicDocument();
    await extract(1, files);

    await extract(2, files, { recordExtraction: refusedRecord });
    expect(await recordedExtractor()).toBe("fake/1");

    await repair(files, "--apply");
    expect(publicPair(files)).toEqual(extraction(1));
    expect(await repair(files)).toEqual([]);
  });

  test("the repair replaces a public text or JSON that is not the recorded extraction, then finds nothing to do", async () => {
    const files = await publicDocument();
    await extract(1, files);
    await files.write(`extracted/${ID}.json`, JSON.stringify({ version: 2 }));
    await files.delete(`extracted/${ID}.txt`);

    expect(await repair(files)).toEqual([
      `  publish extracted/${ID}.txt`,
      `  republish extracted/${ID}.json (not the recorded extraction)`,
    ]);
    await repair(files, "--apply");
    expect(publicPair(files)).toEqual(extraction(1));
    expect(await repair(files)).toEqual([]);
  });

  test("the repair names a recorded file missing from private/extracted/ and publishes neither file of that document", async () => {
    const files = await publicDocument();
    await extract(1, files);
    const recordedJson = [...files.objects.keys()].find(
      (key) => key.startsWith(`private/extracted/${ID}/`) && key.endsWith(".json"),
    );
    await files.delete(recordedJson ?? "");
    await files.delete(`extracted/${ID}.txt`);

    expect(await repair(files, "--apply")).toEqual([
      `  missing ${recordedJson}: the recorded extraction, so ${ID} is left as it is`,
    ]);
    expect(publicPair(files)).toEqual({ txt: undefined, json: extraction(1).json });
  });

  test("the command the repair prints for a missing recorded file extracts the document again with the installed extractor, after which a repair is clean", async () => {
    const files = await publicDocument();
    await extract(1, files);
    const recordedJson = [...files.objects.keys()].find(
      (key) => key.startsWith(`private/extracted/${ID}/`) && key.endsWith(".json"),
    );
    await files.delete(recordedJson ?? "");
    await files.delete(`extracted/${ID}.txt`);

    const command = await recoveryCommand(files);
    expect(command).toEqual([`corpus extract --ids ${ID}`]);
    await runRecovery(command[0], files);

    expect(files.objects.has(recordedJson ?? "")).toBe(true);
    expect(publicPair(files)).toEqual(extraction(1));
    expect(await repair(files)).toEqual([]);
    expect(await recoveryCommand(files)).toEqual([]);
  });

  test("a repair whose recorded JSON disappears after it listed it names the document for extraction, and counts nothing published", async () => {
    const files = await publicDocument();
    await extract(1, files);
    const recordedJson = recordedKey(files, ".json");
    await files.delete(`extracted/${ID}.txt`);
    await files.delete(`extracted/${ID}.json`);

    const output = await repairOutput(vanishing(files, recordedJson), "--apply");

    expect(output.filter((line) => line.startsWith("  "))).toEqual([
      `  publish extracted/${ID}.txt`,
      `  publish extracted/${ID}.json`,
      `  missing ${recordedJson}: the recorded extraction, so the public text and JSON of ${ID} may be incomplete or from different extractions until it is extracted again`,
    ]);
    expect(output).toContain("Published 0 private files of public documents.");
    expect(output).toContain(`corpus extract --ids ${ID}`);
    expect(publicPair(files)).toEqual({ txt: extraction(1).txt, json: undefined });
  });

  test("an extraction whose recorded JSON disappears before it is published is not counted extracted, and the command the repair prints publishes a whole pair", async () => {
    const files = await publicDocument();
    await extract(1, files);

    const failed = await processDirectory({
      db,
      storage: {
        ...files,
        copy: async (from, to) => {
          if (from.startsWith(`private/extracted/${ID}/`) && from.endsWith(".json")) {
            await files.delete(from);
          }
          return files.copy(from, to);
        },
      },
      workers: 1,
      startWorker: extractor(2),
      reextract: "fake/2",
      timeouts: { checkMs: 2_000 },
    }).catch((err: unknown) => err);

    expect(String(failed)).toContain("may lack their text under extracted/");
    expect(await recordedExtractor()).toBe("fake/2");
    expect(publicPair(files)).toEqual({ txt: extraction(2).txt, json: extraction(1).json });
    const command = await recoveryCommand(files);
    expect(command).toEqual([`corpus extract --ids ${ID}`]);
    await runRecovery(command[0], files);
    expect(publicPair(files)).toEqual(extraction(1));
    expect(await repair(files)).toEqual([]);
  });

  test("the repair withdraws the public text and JSON of a document made private, whose recorded pair stays kept", async () => {
    const files = await publicDocument();
    await extract(1, files);
    await sql`UPDATE documents SET visibility = 'private' WHERE id = ${ID}`;
    const kept = [...files.objects.keys()].filter((key) => key.startsWith("private/")).sort();

    expect(await repair(files, "--apply")).toEqual([
      `  withdraw documents/${ID}.docx (private)`,
      `  withdraw extracted/${ID}.json (private)`,
      `  withdraw extracted/${ID}.txt (private)`,
    ]);
    expect([...files.objects.keys()].sort()).toEqual([`private/documents/${ID}.docx`, ...kept]);
  });

  test("a later recorded extraction replaces both public files", async () => {
    const files = await publicDocument();
    await extract(1, files);
    await extract(2, files);
    expect(await recordedExtractor()).toBe("fake/2");
    expect(publicPair(files)).toEqual(extraction(2));
    expect(await repair(files)).toEqual([]);
  });

  test("a repair that republished the recorded JSON while a later extraction was published leaves the later pair public", async () => {
    const files = await publicDocument();
    await extract(1, files);
    await files.delete(`extracted/${ID}.json`);
    const repairing = pausedAt(files, `extracted/${ID}.json`);

    const repaired = runPublish(["--repair", "--apply"], {
      openDb: () => createDb(url),
      openStorage: () => repairing.storage,
      log: () => {},
    });
    await repairing.reached;
    await extract(2, files);
    expect(publicPair(files)).toEqual(extraction(2));
    repairing.release();
    await repaired;

    expect(await recordedExtractor()).toBe("fake/2");
    expect(publicPair(files)).toEqual(extraction(2));
    expect(await repair(files)).toEqual([]);
  });

  test("the repair publishes nothing for a document extracted before its hashes were recorded, and leaves its public files", async () => {
    const files = await publicDocument();
    await extract(1, files);
    await sql`
      UPDATE documents SET extracted_text_sha256 = NULL, extracted_json_sha256 = NULL
      WHERE id = ${ID}
    `;
    const recorded = [...files.objects.keys()].filter((key) =>
      key.startsWith("private/extracted/"),
    );
    for (const key of recorded) await files.delete(key);
    await files.write(`private/extracted/${ID}.txt`, "unrecorded text");
    await files.write(`private/extracted/${ID}.json`, JSON.stringify({ version: 1 }));
    await files.delete(`extracted/${ID}.json`);

    expect(await repair(files)).toEqual([
      `  missing extracted/${ID}.json: no recorded extraction to publish it from`,
      `  leave extracted/${ID}.txt: no recorded extraction to check private/extracted/${ID}.txt against`,
      `  leave extracted/${ID}.json: no recorded extraction to check private/extracted/${ID}.json against`,
    ]);
    const [command] = await recoveryCommand(files);
    expect(command).toBe(`corpus extract --ids ${ID}`);
    await repair(files, "--apply");
    expect(publicPair(files)).toEqual({ txt: extraction(1).txt, json: undefined });

    await runRecovery(command, files);
    expect(publicPair(files)).toEqual(extraction(1));
    expect(await repair(files)).toEqual([]);
  });

  describe("a promotion", () => {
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
          sha256: ID,
          sizeBytes: 10,
          save: (key) => ctx.storage.writeIfNotExists(key, new Uint8Array(10)),
          discard: async () => {},
        }),
      }),
    };
    const source = defineSource(adapter);

    const collect = async (files: Storage, collection: string) => {
      const store = postgresCaptureStore(url, adapter.id, { max: 2 });
      try {
        await runSource(source, {
          store,
          context: createSourceContext({ env: {}, storage: files }),
          collections: [collection],
        });
      } finally {
        await store.close();
      }
    };

    test("publishes the recorded text and JSON, not those of a later run that failed between its writes", async () => {
      const files = createMemoryStorage();
      await collect(files, "kept");
      await extract(1, files);
      await extract(2, failingJsonWrites(files));
      expect(publicPair(files)).toEqual({ txt: undefined, json: undefined });

      await collect(files, "licensed");

      expect(await db.isPublic(ID)).toBe(true);
      expect(publicPair(files)).toEqual(extraction(1));
      expect(await repair(files)).toEqual([]);
    });

    test("of a private document extracted before its hashes were recorded publishes only the DOCX, and the command the repair prints publishes its text and JSON", async () => {
      const files = createMemoryStorage();
      await collect(files, "kept");
      await extract(1, files);
      await makeLegacy(files);

      await collect(files, "licensed");

      expect(await db.isPublic(ID)).toBe(true);
      expect(files.objects.has(`documents/${ID}.docx`)).toBe(true);
      expect(publicPair(files)).toEqual({ txt: undefined, json: undefined });
      await extract(1, files);
      expect(await committed()).toBeUndefined();

      expect(await repair(files)).toEqual([
        `  unextracted ${ID}: no recorded extraction to publish its text and JSON from`,
      ]);
      const command = await recoveryCommand(files);
      expect(command).toEqual([`corpus extract --ids ${ID}`]);
      await runRecovery(command[0], files);

      expect(await recordedExtractor()).toBe("fake/1");
      expect(await committed()).toBeDefined();
      expect(publicPair(files)).toEqual(extraction(1));
      expect(await repair(files)).toEqual([]);
      expect(await recoveryCommand(files)).toEqual([]);
    });

    test("publishes the text and JSON of a private document extracted before its hashes were recorded once --unrecorded extracts it again", async () => {
      const files = createMemoryStorage();
      await collect(files, "kept");
      await extract(1, files);
      await makeLegacy(files);

      await extract(1, files, { unrecorded: true });
      expect(await committed()).toBeDefined();
      expect(publicPair(files)).toEqual({ txt: undefined, json: undefined });

      await collect(files, "licensed");

      expect(await db.isPublic(ID)).toBe(true);
      expect(publicPair(files)).toEqual(extraction(1));
      expect(await repair(files)).toEqual([]);
      expect(await recoveryCommand(files)).toEqual([]);
    });

    test("that copied an earlier extraction's text, then its JSON after a later extraction was published, leaves the later pair public", async () => {
      const files = createMemoryStorage();
      await collect(files, "kept");
      await extract(1, files);
      const promotion = pausedAt(files, `extracted/${ID}.json`);

      const promoting = collect(promotion.storage, "licensed");
      await promotion.reached;
      await extract(2, files);
      expect(publicPair(files)).toEqual(extraction(2));
      promotion.release();
      await promoting;

      expect(await recordedExtractor()).toBe("fake/2");
      expect(publicPair(files)).toEqual(extraction(2));
      expect(await repair(files)).toEqual([]);
    });

    test("that copied an earlier extraction while a later one was half published leaves the later pair public once both finish", async () => {
      const files = createMemoryStorage();
      await collect(files, "kept");
      await extract(1, files);
      const promotion = pausedAt(files, `documents/${ID}.docx`);
      const extractor = pausedAt(files, `extracted/${ID}.json`);

      const promoting = collect(promotion.storage, "licensed");
      await promotion.reached;
      const extracting = extract(2, extractor.storage);
      await extractor.reached;
      promotion.release();
      await promoting;
      extractor.release();
      await extracting;

      expect(await recordedExtractor()).toBe("fake/2");
      expect(publicPair(files)).toEqual(extraction(2));
      expect(await repair(files)).toEqual([]);
    });

    test("whose recorded text is missing stops the run, naming the command that publishes a whole pair", async () => {
      const files = createMemoryStorage();
      await collect(files, "kept");
      await extract(1, files);
      await files.delete(recordedKey(files, ".txt"));

      const failed = await collect(files, "licensed").catch((err: unknown) => err);

      expect(failed).toMatchObject({ name: "PublicationFailed", ids: [ID] });
      expect(String(failed)).toContain(`corpus extract --ids ${ID}`);
      expect(String(failed)).not.toContain("once R2 answers");
      expect(await db.isPublic(ID)).toBe(true);
      expect(publicPair(files)).toEqual({ txt: undefined, json: extraction(1).json });
      const command = await recoveryCommand(files);
      expect(command).toEqual([`corpus extract --ids ${ID}`]);
      await runRecovery(command[0], files);
      expect(publicPair(files)).toEqual(extraction(1));
      expect(await repair(files)).toEqual([]);
    });

    test("publishes no text or JSON of an extraction the database never recorded", async () => {
      const files = createMemoryStorage();
      await collect(files, "kept");
      await extract(1, files, { recordExtraction: refusedRecord });

      await collect(files, "licensed");

      expect(await db.isPublic(ID)).toBe(true);
      expect(files.objects.has(`documents/${ID}.docx`)).toBe(true);
      expect(publicPair(files)).toEqual({ txt: undefined, json: undefined });
      await repair(files, "--apply");
      expect(publicPair(files)).toEqual({ txt: undefined, json: undefined });
    });
  });
});

import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ConfigError,
  createDb,
  createLocalStorage,
  type DbClient,
  type Storage,
} from "@docx-corpus/shared";
import { integer, nullable, rows, text } from "@docx-corpus/shared/rows";
import { everyDocumentKey, keptExtractionPrefix } from "@docx-corpus/shared/storage/keys";
import { cuttableProxy, testDatabaseUrl } from "@docx-corpus/shared/test-database";
import { SQL } from "bun";
import {
  type ExtractConfig,
  type ExtractDb,
  IncompleteExtractionError,
  processDirectory,
} from "./processor";
import { type ExtractionWorker, pythonWorkerPool, WORKER_CRASHED } from "./worker";

const url = testDatabaseUrl() ?? "";
const SERVER = join(import.meta.dir, "..", "python", "fake_extract_server.py");
const python = pythonWorkerPool(["python3", SERVER]);
const fakePython = python.start;

describe.skipIf(!url)("corpus extract --reextract", () => {
  let db: DbClient;
  let sql: SQL;
  let dir: string;
  let storage: Storage;
  let quiet: { mockRestore(): void }[] = [];
  let printed: string[] = [];

  beforeEach(async () => {
    printed = [];
    quiet = [
      spyOn(process.stdout, "write").mockImplementation(() => true),
      spyOn(process.stderr, "write").mockImplementation(() => true),
      spyOn(console, "log").mockImplementation((line) => {
        printed.push(String(line));
      }),
      spyOn(console, "error").mockImplementation(() => {}),
    ];
    db ??= await createDb(url);
    sql ??= new SQL({ url });
    await sql`DELETE FROM documents`;
    dir = await mkdtemp(join(tmpdir(), "reextract-test-"));
    storage = createLocalStorage(dir);
  });

  afterEach(async () => {
    for (const spy of quiet) spy.mockRestore();
    await rm(dir, { recursive: true, force: true });
  });

  afterAll(async () => {
    await python.stop();
    await db?.close();
    await sql?.close();
  });

  async function insert(id: string, legacy: "extracted" | "failed" | "new", body = "ok") {
    await sql`
      INSERT INTO documents (id, source_url, crawl_id, status, uploaded_at, extracted_at,
                             word_count, extraction_error)
      VALUES (${id}, ${`https://example.com/${id}.docx`}, 'CC-TEST', 'uploaded', now(),
              ${legacy === "extracted" ? "2026-01-01T00:00:00Z" : null},
              ${legacy === "extracted" ? 4 : null},
              ${legacy === "failed" ? "Input document is not valid." : null})
    `;
    await storage.write(`documents/${id}.docx`, body);
    if (legacy === "extracted") await storage.write(`extracted/${id}.txt`, "docling text");
  }

  const recordLegacyExtractions = () => sql`
    INSERT INTO extractions (document_id, extractor, status, error, extracted_at, word_count)
    SELECT id, 'legacy:docling',
           CASE WHEN extraction_error IS NULL THEN 'ok' ELSE 'error' END,
           extraction_error, extracted_at, word_count
    FROM documents
    WHERE extracted_at IS NOT NULL OR extraction_error IS NOT NULL
    ON CONFLICT (document_id) DO NOTHING
  `;

  const run = (options: Partial<ExtractConfig> = {}) =>
    processDirectory({
      db,
      storage,
      workers: 2,
      pageSize: 1,
      reextract: "fake/1",
      startWorker: fakePython,
      ...options,
    });

  const read = async (key: string) => {
    const bytes = await storage.read(key);
    return bytes === null ? null : new TextDecoder().decode(bytes);
  };

  const keptExtraction = async (id: string) => {
    const names = await readdir(join(dir, keptExtractionPrefix(id))).catch(() => []);
    return names.map((name) => `${keptExtractionPrefix(id)}${name}`);
  };

  const readKept = async (id: string, extension: "txt" | "json") => {
    const key = (await keptExtraction(id)).find((k) => k.endsWith(`.${extension}`));
    return key === undefined ? null : read(key);
  };

  const isKept = (key: string, id: string, extension: "txt" | "json") =>
    key.startsWith(keptExtractionPrefix(id)) && key.endsWith(`.${extension}`);

  const deleteFiles = async (id: string) => {
    for (const key of everyDocumentKey(id)) await storage.delete(key);
    for (const key of await keptExtraction(id)) await storage.delete(key);
  };

  const history = async () =>
    rows(
      "extraction history",
      { document_id: text, extractor: text, status: text },
      await sql`SELECT document_id, extractor, status FROM extractions ORDER BY document_id`,
    );

  test("re-extracts every document not extracted by the version, including ones that failed before", async () => {
    await insert("a", "extracted");
    await insert("b", "failed");
    await recordLegacyExtractions();
    await insert("c", "extracted");

    await run();

    expect(await history()).toEqual([
      { document_id: "a", extractor: "fake/1", status: "ok" },
      { document_id: "b", extractor: "fake/1", status: "ok" },
      { document_id: "c", extractor: "fake/1", status: "ok" },
    ]);
    expect(await read("extracted/a.txt")).toEndWith("/a.docx");
    const docs = rows(
      "documents",
      { id: text, extractor: nullable(text), extraction_error: nullable(text) },
      await sql`SELECT id, extractor, extraction_error FROM documents ORDER BY id`,
    );
    expect(docs).toEqual([
      { id: "a", extractor: "fake/1", extraction_error: null },
      { id: "b", extractor: "fake/1", extraction_error: null },
      { id: "c", extractor: "fake/1", extraction_error: null },
    ]);
  });

  test("a stopped run resumes where it left off", async () => {
    for (const id of ["a", "b", "c"]) await insert(id, "new");

    await run({ limit: 2 });
    expect((await history()).map((r) => r.document_id)).toEqual(["a", "b"]);

    await run();
    expect((await history()).map((r) => r.document_id)).toEqual(["a", "b", "c"]);
  });

  test("a version's errors are skipped by later runs until --retry-errors selects them", async () => {
    await insert("a", "new", "crash");
    await insert("b", "new");

    await run();
    const [failure] = rows(
      "extraction error",
      { error: nullable(text) },
      await sql`SELECT error FROM extractions WHERE document_id = 'a'`,
    );
    expect(failure?.error).toBe(WORKER_CRASHED);

    await storage.write("documents/a.docx", "ok");
    await run();
    expect((await history()).find((r) => r.document_id === "a")?.status).toBe("error");

    await run({ retryErrors: "timeout" });
    expect((await history()).find((r) => r.document_id === "a")?.status).toBe("error");

    await run({ retryErrors: "worker" });
    expect(await history()).toEqual([
      { document_id: "a", extractor: "fake/1", status: "ok" },
      { document_id: "b", extractor: "fake/1", status: "ok" },
    ]);
  });

  test("a document the version fails on keeps its earlier text and documents columns", async () => {
    await insert("a", "extracted", "fail");
    await recordLegacyExtractions();

    await run();

    expect(await history()).toEqual([{ document_id: "a", extractor: "fake/1", status: "error" }]);
    expect(await read("extracted/a.txt")).toBe("docling text");
    const [doc] = rows(
      "document",
      { word_count: nullable(integer), extraction_error: nullable(text) },
      await sql`SELECT word_count, extraction_error FROM documents WHERE id = 'a'`,
    );
    expect(doc).toEqual({ word_count: 4, extraction_error: null });
  });

  test("a run for a version other than the installed extractor touches nothing", async () => {
    await insert("a", "new");

    const result = run({ reextract: "fake/2" });

    await expect(result).rejects.toBeInstanceOf(ConfigError);
    await expect(result).rejects.toThrow("the installed extractor is fake/1, not fake/2");
    expect(await history()).toEqual([]);
    expect(await read("extracted/a.txt")).toBeNull();
  });

  const takeDown = async (id: string) => {
    await db.markRemoved([id], "Owner request");
    await deleteFiles(id);
  };

  const leftKeys = async (id: string) => {
    const left: string[] = [];
    for (const key of everyDocumentKey(id)) if (await storage.exists(key)) left.push(key);
    return [...left, ...(await keptExtraction(id))];
  };

  test("a takedown after a private document is promoted and its extraction recorded leaves no public file", async () => {
    await insert("a", "new");
    await sql`UPDATE documents SET visibility = 'private' WHERE id = 'a'`;
    await storage.copy("documents/a.docx", "private/documents/a.docx");
    await storage.delete("documents/a.docx");
    const promoting: ExtractDb = {
      ...db,
      recordExtraction: async (extraction) => {
        await sql`UPDATE documents SET visibility = 'public' WHERE id = 'a'`;
        await storage.copy("private/documents/a.docx", "documents/a.docx");
        return db.recordExtraction(extraction);
      },
    };
    let takedown: Promise<void> | undefined;
    const racing: Storage = {
      ...storage,
      write: async (key, content) => {
        if (key === "extracted/a.txt") takedown ??= takeDown("a");
        await takedown;
        await storage.write(key, content);
      },
      copy: async (from, to) => {
        if (to === "extracted/a.txt") takedown ??= takeDown("a");
        await takedown;
        return storage.copy(from, to);
      },
    };

    await run({ db: promoting, storage: racing, workers: 1 });

    expect(takedown).toBeDefined();
    expect(await leftKeys("a")).toEqual([]);
    const [row] = rows(
      "document",
      { status: text, visibility: text },
      await sql`SELECT status, visibility FROM documents WHERE id = 'a'`,
    );
    expect(row).toEqual({ status: "removed", visibility: "public" });
  });

  test("a takedown while the document is extracted leaves no files, and the run does not count it extracted", async () => {
    await insert("a", "new");
    const startWorker = async (): Promise<ExtractionWorker> => {
      const worker = await fakePython();
      return {
        extractor: worker.extractor,
        extract: async (path) => {
          const result = await worker.extract(path);
          await takeDown("a");
          return result;
        },
        stop: () => worker.stop(),
      };
    };

    await run({ startWorker, workers: 1 });

    expect(await read("extracted/a.txt")).toBeNull();
    expect(await read("extracted/a.json")).toBeNull();
    expect(await history()).toEqual([]);
    expect(printed).toContain("Processed: 0 success, 1 errors");
  });

  test("a takedown while the extracted files are written leaves none behind", async () => {
    await insert("a", "new");
    let takedown: Promise<void> | undefined;
    const racing: Storage = {
      ...storage,
      write: async (key, content) => {
        if (isKept(key, "a", "txt") && !takedown) {
          takedown = takeDown("a");
          await Bun.sleep(200);
        }
        await storage.write(key, content);
      },
    };

    await run({ storage: racing, workers: 1 });
    await takedown;

    expect(await leftKeys("a")).toEqual([]);
    expect(await history()).toEqual([]);
    expect(printed).toContain("Processed: 0 success, 1 errors");
  });

  test("a takedown after the database connection drops mid-write leaves no files", async () => {
    await insert("a", "new");
    const admin = await createDb(url);
    let takedown: Promise<void> | undefined;
    const dropping: Storage = {
      ...storage,
      write: async (key, content) => {
        if (isKept(key, "a", "txt") && !takedown) {
          await sql`
            SELECT pg_terminate_backend(pid) FROM pg_stat_activity
            WHERE datname = current_database() AND pid <> pg_backend_pid()
          `;
          takedown = (async () => {
            await admin.markRemoved(["a"], "Owner request");
            await deleteFiles("a");
          })();
          await takedown;
        }
        await storage.write(key, content);
      },
    };

    try {
      await run({ storage: dropping, workers: 1 }).catch(() => {});
    } finally {
      await admin.close();
    }

    expect(await leftKeys("a")).toEqual([]);
    expect(await history()).toEqual([]);
  });

  test("lost replies while checking a committed write and authorizing copies never replay the write", async () => {
    await insert("a", "new");
    const proxy = cuttableProxy(url);
    const flaky = await createDb(proxy.url, { max: 1, publicationReadMs: 150 });
    let writes = 0;
    let checks = 0;
    let authorizations = 0;
    const losing: ExtractDb = {
      ...flaky,
      async recordExtraction(extraction) {
        writes++;
        await flaky.recordExtraction(extraction);
        throw new Error("lost commit reply");
      },
      async checkExtraction(extraction) {
        if (++checks === 1) void proxy.dropReplies().then(() => proxy.resumeReplies());
        return flaky.checkExtraction(extraction);
      },
      async isPublic(id) {
        if (++authorizations === 1) void proxy.dropReplies().then(() => proxy.resumeReplies());
        return flaky.isPublic(id);
      },
    };
    try {
      await run({ db: losing, workers: 1, timeouts: { checkMs: 2000, checkRetryMs: 10 } });
      expect(writes).toBe(1);
      expect(checks).toBeGreaterThan(1);
      expect(authorizations).toBeGreaterThan(1);
      expect(await read("extracted/a.txt")).toEndWith("/a.docx");
      expect(await read("extracted/a.json")).toBe(JSON.stringify({ name: "doc" }));
    } finally {
      proxy.stop();
      await flaky.close();
    }
  });

  test.each(["authorization", "confirmation"])(
    "a lost %s rechecks visibility and leaves both extraction files private",
    async (phase) => {
      await insert("a", "new");
      const proxy = cuttableProxy(url);
      const flaky = await createDb(proxy.url, { max: 1, publicationReadMs: 150 });
      const copy = spyOn(storage, "copy");
      const answers: boolean[] = [];
      let attempts = 0;
      const loseFirstReply = async (id: string) => {
        if (++attempts === 1) {
          void proxy.dropReplies().then(() => proxy.resumeReplies());
        } else {
          await sql`UPDATE documents SET visibility = 'private' WHERE id = ${id}`;
        }
      };
      const losing: ExtractDb = {
        ...flaky,
        async isPublic(id) {
          if (phase === "authorization") await loseFirstReply(id);
          const allowed = await flaky.isPublic(id);
          answers.push(allowed);
          return allowed;
        },
        async committedPublication(id) {
          if (phase === "confirmation") await loseFirstReply(id);
          const state = await flaky.committedPublication(id);
          answers.push(state.isPublic);
          return state;
        },
      };
      try {
        await run({ db: losing, workers: 1, timeouts: { checkMs: 2000, checkRetryMs: 10 } });
        expect(attempts).toBeGreaterThan(1);
        expect(answers).toEqual(phase === "authorization" ? [false] : [true, false]);
        expect(copy).toHaveBeenCalledTimes(phase === "authorization" ? 0 : 2);
        expect(await read("extracted/a.txt")).toBeNull();
        expect(await read("extracted/a.json")).toBeNull();
        expect(await readKept("a", "txt")).toEndWith("/a.docx");
        expect(await readKept("a", "json")).toBe(JSON.stringify({ name: "doc" }));
      } finally {
        copy.mockRestore();
        proxy.stop();
        await flaky.close();
      }
    },
  );

  const lostReply = async (whileUnreachable: () => Promise<unknown> = async () => {}) => {
    const proxy = cuttableProxy(url);
    const flaky = await createDb(proxy.url);
    let outage: Promise<void> | undefined;
    const losing: ExtractDb = {
      ...flaky,
      recordExtraction: async (extraction) => {
        expect(await flaky.recordExtraction(extraction)).toBe(true);
        proxy.refuse();
        proxy.cut();
        outage = (async () => {
          await Bun.sleep(300);
          await whileUnreachable();
          proxy.accept();
        })();
        throw new Error("connection lost");
      },
    };
    try {
      const ended = await run({ db: losing, workers: 1, timeouts: { checkRetryMs: 50 } }).then(
        () => undefined,
        (err: unknown) => err,
      );
      await outage;
      return ended;
    } finally {
      await flaky.close();
      proxy.stop();
    }
  };

  test("a record whose reply is lost and whose check fails until the database is back keeps its files and counts as extracted", async () => {
    await insert("a", "new");

    expect(await lostReply()).toBeUndefined();

    expect(await read("extracted/a.txt")).toEndWith("/a.docx");
    expect(await read("extracted/a.json")).toBe(JSON.stringify({ name: "doc" }));
    expect(await history()).toEqual([{ document_id: "a", extractor: "fake/1", status: "ok" }]);
    expect(printed).toContain("Processed: 1 success, 0 errors");
  });

  test("a takedown while the database is unreachable after a lost reply leaves no files", async () => {
    await insert("a", "new");

    const ended = await lostReply(() => db.markRemoved(["a"], "Owner request"));

    expect(ended).toBeInstanceOf(IncompleteExtractionError);
    expect(ended).toMatchObject({ unprocessed: 1, reason: undefined });

    expect(await read("extracted/a.txt")).toBeNull();
    expect(await read("extracted/a.json")).toBeNull();
    expect(await readKept("a", "txt")).toBeNull();
    expect(printed).toContain("Processed: 0 success, 0 errors");
  });

  test("a JSON upload that fails for a document still uploaded keeps its files, and the next run publishes both", async () => {
    await insert("a", "extracted");
    await storage.write("extracted/a.json", "docling json");
    await recordLegacyExtractions();
    const failing: Storage = {
      ...storage,
      write: async (key, content) => {
        if (isKept(key, "a", "json")) throw new Error("storage unavailable");
        await storage.write(key, content);
      },
    };

    const result = await run({ storage: failing }).catch((err: unknown) => err);

    expect(await readKept("a", "txt")).toEndWith("/a.docx");
    expect(await read("extracted/a.txt")).toBe("docling text");
    expect(await read("extracted/a.json")).toBe("docling json");
    expect(await db.countExtractionTargets({ extractor: "fake/1" })).toBe(1);
    expect(result).toBeInstanceOf(IncompleteExtractionError);
    expect(await history()).toEqual([
      { document_id: "a", extractor: "legacy:docling", status: "ok" },
    ]);

    await run();

    expect(await history()).toEqual([{ document_id: "a", extractor: "fake/1", status: "ok" }]);
    expect(await read("extracted/a.txt")).toEndWith("/a.docx");
    expect(await read("extracted/a.json")).toBe(JSON.stringify({ name: "doc" }));
  });

  test("a JSON upload that fails after a takedown during the text upload leaves neither file", async () => {
    await insert("a", "new");
    const failing: Storage = {
      ...storage,
      write: async (key, content) => {
        if (isKept(key, "a", "json")) throw new Error("storage unavailable");
        await takeDown("a");
        await storage.write(key, content);
      },
    };

    await run({ storage: failing, workers: 1 }).catch(() => {});

    expect(await leftKeys("a")).toEqual([]);
  });
});

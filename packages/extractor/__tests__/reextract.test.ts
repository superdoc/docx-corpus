import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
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
import { testDatabaseUrl } from "@docx-corpus/shared/test-database";
import { SQL } from "bun";
import { type ExtractConfig, processDirectory } from "../processor";
import { pythonWorkerFactory, WORKER_CRASHED } from "../worker";

const url = testDatabaseUrl() ?? "";
const SERVER = join(import.meta.dir, "fake-extract-server.ts");
const fakePython = pythonWorkerFactory([process.execPath, SERVER]);

describe.skipIf(!url)("corpus extract --reextract", () => {
  let db: DbClient;
  let sql: SQL;
  let dir: string;
  let storage: Storage;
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
    await sql`DELETE FROM documents`;
    dir = await mkdtemp(join(tmpdir(), "reextract-test-"));
    storage = createLocalStorage(dir);
  });

  afterEach(async () => {
    for (const spy of quiet) spy.mockRestore();
    await rm(dir, { recursive: true, force: true });
  });

  afterAll(async () => {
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
});

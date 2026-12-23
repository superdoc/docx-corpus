import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { createDb, type DbClient } from "@docx-corpus/shared";
import { SQL } from "bun";
import { RETRYABLE_ERRORS } from "./processor";
import { testDatabaseUrl } from "@docx-corpus/shared/test-database";

const url = testDatabaseUrl() ?? "";

describe.skipIf(!url)("getDocumentsWithExtractionErrors", () => {
  let db: DbClient;
  let sql: SQL;

  beforeEach(async () => {
    db ??= await createDb(url);
    sql ??= new SQL({ url: url });
    await sql`DELETE FROM documents`;
  });

  afterAll(async () => {
    await db?.close();
    await sql?.close();
  });

  async function insert(
    id: string,
    extraction_error: string | null,
    extra: { status?: string } = {},
  ) {
    await sql`
      INSERT INTO documents (id, source_url, crawl_id, status, uploaded_at, extraction_error)
      VALUES (${id}, ${`https://example.com/${id}.docx`}, 'CC-TEST', ${extra.status ?? "uploaded"},
              now() + (${id.length} || ' seconds')::interval, ${extraction_error})
    `;
  }

  test("worker selects uploaded, unextracted documents with a worker error, oldest first", async () => {
    await insert("crashed", "Python process closed unexpectedly");
    await insert("uninit", "Extractor not initialized");
    await insert("timedout", "Document processing timed out after 30s");
    await insert("overlimit", "Document processing timed out after 20s");
    await insert("docling", "Input document x.docx is not valid.");
    await insert("pending", null);
    await insert("failedrow", "Python process closed unexpectedly", { status: "failed" });

    expect(await db.getDocumentsWithExtractionErrors(RETRYABLE_ERRORS.worker)).toEqual([
      { id: "uninit" },
      { id: "crashed" },
    ]);
    expect(await db.getDocumentsWithExtractionErrors(RETRYABLE_ERRORS.worker, 1)).toEqual([
      { id: "uninit" },
    ]);
    expect(await db.getDocumentsWithExtractionErrors(RETRYABLE_ERRORS.timeout)).toEqual([
      { id: "timedout" },
      { id: "overlimit" },
    ]);
    expect(await db.getDocumentsWithExtractionErrors([])).toEqual([]);
  });

  test("storage selects documents whose file was missing or could not be read", async () => {
    await insert("missing", "File not found: documents/missing.docx");
    await insert("reset", "read ECONNRESET");
    await insert("notzip", "Unreadable document: not a zip: File is not a zip file");
    await insert("lookalike", "File not found");
    await insert("tempfile", "File not found: /tmp/docx-extract-x/tempfile.docx");

    expect(await db.getDocumentsWithExtractionErrors(RETRYABLE_ERRORS.storage)).toEqual([
      { id: "reset" },
      { id: "missing" },
    ]);
  });

  test("an exact error's % and _ match only themselves", async () => {
    await insert("percent", "50% done");
    await insert("anything", "50 done");
    await insert("underscore", "a_b");
    await insert("letter", "axb");

    expect(await db.getDocumentsWithExtractionErrors(["50\\% done", "a\\_b"])).toEqual([
      { id: "percent" },
      { id: "underscore" },
    ]);
  });
});

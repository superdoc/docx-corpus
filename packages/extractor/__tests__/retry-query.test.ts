import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { createDb, type DbClient } from "@docx-corpus/shared";
import { SQL } from "bun";
import { RETRYABLE_ERRORS } from "../processor";

// Needs a database with db/schema.sql applied. Deletes every row in `documents`, so never point
// TEST_DATABASE_URL at real data. Skips when it is unset.
const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("getDocumentsWithExtractionErrors", () => {
  let db: DbClient;
  let sql: SQL;

  beforeEach(async () => {
    db ??= await createDb(url as string);
    sql ??= new SQL({ url: url as string });
    await sql`DELETE FROM documents`;
  });

  afterAll(async () => {
    await db?.close();
    await sql?.close();
  });

  async function insert(
    id: string,
    extraction_error: string | null,
    extra: { status?: string; extracted_at?: string } = {},
  ) {
    await sql`
      INSERT INTO documents (id, source_url, crawl_id, status, uploaded_at, extraction_error, extracted_at)
      VALUES (${id}, ${`https://example.com/${id}.docx`}, 'CC-TEST', ${extra.status ?? "uploaded"},
              now() + (${id.length} || ' seconds')::interval, ${extraction_error}, ${extra.extracted_at ?? null})
    `;
  }

  test("worker selects uploaded, unextracted documents with a worker error, oldest first", async () => {
    await insert("crashed", "Python process closed unexpectedly");
    await insert("uninit", "Extractor not initialized");
    await insert("timedout", "Document processing timed out after 30s");
    await insert("docling", "Input document x.docx is not valid.");
    await insert("pending", null);
    await insert("failedrow", "Python process closed unexpectedly", { status: "failed" });
    await insert("done", "Python process closed unexpectedly", {
      extracted_at: new Date().toISOString(),
    });

    expect(await db.getDocumentsWithExtractionErrors(RETRYABLE_ERRORS.worker)).toEqual([
      { id: "uninit" },
      { id: "crashed" },
    ]);
    expect(await db.getDocumentsWithExtractionErrors(RETRYABLE_ERRORS.worker, 1)).toEqual([
      { id: "uninit" },
    ]);
    expect(await db.getDocumentsWithExtractionErrors(RETRYABLE_ERRORS.timeout)).toEqual([
      { id: "timedout" },
    ]);
    expect(await db.getDocumentsWithExtractionErrors([])).toEqual([]);
  });
});

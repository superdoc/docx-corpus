import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { createDb, type DbClient } from "@docx-corpus/shared";
import { integer, nullable, rows, text } from "@docx-corpus/shared/rows";
import { testDatabaseUrl } from "@docx-corpus/shared/test-database";
import { SQL } from "bun";

const url = testDatabaseUrl() ?? "";

describe.skipIf(!url)("extraction columns", () => {
  let db: DbClient;
  let sql: SQL;

  beforeEach(async () => {
    db ??= await createDb(url);
    sql ??= new SQL({ url });
    await sql`DELETE FROM documents`;
  });

  afterAll(async () => {
    await db?.close();
    await sql?.close();
  });

  test("the schema has the extractor column", async () => {
    expect(await db.hasExtractorColumn()).toBe(true);
  });

  test("updateExtraction records the extractor and clears the error", async () => {
    await sql`
      INSERT INTO documents (id, source_url, crawl_id, status, uploaded_at, extraction_error)
      VALUES ('doc', 'https://example.com/doc.docx', 'CC-TEST', 'uploaded', now(), 'earlier error')
    `;

    await db.updateExtraction({
      id: "doc",
      word_count: 3,
      char_count: 15,
      table_count: 1,
      image_count: 0,
      language: "en",
      language_confidence: 0.9,
      extractor: "docxir/1.0.0",
    });

    const extracted = rows(
      "extracted document",
      {
        extractor: nullable(text),
        extraction_error: nullable(text),
        word_count: nullable(integer),
      },
      await sql`SELECT extractor, extraction_error, word_count FROM documents WHERE id = 'doc'`,
    );
    expect(extracted).toEqual([
      { extractor: "docxir/1.0.0", extraction_error: null, word_count: 3 },
    ]);
  });
});

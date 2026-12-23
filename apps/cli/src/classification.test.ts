import { createDb, type DbClient } from "@docx-corpus/shared";
import { testDatabaseUrl } from "@docx-corpus/shared/test-database";
import { SQL } from "bun";
import { afterAll, beforeEach, describe, expect, test } from "bun:test";

const url = testDatabaseUrl() ?? "";

describe.skipIf(!url)("getClassificationStats", () => {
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
    fields: {
      extracted?: boolean;
      word_count?: number | null;
      char_count?: number | null;
      extraction_error?: string;
      document_type?: string;
      classification_model?: string;
      status?: "uploaded" | "duplicate" | "retired";
    },
  ) {
    await sql`
      INSERT INTO documents (
        id, source_url, crawl_id, status, extracted_at, word_count, char_count, extraction_error,
        document_type, classification_model, canonical_id
      ) VALUES (
        ${id}, ${`https://example.com/${id}.docx`}, 'CC-MAIN-TEST', ${fields.status ?? "uploaded"},
        ${fields.extracted ? new Date() : null}, ${fields.word_count ?? null},
        ${fields.char_count ?? null}, ${fields.extraction_error ?? null}, ${fields.document_type ?? null},
        ${fields.classification_model ?? null}, ${fields.status === "retired" ? "classified" : null}
      )
    `;
  }

  test("counts zero-word documents as no text, not pending", async () => {
    await insert("classified", {
      extracted: true,
      word_count: 120,
      document_type: "legal",
      classification_model: "xlm-roberta-base-2.0.0",
    });
    await insert("classified-without-words", {
      extracted: true,
      word_count: 0,
      document_type: "forms",
      classification_model: "claude-sonnet-4-20250514",
    });
    await insert("pending", { extracted: true, word_count: 40 });
    await insert("zero-words", { extracted: true, word_count: 0 });
    await insert("no-word-count", { extracted: true, word_count: null });
    await insert("extraction-error", {
      extraction_error: "Document processing timed out after 30s",
    });
    await insert("not-extracted", {});
    await insert("duplicate-copy", { extracted: true, word_count: 40, status: "duplicate" });
    await insert("duplicate-copy-no-text", { extracted: true, word_count: 0, status: "duplicate" });
    await insert("duplicate-copy-classified", {
      extracted: true,
      word_count: 40,
      document_type: "legal",
      classification_model: "xlm-roberta-base-2.0.0",
      status: "duplicate",
    });
    await insert("retired-copy", { extracted: true, word_count: 40, status: "retired" });
    await insert("retired-copy-no-text", { extracted: true, word_count: 0, status: "retired" });
    await insert("retired-copy-classified", {
      extracted: true,
      word_count: 40,
      document_type: "legal",
      classification_model: "xlm-roberta-base-2.0.0",
      status: "retired",
    });

    expect(await db.getClassificationStats()).toEqual({
      classified: 2,
      pending: 1,
      noText: 2,
      tooShort: 0,
      byType: { legal: 1, forms: 1 },
    });
  });

  test("counts documents under the minimum word count as too short, not pending", async () => {
    await insert("one-word", { extracted: true, word_count: 1 });
    await insert("nine-words", { extracted: true, word_count: 9 });
    await insert("ten-words", { extracted: true, word_count: 10 });
    await insert("short-but-classified", {
      extracted: true,
      word_count: 3,
      document_type: "creative",
      classification_model: "xlm-roberta-base-2.0.0",
    });
    await insert("short-with-error", { extraction_error: "Python process closed unexpectedly" });
    await insert("zero-words", { extracted: true, word_count: 0 });

    const stats = await db.getClassificationStats();
    expect(stats).toMatchObject({ classified: 1, pending: 1, noText: 1, tooShort: 2 });

    expect(await db.getClassificationStats(2)).toMatchObject({ pending: 2, tooShort: 1 });
    expect(await db.getClassificationStats(1)).toMatchObject({ pending: 3, tooShort: 0 });
  });

  test("counts text written without spaces as pending when it has enough characters", async () => {
    await insert("chinese-paragraph", { extracted: true, word_count: 1, char_count: 56 });
    await insert("short-caption", { extracted: true, word_count: 4, char_count: 22 });
    await insert("no-char-count", { extracted: true, word_count: 4, char_count: null });

    expect(await db.getClassificationStats()).toMatchObject({ pending: 1, tooShort: 2 });
    expect(await db.getClassificationStats(20)).toMatchObject({ pending: 0, tooShort: 3 });
  });

  test("pending is zero once every document with words is classified", async () => {
    await insert("classified", {
      extracted: true,
      word_count: 120,
      document_type: "legal",
      classification_model: "xlm-roberta-base-2.0.0",
    });
    await insert("zero-words", { extracted: true, word_count: 0 });

    const stats = await db.getClassificationStats();
    expect(stats.pending).toBe(0);
    expect(stats.noText).toBe(1);
  });
});

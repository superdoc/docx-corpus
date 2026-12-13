import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { createDb, type DbClient } from "@docx-corpus/shared";
import { type Column, integer, nullable, rows, text } from "@docx-corpus/shared/rows";
import { testDatabaseUrl } from "@docx-corpus/shared/test-database";
import { SQL } from "bun";
import { backfillExtractions } from "../backfill";

const url = testDatabaseUrl() ?? "";

const real: Column<number> = {
  expected: "a number",
  is: (value): value is number => typeof value === "number",
};

describe.skipIf(!url)("corpus extract backfill", () => {
  let db: DbClient;
  let sql: SQL;
  let log: string[];

  beforeEach(async () => {
    db ??= await createDb(url);
    sql ??= new SQL({ url });
    await sql`DELETE FROM documents`;
    log = [];
  });

  afterAll(async () => {
    await db?.close();
    await sql?.close();
  });

  interface Legacy {
    status?: string;
    extracted_at?: string;
    word_count?: number;
    char_count?: number | null;
    extraction_error?: string;
    extractor?: string;
    language?: string;
    language_confidence?: number;
  }

  async function insert(id: string, d: Legacy) {
    await sql`
      INSERT INTO documents (id, source_url, crawl_id, status, uploaded_at, extracted_at,
                             word_count, char_count, table_count, image_count,
                             language, language_confidence, extraction_error, extractor)
      VALUES (${id}, ${`https://example.com/${id}.docx`}, 'CC-TEST', ${d.status ?? "uploaded"},
              now(), ${d.extracted_at ?? null}, ${d.word_count ?? null},
              ${d.char_count === undefined ? (d.word_count ?? null) : d.char_count}, 1, 0,
              ${d.language ?? null}, ${d.language_confidence ?? null},
              ${d.extraction_error ?? null}, ${d.extractor ?? null})
    `;
  }

  async function seed() {
    const at = "2026-01-01T00:00:00Z";
    await insert("a-docling", {
      extracted_at: at,
      word_count: 5,
      language: "en",
      language_confidence: 0.5,
    });
    await insert("b-docxir", {
      extracted_at: at,
      word_count: 7,
      char_count: null,
      extractor: "docxir/1.0.0",
      language: "unknown",
      language_confidence: 0,
    });
    await insert("c-failed", { extraction_error: "Input document c.docx is not valid." });
    await insert("d-both", {
      extracted_at: at,
      word_count: 2,
      extraction_error: "Python process closed unexpectedly",
      language: "fr",
      language_confidence: 1.5,
    });
    await insert("e-pending", {});
    await insert("f-failed-row", { status: "failed", extracted_at: at, word_count: 3 });
    await insert("g-no-words", { extracted_at: at });
    await insert("h-negative", { extracted_at: at, word_count: -1 });
    await insert("i-no-words-failed", { extracted_at: at, extraction_error: "Timed out" });
  }

  const recorded = async () =>
    rows(
      "backfilled extractions",
      {
        document_id: text,
        extractor: text,
        status: text,
        error: nullable(text),
        word_count: nullable(integer),
        char_count: nullable(integer),
        language: nullable(text),
        language_confidence: nullable(real),
      },
      await sql`
        SELECT document_id, extractor, status, error, word_count, char_count, language,
               language_confidence
        FROM extractions ORDER BY document_id
      `,
    );

  const run = (apply: boolean, extra: { batchSize?: number; after?: string } = {}) =>
    backfillExtractions({
      db,
      apply,
      batchSize: extra.batchSize ?? 2,
      after: extra.after,
      log: (line) => log.push(line),
    });

  test("without --apply it only counts", async () => {
    await seed();

    expect(await run(false)).toBe(0);

    expect(log).toEqual([
      "Extracted documents to record: 3",
      "Failed documents to record:    2",
      "Skipped, no word count or a negative count: 2",
      "Dry run; pass --apply to record them.",
    ]);
    expect(await recorded()).toEqual([]);
  });

  test("with --apply it records each document from its documents columns", async () => {
    await seed();

    expect(await run(true)).toBe(5);

    expect(await recorded()).toEqual([
      {
        document_id: "a-docling",
        extractor: "legacy:docling",
        status: "ok",
        error: null,
        word_count: 5,
        char_count: 5,
        language: "en",
        language_confidence: 0.5,
      },
      {
        document_id: "b-docxir",
        extractor: "legacy:docxir/1.0.0",
        status: "ok",
        error: null,
        word_count: 7,
        char_count: null,
        language: null,
        language_confidence: null,
      },
      {
        document_id: "c-failed",
        extractor: "legacy:docling",
        status: "error",
        error: "Input document c.docx is not valid.",
        word_count: null,
        char_count: null,
        language: null,
        language_confidence: null,
      },
      {
        document_id: "d-both",
        extractor: "legacy:docling",
        status: "ok",
        error: null,
        word_count: 2,
        char_count: 2,
        language: "fr",
        language_confidence: null,
      },
      {
        document_id: "i-no-words-failed",
        extractor: "legacy:docling",
        status: "error",
        error: "Timed out",
        word_count: null,
        char_count: null,
        language: null,
        language_confidence: null,
      },
    ]);
    const [doc] = rows(
      "document extractor",
      { extractor: nullable(text) },
      await sql`SELECT extractor FROM documents WHERE id = 'a-docling'`,
    );
    expect(doc?.extractor).toBeNull();
  });

  test("an extractor name too long for legacy: is cut to the column's limit", async () => {
    await insert("a-long", {
      extracted_at: "2026-01-01T00:00:00Z",
      word_count: 1,
      extractor: "x".repeat(99),
    });

    await run(true);

    expect((await recorded()).map((r) => r.extractor)).toEqual([`legacy:${"x".repeat(93)}`]);
  });

  test("a rerun records nothing twice, and --after skips ahead", async () => {
    await seed();

    await run(false, { after: "c" });
    expect(log.slice(0, 2)).toEqual([
      "Extracted documents to record: 1",
      "Failed documents to record:    2",
    ]);
    expect(await run(true, { after: "b" })).toBe(4);
    expect(await run(true, { batchSize: 1 })).toBe(1);
    expect((await recorded()).map((r) => r.document_id)).toEqual([
      "a-docling",
      "b-docxir",
      "c-failed",
      "d-both",
      "i-no-words-failed",
    ]);
    log = [];
    await run(false);
    expect(log.slice(0, 2)).toEqual([
      "Extracted documents to record: 0",
      "Failed documents to record:    0",
    ]);
  });
});

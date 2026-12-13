import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { createDb, type DbClient, type SuccessfulExtraction } from "@docx-corpus/shared";
import { testDatabaseUrl } from "@docx-corpus/shared/test-database";
import { SQL } from "bun";

const url = testDatabaseUrl() ?? "";

const NO_FACETS = {
  has_tracked_changes: false,
  has_merged_cells: false,
  has_nested_tables: false,
  has_content_controls: false,
  has_fields: false,
  has_text_boxes: false,
  has_footnotes: false,
  has_comments: false,
  has_rtl: false,
  has_equations: false,
  is_protected: false,
};

function success(extractor: string, words: number): SuccessfulExtraction {
  return {
    document_id: "doc",
    extractor,
    extracted_at: "2026-12-01T00:00:00Z",
    word_count: words,
    char_count: words * 5,
    table_count: 1,
    image_count: 0,
    page_count: 2,
    section_count: 1,
    language: "en",
    language_confidence: 0.9,
    facets: { ...NO_FACETS, has_tracked_changes: true },
    doc_props: { title: "A title" },
  };
}

const failure = (extractor: string, error: string) => ({
  document_id: "doc",
  extractor,
  extracted_at: "2026-12-02T00:00:00Z",
  error,
});

describe.skipIf(!url)("extractions", () => {
  let db: DbClient;
  let sql: SQL;

  beforeEach(async () => {
    db ??= await createDb(url);
    sql ??= new SQL({ url });
    await sql`DELETE FROM documents`;
    await sql`
      INSERT INTO documents (id, source_url, crawl_id, status, uploaded_at)
      VALUES ('doc', 'https://example.com/doc.docx', 'CC-TEST', 'uploaded', now())
    `;
  });

  afterAll(async () => {
    await db?.close();
    await sql?.close();
  });

  const extraction = async () => {
    const rows = await sql<
      {
        extractor: string;
        status: string;
        error: string | null;
        word_count: number | null;
        has_tracked_changes: boolean | null;
        doc_props: unknown;
      }[]
    >`
      SELECT extractor, status, error, word_count, has_tracked_changes, doc_props
      FROM extractions WHERE document_id = 'doc'
    `;
    return rows;
  };
  const mirrored = async () => {
    const [row] = await sql<
      {
        extractor: string | null;
        word_count: number | null;
        language: string | null;
        extraction_error: string | null;
      }[]
    >`SELECT extractor, word_count, language, extraction_error FROM documents WHERE id = 'doc'`;
    return row;
  };

  test("the schema has the extractions table", async () => {
    expect(await db.hasExtractionsTable()).toBe(true);
  });

  test("a successful extraction is recorded and copied to documents", async () => {
    await db.recordExtraction(success("docxir/1.0.0", 3));

    expect(await extraction()).toEqual([
      {
        extractor: "docxir/1.0.0",
        status: "ok",
        error: null,
        word_count: 3,
        has_tracked_changes: true,
        doc_props: { title: "A title" },
      },
    ]);
    expect(await mirrored()).toEqual({
      extractor: "docxir/1.0.0",
      word_count: 3,
      language: "en",
      extraction_error: null,
    });
  });

  test("a later extraction replaces the row", async () => {
    await db.recordExtraction(success("docxir/1.0.0", 3));
    await db.recordExtraction(success("docxir/1.1.0", 4));

    expect((await extraction()).map((r) => [r.extractor, r.word_count])).toEqual([
      ["docxir/1.1.0", 4],
    ]);
    expect((await mirrored())?.word_count).toBe(4);
  });

  test("an error with no earlier success is copied to documents, and a retry clears it", async () => {
    await db.recordExtractionError(failure("docxir/1.0.0", "timed out"));
    expect((await extraction()).map((r) => [r.status, r.error])).toEqual([["error", "timed out"]]);
    expect((await mirrored())?.extraction_error).toBe("timed out");

    await db.recordExtraction(success("docxir/1.0.0", 3));
    expect((await extraction()).map((r) => [r.status, r.error])).toEqual([["ok", null]]);
    expect((await mirrored())?.extraction_error).toBeNull();
  });

  test("an error after a success replaces the row but leaves documents on the success", async () => {
    await db.recordExtraction(success("docxir/1.0.0", 3));
    await db.recordExtractionError(failure("docxir/1.1.0", "boom"));

    expect(await extraction()).toEqual([
      {
        extractor: "docxir/1.1.0",
        status: "error",
        error: "boom",
        word_count: null,
        has_tracked_changes: null,
        doc_props: null,
      },
    ]);
    expect(await mirrored()).toEqual({
      extractor: "docxir/1.0.0",
      word_count: 3,
      language: "en",
      extraction_error: null,
    });
  });

  test("an undetected language is NULL in extractions and unknown in documents", async () => {
    await db.recordExtraction({
      ...success("docxir/1.0.0", 0),
      language: null,
      language_confidence: null,
    });

    const [row] = await sql<{ language: string | null }[]>`
      SELECT language FROM extractions WHERE document_id = 'doc'
    `;
    expect(row?.language).toBeNull();
    expect((await mirrored())?.language).toBe("unknown");
  });

  test("the constraints reject an error with results and an ok row without counts", async () => {
    await expect(
      sql`
        INSERT INTO extractions (document_id, extractor, status, error, word_count)
        VALUES ('doc', 'x/1', 'error', 'boom', 1)
      `.then(() => "inserted"),
    ).rejects.toThrow("extraction_outcome");
    await expect(
      sql`
        INSERT INTO extractions (document_id, extractor, status, extracted_at)
        VALUES ('doc', 'x/1', 'ok', now())
      `.then(() => "inserted"),
    ).rejects.toThrow("extraction_outcome");
  });

  test("deleting a document deletes its extraction", async () => {
    await db.recordExtraction(success("docxir/1.0.0", 3));
    await sql`DELETE FROM documents WHERE id = 'doc'`;

    expect(await extraction()).toEqual([]);
  });
});

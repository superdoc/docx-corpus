import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { createDb, type DbClient, type SuccessfulExtraction } from "@docx-corpus/shared";
import { boolean, type Column, integer, nullable, rows, text } from "@docx-corpus/shared/rows";
import { testDatabaseUrl } from "@docx-corpus/shared/test-database";
import { SQL } from "bun";

const url = testDatabaseUrl() ?? "";

const json: Column<unknown> = {
  expected: "JSON",
  is: (value): value is unknown => value !== undefined,
};
const texts: Column<string[]> = {
  expected: "a text array",
  is: (value): value is string[] =>
    Array.isArray(value) && value.every((item) => typeof item === "string"),
};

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
    table_count: 7,
    image_count: 8,
    page_count: 2,
    section_count: 9,
    language: "en",
    language_confidence: 0.9,
    facets: { ...NO_FACETS, has_tracked_changes: true },
    doc_props: { title: "A title" },
    text_sha256: "1".repeat(64),
    json_sha256: "2".repeat(64),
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

  const extraction = async () =>
    rows(
      "extraction",
      {
        extractor: text,
        status: text,
        error: nullable(text),
        word_count: nullable(integer),
        has_tracked_changes: nullable(boolean),
        doc_props: json,
      },
      await sql`
        SELECT extractor, status, error, word_count, has_tracked_changes, doc_props
        FROM extractions WHERE document_id = 'doc'
      `,
    );
  const mirrored = async () => {
    const [row] = rows(
      "mirrored document",
      {
        extractor: nullable(text),
        word_count: nullable(integer),
        language: nullable(text),
        extraction_error: nullable(text),
      },
      await sql`SELECT extractor, word_count, language, extraction_error FROM documents WHERE id = 'doc'`,
    );
    return row;
  };

  test("a successful extraction is recorded and copied to documents", async () => {
    expect(await db.recordExtraction(success("docxir/1.0.0", 3))).toBe(true);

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

  test("every value is written to its own column, on insert and on update", async () => {
    const expected = (extractor: string, words: number) => ({
      extractor,
      status: "ok",
      error: null,
      extracted_at: "2026-12-01T00:00:00Z",
      word_count: words,
      char_count: words * 5,
      table_count: 7,
      image_count: 8,
      page_count: 2,
      section_count: 9,
      language: "en",
      language_confidence: 0.9,
      ...NO_FACETS,
      has_tracked_changes: true,
      doc_props: { title: "A title" },
    });
    const row = async () => {
      const [r] = rows(
        "extraction row",
        { row: json },
        await sql`
          SELECT to_jsonb(e) - 'document_id' || jsonb_build_object(
                   'extracted_at',
                   to_char(extracted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
                 ) AS row
          FROM extractions e WHERE document_id = 'doc'
        `,
      );
      return r?.row;
    };

    await db.recordExtraction(success("docxir/1.0.0", 3));
    expect(await row()).toEqual(expected("docxir/1.0.0", 3));
    await db.recordExtraction(success("docxir/1.1.0", 4));
    expect(await row()).toEqual(expected("docxir/1.1.0", 4));
  });

  test("each facet is written to its own column", async () => {
    for (const facet of Object.keys(NO_FACETS)) {
      await db.recordExtraction({
        ...success("docxir/1.0.0", 3),
        facets: { ...NO_FACETS, [facet]: true },
      });
      const [row] = rows(
        "true facets",
        { facets: texts },
        await sql`
          SELECT array_agg(key ORDER BY key) AS facets
          FROM extractions e, jsonb_each(to_jsonb(e))
          WHERE document_id = 'doc' AND value = 'true'::jsonb
        `,
      );
      expect(row?.facets).toEqual([facet]);
    }
  });

  test("a document that does not exist gets no extraction", async () => {
    await expect(
      db.recordExtraction({ ...success("docxir/1.0.0", 3), document_id: "missing" }),
    ).rejects.toThrow("no document missing");
    await expect(
      db.recordExtractionError({ ...failure("docxir/1.0.0", "boom"), document_id: "missing" }),
    ).rejects.toThrow("no document missing");
    expect(
      rows("extractions", { document_id: text }, await sql`SELECT document_id FROM extractions`),
    ).toEqual([]);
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

  test("the document names the text and JSON of its last successful extraction, and keeps them after an error", async () => {
    const committed = async () =>
      (await db.committedExtractions(["doc", "missing"])).get("doc") ?? null;
    expect(await committed()).toBeNull();

    await db.recordExtraction(success("docxir/1.0.0", 3));
    expect(await committed()).toEqual({ text: "1".repeat(64), json: "2".repeat(64) });

    await db.recordExtraction({
      ...success("docxir/1.1.0", 4),
      text_sha256: "3".repeat(64),
      json_sha256: "4".repeat(64),
    });
    await db.recordExtractionError(failure("docxir/1.2.0", "boom"));
    expect(await committed()).toEqual({ text: "3".repeat(64), json: "4".repeat(64) });
  });

  test("the constraints reject a text hash without a JSON hash, one that is not a SHA-256, and hashes without an extraction", async () => {
    const H = "5".repeat(64);
    for (const [extracted, text, json] of [
      [true, H, null],
      [true, "not a hash", H],
      [false, H, H],
    ] as const) {
      await expect(
        sql`
          UPDATE documents SET extracted_at = ${extracted ? new Date() : null},
            extracted_text_sha256 = ${text}, extracted_json_sha256 = ${json}
          WHERE id = 'doc'
        `.then(() => "updated"),
      ).rejects.toThrow("valid_extracted_files");
    }
  });

  test("an undetected language is NULL in extractions and unknown in documents", async () => {
    await db.recordExtraction({
      ...success("docxir/1.0.0", 0),
      language: null,
      language_confidence: null,
    });

    const [row] = rows(
      "extraction language",
      { language: nullable(text) },
      await sql`SELECT language FROM extractions WHERE document_id = 'doc'`,
    );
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

  test("a document no longer uploaded, such as one taken down mid-run, is not written", async () => {
    await sql`UPDATE documents SET status = 'removed', removed_at = now(), removal_reason = 'Owner request' WHERE id = 'doc'`;

    expect(await db.recordExtraction(success("docxir/1.0.0", 3))).toBe(false);
    await db.recordExtractionError(failure("docxir/1.0.0", "boom"));

    expect(await extraction()).toEqual([]);
    expect(await mirrored()).toEqual({
      extractor: null,
      word_count: null,
      language: null,
      extraction_error: null,
    });
  });

  test("checkExtraction finds this attempt's record, or says whether the document is still uploaded", async () => {
    const attempt = success("docxir/1.1.0", 4);
    expect(await db.checkExtraction(attempt)).toBe("uploaded");

    await db.recordExtraction(attempt);
    expect(await db.checkExtraction(attempt)).toBe("recorded");
    expect(await db.checkExtraction({ ...attempt, extractor: "docxir/1.0.0" })).toBe("uploaded");
    expect(await db.checkExtraction({ ...attempt, extracted_at: "2026-12-03T00:00:00Z" })).toBe(
      "uploaded",
    );

    await db.recordExtractionError(failure("docxir/1.1.0", "boom"));
    expect(await db.checkExtraction(attempt)).toBe("uploaded");

    await db.recordExtraction(attempt);
    await db.markRemoved(["doc"], "Owner request");
    expect(await db.checkExtraction(attempt)).toBe("gone");
    expect(await db.checkExtraction({ ...attempt, document_id: "missing" })).toBe("gone");
  });

  test("checkExtraction waits for a record still committing and finds it", async () => {
    await db.recordExtraction(success("docxir/1.1.0", 4));
    const attempt = { ...success("docxir/1.1.0", 4), extracted_at: "2026-12-03T00:00:00Z" };
    let locked = () => {};
    const lockTaken = new Promise<void>((resolve) => {
      locked = resolve;
    });
    let commit = () => {};
    const committing = new Promise<void>((resolve) => {
      commit = resolve;
    });
    const recording = sql.begin(async (tx) => {
      await tx`SELECT 1 FROM documents WHERE id = 'doc' FOR NO KEY UPDATE`;
      await tx`UPDATE extractions SET extracted_at = ${attempt.extracted_at} WHERE document_id = 'doc'`;
      locked();
      await committing;
    });
    await lockTaken;

    const check = db.checkExtraction(attempt);
    await Bun.sleep(100);
    commit();
    await recording;

    expect(await check).toBe("recorded");
  });

  test("deleting a document deletes its extraction", async () => {
    await db.recordExtraction(success("docxir/1.0.0", 3));
    await sql`DELETE FROM documents WHERE id = 'doc'`;

    expect(await extraction()).toEqual([]);
  });

  test("getExtractionStats counts only published documents", async () => {
    await sql`DELETE FROM documents`;
    await sql`
      INSERT INTO documents (id, source_url, crawl_id, status, error_message, removed_at, removal_reason,
                             extracted_at, extraction_error)
      VALUES
        ('extracted', 'https://example.com/1.docx', 'CC-TEST', 'uploaded', NULL, NULL, NULL, now(), NULL),
        ('errored', 'https://example.com/2.docx', 'CC-TEST', 'uploaded', NULL, NULL, NULL, NULL, 'bad'),
        ('pending', 'https://example.com/3.docx', 'CC-TEST', 'uploaded', NULL, NULL, NULL, NULL, NULL),
        ('removed', 'https://example.com/4.docx', 'CC-TEST', 'removed', NULL, now(), 'test', now(), NULL),
        ('copy', 'https://example.com/5.docx', 'CC-TEST', 'duplicate', 'duplicate content of extracted',
         NULL, NULL, now(), NULL),
        ('quarantined', 'https://example.com/6.docx', 'CC-TEST', 'failed',
         'stored file is truncated: no end of central directory', NULL, NULL, NULL, 'bad')
    `;
    await sql`
      INSERT INTO documents (id, source_url, crawl_id, status, canonical_id, extracted_at)
      VALUES ('retired', 'https://example.com/7.docx', 'CC-TEST', 'retired', 'extracted', now())
    `;
    expect(await db.getExtractionStats()).toEqual({ extracted: 1, pending: 2, errors: 1 });
  });
});

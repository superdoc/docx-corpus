import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { createDb, type DbClient } from "./db";
import { testDatabaseUrl } from "./test-database";

const url = testDatabaseUrl() ?? "";
const PUBLIC = "1".repeat(64);
const PRIVATE = "2".repeat(64);
const PUBLIC_TEXT = "3".repeat(64);
const PRIVATE_TEXT = "4".repeat(64);
const PRIVATE_RAW = "5".repeat(64);
const SERVED_BY_PRIVATE_RAW = "6".repeat(64);

describe.skipIf(!url)("a private document", () => {
  let sql: SQL;
  let db: DbClient;

  beforeAll(async () => {
    sql = new SQL({ url, max: 1 });
    db = await createDb(url);
    await sql`DELETE FROM documents`;
    await sql`
      INSERT INTO documents (id, source_url, crawl_id, status, served_sha256, visibility,
                             uploaded_at, extracted_at, word_count, char_count) VALUES
        (${PUBLIC}, 'https://a.example/1', 'C1', 'uploaded', ${PUBLIC}, 'public', NOW(), NULL, NULL, NULL),
        (${PRIVATE}, 'https://p.example/2', 'pmc/c1', 'uploaded', ${PRIVATE}, 'private', NOW(), NULL, NULL, NULL),
        (${PUBLIC_TEXT}, 'https://a.example/3', 'C1', 'uploaded', ${PUBLIC_TEXT}, 'public', NOW(), NOW(), 500, 3000),
        (${PRIVATE_TEXT}, 'https://p.example/4', 'pmc/c1', 'uploaded', ${PRIVATE_TEXT}, 'private', NOW(), NOW(), 500, 3000),
        (${PRIVATE_RAW}, 'https://a.example/5', 'C1', 'uploaded', ${SERVED_BY_PRIVATE_RAW}, 'private', NOW(), NULL, NULL, NULL)
    `;
  });

  afterAll(async () => {
    await sql`DELETE FROM documents`;
    await db.close();
    await sql.close();
  });

  test("is queued for extraction, whose outputs it keeps under private/", async () => {
    const target = { extractor: "docxir/9.9.9" };
    expect(await db.getExtractionTargets(target, "", 10)).toEqual([
      { id: PUBLIC },
      { id: PRIVATE },
      { id: PUBLIC_TEXT },
      { id: PRIVATE_TEXT },
      { id: PRIVATE_RAW },
    ]);
    expect(await db.countExtractionTargets(target)).toBe(5);
    expect((await db.getUnextractedDocuments()).map((d) => d.id).sort()).toEqual([
      PUBLIC,
      PRIVATE,
      PRIVATE_RAW,
    ]);
    expect(await db.getExtractionStats()).toEqual({ extracted: 2, pending: 3, errors: 0 });
  });

  test("is retried for extraction, and reextracted by a newer extractor", async () => {
    const error = "timed out";
    await sql`
      INSERT INTO extractions (document_id, extractor, status, error) VALUES
        (${PUBLIC_TEXT}, 'docxir/9.9.9', 'error', ${error}),
        (${PRIVATE_TEXT}, 'docxir/9.9.9', 'error', ${error})
    `;
    await sql`UPDATE documents SET extraction_error = ${error} WHERE id IN (${PUBLIC}, ${PRIVATE})`;
    try {
      const retry = { extractor: "docxir/9.9.9", errorPatterns: [error] };
      expect(await db.getExtractionTargets(retry, "", 10)).toEqual([
        { id: PUBLIC_TEXT },
        { id: PRIVATE_TEXT },
      ]);
      expect(await db.countExtractionTargets(retry)).toBe(2);
      expect((await db.getDocumentsWithExtractionErrors([error])).map((d) => d.id).sort()).toEqual([
        PUBLIC,
        PRIVATE,
      ]);
      const newer = { extractor: "docxir/10.0.0" };
      expect(await db.getExtractionTargets(newer, "", 10)).toHaveLength(5);
      expect(await db.countExtractionTargets(newer)).toBe(5);
    } finally {
      await sql`DELETE FROM extractions`;
      await sql`UPDATE documents SET extraction_error = NULL`;
    }
  });

  test("extracted before its files were recorded is selected by the unrecorded target, unlike a public one", async () => {
    const unrecorded = { unrecorded: true } as const;
    expect(await db.getExtractionTargets(unrecorded, "", 10)).toEqual([{ id: PRIVATE_TEXT }]);
    expect(await db.countExtractionTargets(unrecorded)).toBe(1);
    await sql`
      UPDATE documents SET extracted_text_sha256 = ${"a".repeat(64)},
        extracted_json_sha256 = ${"b".repeat(64)}
      WHERE id = ${PRIVATE_TEXT}
    `;
    try {
      expect(await db.getExtractionTargets(unrecorded, "", 10)).toEqual([]);
      expect(await db.countExtractionTargets(unrecorded)).toBe(0);
    } finally {
      await sql`
        UPDATE documents SET extracted_text_sha256 = NULL, extracted_json_sha256 = NULL
        WHERE id = ${PRIVATE_TEXT}
      `;
    }
  });

  test("is selected by id whatever its extraction state, and an id of no uploaded document is not", async () => {
    const given = { ids: [PRIVATE_TEXT, PUBLIC, "f".repeat(64)] };
    expect(await db.getExtractionTargets(given, "", 10)).toEqual([
      { id: PUBLIC },
      { id: PRIVATE_TEXT },
    ]);
    expect(await db.getExtractionTargets(given, PUBLIC, 10)).toEqual([{ id: PRIVATE_TEXT }]);
    expect(await db.countExtractionTargets(given)).toBe(2);
  });

  test("is queued for classification, and counted in totals and by type once classified", async () => {
    expect(await db.getClassificationStats()).toMatchObject({ classified: 0, pending: 2 });
    await sql`
      UPDATE documents SET classification_model = 'test-model', document_type = 'legal'
      WHERE id = ${PRIVATE_TEXT}
    `;
    try {
      expect(await db.getClassificationStats()).toMatchObject({
        classified: 1,
        pending: 1,
        byType: { legal: 1 },
      });
    } finally {
      await sql`UPDATE documents SET classification_model = NULL, document_type = NULL`;
    }
  });

  test("still counts as stored content for deduplication", async () => {
    expect(await db.getDocument(PRIVATE)).toEqual({
      id: PRIVATE,
      source_url: "https://p.example/2",
    });
    expect(await db.getDocument(SERVED_BY_PRIVATE_RAW)).toEqual({
      id: PRIVATE_RAW,
      source_url: "https://a.example/5",
    });
  });
});

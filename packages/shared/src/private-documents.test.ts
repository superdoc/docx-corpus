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

  test("is never queued for extraction, whose outputs are public", async () => {
    const target = { extractor: "docxir/9.9.9" };
    expect(await db.getExtractionTargets(target, "", 10)).toEqual([
      { id: PUBLIC },
      { id: PUBLIC_TEXT },
    ]);
    expect(await db.countExtractionTargets(target)).toBe(2);
    expect(await db.getUnextractedDocuments()).toEqual([{ id: PUBLIC }]);
    expect(await db.getExtractionStats()).toEqual({ extracted: 1, pending: 1, errors: 0 });
  });

  test("is never retried for extraction, nor reextracted by a newer extractor", async () => {
    const error = "timed out";
    await sql`
      INSERT INTO extractions (document_id, extractor, status, error) VALUES
        (${PUBLIC_TEXT}, 'docxir/9.9.9', 'error', ${error}),
        (${PRIVATE_TEXT}, 'docxir/9.9.9', 'error', ${error})
    `;
    await sql`UPDATE documents SET extraction_error = ${error} WHERE id IN (${PUBLIC}, ${PRIVATE})`;
    try {
      const retry = { extractor: "docxir/9.9.9", errors: [error] };
      expect(await db.getExtractionTargets(retry, "", 10)).toEqual([{ id: PUBLIC_TEXT }]);
      expect(await db.countExtractionTargets(retry)).toBe(1);
      expect(await db.getDocumentsWithExtractionErrors([error])).toEqual([{ id: PUBLIC }]);
      const newer = { extractor: "docxir/10.0.0" };
      expect(await db.getExtractionTargets(newer, "", 10)).toEqual([
        { id: PUBLIC },
        { id: PUBLIC_TEXT },
      ]);
      expect(await db.countExtractionTargets(newer)).toBe(2);
    } finally {
      await sql`DELETE FROM extractions`;
      await sql`UPDATE documents SET extraction_error = NULL`;
    }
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

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { testDatabaseUrl } from "../packages/shared/test-database";

const url = testDatabaseUrl();

function databaseUrl(): string {
  if (!url) throw new Error("TEST_DATABASE_URL is not set");
  return url;
}

describe.skipIf(!url)("labels", () => {
  let sql: SQL;
  const schema = `labels_${process.pid}`;

  beforeAll(async () => {
    sql = new SQL({ url: databaseUrl(), max: 1 });
    await sql.unsafe(`CREATE SCHEMA ${schema}`);
    await sql.unsafe(`SET search_path TO ${schema}`);
    await sql.unsafe(await Bun.file(new URL("./schema.sql", import.meta.url)).text());
  });

  beforeEach(async () => {
    await sql`DELETE FROM documents`;
    await sql`
      INSERT INTO documents (id, source_url, crawl_id, status)
      VALUES ('doc-1', 'https://a.example/1.docx', 'C1', 'uploaded')
    `;
  });

  afterAll(async () => {
    await sql.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await sql.close();
  });

  const insert = (labeler: string, type: string | null, confidence: number | null) => sql`
    INSERT INTO labels (document_id, labeler, taxonomy_version, type, topic, confidence)
    VALUES ('doc-1', ${labeler}, '2.0.0', ${type}, 'finance', ${confidence})
  `;

  test("keep every label of a document, by any labeler, and record when", async () => {
    await insert("classifier", "legal", 0.8);
    await insert("classifier", "forms", 0.6);
    await insert("llm", "legal", 0.9);
    const rows: unknown = await sql`
      SELECT labeler, type, labeled_at IS NOT NULL AS timed FROM labels
      WHERE document_id = 'doc-1' ORDER BY id
    `;
    expect(rows).toEqual([
      { labeler: "classifier", type: "legal", timed: true },
      { labeler: "classifier", type: "forms", timed: true },
      { labeler: "llm", type: "legal", timed: true },
    ]);
  });

  test("reject updating a label", async () => {
    await insert("classifier", "legal", 0.8);
    await expect(sql`UPDATE labels SET type = 'forms'`).rejects.toThrow(/append-only/);
  });

  test("reject a confidence outside [0, 1] and a label with no axis", async () => {
    await expect(insert("classifier", "legal", 1.5)).rejects.toThrow(/valid_confidences/);
    await expect(sql`
      INSERT INTO labels (document_id, labeler, taxonomy_version) VALUES ('doc-1', 'x', '2.0.0')
    `).rejects.toThrow(/has_a_label/);
  });

  test("go with the document when it is deleted", async () => {
    await insert("classifier", "legal", 0.8);
    await sql`DELETE FROM documents WHERE id = 'doc-1'`;
    const rows: unknown = await sql`SELECT count(*)::int AS n FROM labels`;
    expect(rows).toEqual([{ n: 0 }]);
  });
});

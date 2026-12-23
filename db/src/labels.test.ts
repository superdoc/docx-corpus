import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { testDatabaseUrl } from "@docx-corpus/shared/test-database";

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
    await sql.unsafe(await Bun.file(new URL("../schema.sql", import.meta.url)).text());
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

  test("reject deleting a label", async () => {
    await insert("classifier", "legal", 0.8);
    await expect(sql`DELETE FROM labels`).rejects.toThrow(/append-only/);
  });

  test("allow deleting the labels of a removed document only", async () => {
    await sql`
      INSERT INTO documents (id, source_url, crawl_id, status)
      VALUES ('doc-2', 'https://a.example/2.docx', 'C1', 'uploaded')
    `;
    await insert("llm", "legal", 0.9);
    await sql`
      INSERT INTO labels (document_id, labeler, taxonomy_version, type)
      VALUES ('doc-2', 'llm', '2.0.0', 'forms')
    `;
    await sql`
      UPDATE documents SET status = 'removed', removed_at = now(), removal_reason = 'Owner request'
      WHERE id = 'doc-1'
    `;
    await expect(sql`DELETE FROM labels`).rejects.toThrow(/append-only/);
    await sql`DELETE FROM labels WHERE document_id = 'doc-1'`;
    const left: unknown = await sql`SELECT document_id FROM labels`;
    expect(left).toEqual([{ document_id: "doc-2" }]);
  });

  const insertRow = (columns: Record<string, string | number | null>) => {
    const row = { document_id: "doc-1", labeler: "x", taxonomy_version: "2.0.0", ...columns };
    return sql`INSERT INTO labels ${sql(row)}`;
  };
  const axes = ["type", "topic", "issuer"];

  test("accept a label on every axis", async () => {
    await insertRow({
      type: "legal",
      type_secondary: "forms",
      type_confidence: 0.9,
      topic: "finance",
      topic_secondary: "general",
      topic_confidence: 0,
      issuer: "government",
      issuer_secondary: "nonprofit",
      issuer_confidence: 1,
      confidence: 0,
    });
    const rows: unknown = await sql`SELECT count(*)::int AS n FROM labels`;
    expect(rows).toEqual([{ n: 1 }]);
  });

  test("reject a label with no axis", async () => {
    await expect(insertRow({})).rejects.toThrow(/has_a_label/);
  });

  test.each(["type_confidence", "topic_confidence", "issuer_confidence", "confidence"])(
    "reject %s outside [0, 1]",
    async (column) => {
      for (const value of [-0.1, 1.5]) {
        await expect(
          insertRow({ type: "legal", topic: "finance", issuer: "government", [column]: value }),
        ).rejects.toThrow(/valid_confidences/);
      }
    },
  );

  test.each(axes)("reject %s_secondary without a different primary", async (axis) => {
    const other = axis === "type" ? "topic" : "type";
    for (const primary of [null, "legal"]) {
      await expect(
        insertRow({ [other]: "finance", [axis]: primary, [`${axis}_secondary`]: "legal" }),
      ).rejects.toThrow(/secondary_after_primary/);
    }
  });

  test.each(axes)("reject %s_confidence without its code", async (axis) => {
    const other = axis === "type" ? "topic" : "type";
    await expect(insertRow({ [other]: "finance", [`${axis}_confidence`]: 0.5 })).rejects.toThrow(
      /confidence_of_a_label/,
    );
  });

  test("reject a blank or whitespace labeler or taxonomy version", async () => {
    await expect(insertRow({ type: "legal", labeler: "" })).rejects.toThrow(/named_labeler/);
    await expect(insertRow({ type: "legal", taxonomy_version: "" })).rejects.toThrow(
      /named_labeler/,
    );
    await expect(insertRow({ type: "legal", labeler: " \t" })).rejects.toThrow(/named_labeler/);
    await expect(insertRow({ type: "legal", taxonomy_version: "  " })).rejects.toThrow(
      /named_labeler/,
    );
  });

  test("go with the document when it is deleted", async () => {
    await insert("classifier", "legal", 0.8);
    await sql`DELETE FROM documents WHERE id = 'doc-1'`;
    const rows: unknown = await sql`SELECT count(*)::int AS n FROM labels`;
    expect(rows).toEqual([{ n: 0 }]);
  });
});

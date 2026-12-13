import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { runRepairExtraction } from "./commands/repair-extraction";
import { testDatabaseUrl } from "@docx-corpus/shared/test-database";

const url = testDatabaseUrl() ?? "";

describe.skipIf(!url)("corpus db repair-extraction", () => {
  let sql: SQL;
  let output: string[];

  const repair = (args: string[] = []) =>
    runRepairExtraction(args, { databaseUrl: () => url, log: (line) => output.push(line) });
  const state = async () =>
    sql<{ id: string; extracted: boolean; extraction_error: string | null }[]>`
      SELECT id, extracted_at IS NOT NULL AS extracted, extraction_error
      FROM documents ORDER BY id
    `;

  beforeEach(async () => {
    sql ??= new SQL({ url });
    await sql`DELETE FROM documents`;
    await sql`
      INSERT INTO documents (id, source_url, crawl_id, status, extracted_at, extraction_error)
      VALUES
        ('both-1', 'https://example.com/1.docx', 'CC-TEST', 'uploaded', now(), 'Extraction failed'),
        ('both-2', 'https://example.com/2.docx', 'CC-TEST', 'uploaded', now(), 'Extraction failed'),
        ('both-3', 'https://example.com/3.docx', 'CC-TEST', 'uploaded', now(), 'Worker crashed'),
        ('errored', 'https://example.com/4.docx', 'CC-TEST', 'uploaded', NULL, 'Extraction failed'),
        ('extracted', 'https://example.com/5.docx', 'CC-TEST', 'uploaded', now(), NULL)
    `;
    output = [];
  });

  afterAll(async () => {
    await sql?.close();
  });

  test("without --apply it counts the rows and changes nothing", async () => {
    const before = await state();
    expect(await repair()).toBe(0);
    expect(await state()).toEqual(before);
    expect(output).toEqual([
      "Documents with both extracted_at and extraction_error: 3",
      "        2  uploaded  Extraction failed",
      "        1  uploaded  Worker crashed",
      "Dry run; pass --apply to clear extracted_at on them.",
    ]);
  });

  test("--apply clears extracted_at in batches and a rerun finds nothing", async () => {
    expect(await repair(["--apply", "--batch", "2"])).toBe(3);
    expect(await state()).toEqual([
      { id: "both-1", extracted: false, extraction_error: "Extraction failed" },
      { id: "both-2", extracted: false, extraction_error: "Extraction failed" },
      { id: "both-3", extracted: false, extraction_error: "Worker crashed" },
      { id: "errored", extracted: false, extraction_error: "Extraction failed" },
      { id: "extracted", extracted: true, extraction_error: null },
    ]);
    expect(output.slice(-3)).toEqual([
      "Cleared 2 so far (last id both-2)",
      "Cleared 3 so far (last id both-3)",
      "Cleared extracted_at on 3 documents.",
    ]);

    output = [];
    expect(await repair(["--apply"])).toBe(0);
    expect(output).toEqual([
      "Documents with both extracted_at and extraction_error: 0",
      "Cleared extracted_at on 0 documents.",
    ]);
  });

  test("--batch must be a positive integer", async () => {
    await expect(repair(["--batch", "0"])).rejects.toThrow("--batch must be a positive integer");
  });
});

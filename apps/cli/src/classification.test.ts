import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import {
  CHARS_PER_WORD,
  ConfigError,
  classificationPendingWhere,
  createDb,
  type DbClient,
  DEFAULT_MIN_WORDS,
} from "@docx-corpus/shared";
import { SQL } from "bun";
import { classifyScriptArgs, parseClassifyFlags } from "./commands/classify";
import { testDatabaseUrl } from "@docx-corpus/shared/test-database";

const clauses = (predicate: string) =>
  predicate
    .split(/\bAND\b/i)
    .map((clause) => clause.trim().replace(/\s+/g, " "))
    .sort();

const classifyPy = await Bun.file(resolve(import.meta.dir, "../../../ml/classify.py")).text();

describe("classification pending definition", () => {
  test("matches the documents classify.py selects", () => {
    const pythonPredicate = classifyPy.match(/^PENDING_WHERE = """([\s\S]*?)"""/m)?.[1];

    expect(pythonPredicate).toBeDefined();
    expect(clauses(classificationPendingWhere(7))).toEqual(
      clauses(
        (pythonPredicate ?? "")
          .replace("{min_words}", "7")
          .replace("{min_chars}", String(7 * CHARS_PER_WORD)),
      ),
    );
  });

  test("uses the same default minimum word count as classify.py", () => {
    expect(classifyPy.match(/^DEFAULT_MIN_WORDS = (\d+)$/m)?.[1]).toBe(String(DEFAULT_MIN_WORDS));
    expect(classifyPy.match(/^CHARS_PER_WORD = (\d+)$/m)?.[1]).toBe(String(CHARS_PER_WORD));
  });

  test("rejects a minimum word count that is not a positive integer", () => {
    expect(() => classificationPendingWhere(0)).toThrow(RangeError);
    expect(() => classificationPendingWhere(2.5)).toThrow(RangeError);
  });
});

describe("corpus classify flags", () => {
  test("pass --limit and the default --min-words to classify.py", () => {
    expect(classifyScriptArgs(parseClassifyFlags(["--limit", "2000"]))).toEqual([
      "--models-dir",
      "./models",
      "--batch-size",
      "128",
      "--min-words",
      String(DEFAULT_MIN_WORDS),
      "--limit",
      "2000",
    ]);
  });

  test("pass --min-words through and omit --limit when unset", () => {
    const args = classifyScriptArgs(parseClassifyFlags(["--min-words", "3", "-l", "en"]));
    expect(args).toContain("3");
    expect(args).not.toContain("--limit");
    expect(args.slice(-2)).toEqual(["--languages", "en"]);
  });

  test("reject a non-positive --limit or --min-words", () => {
    expect(() => parseClassifyFlags(["--limit", "0"])).toThrow(ConfigError);
    expect(() => parseClassifyFlags(["--min-words", "-1"])).toThrow(ConfigError);
  });
});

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

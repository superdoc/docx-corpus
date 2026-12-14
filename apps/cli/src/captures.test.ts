import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { createDb } from "@docx-corpus/shared";
import { rows, text } from "@docx-corpus/shared/rows";
import { testDatabaseUrl } from "@docx-corpus/shared/test-database";
import { SQL } from "bun";
import { backfillCaptures, SET_COMPARISONS } from "./commands/capture-backfill";
import { runCaptures } from "./commands/captures";
import { runWithPsql } from "./commands/db";

const url = testDatabaseUrl() ?? "";
const repoDb = resolve(import.meta.dir, "../../../db");
const RECORDING = new URL("expect/captures-backfill.txt", import.meta.url);
const REPORT_RECORDING = new URL("expect/captures-dry-run.txt", import.meta.url);

const h = (n: number) => n.toString(16).padStart(64, "0");
const u = (n: number) => `https://u${n}.example/file.docx`;
const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();

const FILE_A = h(1);
const FILE_B = h(2);
const FILE_B2 = h(3);
const QUARANTINED = h(4);
const NOT_UPLOADED = h(5);
const LEGACY_INVALID = h(6);
const RETIRED = h(7);
const REMOVED = h(8);

interface Fixture {
  id: string;
  url: string;
  crawl: string;
  status: string;
  message: string | null;
  valid: boolean | null;
  removed?: string;
}

const fixture: Fixture[] = [
  { id: FILE_A, url: u(1), crawl: "C1", status: "uploaded", message: null, valid: true },
  { id: FILE_B, url: u(2), crawl: "C1", status: "uploaded", message: null, valid: true },
  { id: FILE_B2, url: u(2), crawl: "C1", status: "uploaded", message: null, valid: true },
  {
    id: QUARANTINED,
    url: u(3),
    crawl: "C1",
    status: "failed",
    message: "stored file is truncated: no end of central directory",
    valid: true,
  },
  {
    id: NOT_UPLOADED,
    url: u(4),
    crawl: "C1",
    status: "failed",
    message: "backfill: valid docx but not uploaded to R2",
    valid: true,
  },
  {
    id: LEGACY_INVALID,
    url: u(5),
    crawl: "C1",
    status: "failed",
    message: "Not a valid ZIP (wrong magic bytes)",
    valid: false,
  },
  {
    id: RETIRED,
    url: u(6),
    crawl: "C2",
    status: "duplicate",
    message: `duplicate content of ${FILE_A}`,
    valid: true,
  },
  {
    id: REMOVED,
    url: u(7),
    crawl: "C1",
    status: "removed",
    message: null,
    valid: true,
    removed: at(500),
  },
  {
    id: "dup-1",
    url: u(8),
    crawl: "C2",
    status: "duplicate",
    message: `duplicate content of ${FILE_A}`,
    valid: null,
  },
  {
    id: "dup-2",
    url: u(1),
    crawl: "C2",
    status: "duplicate",
    message: "cross-crawl duplicate",
    valid: null,
  },
  {
    id: "dup-3",
    url: u(9),
    crawl: "C2",
    status: "duplicate",
    message: `duplicate content of ${h(99)}`,
    valid: null,
  },
  {
    id: "dup-4",
    url: u(10),
    crawl: "C2",
    status: "duplicate",
    message: `duplicate content of ${NOT_UPLOADED}`,
    valid: null,
  },
  {
    id: "dup-5",
    url: u(14),
    crawl: "C1",
    status: "duplicate",
    message: "cross-crawl duplicate",
    valid: null,
  },
  {
    id: "dup-7",
    url: u(20),
    crawl: "C2",
    status: "duplicate",
    message: `duplicate content of ${QUARANTINED}`,
    valid: null,
  },
  {
    id: "failed-1",
    url: u(11),
    crawl: "C1",
    status: "failed",
    message: "WARC fetch HTTP 403",
    valid: null,
  },
  {
    id: "failed-2",
    url: u(12),
    crawl: "C1",
    status: "failed",
    message: "File too small to be valid docx",
    valid: false,
  },
  {
    id: "failed-infra-1",
    url: u(13),
    crawl: "C1",
    status: "failed",
    message: "R2 upload failed: socket hang up",
    valid: true,
  },
  {
    id: "failed-3",
    url: u(13),
    crawl: "C2",
    status: "failed",
    message: "File too small to be valid docx",
    valid: false,
  },
  {
    id: "failed-4",
    url: u(14),
    crawl: "C1",
    status: "failed",
    message: "File too small to be valid docx",
    valid: false,
  },
  {
    id: "failed-5",
    url: u(14),
    crawl: "C1",
    status: "failed",
    message: "WARC fetch HTTP 403",
    valid: null,
  },
  {
    id: "failed-6",
    url: u(16),
    crawl: "C1",
    status: "removed",
    message: "WARC fetch HTTP 403",
    valid: null,
    removed: at(600),
  },
  {
    id: "failed-7",
    url: u(18),
    crawl: "C1",
    status: "failed",
    message: "File too small to be valid docx",
    valid: null,
  },
  {
    id: "failed-8",
    url: u(19),
    crawl: "C1",
    status: "failed",
    message: "Rate Exceeded.",
    valid: null,
  },
  {
    id: "removed-1",
    url: u(15),
    crawl: "C3",
    status: "removed",
    message: `duplicate content of ${REMOVED}`,
    valid: null,
    removed: at(700),
  },
  {
    id: "removed-2",
    url: u(7),
    crawl: "C3",
    status: "removed",
    message: `same URL as ${REMOVED}`,
    valid: null,
    removed: at(800),
  },
];

const SCHEMA_SNAPSHOT = `
  SELECT 'column' AS kind, c.relname || '.' || a.attname AS name,
         format_type(a.atttypid, a.atttypmod) || ' ' || a.attnotnull || ' '
           || COALESCE(pg_get_expr(d.adbin, d.adrelid), '') AS definition
  FROM pg_attribute a
  JOIN pg_class c ON c.oid = a.attrelid AND c.relkind = 'r'
  JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
  LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
  WHERE a.attnum > 0 AND NOT a.attisdropped
  UNION ALL
  SELECT 'constraint', c.relname || '.' || k.conname, pg_get_constraintdef(k.oid) || ' ' || k.convalidated
  FROM pg_constraint k
  JOIN pg_class c ON c.oid = k.conrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
  UNION ALL
  SELECT 'index', indexname, indexdef FROM pg_indexes WHERE schemaname = 'public'
  ORDER BY 1, 2
`;

const BACK_TO_021 = `
  DROP VIEW publishable_documents;
  DROP TABLE captures, removals, source_collections;
  DROP INDEX idx_documents_canonical_id;
  ALTER TABLE documents DROP COLUMN quarantine_reason, DROP COLUMN canonical_id;
  ALTER TABLE documents DROP CONSTRAINT valid_status, DROP CONSTRAINT extracted_or_failed,
    ADD CONSTRAINT valid_status CHECK (status IN ('uploaded', 'failed', 'duplicate', 'removed'));
  DROP TABLE failure_reasons;
`;

const DUMP = `
  SELECT 'capture ' || array_to_string(ARRAY[source, collection, source_url, outcome,
         failure_reason, document_id, sha256, error_detail, attempts::text,
         (first_attempted_at IS NOT NULL)::text, publishable::text], ' | ', '-') COLLATE "C" AS line
  FROM captures
  UNION ALL
  SELECT 'removal ' || array_to_string(ARRAY[match, source, value, reason,
         to_char(removed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI')], ' | ', '-')
  FROM removals
  UNION ALL
  SELECT 'document ' || array_to_string(ARRAY[id, status, quarantine_reason, canonical_id], ' | ', '-')
  FROM documents WHERE quarantine_reason IS NOT NULL OR canonical_id IS NOT NULL
  ORDER BY line
`;

describe.skipIf(!url)("corpus captures backfill", () => {
  const name = `corpus_captures_test_${process.pid}`;
  const scratchUrl = (database: string) => {
    const target = new URL(url || "postgres://localhost/x");
    target.pathname = `/${database}`;
    return target.toString();
  };
  const legacyUrl = scratchUrl(name);
  const freshUrl = scratchUrl(`${name}_fresh`);
  let admin: SQL;
  let db: SQL;
  let output: string[] = [];

  const backfill = (args: string[]) =>
    runCaptures(["backfill", ...args], {
      databaseUrl: () => legacyUrl,
      log: (line) => output.push(line),
    });
  const dump = async () =>
    rows("dump", { line: text }, await db.unsafe(DUMP))
      .map((r) => r.line)
      .join("\n");
  const snapshot = async (sql: SQL) =>
    rows("schema", { kind: text, name: text, definition: text }, await sql.unsafe(SCHEMA_SNAPSHOT));

  beforeAll(async () => {
    admin = new SQL({ url, max: 1 });
    for (const database of [name, `${name}_fresh`]) {
      await admin.unsafe(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
      await admin.unsafe(`CREATE DATABASE ${database}`);
    }
    await runWithPsql(legacyUrl, join(repoDb, "schema.sql"));
    await runWithPsql(freshUrl, join(repoDb, "schema.sql"));
    db = new SQL({ url: legacyUrl, max: 1 });
    await db.unsafe(BACK_TO_021);
    for (const [i, row] of fixture.entries()) {
      await db`
        INSERT INTO documents (id, source_url, crawl_id, status, error_message, is_valid_docx,
                               discovered_at, served_sha256, removed_at, removal_reason)
        VALUES (${row.id}, ${row.url}, ${row.crawl}, ${row.status}, ${row.message}, ${row.valid},
                ${at(i)}, ${/^[0-9a-f]{64}$/.test(row.id) ? row.id : null},
                ${row.removed ?? null}, ${row.removed ? `Owner request ${row.id}` : null})
      `;
    }
  });

  afterAll(async () => {
    await db?.close();
    for (const database of [name, `${name}_fresh`]) {
      await admin?.unsafe(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
    }
    await admin?.close();
  });

  test("a database at migration 021 with rows of every kind migrates to db/schema.sql", async () => {
    for (const file of [
      "022_extraction_outcome_check.sql",
      "023_failure_reasons.sql",
      "024_captures.sql",
      "025_source_captures.sql",
    ]) {
      await runWithPsql(legacyUrl, join(repoDb, "migrations", file));
    }
    const fresh = new SQL({ url: freshUrl, max: 1 });
    try {
      expect(await snapshot(db)).toEqual(await snapshot(fresh));
    } finally {
      await fresh.close();
    }
  });

  test("the legacy sets it compares are the ones the scraper loads", async () => {
    const client = await createDb(legacyUrl);
    const legacy = async (index: number) => {
      const comparison = SET_COMPARISONS[index];
      if (!comparison) throw new Error(`no comparison ${index}`);
      const found = await db<
        { k: string }[]
      >`SELECT DISTINCT k FROM (${db.unsafe(comparison.legacy)}) s`;
      return new Set(found.map((r) => r.k));
    };
    try {
      const processed = await client.getProcessedUrlHashes();
      const settled = await client.getProcessedUrlHashes({ excludeFailed: true });
      const permanent = await client.getPermanentlyFailedUrlHashes();
      expect(await legacy(0)).toEqual(processed);
      expect(await legacy(1)).toEqual(settled);
      expect(await legacy(2)).toEqual(new Set([...permanent].filter((k) => !settled.has(k))));
      expect(processed.size).toBeGreaterThan(settled.size);
      expect((await legacy(2)).size).toBeGreaterThan(0);
    } finally {
      await client.close();
    }
  });

  test("a dry run reports every set equal and writes nothing", async () => {
    output = [];
    await backfill(["--dry-run", "--batch-size", "4"]);
    const report = `${output.join("\n")}\n`;
    if (process.env.UPDATE_EXPECT === "1") await Bun.write(REPORT_RECORDING, report);
    else expect(report).toBe(await Bun.file(REPORT_RECORDING).text());
    expect(await dump()).toBe("");
  });

  test("--apply records every row, keeps both files of one crawl and URL, and matches the dry run", async () => {
    output = [];
    await backfill(["--apply", "--batch-size", "2"]);
    const recorded = await dump();
    if (process.env.UPDATE_EXPECT === "1") await Bun.write(RECORDING, `${recorded}\n`);
    else expect(`${recorded}\n`).toBe(await Bun.file(RECORDING).text());

    const byUrl = await db<{ document_id: string }[]>`
      SELECT document_id FROM captures WHERE source_url = ${u(2)} ORDER BY document_id
    `;
    expect(byUrl.map((r) => r.document_id)).toEqual([FILE_B, FILE_B2]);
    const byCrawl = await db<{ document_id: string }[]>`
      SELECT document_id FROM captures
      WHERE source = 'commoncrawl' AND collection = 'C1' AND item_key = md5(${u(2)})
      ORDER BY document_id
    `;
    expect(byCrawl.map((r) => r.document_id)).toEqual([FILE_B, FILE_B2]);
    expect(
      await db`SELECT FROM captures WHERE source <> 'commoncrawl' OR item_key <> md5(source_url)`,
    ).toHaveLength(0);
    expect(output).toContain("  1 crawl and URL pairs stored more than one file");

    await db`DELETE FROM captures`;
    await db`DELETE FROM removals`;
    output = [];
    await backfill(["--apply"]);
    expect(await dump()).toBe(recorded);
  });

  test("records a removed file by its id and by the bytes served in its place", async () => {
    const before = await dump();
    await db`UPDATE documents SET served_sha256 = ${h(9)} WHERE id = ${REMOVED}`;
    try {
      await db`DELETE FROM removals`;
      const result = await backfillCaptures(db, { apply: true, batchSize: 100, log: () => {} });
      expect(result.comparisons.find((c) => c.name === "removed content")).toMatchObject({
        old: 2,
        new: 2,
        onlyOld: 0,
        onlyNew: 0,
      });
      const content = await db<{ value: string }[]>`
        SELECT value FROM removals WHERE match = 'content' ORDER BY value
      `;
      expect(content.map((r) => r.value)).toEqual([REMOVED, h(9)]);
    } finally {
      await db`UPDATE documents SET served_sha256 = ${REMOVED} WHERE id = ${REMOVED}`;
      await db`DELETE FROM removals`;
      await backfill(["--apply"]);
    }
    expect(await dump()).toBe(before);
  });

  test("a second --apply writes nothing", async () => {
    const before = await dump();
    const result = await backfillCaptures(db, {
      apply: true,
      batchSize: 3,
      log: () => {},
    });
    expect({ inserted: result.inserted, replaced: result.replaced }).toEqual({
      inserted: 0,
      replaced: 0,
    });
    expect(result.comparisons.every((c) => c.onlyOld + c.onlyNew === 0)).toBe(true);
    expect(await dump()).toBe(before);
    output = [];
    await backfill(["--apply"]);
    expect(output).toContain(
      "Not written: already recorded, or collapsed into another row's capture",
    );
    expect(output).toContain("  0 captures written");
  });

  test("an --apply stopped partway and resumed with --after writes what one run writes", async () => {
    const recorded = await dump();
    await db`DELETE FROM captures`;
    await db`DELETE FROM removals`;
    const stop = new Error("stopped");
    let cursor = "";
    await expect(
      runCaptures(["backfill", "--apply", "--batch-size", "1"], {
        databaseUrl: () => legacyUrl,
        log: (line) => {
          const progress = /documents read, up to id (.+)$/.exec(line);
          if (!progress?.[1]) return;
          cursor = progress[1];
          throw stop;
        },
      }),
    ).rejects.toBe(stop);
    expect(cursor).not.toBe("");
    expect(await dump()).not.toBe(recorded);

    output = [];
    await backfill(["--apply", "--after", cursor, "--batch-size", "3"]);
    expect(await dump()).toBe(recorded);
  });

  test("a row without a discovery time loses to an equal one with it, whatever the batches", async () => {
    await db`
      INSERT INTO documents (id, source_url, crawl_id, status, error_message, discovered_at)
      VALUES ('failed-90', ${u(40)}, 'C1', 'failed', 'WARC fetch HTTP 403', NULL),
             ('failed-91', ${u(40)}, 'C1', 'failed', 'WARC fetch HTTP 503', ${at(900)})
    `;
    const reasons = async () =>
      rows(
        "reasons",
        { failure_reason: text },
        await db`SELECT failure_reason FROM captures WHERE source_url = ${u(40)}`,
      ).map((r) => r.failure_reason);
    try {
      for (const batchSize of ["1", "100"]) {
        await db`DELETE FROM captures WHERE source_url = ${u(40)}`;
        await backfill(["--apply", "--batch-size", batchSize]);
        expect(await reasons()).toEqual(["warc_throttled"]);
      }
    } finally {
      await db`DELETE FROM captures WHERE source_url = ${u(40)}`;
      await db`DELETE FROM documents WHERE id IN ('failed-90', 'failed-91')`;
    }
  });

  test("fails, listing what differs, when captures would not reproduce documents", async () => {
    await db`
      INSERT INTO documents (id, source_url, crawl_id, status)
      VALUES ('odd-1', ${u(30)}, 'C1', 'uploaded')
    `;
    output = [];
    await expect(backfill([])).rejects.toThrow(
      "captures do not reproduce documents:\n  processed URLs: 1 only before, 0 only after",
    );
    expect(output).toContain("      odd-1");
    await db`DELETE FROM documents WHERE id = 'odd-1'`;
  });

  test("refuses to run once corpus run has stored a file from another source", async () => {
    await db`
      INSERT INTO documents (id, source_url, crawl_id, status, served_sha256)
      VALUES (${h(70)}, 'https://zenodo.example/1', 'zenodo/records', 'uploaded', ${h(70)})
    `;
    try {
      await expect(backfill([])).rejects.toThrow("came from zenodo/records");
    } finally {
      await db`DELETE FROM documents WHERE id = ${h(70)}`;
    }
  });

  test("rejects --after on a dry run and both modes at once", async () => {
    await expect(backfill(["--after", "x"])).rejects.toThrow("--after resumes an --apply");
    await expect(backfill(["--apply", "--dry-run"])).rejects.toThrow("not both");
    await expect(backfill(["--batch-size", "0"])).rejects.toThrow("--batch-size must be");
  });
});

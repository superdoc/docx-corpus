import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { nextStep, postgresCaptureStore, refusedTwiceIn, SOURCES } from "@docx-corpus/scraper";
import { createDb } from "@docx-corpus/shared";
import { REFUSED_AGAIN } from "@docx-corpus/shared/failure-reasons";
import { boolean, nullable, rows, text } from "@docx-corpus/shared/rows";
import { testDatabaseUrl } from "@docx-corpus/shared/test-database";
import { SQL } from "bun";
import {
  backfillCaptures,
  CAPTURE_SETS,
  commonCrawlCaptures,
  LEGACY,
  LEGACY_CAPTURES,
  LEGACY_DOCUMENT_ID,
  LEGACY_RETRIES,
  mismatches,
  RUNNER_RETRIES,
} from "./commands/capture-backfill";
import { mapLegacyRow } from "./commands/capture-mapping";
import { runCaptures } from "./commands/captures";
import { runWithPsql } from "./commands/db";

const url = testDatabaseUrl() ?? "";
const repoDb = resolve(import.meta.dir, "../../../db");
const RECORDING = new URL("expect/captures-backfill.txt", import.meta.url);
const REPORT_RECORDING = new URL("expect/captures-dry-run.txt", import.meta.url);

const h = (n: number) => n.toString(16).padStart(64, "0");
const u = (n: number) => `https://u${n}.example/file.docx`;
const md5 = (value: string) => new Bun.CryptoHasher("md5").update(value).digest("hex");
const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();

const FILE_A = h(1);
const FILE_B = h(2);
const FILE_B2 = h(3);
const QUARANTINED = h(4);
const NOT_UPLOADED = h(5);
const LEGACY_INVALID = h(6);
const RETIRED = h(7);
const REMOVED = h(8);
const ZENODO_PUBLIC = h(50);
const ZENODO_PRIVATE = h(51);
const DATAVERSE_REMOVED = h(52);
const CC_RUNNER = h(53);
const RUNNER_REMOVED_AT = at(300);
const REFUSED_TWICE = u(21);
const MISSING_TWICE = u(22);
const S3_READ = "WARC fetch via Lambda failed: S3 GetObject failed after 1 attempts:";

function commonCrawlUrlSkip() {
  const source = SOURCES.commoncrawl;
  if (source.status !== "ready") throw new Error("Common Crawl is not a ready source");
  return source.use((adapter) => adapter.urlSkip);
}
const cdx = (n: number) => ({
  v: 1,
  filename: `crawl-data/w${n}.warc.gz`,
  offset: n,
  length: 100,
  digest: "A".repeat(32),
  mime: "application/zip",
  status: "200",
});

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
  {
    id: "failed-9",
    url: REFUSED_TWICE,
    crawl: "C1",
    status: "failed",
    message: `${REFUSED_AGAIN.warc_forbidden_again}: ${S3_READ} AccessDenied: Access Denied`,
    valid: null,
  },
  {
    id: "failed-10",
    url: MISSING_TWICE,
    crawl: "C1",
    status: "failed",
    message: `${REFUSED_AGAIN.warc_not_found_again}: ${S3_READ} NoSuchKey: The key does not exist`,
    valid: null,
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
  DROP VIEW publishable_documents, publishing_captures;
  ALTER TABLE documents DROP COLUMN publishing_sources;
  DROP TABLE captures, removals, source_collections;
  DROP INDEX idx_documents_canonical_id;
  ALTER TABLE documents DROP COLUMN quarantine_reason, DROP COLUMN canonical_id,
    DROP COLUMN repair, DROP COLUMN repair_bytes, DROP COLUMN fetched_sha256;
  ALTER TABLE documents DROP CONSTRAINT valid_status, DROP CONSTRAINT extracted_or_failed,
    ADD CONSTRAINT valid_status CHECK (status IN ('uploaded', 'failed', 'duplicate', 'removed'));
  DROP TABLE failure_reasons;
`;

const RUNNER_STATE = `
  SELECT 'document ' || row_to_json(d)::text COLLATE "C" AS line FROM documents d
  WHERE d.crawl_id LIKE '%/%' OR d.id = '${CC_RUNNER}'
  UNION ALL
  SELECT 'capture ' || row_to_json(c)::text FROM captures c WHERE c.locator IS NOT NULL
  UNION ALL
  SELECT 'removal ' || row_to_json(r)::text FROM removals r WHERE r.reason LIKE 'Runner %'
  UNION ALL
  SELECT 'collection ' || row_to_json(s)::text FROM source_collections s
  ORDER BY line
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
  const runnerState = async () =>
    rows("runner state", { line: text }, await db.unsafe(RUNNER_STATE))
      .map((r) => r.line)
      .join("\n");
  let runnerRemovals = "0";
  const deleteBackfilled = async () => {
    await db`DELETE FROM captures WHERE locator IS NULL`;
    await db`DELETE FROM removals WHERE id > ${runnerRemovals}`;
  };
  const pairs = async (query: string) =>
    new Set(rows("crawl and URL pairs", { url: text }, await db.unsafe(query)).map((r) => r.url));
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
      "026_document_visibility.sql",
      "030_refused_again_reasons.sql",
      "033_publishing_sources.sql",
      "035_repaired_files.sql",
      "041_unlisted_captures.sql",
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
      const set = CAPTURE_SETS[index];
      if (!set) throw new Error(`no set ${index}`);
      const found = await db<
        { k: string }[]
      >`SELECT DISTINCT k FROM (${db.unsafe(set.of(LEGACY_CAPTURES))}) s`;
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

      const failedInOneCrawl = rows(
        "failed records of URLs in one crawl",
        { collection: text, source_url: text },
        await db.unsafe(`
          SELECT DISTINCT collection, source_url FROM (${LEGACY_CAPTURES}) l
          WHERE outcome IN ('failed', 'interrupted') AND source_url IN (
            SELECT source_url FROM (${LEGACY_CAPTURES}) a
            GROUP BY source_url HAVING count(DISTINCT collection) = 1
          )`),
      );
      const scraperRetries = new Set<string>();
      for (const { collection, source_url } of failedInOneCrawl) {
        const refused = refusedTwiceIn(await client.getFetchFailures(collection));
        const hash = md5(source_url);
        if (!settled.has(hash) && !permanent.has(hash) && !refused.has(source_url)) {
          scraperRetries.add(`${collection} ${source_url}`);
        }
      }
      const inOneCrawl = new Set(failedInOneCrawl.map((r) => `${r.collection} ${r.source_url}`));
      const retries = await pairs(LEGACY_RETRIES(LEGACY_CAPTURES));
      expect(new Set([...retries].filter((pair) => inOneCrawl.has(pair)))).toEqual(scraperRetries);
      expect(inOneCrawl.has(`C1 ${REFUSED_TWICE}`)).toBe(true);
      expect(scraperRetries.has(`C1 ${REFUSED_TWICE}`)).toBe(false);
      expect(scraperRetries.size).toBeGreaterThan(0);
    } finally {
      await client.close();
    }
  });

  test("the parity check keys each legacy row on the document its capture names", async () => {
    const legacy = rows(
      "legacy rows",
      { id: text, status: text, error_message: nullable(text), is_valid_docx: nullable(boolean) },
      await db.unsafe(`SELECT d.id, d.status, d.error_message, d.is_valid_docx FROM documents d
                       WHERE ${LEGACY} ORDER BY d.id`),
    );
    const own = new Set(
      legacy.flatMap((row) =>
        mapLegacyRow(row, () => "missing").capture?.document_id === row.id ? [row.id] : [],
      ),
    );
    const mapped = legacy.map((row) => ({
      id: row.id,
      document_id:
        mapLegacyRow(row, (id) => (own.has(id) ? "stored" : "missing")).capture?.document_id ??
        null,
    }));
    const keyed = rows(
      "legacy document ids",
      { id: text, document_id: nullable(text) },
      await db.unsafe(`SELECT d.id, ${LEGACY_DOCUMENT_ID} AS document_id FROM documents d
                       WHERE ${LEGACY} ORDER BY d.id`),
    );
    expect(keyed).toEqual(mapped);
    expect(keyed.filter((r) => r.document_id !== null && r.document_id !== r.id)).not.toEqual([]);
  });

  test("corpus run writes rows, captures, removals and collections of its own", async () => {
    const store = postgresCaptureStore(legacyUrl, "pmc", { max: 1 });
    const client = await createDb(legacyUrl);
    const write = (
      source: "zenodo" | "dataverse" | "commoncrawl",
      collection: string,
      itemKey: string,
      sourceUrl: string,
      fields: { outcome: "stored" | "duplicate" | "failed"; documentId?: string },
      publishable = true,
    ) =>
      store.recordCaptures([
        {
          source,
          collection,
          itemKey,
          sourceUrl,
          publishable,
          locator: source === "commoncrawl" ? cdx(itemKey.length) : { v: 1, record: itemKey },
          ...fields,
          ...(fields.outcome === "failed" ? { failureReason: "warc_forbidden" } : {}),
          ...(fields.documentId === undefined ? {} : { sha256: fields.documentId, sizeBytes: 10 }),
        },
      ]);
    const stored = async (
      source: "zenodo" | "dataverse" | "commoncrawl",
      collection: string,
      id: string,
      sourceUrl: string,
      publishable = true,
    ) => {
      expect(await store.insertDocument({ id, source, collection, sourceUrl, sizeBytes: 10 })).toBe(
        true,
      );
      await write(
        source,
        collection,
        sourceUrl,
        sourceUrl,
        { outcome: "stored", documentId: id },
        publishable,
      );
    };
    try {
      await stored("zenodo", "records", ZENODO_PUBLIC, "https://zenodo.example/1");
      await stored("zenodo", "records", ZENODO_PRIVATE, "https://zenodo.example/2", false);
      await write("zenodo", "records", "z3", "https://zenodo.example/3", { outcome: "failed" });
      await stored("dataverse", "dv", DATAVERSE_REMOVED, "https://dataverse.example/1");
      await stored("commoncrawl", "C4", CC_RUNNER, u(60));
      await write("commoncrawl", "C2", md5(u(8)), u(8), {
        outcome: "duplicate",
        documentId: FILE_A,
      });
      await write("commoncrawl", "C1", md5(u(61)), u(61), { outcome: "failed" });
      await write("commoncrawl", "C1", md5(u(13)), u(13), { outcome: "failed" });
      await write("commoncrawl", "C2", md5(u(9)), u(9), { outcome: "failed" });
      await store.saveCursor("zenodo", "records", 1, "page-2");
      await store.completeCollection("dataverse", "dv", 1);
      await client.markRemoved([DATAVERSE_REMOVED], "Runner takedown", {
        urls: ["https://dataverse.example/1", u(16)],
        items: [{ source: "dataverse", itemKey: "https://dataverse.example/1" }],
        content: [DATAVERSE_REMOVED],
      });
    } finally {
      await client.close();
      await store.close();
    }
    await db`UPDATE removals SET removed_at = ${RUNNER_REMOVED_AT}`;
    await db`UPDATE documents SET removed_at = ${RUNNER_REMOVED_AT} WHERE id = ${DATAVERSE_REMOVED}`;
    const [last] = rows(
      "last removal",
      { id: text },
      await db`SELECT max(id)::text AS id FROM removals`,
    );
    runnerRemovals = last?.id ?? "0";
    const visibility = await db<{ id: string; visibility: string }[]>`
      SELECT id, visibility FROM documents WHERE crawl_id LIKE '%/%' OR id = ${CC_RUNNER} ORDER BY id
    `;
    expect(visibility).toEqual([
      { id: ZENODO_PUBLIC, visibility: "public" },
      { id: ZENODO_PRIVATE, visibility: "private" },
      { id: DATAVERSE_REMOVED, visibility: "private" },
      { id: CC_RUNNER, visibility: "public" },
    ]);
  });

  test("a dry run reports every set equal and writes nothing", async () => {
    const runner = await runnerState();
    output = [];
    await backfill(["--dry-run", "--batch-size", "4"]);
    const report = `${output.join("\n")}\n`;
    if (process.env.UPDATE_EXPECT === "1") await Bun.write(REPORT_RECORDING, report);
    else expect(report).toBe(await Bun.file(REPORT_RECORDING).text());
    expect(await db`SELECT FROM captures WHERE locator IS NULL`).toHaveLength(0);
    expect(await db`SELECT FROM removals WHERE id > ${runnerRemovals}`).toHaveLength(0);
    expect(await runnerState()).toBe(runner);
  });

  test("--apply records every row, keeps both files of one crawl and URL, and matches the dry run", async () => {
    const runner = await runnerState();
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
      await db`SELECT FROM captures
               WHERE locator IS NULL AND (source <> 'commoncrawl' OR item_key <> md5(source_url))`,
    ).toHaveLength(0);
    expect(output).toContain("  1 crawl and URL pairs stored more than one file");
    expect(output).toContain("  3 left to corpus run's capture of the same item and document");
    expect(await runnerState()).toBe(runner);

    await deleteBackfilled();
    output = [];
    await backfill(["--apply"]);
    expect(await dump()).toBe(recorded);
    expect(await runnerState()).toBe(runner);
  });

  test("records a removed file by its id and by the bytes served in its place", async () => {
    const before = await dump();
    await db`UPDATE documents SET served_sha256 = ${h(9)} WHERE id = ${REMOVED}`;
    try {
      await deleteBackfilled();
      const result = await backfillCaptures(db, { apply: true, batchSize: 100, log: () => {} });
      expect(result.comparisons.find((c) => c.name === "removed content")).toMatchObject({
        old: 3,
        new: 3,
        onlyOld: 0,
        onlyNew: 0,
      });
      const content = await db<{ value: string }[]>`
        SELECT value FROM removals WHERE match = 'content' ORDER BY value
      `;
      expect(content.map((r) => r.value)).toEqual([REMOVED, h(9), DATAVERSE_REMOVED]);
    } finally {
      await db`UPDATE documents SET served_sha256 = ${REMOVED} WHERE id = ${REMOVED}`;
      await deleteBackfilled();
      await backfill(["--apply"]);
    }
    expect(await dump()).toBe(before);
  });

  test("copies a scrape's repair, its byte count and the fetched hash, to the capture", async () => {
    const before = await dump();
    await db`UPDATE documents
             SET repair = 'trimmed_appended_bytes', repair_bytes = 4, fetched_sha256 = ${h(10)}
             WHERE id = ${FILE_A}`;
    try {
      await deleteBackfilled();
      await backfill(["--apply"]);
      expect(
        await db<{ repair: string; repair_bytes: number; fetched_sha256: string }[]>`
          SELECT repair, repair_bytes::int, fetched_sha256 FROM captures
          WHERE document_id = ${FILE_A} AND source_url = ${u(1)}`,
      ).toEqual([{ repair: "trimmed_appended_bytes", repair_bytes: 4, fetched_sha256: h(10) }]);
    } finally {
      await db`UPDATE documents SET repair = NULL, repair_bytes = NULL, fetched_sha256 = NULL
               WHERE id = ${FILE_A}`;
      await deleteBackfilled();
      await backfill(["--apply"]);
    }
    expect(await dump()).toBe(before);
  });

  test("a second --apply writes nothing", async () => {
    const before = await dump();
    const runner = await runnerState();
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
    expect(output).toContain("  0 removals written");
    expect(await runnerState()).toBe(runner);
  });

  test("the runner retries the crawl and URL pairs the parity check says it retries", async () => {
    const store = postgresCaptureStore(legacyUrl, "pmc", { max: 1 });
    const urlSkip = commonCrawlUrlSkip();
    try {
      const keys = rows(
        "Common Crawl captures",
        { collection: text, item_key: text, source_url: text },
        await db`SELECT DISTINCT collection, item_key, source_url FROM captures
                 WHERE source = 'commoncrawl' ORDER BY collection, item_key`,
      );
      const runnerRetries = new Set<string>();
      for (const { collection, item_key, source_url } of keys) {
        const prior = await store.priorCaptures("commoncrawl", collection, [item_key]);
        const here = prior.here.get(item_key)?.outcome;
        if (here !== "failed" && here !== "interrupted") continue;
        if (nextStep(prior, item_key, urlSkip, true) === "fetch") {
          runnerRetries.add(`${collection} ${source_url}`);
        }
      }
      expect(await pairs(RUNNER_RETRIES(commonCrawlCaptures("captures", false)))).toEqual(
        runnerRetries,
      );
      expect(runnerRetries.size).toBeGreaterThan(0);
    } finally {
      await store.close();
    }
  });

  test("a record refused twice is left in its crawl and fetched in the next, by the legacy scraper and the runner", async () => {
    const client = await createDb(legacyUrl);
    const store = postgresCaptureStore(legacyUrl, "pmc", { max: 1 });
    try {
      expect(
        await db<{ source_url: string; failure_reason: string }[]>`
          SELECT source_url, failure_reason FROM captures
          WHERE source_url IN (${REFUSED_TWICE}, ${MISSING_TWICE}) ORDER BY source_url`,
      ).toEqual([
        { source_url: REFUSED_TWICE, failure_reason: "warc_forbidden_again" },
        { source_url: MISSING_TWICE, failure_reason: "warc_not_found_again" },
      ]);
      const settled = await client.getProcessedUrlHashes({ excludeFailed: true });
      const permanent = await client.getPermanentlyFailedUrlHashes();
      const legacyFetches = async (crawl: string, sourceUrl: string) =>
        !settled.has(md5(sourceUrl)) &&
        !permanent.has(md5(sourceUrl)) &&
        !refusedTwiceIn(await client.getFetchFailures(crawl)).has(sourceUrl);
      const runnerStep = async (crawl: string, sourceUrl: string) =>
        nextStep(
          await store.priorCaptures("commoncrawl", crawl, [md5(sourceUrl)]),
          md5(sourceUrl),
          commonCrawlUrlSkip(),
          true,
        );
      for (const sourceUrl of [REFUSED_TWICE, MISSING_TWICE]) {
        expect(await legacyFetches("C1", sourceUrl)).toBe(false);
        expect(await runnerStep("C1", sourceUrl)).toBe("leave");
        expect(await legacyFetches("C3", sourceUrl)).toBe(true);
        expect(await runnerStep("C3", sourceUrl)).toBe("fetch");
      }
    } finally {
      await store.close();
      await client.close();
    }
  });

  test("the parity check fails on a refused-twice record recorded as retryable, which the URL sets miss", async () => {
    const before = await dump();
    await db`UPDATE captures SET failure_reason = 'legacy_unclassified_valid'
             WHERE source_url = ${REFUSED_TWICE}`;
    try {
      const result = await backfillCaptures(db, { apply: true, batchSize: 100, log: () => {} });
      expect(mismatches(result)).toEqual([
        "crawl and URL pairs --retry-failed retries: 0 only before, 1 only after",
      ]);
      expect(
        result.comparisons.find((c) => c.name === "crawl and URL pairs --retry-failed retries")
          ?.onlyNewSample,
      ).toEqual([`C1 ${REFUSED_TWICE}`]);
    } finally {
      await db`UPDATE captures SET failure_reason = 'warc_forbidden_again'
               WHERE source_url = ${REFUSED_TWICE}`;
    }
    expect(await dump()).toBe(before);
  });

  test("a retired copy settles its URL, for the scraper and the parity check, as a stored capture of its own file", async () => {
    const before = await dump();
    const copy = h(80);
    await db`
      INSERT INTO documents (id, source_url, crawl_id, status, served_sha256, canonical_id,
                             discovered_at)
      VALUES (${copy}, ${u(80)}, 'C2', 'retired', ${copy}, ${FILE_A}, ${at(950)})
    `;
    const client = await createDb(legacyUrl);
    try {
      expect((await client.getProcessedUrlHashes({ excludeFailed: true })).has(md5(u(80)))).toBe(
        true,
      );
      const result = await backfillCaptures(db, { apply: true, batchSize: 100, log: () => {} });
      expect(mismatches(result)).toEqual([]);
      expect(
        await db<
          { outcome: string; document_id: string }[]
        >`SELECT outcome, document_id FROM captures WHERE source_url = ${u(80)}`,
      ).toEqual([{ outcome: "stored", document_id: copy }]);
    } finally {
      await client.close();
      await db`DELETE FROM captures WHERE document_id = ${copy}`;
      await db`DELETE FROM documents WHERE id = ${copy}`;
    }
    expect(await dump()).toBe(before);
  });

  test("an --apply stopped partway and resumed with --after writes what one run writes", async () => {
    const recorded = await dump();
    await deleteBackfilled();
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

  test("stops before writing, naming them, at rows neither the legacy scraper's nor corpus run's", async () => {
    const before = await dump();
    await db`
      INSERT INTO documents (id, source_url, crawl_id, status, served_sha256, visibility)
      VALUES (${h(70)}, ${u(70)}, 'C1', 'uploaded', ${h(70)}, 'private'),
             ('dup-70', ${u(71)}, 'zenodo/records', 'duplicate', NULL, 'public'),
             ('failed-70', ${u(72)}, 'not a crawl', 'failed', NULL, 'public')
    `;
    try {
      await expect(backfill(["--apply"])).rejects.toThrow(
        "3 documents are neither the legacy scraper's nor corpus run's, " +
          "so the backfill cannot tell whether to map them:\n" +
          `  ${h(70)}: an uploaded private file in crawl C1 that no corpus run capture stored\n` +
          "  dup-70: a zenodo/records row whose id is not a SHA-256\n" +
          "  failed-70: crawl_id 'not a crawl' is neither a Common Crawl crawl " +
          "nor a corpus run source and collection",
      );
      expect(await dump()).toBe(before);
    } finally {
      await db`DELETE FROM documents WHERE id IN (${h(70)}, 'dup-70', 'failed-70')`;
    }
  });

  test("a dry run fails when a removal already recorded would make a public document private", async () => {
    await db`
      INSERT INTO documents (id, source_url, crawl_id, status, served_sha256, error_message)
      VALUES (${h(73)}, ${u(73)}, 'C1', 'uploaded', ${h(73)}, NULL),
             ('dup-73', ${u(74)}, 'C2', 'duplicate', NULL, ${`duplicate content of ${h(73)}`})
    `;
    await db`INSERT INTO removals (match, value, reason) VALUES ('url', ${u(73)}, 'Runner takedown')`;
    try {
      output = [];
      await expect(backfill(["--batch-size", "1"])).rejects.toThrow(
        "captures do not reproduce documents:\n  public uploaded documents: ",
      );
      expect(output).toContain(`      uploaded ${h(73)}`);
      expect(await db`SELECT FROM captures WHERE document_id = ${h(73)}`).toHaveLength(0);

      await expect(backfill(["--apply", "--batch-size", "1"])).rejects.toThrow(
        "public uploaded documents: ",
      );
      const [flipped] = await db<{ visibility: string }[]>`
        SELECT visibility FROM documents WHERE id = ${h(73)}
      `;
      expect(flipped?.visibility).toBe("private");
      output = [];
      await backfill(["--apply"]);
      expect(output).toContain("  0 captures written");
    } finally {
      await db`DELETE FROM captures WHERE document_id = ${h(73)}`;
      await db`DELETE FROM removals WHERE value = ${u(73)}`;
      await db`DELETE FROM documents WHERE id IN (${h(73)}, 'dup-73')`;
    }
  });

  test("rejects --after on a dry run and both modes at once", async () => {
    await expect(backfill(["--after", "x"])).rejects.toThrow("--after resumes an --apply");
    await expect(backfill(["--apply", "--dry-run"])).rejects.toThrow("not both");
    await expect(backfill(["--batch-size", "0"])).rejects.toThrow("--batch-size must be");
  });
});

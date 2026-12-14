import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { testDatabaseUrl } from "@docx-corpus/shared/test-database";
import { runMigration } from "./run-migration";

const url = testDatabaseUrl();
const MIGRATION = "032_retired_copies.sql";
const hex = (c: string) => c.repeat(64);
const of = (id: string) => `duplicate content of ${id}`;
const CROSS_CRAWL = "cross-crawl duplicate";

const KEPT = hex("1");
const COPY = hex("2");
const BACKFILLED = hex("3");
const COPY_OF_COPY = hex("4");
const NAMES_MISSING = hex("5");
const NAMES_NEVER_STORED = hex("6");
const NEVER_STORED = hex("7");
const CROSS = hex("8");
const CONFLICT = hex("9");
const OTHER = hex("a");
const QUARANTINED = hex("b");
const COPY_OF_QUARANTINED = hex("c");
const SELF = hex("d");

type Row = [id: string, status: string, message: string | null, canonical: string | null];

const FIXTURE: Row[] = [
  [KEPT, "uploaded", null, null],
  [OTHER, "uploaded", null, null],
  [NEVER_STORED, "failed", "Not a valid ZIP (wrong magic bytes)", null],
  [QUARANTINED, "failed", "stored file is truncated: no end of central directory", null],
  [COPY, "duplicate", of(KEPT), null],
  [BACKFILLED, "duplicate", of(KEPT), KEPT],
  [COPY_OF_COPY, "duplicate", of(COPY), null],
  [COPY_OF_QUARANTINED, "duplicate", of(QUARANTINED), null],
  [NAMES_MISSING, "duplicate", of(hex("f")), null],
  [NAMES_NEVER_STORED, "duplicate", of(NEVER_STORED), null],
  [CROSS, "duplicate", CROSS_CRAWL, null],
  [CONFLICT, "duplicate", of(KEPT), OTHER],
  [SELF, "duplicate", of(SELF), null],
  ["dup-1", "duplicate", of(KEPT), null],
  ["dup-2", "duplicate", CROSS_CRAWL, null],
  ["dup-3", "duplicate", of(COPY), null],
];

const RETIRED = new Map<string, string>([
  [COPY, KEPT],
  [BACKFILLED, KEPT],
  [COPY_OF_COPY, COPY],
  [COPY_OF_QUARANTINED, QUARANTINED],
]);

interface Document {
  id: string;
  status: string;
  error_message: string | null;
  canonical_id: string | null;
}

describe.skipIf(!url)("032", () => {
  let sql: SQL;
  const schema = `retired_copies_${process.pid}`;
  const documents = () =>
    sql<Document[]>`SELECT id, status, error_message, canonical_id FROM documents ORDER BY id`;
  const migrate = () => runMigration(databaseUrl(), schema, MIGRATION);

  beforeAll(async () => {
    sql = new SQL({ url: databaseUrl(), max: 1 });
    await sql.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await sql.unsafe(`CREATE SCHEMA ${schema}`);
    await sql.unsafe(`SET search_path TO ${schema}`);
    await sql.unsafe(await Bun.file(new URL("../schema.sql", import.meta.url)).text());
  });

  beforeEach(async () => {
    await sql`DELETE FROM documents`;
  });

  afterAll(async () => {
    await sql.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await sql.close();
  });

  test("retires only copies of a stored document, leaves the scraper's duplicates, and a rerun changes nothing", async () => {
    for (const [id, status, message, canonical] of FIXTURE) {
      await sql`
        INSERT INTO documents (id, source_url, crawl_id, status, error_message, canonical_id,
                               served_sha256)
        VALUES (${id}, ${`https://a.example/${id}.docx`}, 'C1', ${status}, ${message},
                ${canonical}, ${id.startsWith("dup-") ? null : id})
      `;
    }
    const before = await documents();

    await migrate();
    const after = await documents();
    expect(after).toEqual(
      before.map((row) => {
        const kept = RETIRED.get(row.id);
        return kept === undefined
          ? row
          : { ...row, status: "retired", error_message: null, canonical_id: kept };
      }),
    );

    await migrate();
    expect(await documents()).toEqual(after);
  });

  test("retires copies past the first batch", async () => {
    await sql`
      INSERT INTO documents (id, source_url, crawl_id, status, served_sha256)
      VALUES (${KEPT}, 'https://a.example/kept.docx', 'C1', 'uploaded', ${KEPT})
    `;
    await sql`
      INSERT INTO documents (id, source_url, crawl_id, status, error_message, served_sha256)
      SELECT encode(sha256(convert_to(i::text, 'UTF8')), 'hex'),
             'https://b.example/' || i || '.docx', 'C1', 'duplicate', ${of(KEPT)},
             encode(sha256(convert_to(i::text, 'UTF8')), 'hex')
      FROM generate_series(1, 12001) AS i
    `;

    await migrate();
    expect(
      await sql<{ status: string; canonical_id: string | null; n: number }[]>`
        SELECT status, canonical_id, count(*)::int AS n FROM documents
        GROUP BY status, canonical_id ORDER BY status
      `,
    ).toEqual([
      { status: "retired", canonical_id: KEPT, n: 12001 },
      { status: "uploaded", canonical_id: null, n: 1 },
    ]);
  });
});

function databaseUrl(): string {
  if (!url) throw new Error("TEST_DATABASE_URL is not set");
  return url;
}

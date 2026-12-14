import { afterAll, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { COMMON_CRAWL, crawlIdOf, DOCUMENT_SOURCE_SQL } from "./document-source";
import { testDatabaseUrl } from "./test-database";

const CAPTURES: [string, string][] = [
  [COMMON_CRAWL, "CC-MAIN-2024-10"],
  ["dataverse", "harvard"],
  ["archive-org", "opensource/sub/collection"],
  ["eot", "2024"],
];

test("crawlIdOf keeps Common Crawl's bare crawl ID and prefixes every other source", () => {
  expect(CAPTURES.map(([source, collection]) => crawlIdOf(source, collection))).toEqual([
    "CC-MAIN-2024-10",
    "dataverse/harvard",
    "archive-org/opensource/sub/collection",
    "eot/2024",
  ]);
});

describe.skipIf(!testDatabaseUrl())("DOCUMENT_SOURCE_SQL", () => {
  const sql = new SQL({ url: testDatabaseUrl() ?? "" });

  afterAll(async () => {
    await sql.close();
  });

  test("reads back the source of every crawl ID crawlIdOf writes", async () => {
    const crawlIds = CAPTURES.map(([source, collection]) => crawlIdOf(source, collection));
    const values = crawlIds.map((_, i) => `($${i + 1}, ${i})`).join(", ");
    const rows: unknown = await sql.unsafe(
      `SELECT ${DOCUMENT_SOURCE_SQL} AS source FROM (VALUES ${values}) AS t(crawl_id, n) ORDER BY n`,
      crawlIds,
    );
    expect(rows).toEqual(CAPTURES.map(([source]) => ({ source })));
  });
});

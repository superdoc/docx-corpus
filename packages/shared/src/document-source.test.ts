import { afterAll, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import {
  COMMON_CRAWL,
  crawlIdOf,
  licenseText,
  publishingSourcesSql,
  sourceName,
} from "./document-source";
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

test("sourceName names every source and falls back to an unknown source's ID", () => {
  const ids = [COMMON_CRAWL, "eot", "cellar", "zenodo", "archive-org", "dataverse", "pmc"];
  expect([...ids, "figshare", "new-source", "constructor"].map(sourceName)).toEqual([
    "Common Crawl",
    "End of Term Web Archive",
    "EU Publications Office",
    "Zenodo",
    "archive.org",
    "Dataverse",
    "PubMed Central",
    "Figshare",
    "new-source",
    "constructor",
  ]);
});

test("licenseText makes SPDX licenses readable and keeps expression operators", () => {
  const licenses: [string | null, string][] = [
    [null, "No license recorded"],
    ["", "No license recorded"],
    ["LicenseRef-US-Gov-PD", "US Government work"],
    ["LicenseRef-EU-Reuse-2011-833", "EU reuse notice"],
    ["CC-BY-4.0", "CC BY 4.0"],
    ["CC-BY-SA-4.0", "CC BY-SA 4.0"],
    ["CC-BY-NC-ND-3.0", "CC BY-NC-ND 3.0"],
    ["CC-BY-3.0-US", "CC BY 3.0 US"],
    ["CC0-1.0", "CC0 1.0"],
    ["CC-PDDC", "CC public domain"],
    ["CC-PDM-1.0", "Public Domain Mark 1.0"],
    ["MIT", "MIT"],
    ["LicenseRef-Other", "LicenseRef-Other"],
    ["CC-BY-4.0 AND MIT", "CC BY 4.0 AND MIT"],
    ["(CC0-1.0 OR Apache-2.0) AND GPL-2.0+", "(CC0 1.0 OR Apache-2.0) AND GPL-2.0+"],
  ];
  expect(licenses.map(([license]) => licenseText(license))).toEqual(
    licenses.map(([, text]) => text),
  );
});

describe.skipIf(!testDatabaseUrl())("publishingSourcesSql", () => {
  const sql = new SQL({ url: testDatabaseUrl() ?? "" });

  afterAll(async () => {
    await sql.close();
  });

  test("reads the source of every crawl ID crawlIdOf writes until a capture is recorded", async () => {
    const crawlIds = CAPTURES.map(([source, collection]) => crawlIdOf(source, collection));
    const values = crawlIds.map((_, i) => `($${i + 1}, NULL::text[], ${i})`).join(", ");
    const rows: unknown = await sql.unsafe(
      `SELECT ${publishingSourcesSql("t")} AS sources
       FROM (VALUES ${values}, ('pmc/c1', ARRAY['zenodo'], ${crawlIds.length}))
         AS t(crawl_id, publishing_sources, n)
       ORDER BY n`,
      crawlIds,
    );
    expect(rows).toEqual([
      ...CAPTURES.map(([source]) => ({ sources: [source] })),
      { sources: ["zenodo"] },
    ]);
  });
});

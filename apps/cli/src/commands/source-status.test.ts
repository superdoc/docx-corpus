import { expect, test } from "bun:test";
import { SQL } from "bun";
import { testDatabaseUrl } from "@docx-corpus/shared/test-database";
import { sourceStatus } from "./source-status";
import { runStatus } from "./status";

test.skipIf(!testDatabaseUrl())(
  "ingestion status separates recent outcomes, collection progress and legacy documents",
  async () => {
    const url = new URL(testDatabaseUrl() ?? "");
    const admin = new SQL({ url, max: 1 });
    const name = `ingestion_status_test_${process.pid}`;
    try {
      await admin.unsafe(`CREATE DATABASE ${name}`);
      url.pathname = `/${name}`;
      const db = new SQL({ url, max: 1 });
      try {
        await db.unsafe(
          await Bun.file(new URL("../../../../db/schema.sql", import.meta.url)).text(),
        );
        await db`
        INSERT INTO captures (source, collection, item_key, outcome, failure_reason,
                              publishable, last_attempted_at, attempts, error_detail)
        VALUES ('pmc','a','one','failed','warc_network',false,now(),3,'private detail'),
               ('pmc','a','two','failed','invalid_not_zip',false,now()-interval '2 hours',1,NULL),
               ('pmc','a','three','interrupted','source_unavailable',false,now(),1,NULL),
               ('dataverse','x','four','duplicate',NULL, false,now(),1,NULL),
               ('commoncrawl','old','five','failed','warc_network',false,now(),1,NULL)
      `;
        await db`
        INSERT INTO documents(id,source_url,crawl_id,status, discovered_at)
        VALUES ('failed-one','https://example.org','CC-MAIN-2025-01','failed',now()-interval '3 hours'),
               ('failed-two','https://example.org','pmc/a','failed',now())
      `;
        await db`
        INSERT INTO source_collections (source,collection,version,cursor,completed_at)
        VALUES ('pmc','a',1,'private cursor',NULL), ('pmc','b',1,NULL,now()),
               ('zenodo','a',1,NULL,now()), ('commoncrawl','CC',1,NULL,now())
      `;
        await db`
        INSERT INTO captures (source, collection, item_key, outcome, failure_reason, publishable,
                              unlisted)
        VALUES ('zenodo','a','gone','interrupted','warc_network',false,true),
               ('commoncrawl','CC','gone','interrupted','warc_network',false,true),
               ('zenodo','a','still listed','interrupted','warc_network',false,false)
      `;
        await db`UPDATE captures SET unlisted = true WHERE item_key = 'three'`;
        const lines: string[] = [];
        const deps = { url: url.toString(), write: (line: string) => lines.push(line) };
        await runStatus(["--sources", "--json"], deps);
        expect(lines).toHaveLength(1);
        expect(lines[0]).not.toContain("private");
        const sources = await sourceStatus(url.toString());
        expect(JSON.parse(lines[0] ?? "")).toEqual({ sources });
        const byId = new Map(sources.map((row) => [row.source, row]));
        expect(byId.get("pmc")?.lastActivity).toMatch(/Z$/);
        expect(byId.get("pmc")).toMatchObject({
          unit: "captures",
          totals: { failed: 2, interrupted: 1 },
          lastHour: { failed: 1, interrupted: 1 },
          collections: { completed: 1, tracked: 2 },
          unlisted: [],
          failures: [
            { outcome: "failed", reason: "invalid_not_zip", total: 1, lastHour: 0 },
            { outcome: "failed", reason: "warc_network", total: 1, lastHour: 1 },
            { outcome: "interrupted", reason: "source_unavailable", total: 1, lastHour: 1 },
          ],
        });
        expect(byId.get("commoncrawl")).toMatchObject({
          unit: "documents",
          totals: { failed: 1 },
          lastHour: { failed: 0 },
          failures: null,
          collections: null,
          unlisted: [],
        });
        expect(byId.get("dataverse")).toMatchObject({
          lastHour: { duplicate: 1 },
          collections: null,
        });
        expect(byId.get("zenodo")).toMatchObject({
          lastActivity: null,
          collections: { completed: 1, tracked: 1 },
          unlisted: [{ collection: "a", itemKey: "gone" }],
        });
        expect(byId.get("cellar")).toMatchObject({
          lastActivity: null,
          totals: {},
          collections: null,
        });
        lines.length = 0;
        await runStatus(["--sources"], deps);
        expect(lines).toContain("  failed warc_network   1 total, 1 in last hour");
        expect(lines.join("\n")).toContain("1/2 tracked collections");
        expect(lines.join("\n")).toContain("1 interrupted capture the source no longer lists");
        expect(lines.join("\n")).not.toContain("private");
        await expect(runStatus(["--json"], deps)).rejects.toThrow("--json requires --sources");
      } finally {
        await db.close();
        await admin.unsafe(`DROP DATABASE ${name} WITH (FORCE)`);
      }
    } finally {
      await admin.close();
    }
  },
);

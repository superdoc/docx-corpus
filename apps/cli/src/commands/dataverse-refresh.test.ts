import { expect, test } from "bun:test";
import { SQL } from "bun";
import { defineSource, SOURCES } from "@docx-corpus/scraper";
import {
  fakeDataverse,
  fixtureBytes,
  fixtureHits,
  type FixtureHit,
} from "@docx-corpus/scraper/test-dataverse";
import { createMemoryStorage } from "@docx-corpus/shared";
import { integer, nullable, rows, text } from "@docx-corpus/shared/rows";
import { testDatabaseUrl } from "@docx-corpus/shared/test-database";
import { runAudit } from "./audit";
import { openPostgresStore, runSourceCommand } from "./sources";

const host = "dataverse.harvard.edu";
const original = "7053406";
const missing = "14542260";
const copy = "90000001";
const addition = "14104800";

test("audit shows the supported command for a missing or unsupported source", async () => {
  for (const args of [[], ["--json"], ["zenodo"], ["zenodo", "--items"]]) {
    await expect(runAudit(args)).rejects.toThrow("corpus audit dataverse [--json] [--items]");
  }
});

test.skipIf(!testDatabaseUrl())(
  "a Dataverse refresh resumes and leaves an unchanged catalog alone",
  async () => {
    const url = new URL(testDatabaseUrl() ?? "");
    const admin = new SQL({ url, max: 1 });
    const name = `dataverse_refresh_test_${process.pid}`;
    const storage = createMemoryStorage();
    const fixtures = await fixtureHits();
    function hit(id: string): FixtureHit {
      const item = fixtures.find((entry) => entry.hit["file_id"] === id);
      if (!item) throw new Error(`Missing Dataverse fixture ${id}`);
      return item;
    }
    const first = hit(original);
    const catalog = [first, hit(missing)];
    const bytes = await fixtureBytes("news_wave_table.docx");
    const extra = await fixtureBytes("table_s1.docx");
    const files = { [original]: bytes, [copy]: bytes, [addition]: extra };
    const dataverse = SOURCES.dataverse;
    if (dataverse.status !== "ready") throw new Error("Dataverse is unavailable");
    const run = (refresh: boolean, interrupt = false) => {
      const fake = fakeDataverse({
        hits: catalog,
        files,
        onSearch: (_call, index) =>
          interrupt && index === 1 ? new Response(null, { status: 400 }) : undefined,
      });
      const source = dataverse.use((adapter) =>
        defineSource({
          ...adapter,
          pacing: { [host]: { rps: 1000 } },
          enumerate: (collection, cursor, ctx) =>
            adapter.enumerate(collection, cursor, { ...ctx, http: fake.http }),
          open: (ctx) => adapter.open({ ...ctx, http: fake.http }),
        }),
      );
      const lines: string[] = [];
      const done = runSourceCommand(refresh ? ["dataverse", "--refresh"] : ["dataverse"], {
        find: () => source,
        openStore: (id) => openPostgresStore(id, url.toString()),
        r2: () => ({ accountId: "a", accessKeyId: "k", secretAccessKey: "s", bucket: "b" }),
        storage: () => storage,
        write: (line) => lines.push(line),
      });
      return { done, lines, fake };
    };

    try {
      await admin.unsafe(`CREATE DATABASE ${name}`);
      url.pathname = `/${name}`;
      const db = new SQL({ url, max: 1 });
      try {
        await db.unsafe(
          await Bun.file(new URL("../../../../db/schema.sql", import.meta.url)).text(),
        );
        const baseline = run(false);
        await baseline.done;
        expect(baseline.lines[0]).toContain(
          "complete: 1 stored, 0 duplicate, 0 removed, 0 skipped, 1 failed",
        );
        catalog.push(
          {
            ...first,
            hit: {
              ...first.hit,
              file_id: copy,
              url: `https://${host}/api/access/datafile/${copy}`,
            },
          },
          { ...hit(addition), license: "CC BY-NC 4.0" },
        );

        const interrupted = run(true, true);
        await expect(interrupted.done).rejects.toThrow("answered HTTP 400");
        expect(interrupted.fake.gets).toEqual([`access/${copy}`, `s3/${copy}`]);
        const checkpoint = rows(
          "checkpoint",
          { cursor: text, completed_at: nullable(text) },
          await db`SELECT cursor, completed_at::text FROM source_collections WHERE source = 'dataverse'`,
        );
        expect(checkpoint[0]).toEqual({
          cursor: JSON.stringify({ partition: "CC BY 4.0", start: 0 }),
          completed_at: null,
        });

        const resumed = run(true);
        await resumed.done;
        expect(resumed.fake.searches[0]?.filters).toContain('license:"CC BY 4.0"');
        expect(resumed.fake.gets).toEqual([`access/${addition}`, `s3/${addition}`]);
        expect(resumed.lines[0]).toContain("complete: 1 stored");
        const captures = async () =>
          rows(
            "Dataverse captures",
            {
              item_key: text,
              outcome: text,
              document_id: nullable(text),
              attempts: integer,
              last_attempted_at: text,
            },
            await db`SELECT item_key, outcome, document_id, attempts, last_attempted_at::text
          FROM captures WHERE source = 'dataverse' ORDER BY item_key`,
          );
        const before = await captures();
        const id = Bun.SHA256.hash(bytes, "hex");
        const privateId = Bun.SHA256.hash(extra, "hex");
        expect(before).toHaveLength(4);
        const byKey = new Map(before.map((row) => [row.item_key, row]));
        expect(byKey.get(original)).toMatchObject({ outcome: "stored", document_id: id });
        expect(byKey.get(copy)).toMatchObject({ outcome: "duplicate", document_id: id });
        expect(byKey.get(addition)).toMatchObject({ outcome: "stored", document_id: privateId });
        expect(byKey.get(missing)).toMatchObject({ outcome: "failed", attempts: 1 });
        expect([...storage.objects.keys()].sort()).toEqual(
          [
            `documents/${id}.docx`,
            `private/documents/${id}.docx`,
            `private/documents/${privateId}.docx`,
          ].sort(),
        );

        const unchanged = run(true);
        await unchanged.done;
        expect(unchanged.fake.searches[0]?.filters).toContain('license:"CC0 1.0"');
        expect(unchanged.fake.gets).toEqual([]);
        expect(unchanged.lines[0]).toContain("complete: 0 stored, 0 duplicate");
        expect(await captures()).toEqual(before);
        const audit = (
          fake: ReturnType<typeof fakeDataverse>,
          lines: string[],
          flags = ["--json", "--items"],
        ) =>
          runAudit(["dataverse", ...flags], {
            url: url.toString(),
            context: { http: fake.http, pacer: { rates: { [host]: { rps: 1000 } } } },
            write: (line) => lines.push(line),
          });
        const cursor = async () =>
          rows(
            "last update",
            { updated: text },
            await db`SELECT updated_at::text AS updated FROM source_collections WHERE source='dataverse'`,
          );
        const savedCursor = await cursor();
        const updated = fakeDataverse({
          hits: [
            {
              ...first,
              license: "Custom Terms",
              hit: { ...first.hit, checksum: { type: "MD5", value: "a".repeat(32) } },
            },
            { ...hit(addition), hit: { ...hit(addition).hit, md5: null, checksum: null } },
            hit(missing),
            hit("14542261"),
          ],
        });
        const report: string[] = [];
        await audit(updated, report);
        expect(updated.gets).toEqual([]);
        expect(updated.searches).toHaveLength(14);
        expect(JSON.parse(report[0] ?? "")).toEqual({
          source: "dataverse",
          counts: {
            listed: 4,
            compared: 2,
            newKeys: 1,
            contentChanged: 1,
            unverified: 1,
            licenseChanged: 2,
            permissionLost: 1,
            permissionGained: 1,
            absent: 1,
          },
          items: [
            { itemKey: "14542261", finding: "newKeys" },
            { itemKey: addition, finding: "unverified" },
            { itemKey: addition, finding: "licenseChanged" },
            { itemKey: addition, finding: "permissionGained" },
            { itemKey: original, finding: "contentChanged" },
            { itemKey: original, finding: "licenseChanged" },
            { itemKey: original, finding: "permissionLost" },
            { itemKey: copy, finding: "absent" },
          ],
        });
        const summary: string[] = [];
        await audit(updated, summary, []);
        expect(summary[0]).toContain("Absent listings need review and do not prove deletion");
        expect(summary).toContain("absent\t1");
        expect(summary.join("\n")).not.toContain(copy);
        const details: string[] = [];
        await audit(updated, details, ["--items"]);
        expect(details).toContain(`absent\t${copy}`);
        expect(details).toContain(`permissionLost\t${original}`);
        expect(updated.gets).toEqual([]);

        const partial: string[] = [];
        const broken = fakeDataverse({
          hits: [first],
          onSearch: (_, i) => (i === 1 ? new Response(null, { status: 400 }) : undefined),
        });
        await expect(audit(broken, partial)).rejects.toThrow("answered HTTP 400");
        await expect(audit(fakeDataverse({ hits: [first, first] }), partial)).rejects.toThrow(
          "Duplicate Dataverse",
        );
        await expect(audit(fakeDataverse({ hits: [] }), partial)).rejects.toThrow(
          "Empty Dataverse",
        );
        expect(partial).toEqual([]);
        expect(await cursor()).toEqual(savedCursor);
        expect(await captures()).toEqual(before);
        const documents = rows("documents", { id: text }, await db`SELECT id FROM documents`);
        expect(documents.map((doc) => doc.id).sort()).toEqual([id, privateId].sort());
      } finally {
        await db.close();
        await admin.unsafe(`DROP DATABASE ${name} WITH (FORCE)`);
      }
    } finally {
      await admin.close();
    }
  },
);

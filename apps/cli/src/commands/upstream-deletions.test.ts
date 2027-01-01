import { expect, test } from "bun:test";
import { SQL } from "bun";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineSource, SOURCES } from "@docx-corpus/scraper";
import {
  deletionsOf,
  dumpOf,
  type FakeZenodoOptions,
  fakeZenodo,
  recordWith,
} from "@docx-corpus/scraper/test-zenodo";
import { docxBytes } from "@docx-corpus/scraper/test-zip";
import { createMemoryStorage } from "@docx-corpus/shared";
import { testDatabaseUrl } from "@docx-corpus/shared/test-database";
import { openPostgresStore, runSourceCommand } from "./sources";
import { runStatus } from "./status";

const fileOf = (recid: number) => ({
  key: "paper.docx",
  id: `file-${recid}`,
  bytes: docxBytes(`zenodo ${recid}`),
});
const urlOf = (recid: number) => `https://zenodo.org/api/records/${recid}/files/paper.docx/content`;
const gone = (recid: number) =>
  `${recid},10.5281/zenodo.${recid},1,10.5281/zenodo.1,,copyright,2026-12-01 05:06:07,a citation\n`;

test.skipIf(!testDatabaseUrl())(
  "a refresh of Zenodo lists the stored files it deleted since, and leaves them public",
  async () => {
    const url = new URL(testDatabaseUrl() ?? "");
    const admin = new SQL({ url, max: 1 });
    const name = `upstream_deletions_test_${process.pid}`;
    const dir = await mkdtemp(join(tmpdir(), "zenodo-index-"));
    const files = createMemoryStorage();
    const zenodo = SOURCES.zenodo;
    if (zenodo.status !== "ready") throw new Error("Zenodo is unavailable");

    const run = async (args: string[], server: FakeZenodoOptions) => {
      const fake = fakeZenodo(server);
      const source = zenodo.use((adapter) => {
        const local = <C extends object>(ctx: C) => ({
          ...ctx,
          http: fake.http,
          env: { ZENODO_INDEX_DIR: dir },
        });
        return defineSource({
          ...adapter,
          pacing: { "zenodo.org": { rps: 1000 } },
          prepare: async (collection, ctx) =>
            (await adapter.prepare?.(collection, local(ctx))) ?? { ready: true },
          deletions: async (ctx) => (await adapter.deletions?.(local(ctx))) ?? null,
          enumerate: (collection, cursor, ctx) => adapter.enumerate(collection, cursor, local(ctx)),
          open: (ctx) => adapter.open(local(ctx)),
        });
      });
      const lines: string[] = [];
      await runSourceCommand(["zenodo", ...args], {
        find: () => source,
        openStore: (id) => openPostgresStore(id, url.toString()),
        r2: () => ({ accountId: "a", accessKeyId: "k", secretAccessKey: "s", bucket: "b" }),
        storage: () => files,
        write: (line) => lines.push(line),
      });
      return { lines, requests: fake.requests.map((request) => request.url) };
    };
    const status = async (...args: string[]) => {
      const lines: string[] = [];
      await runStatus(["--sources", ...args], {
        url: url.toString(),
        write: (line) => lines.push(line),
      });
      return lines;
    };
    const publicFiles = () =>
      [...files.objects.keys()].filter((key) => key.startsWith("documents/")).sort();

    try {
      await admin.unsafe(`CREATE DATABASE ${name}`);
      url.pathname = `/${name}`;
      const db = new SQL({ url, max: 1 });
      try {
        await db.unsafe(
          await Bun.file(new URL("../../../../db/schema.sql", import.meta.url)).text(),
        );
        const first = [
          await recordWith(3001, [fileOf(3001)]),
          await recordWith(3003, [fileOf(3003)]),
        ];
        const served = Object.fromEntries(
          [3001, 3003, 3005].map((recid) => [urlOf(recid), fileOf(recid).bytes]),
        );
        await run([], { dump: dumpOf(first), deletions: deletionsOf([]), files: served });
        const published = publicFiles();
        expect(published).toHaveLength(2);
        expect((await status()).join("\n")).not.toContain("has since deleted");

        const refreshed = await run(["--refresh"], {
          dump: dumpOf([
            await recordWith(3003, [fileOf(3003)]),
            await recordWith(3005, [fileOf(3005)]),
          ]),
          dumpVersion: "0a0a0a0a-0000-4000-8000-000000000001",
          deletions: deletionsOf([gone(3001)]),
          deletionsVersion: "0b0b0b0b-0000-4000-8000-000000000002",
          files: served,
        });
        expect(refreshed.lines[0]).toContain("complete: 1 stored");
        expect(refreshed.lines[1]).toContain("1 stored item was deleted by the source since");
        expect(refreshed.requests).not.toContain(urlOf(3001));
        expect(publicFiles().filter((key) => published.includes(key))).toEqual(published);
        expect(publicFiles()).toHaveLength(3);

        expect((await status()).join("\n")).toContain(
          "1 stored files the source has since deleted, 1 of them public",
        );
        const review = (await status("--json"))[0] ?? "";
        expect(review).toContain('"itemKey":"3001:file-3001"');
        expect(review).toContain("deleted from Zenodo (copyright) on 2026-12-01");

        await db`
          INSERT INTO removals (match, source, value, reason)
          VALUES ('item', 'zenodo', '3001:file-3001', 'Owner request')
        `;
        expect((await status()).join("\n")).not.toContain("has since deleted");
      } finally {
        await db.close();
        await admin.unsafe(`DROP DATABASE ${name} WITH (FORCE)`);
      }
    } finally {
      await admin.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
  30_000,
);

import { describe, expect, test } from "bun:test";
import { gzipSync } from "node:zlib";
import { memoryCaptureStore } from "../capture-store";
import { VersionList, versionName } from "./bucket";
import { loadRemovals, versionOfKey, withRemovals } from "./removals";
import {
  articlesOf,
  decodeRemoved,
  decodeShard,
  encodeRemoved,
  encodeShard,
  formatCursor,
  HEAD,
  latestVersion,
  manifestName,
  memoryIndex,
  parseCursor,
  removedName,
  removedVersions,
  type Snapshot,
} from "./snapshot";

const sorted = (...names: string[]) => {
  const list = new VersionList();
  for (const name of names) {
    const [, pmcid, version] = /^PMC(\d+)\.(\d+)$/.exec(name) ?? [];
    list.push(Number(pmcid), Number(version));
  }
  return [...list.unique()];
};

const snapshot = (date: string, previous: string | null, removed = 0): Snapshot => ({
  inventory_date: date,
  inventory_created: `${date.slice(0, 10)}T01:00:00.000Z`,
  inventory_files: [],
  shard_size: 1000,
  shards: 0,
  articles: 0,
  versions: 0,
  unreadable: 0,
  previous,
  removed,
  prepared_at: "2026-12-14T00:00:00.000Z",
});

describe("PMC snapshots", () => {
  test("groups versions by article and picks the highest as the latest", () => {
    const articles = [...articlesOf(sorted("PMC7.1", "PMC3.2", "PMC3.1", "PMC9.319"))];
    expect(articles).toEqual([
      { pmcid: 3, versions: [1, 2] },
      { pmcid: 7, versions: [1] },
      { pmcid: 9, versions: [319] },
    ]);
    expect(articles.map(latestVersion)).toEqual([2, 1, 319]);
  });

  test("writes shards it can read back, and refuses ones it did not write", () => {
    const articles = [
      { pmcid: 3, versions: [1, 2] },
      { pmcid: 13863429, versions: [1] },
    ];
    expect(decodeShard(encodeShard(articles), "s")).toEqual(articles);
    expect(() => decodeShard(new Uint8Array([1, 2]), "s")).toThrow("s is not valid gzip");
    expect(() => decodeShard(gzipSync("PMC3\n"), "s")).toThrow("not a PMC article");
  });

  test("finds versions in the old inventory that are gone from the new one", async () => {
    const before = sorted("PMC1.1", "PMC2.1", "PMC2.2", "PMC5.1", "PMC9.1");
    const after = sorted("PMC2.2", "PMC3.1", "PMC5.1", "PMC5.2");
    expect((await removedVersions(before, after)).map(versionName)).toEqual([
      "PMC1.1",
      "PMC2.1",
      "PMC9.1",
    ]);
    expect(await removedVersions(before, [])).toHaveLength(5);
    expect(await removedVersions([], after)).toEqual([]);
    expect(decodeRemoved(encodeRemoved(await removedVersions(before, after)))).toEqual([
      "PMC1.1",
      "PMC2.1",
      "PMC9.1",
    ]);
  });

  test("round-trips cursors and refuses malformed ones", () => {
    const cursor = { date: "2026-12-13T01-00Z", shard: 4 };
    expect(parseCursor(formatCursor(cursor))).toEqual(cursor);
    for (const bad of [
      "",
      "[]",
      '{"date":"2026-12-13","shard":1}',
      '{"date":"2026-12-13T01-00Z"}',
    ]) {
      expect(parseCursor(bad)).toBeNull();
    }
  });

  test("collects removals across every earlier snapshot, newest first", async () => {
    const index = memoryIndex();
    const dates = ["2026-11-29T01-00Z", "2026-12-06T01-00Z", "2026-12-13T01-00Z"];
    for (const [at, date] of dates.entries()) {
      const removed = at === 0 ? 0 : 2;
      await index.write(
        manifestName(date),
        JSON.stringify(snapshot(date, dates[at - 1] ?? null, removed)),
      );
    }
    await index.write(removedName(dates[1] ?? ""), encodeRemoved([...sorted("PMC4.1", "PMC6.1")]));
    await index.write(removedName(dates[2] ?? ""), encodeRemoved([...sorted("PMC6.1", "PMC8.2")]));
    expect(await loadRemovals(index)).toEqual(new Map());
    await index.write(HEAD, JSON.stringify({ inventory_date: dates[2] }));
    expect(await loadRemovals(index)).toEqual(
      new Map([
        ["PMC6.1", dates[2] ?? ""],
        ["PMC8.2", dates[2] ?? ""],
        ["PMC4.1", dates[1] ?? ""],
      ]),
    );
  });

  test("refuses to load removals when the chain or a removal list is missing or short", async () => {
    const older = "2026-12-06T01-00Z";
    const newer = "2026-12-13T01-00Z";
    const chain = async (removed: number, linked: boolean) => {
      const index = memoryIndex();
      if (linked) await index.write(manifestName(older), JSON.stringify(snapshot(older, null)));
      await index.write(manifestName(newer), JSON.stringify(snapshot(newer, older, removed)));
      await index.write(HEAD, JSON.stringify({ inventory_date: newer }));
      return index;
    };
    await expect(loadRemovals(await chain(0, false))).rejects.toThrow(
      `PMC inventory ${older} has no readable manifest`,
    );
    await expect(loadRemovals(await chain(2, true))).rejects.toThrow(
      `${removedName(newer)} is missing, but its manifest counts 2 removed article versions`,
    );
    const short = await chain(2, true);
    await short.write(removedName(newer), encodeRemoved([...sorted("PMC4.1")]));
    await expect(loadRemovals(short)).rejects.toThrow("lists 1, but its manifest counts 2");
    expect(await loadRemovals(await chain(0, true))).toEqual(new Map());
  });

  test("marks items of removed versions for pmc only, keeping removals the store knows", async () => {
    const store = memoryCaptureStore();
    store.removeItem("pmc", "PMC2.1/b.docx", "takedown request");
    const wrapped = withRemovals(store, new Map([["PMC1.1", "2026-12-13T01-00Z"]]));
    const probes = ["PMC1.1/a.docx", "PMC2.1/b.docx", "PMC1.10/c.docx"].map((itemKey) => ({
      itemKey,
      urls: [],
    }));
    const found = await wrapped.removedItems("pmc", probes);
    expect([...found.keys()].sort()).toEqual(["PMC1.1/a.docx", "PMC2.1/b.docx"]);
    expect(found.get("PMC2.1/b.docx")?.reason).toBe("takedown request");
    expect(await wrapped.removedItems("zenodo", probes)).toEqual(new Map());
    expect(versionOfKey("PMC1.10/c.docx")).toBe("PMC1.10");
  });
});

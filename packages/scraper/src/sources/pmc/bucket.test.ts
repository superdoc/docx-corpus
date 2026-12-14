import { describe, expect, test } from "bun:test";
import { gzipSync } from "node:zlib";
import { isRecord } from "@docx-corpus/shared/is-record";
import {
  checksumMatches,
  inflated,
  InventoryError,
  inventoryDates,
  inventoryTime,
  objectUrl,
  parseInventoryManifest,
  readRows,
  VersionList,
  versionName,
} from "./bucket";
import { fixtureBytes, fixtureText } from "./fake-pmc";

const DATE = "2026-12-13T01-00Z";

describe("the PMC inventory", () => {
  test("lists the daily inventory dates from the bucket listing, oldest first", async () => {
    const dates = inventoryDates(await fixtureText("inventory-listing.xml"));
    expect(dates).toHaveLength(31);
    expect(dates[0]).toBe("2026-11-13T01-00Z");
    expect(dates.at(-1)).toBe(DATE);
    expect(dates.every((date) => /^\d{4}-\d{2}-\d{2}T01-00Z$/.test(date))).toBe(true);
  });

  test("refuses a truncated listing rather than missing the newest inventory", () => {
    expect(() => inventoryDates("<IsTruncated>true</IsTruncated>")).toThrow("truncated");
  });

  test("reads an inventory date as a time", () => {
    expect(inventoryTime(DATE)).toBe(Date.parse("2026-12-13T01:00:00Z"));
    expect(inventoryTime("2026-12-13")).toBeNaN();
  });

  test("checks manifest.json against manifest.checksum", async () => {
    const manifest = await fixtureBytes("inventory-manifest.json.txt");
    const checksum = await fixtureText("inventory-manifest.checksum");
    expect(checksumMatches(checksum, manifest)).toBe(true);
    expect(checksumMatches(checksum.toUpperCase(), manifest)).toBe(true);
    expect(checksumMatches("0".repeat(32), manifest)).toBe(false);
    expect(checksumMatches("", manifest)).toBe(false);
  });

  test("parses the real manifest into its gzip files with sizes and MD5s", async () => {
    const manifest = parseInventoryManifest(await fixtureText("inventory-manifest.json.txt"), DATE);
    if (typeof manifest === "string") throw new Error(manifest);
    expect(manifest.date).toBe(DATE);
    expect(manifest.created).toBe("2026-12-13T01:00:00.000Z");
    expect(manifest.files).toHaveLength(11);
    expect(manifest.files[0]).toEqual({
      key: "inventory-reports/pmc-oa-opendata/metadata/data/4d99a98b-9a6f-4aa9-96fd-ce6efd2c76cb.csv.gz",
      size: 23683976,
      md5: "23915c115a460383ed07a003554578b3",
    });
  });

  test("refuses a manifest for another bucket, format or schema, or with a bad file", async () => {
    const real: unknown = JSON.parse(await fixtureText("inventory-manifest.json.txt"));
    if (!isRecord(real)) throw new Error("the manifest fixture is not an object");
    const variant = (change: Record<string, unknown>) =>
      parseInventoryManifest(JSON.stringify({ ...real, ...change }), DATE);
    expect(parseInventoryManifest("{", DATE)).toBe("the inventory manifest is not JSON");
    expect(variant({ sourceBucket: "other" })).toBe("the inventory manifest is for other");
    expect(variant({ fileFormat: "Parquet" })).toBe("the inventory is Parquet, not CSV");
    expect(variant({ fileSchema: "Bucket, Key" })).toContain("has columns Bucket, Key");
    expect(variant({ creationTimestamp: "soon" })).toBe(
      "the inventory manifest has no creation time",
    );
    expect(variant({ files: [] })).toBe("the inventory manifest lists no files");
    for (const bad of [
      { key: "elsewhere/x.csv.gz", size: 1, MD5checksum: "0".repeat(32) },
      {
        key: "inventory-reports/pmc-oa-opendata/metadata/data/x.csv",
        size: 1,
        MD5checksum: "0".repeat(32),
      },
      {
        key: "inventory-reports/pmc-oa-opendata/metadata/data/x.csv.gz",
        size: 0,
        MD5checksum: "0".repeat(32),
      },
      {
        key: "inventory-reports/pmc-oa-opendata/metadata/data/x.csv.gz",
        size: 1,
        MD5checksum: "x",
      },
    ]) {
      expect(variant({ files: [bad] })).toBe("the inventory manifest lists a file it cannot read");
    }
  });

  test("reads article versions from inventory rows and counts the rows it cannot read", async () => {
    const list = new VersionList();
    expect(await readRows([await fixtureBytes("inventory-rows.csv")], list)).toBe(0);
    const names = [...list.unique()].map(versionName);
    expect(names).toHaveLength(12);
    expect(names).toContain("PMC12805672.2");
    expect(names[0]).toBe("PMC7280135.1");
    const bad = [
      '"other-bucket","metadata/PMC1.1.json","2026-01-01T00:00:00.000Z","x"',
      '"pmc-oa-opendata","PMC1.1/PMC1.1.json","2026-01-01T00:00:00.000Z","x"',
      '"pmc-oa-opendata","metadata/PMC1.65536.json","2026-01-01T00:00:00.000Z","x"',
      '"pmc-oa-opendata","metadata/PMC01.1.json","2026-01-01T00:00:00.000Z","x"',
      "not,a,row",
      '"pmc-oa-opendata","metadata/PMC5.3369.json","2026-01-01T00:00:00.000Z","x"\r',
      "",
    ].join("\n");
    const other = new VersionList();
    expect(await readRows([new TextEncoder().encode(bad)], other)).toBe(5);
    expect([...other.unique()].map(versionName)).toEqual(["PMC5.3369"]);
  });

  test("sorts versions by article and version, and drops duplicates", () => {
    const list = new VersionList();
    for (const [pmcid, version] of [
      [20, 2],
      [3, 1],
      [20, 1],
      [3, 1],
      [13_863_429, 319],
    ] as const) {
      list.push(pmcid, version);
    }
    expect([...list.unique()].map(versionName)).toEqual([
      "PMC3.1",
      "PMC20.1",
      "PMC20.2",
      "PMC13863429.319",
    ]);
  });

  test("merges its sorted runs into one ascending list without duplicates", () => {
    const list = new VersionList(7);
    const expected = new Set<number>();
    let seed = 1;
    for (let at = 0; at < 1000; at++) {
      seed = (seed * 48_271) % 2_147_483_647;
      const pmcid = 1 + (seed % 300);
      const version = 1 + (seed % 3);
      list.push(pmcid, version);
      expected.add(pmcid * 65_536 + version);
    }
    const keys = [...list.unique()];
    expect(keys).toEqual([...expected].sort((a, b) => a - b));
    expect(list.count()).toBe(expected.size);
    list.push(1, 9);
    expect(list.count()).toBe(expected.size + 1);
    expect(new VersionList().count()).toBe(0);
  });

  test("reads rows split anywhere across chunks, as one text would", async () => {
    const text = `\uFEFF${await fixtureText("inventory-rows.csv")}\r\nnot a row\n\u00e9\n`;
    const bytes = new TextEncoder().encode(text);
    const whole = new VersionList();
    const unreadable = await readRows([bytes], whole);
    expect(unreadable).toBe(2);
    for (const size of [1, 2, 3, 17, 100]) {
      const chunks = [];
      for (let at = 0; at < bytes.length; at += size) chunks.push(bytes.subarray(at, at + size));
      const split = new VersionList();
      expect(await readRows(chunks, split)).toBe(unreadable);
      expect([...split.unique()]).toEqual([...whole.unique()]);
    }
  });

  test("inflates an inventory file in chunks, refusing bad gzip and files past the limit", async () => {
    const file = { key: "inventory.csv.gz", size: 1, md5: "0".repeat(32) };
    const text = "x".repeat(200_000);
    const bytes = gzipSync(text);
    const read = async (gz: Uint8Array, limit: number) =>
      Buffer.concat(await Array.fromAsync(inflated(file, gz, limit))).toString();
    expect(await read(bytes, text.length)).toBe(text);
    await expect(read(bytes, text.length - 1)).rejects.toThrow(
      `inventory.csv.gz inflates past the ${text.length - 1} byte limit`,
    );
    await expect(read(new Uint8Array([1, 2, 3]), text.length)).rejects.toThrow(
      "inventory.csv.gz is not valid gzip",
    );
    await expect(read(bytes.subarray(0, 100), text.length)).rejects.toBeInstanceOf(InventoryError);
  });

  test("builds object URLs with each key segment encoded", () => {
    expect(objectUrl("PMC1.1/Table 1 (a).docx")).toBe(
      "https://pmc-oa-opendata.s3.amazonaws.com/PMC1.1/Table%201%20(a).docx",
    );
  });
});

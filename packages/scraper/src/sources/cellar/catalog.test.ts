import { describe, expect, test } from "bun:test";
import {
  candidateOf,
  EESC_ONLY,
  EU_REUSE,
  formatCursor,
  licenseOf,
  parseCursor,
  parseLocator,
  partitionsAt,
} from "./catalog";
import { type Binding, fixtureRows } from "./fake-cellar";

const RECORDING = new URL("expect/candidates.txt", import.meta.url);
const ITEM = "http://publications.europa.eu/resource/cellar/";

const valuesOf = (binding: Binding) =>
  Object.fromEntries(Object.entries(binding).map(([name, term]) => [name, term.value]));

const page = (await fixtureRows("sparql-2023-05.json")).map(valuesOf);
const items = (await fixtureRows("sparql-items.json")).map(valuesOf);

describe("partitions", () => {
  test("put everything before 2015 in one range, then one per month up to an open-ended current month", () => {
    const partitions = partitionsAt(new Date("2026-12-13T23:00:00Z"));
    expect(partitions).toHaveLength(1 + 12 * 12);
    expect(partitions.slice(0, 3)).toEqual([
      { name: "pre-2015", from: null, to: "2015-01-01" },
      { name: "2015-01", from: "2015-01-01", to: "2015-02-01" },
      { name: "2015-02", from: "2015-02-01", to: "2015-03-01" },
    ]);
    expect(partitions.slice(-2)).toEqual([
      { name: "2026-11", from: "2026-11-01", to: "2026-12-01" },
      { name: "2026-12", from: "2026-12-01", to: null },
    ]);
    expect(partitions.find((p) => p.name === "2015-12")?.to).toBe("2016-01-01");
  });
});

describe("cursors", () => {
  test("read back what they write and refuse anything else", () => {
    const cursor = { partition: "2023-05", after: `${ITEM}0611e1d7-fa31.0002.01/DOC_1` };
    expect(parseCursor(formatCursor(cursor))).toEqual(cursor);
    for (const after of [`${ITEM}0611e1d7/DOC_1`, `${ITEM}a.b.c/DOC_1" .`]) {
      expect(parseCursor(formatCursor({ partition: "2023-05", after }))).toEqual({
        partition: "2023-05",
        after,
      });
    }
    expect(parseCursor(formatCursor({ partition: "pre-2015", after: "" }))).toEqual({
      partition: "pre-2015",
      after: "",
    });
    for (const bad of [
      "",
      "null",
      "[]",
      '{"partition":"2023-5","after":""}',
      '{"partition":"2023-05","after":"https://elsewhere.example/a.b.c/DOC_1"}',
      '{"partition":"2023-05","after":"a.b.c/DOC_1"}',
    ]) {
      expect(parseCursor(bad)).toBeNull();
    }
  });
});

describe("licenses", () => {
  const license = (agents: string[], types: string[] = ["REPORT"]) =>
    licenseOf({ agents, resource_types: types });

  test("give documents with the Commission among their authors the EU reuse license", () => {
    expect(license(["COM", "GROW"])).toEqual(EU_REUSE);
    expect(license(["COM", "EESC"])).toEqual(EU_REUSE);
    expect(EU_REUSE).toEqual({
      id: "LicenseRef-EU-Reuse-2011-833",
      url: "https://eur-lex.europa.eu/eli/dec/2011/833/oj",
      attribution: "© European Union, https://eur-lex.europa.eu",
    });
  });

  test("leave EESC-only documents unknown, with the reason kept beside the license", () => {
    expect(license(["EESC"])).toEqual({
      id: null,
      attribution:
        "EESC legal notice applies the Commission reuse policy and CC BY 4.0 to EU-owned content on its website; scope for EUR-Lex copies unconfirmed",
    });
    expect(license(["EESC"])).toBe(EESC_ONLY);
  });

  test("leave national implementing measures and other authors unknown", () => {
    expect(license(["COM"], ["MEAS_NATION_IMPL"])).toEqual({ id: null });
    expect(license([], ["MEAS_NATION_IMPL"])).toEqual({ id: null });
    for (const agents of [[], ["EP"], ["CONSIL"], ["CDR"], ["CJ"]]) {
      expect(license(agents)).toEqual({ id: null });
    }
  });
});

describe("catalogue rows", () => {
  test("become the candidates recorded for a real page", async () => {
    const recorded = `${page.map((row) => JSON.stringify(candidateOf(row))).join("\n")}\n`;
    if (process.env.UPDATE_EXPECT === "1") await Bun.write(RECORDING, recorded);
    else expect(recorded).toBe(await Bun.file(RECORDING).text());
  });

  test("read the same with or without literal datatypes, and normalise the SHA-1", async () => {
    const [ces, fra, eng] = items.map(candidateOf);
    expect(ces?.locator).toMatchObject({
      date: "2009-12-02",
      size: 50658,
      sha1: "5136bf3a31286f0f7ad723e361cc00bb2333b6e2",
      lang: "CES",
      manifestation: "bb26d801-2972-4ae6-b504-159451553692.0012.07",
    });
    expect(ces?.expected).toEqual({
      sizeBytes: 50658,
      checksum: { algorithm: "sha1", hex: "5136bf3a31286f0f7ad723e361cc00bb2333b6e2" },
    });
    expect(eng?.locator.size).toBe(61931);
    expect(fra?.expected).toBeUndefined();
    expect(fra?.locator.work).toBe(eng?.locator.work ?? "");
    expect(fra?.locator).toMatchObject({ size: null, sha1: null, stream_name: null });
  });

  test("drop a SHA-1 or size the catalogue garbled", () => {
    const [row = {}] = page;
    const candidate = candidateOf({ ...row, sha1: "not-a-digest", size: "12kB" });
    expect(candidate?.locator).toMatchObject({ sha1: null, size: null });
    expect(candidate?.expected).toBeUndefined();
  });

  test("skip items outside Cellar or without a date or language", () => {
    const [row = {}] = page;
    expect(candidateOf({ ...row, item: "https://elsewhere.example/a.b.c/DOC_1" })).toBeNull();
    expect(candidateOf({ ...row, item: `${ITEM}0611e1d7/DOC_1` })).toBeNull();
    const { date: _date, ...undated } = row;
    expect(candidateOf(undated)).toBeNull();
  });
});

describe("locators", () => {
  test("read back from JSON and refuse a field of the wrong type", () => {
    for (const row of [...page, ...items]) {
      const locator = candidateOf(row)?.locator;
      expect(parseLocator(JSON.parse(JSON.stringify(locator)))).toEqual(locator ?? null);
    }
    const locator = candidateOf(page[0] ?? {})?.locator;
    for (const change of [
      { v: 2 },
      { work: 1 },
      { agents: "COM" },
      { agents: [1] },
      { size: -1 },
      { size: 1.5 },
      { celex: undefined },
      { sha1: 1 },
    ]) {
      expect(parseLocator({ ...locator, ...change })).toBeNull();
    }
  });
});

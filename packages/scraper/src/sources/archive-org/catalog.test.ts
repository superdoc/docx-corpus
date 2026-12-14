import { describe, expect, test } from "bun:test";
import {
  attributionOf,
  belongsTo,
  candidatesOf,
  downloadUrl,
  formatCursor,
  isPublishable,
  licenseOf,
  licenseUrlOf,
  parseCursor,
  parseLocator,
  QUERIES,
  type ScrapeItem,
  scrapeItemOf,
} from "./catalog";
import { fixtureItems } from "./fake-archive";

const RECORDING = new URL("expect/candidates.txt", import.meta.url);
const items = await fixtureItems();

function entry(identifier: string) {
  const found = items.find((item) => item.scrape["identifier"] === identifier);
  const listed = found === undefined ? null : scrapeItemOf(found.scrape);
  if (found === undefined || listed === null) throw new Error(`no fixture item ${identifier}`);
  return { listed, metadata: found.metadata };
}

const keysOf = (identifier: string) => {
  const { listed, metadata } = entry(identifier);
  return candidatesOf("cc", listed, metadata).map((c) => c.itemKey);
};

describe("licenses", () => {
  test("map CC BY, CC BY-SA, CC0 and the Public Domain Mark to SPDX ids", () => {
    const ids = [
      "https://creativecommons.org/licenses/by/4.0/",
      "http://creativecommons.org/licenses/by/3.0",
      "https://www.creativecommons.org/licenses/by/2.5/deed.en",
      "https://creativecommons.org/licenses/by-sa/4.0/legalcode",
      "https://creativecommons.org/licenses/by-sa/1.0/legalcode.de",
      "https://creativecommons.org/publicdomain/zero/1.0/",
      "http://creativecommons.org/publicdomain/mark/1.0/",
      "HTTPS://CreativeCommons.org/Licenses/BY/4.0/?ref=chooser",
      "https://creativecommons.org/licenses/by-sa/4.0/deed.en/",
    ].map((url) => licenseOf(url, null).id);
    expect(ids).toEqual([
      "CC-BY-4.0",
      "CC-BY-3.0",
      "CC-BY-2.5",
      "CC-BY-SA-4.0",
      "CC-BY-SA-1.0",
      "CC0-1.0",
      "CC-PDM-1.0",
      "CC-BY-4.0",
      "CC-BY-SA-4.0",
    ]);
    expect(licenseOf("http://creativecommons.org/licenses/by-sa/3.0/deed", "cite me")).toEqual({
      id: "CC-BY-SA-3.0",
      url: "https://creativecommons.org/licenses/by-sa/3.0/",
      attribution: "cite me",
    });
  });

  test("map the ported CC BY and CC BY-SA licenses SPDX lists, and the old public domain dedication", () => {
    const ids = [
      "https://creativecommons.org/licenses/by/2.5/au/",
      "http://creativecommons.org/licenses/by/3.0/at/deed.de",
      "https://creativecommons.org/licenses/by/3.0/au/legalcode",
      "https://creativecommons.org/licenses/by/3.0/de/",
      "https://creativecommons.org/licenses/by/3.0/igo/",
      "https://creativecommons.org/licenses/by/3.0/nl/",
      "http://creativecommons.org/licenses/by/3.0/us/",
      "https://creativecommons.org/licenses/by-sa/2.0/uk/",
      "https://creativecommons.org/licenses/by-sa/2.1/jp/deed.ja",
      "https://creativecommons.org/licenses/by-sa/3.0/at/",
      "https://creativecommons.org/licenses/by-sa/3.0/de/legalcode",
      "https://creativecommons.org/licenses/by-sa/3.0/igo/",
      "http://creativecommons.org/licenses/publicdomain/",
      "https://creativecommons.org/licenses/publicdomain/deed.en",
    ].map((url) => licenseOf(url, null));
    expect(ids.map((license) => license.id)).toEqual([
      "CC-BY-2.5-AU",
      "CC-BY-3.0-AT",
      "CC-BY-3.0-AU",
      "CC-BY-3.0-DE",
      "CC-BY-3.0-IGO",
      "CC-BY-3.0-NL",
      "CC-BY-3.0-US",
      "CC-BY-SA-2.0-UK",
      "CC-BY-SA-2.1-JP",
      "CC-BY-SA-3.0-AT",
      "CC-BY-SA-3.0-DE",
      "CC-BY-SA-3.0-IGO",
      "CC-PDDC",
      "CC-PDDC",
    ]);
    expect(ids.every(isPublishable)).toBe(true);
    expect(licenseOf("http://creativecommons.org/licenses/by/3.0/us/deed.en", "cite me")).toEqual({
      id: "CC-BY-3.0-US",
      url: "https://creativecommons.org/licenses/by/3.0/us/",
      attribution: "cite me",
    });
    expect(licenseOf("https://creativecommons.org/licenses/publicdomain/", null)).toEqual({
      id: "CC-PDDC",
      url: "https://creativecommons.org/licenses/publicdomain/",
    });
  });

  test("leave non-commercial, no-derivatives, unlisted ports, unknown and missing licenses without an id", () => {
    for (const url of [
      "https://creativecommons.org/licenses/by-nc/4.0/",
      "https://creativecommons.org/licenses/by-nc-sa/4.0/",
      "https://creativecommons.org/licenses/by-nc-nd/4.0/",
      "https://creativecommons.org/licenses/by-nd/4.0/",
      "https://creativecommons.org/licenses/by-sa/3.0/us/",
      "https://creativecommons.org/licenses/by-sa/2.5/es/",
      "https://creativecommons.org/licenses/by/2.0/uk/",
      "https://creativecommons.org/licenses/by-nc/3.0/de/",
      "https://creativecommons.org/licenses/by-nd/3.0/de/",
      "https://creativecommons.org/licenses/by-nc-sa/2.0/uk/",
      "https://creativecommons.org/licenses/by/3.0/us/extra/",
      "https://creativecommons.org/licenses/by/5.0/",
      "https://creativecommons.org/licenses/publicdomain/1.0/",
      "https://creativecommons.org/licenses/nc-sampling+/1.0/",
      "https://creativecommons.org/publicdomain/zero/2.0/",
      "https://creativecomops.org/publicdomain/zero/1.0/",
      "http://mfma.treasury.gov.za",
      "https://creativecommons.org/licenses/by/4.0/, https://creativecommons.org/licenses/by-nc/4.0/",
      "https://creativecommons.org/licenses/by/4.0/?ref=chooser, https://creativecommons.org/licenses/by-nc/4.0/",
      "https://creativecommons.org/licenses/by/4.0/ https://creativecommons.org/licenses/by-nc/4.0/",
    ]) {
      const license = licenseOf(url, null);
      expect(license.id).toBeNull();
      expect(isPublishable(license)).toBe(false);
    }
    expect(licenseOf("http://mfma.treasury.gov.za", null)).toEqual({
      id: null,
      url: "http://mfma.treasury.gov.za",
    });
    expect(licenseOf("Public domain", "cite me")).toEqual({ id: null, attribution: "cite me" });
    expect(licenseOf(null, null)).toEqual({ id: null });
  });

  test("let the corpus publish only CC0, the public domain tools, CC BY and CC BY-SA", () => {
    for (const id of [
      "CC0-1.0",
      "CC-PDM-1.0",
      "CC-PDDC",
      "CC-BY-4.0",
      "CC-BY-SA-2.0",
      "CC-BY-3.0-US",
    ]) {
      expect(isPublishable({ id })).toBe(true);
    }
    for (const id of ["CC-BY-NC-4.0", "CC-BY-ND-4.0", "CC-BY-NC-3.0-DE", "MIT", null]) {
      expect(isPublishable({ id })).toBe(false);
    }
    expect(isPublishable(undefined)).toBe(false);
  });

  test("keep every license URL an item lists, and read one from a list", () => {
    expect(licenseUrlOf(" https://creativecommons.org/licenses/by/4.0/ ")).toBe(
      "https://creativecommons.org/licenses/by/4.0/",
    );
    expect(licenseUrlOf(["a", "a"])).toBe("a");
    expect(licenseUrlOf(["a", "", "b"])).toBe("a, b");
    expect(licenseUrlOf([])).toBeNull();
    const twoLicenses = licenseUrlOf([
      "https://creativecommons.org/licenses/by/4.0/?ref=chooser",
      "https://creativecommons.org/licenses/by-nc/4.0/",
    ]);
    expect(licenseOf(twoLicenses, null).id).toBeNull();
    expect(licenseUrlOf(7)).toBeNull();
  });

  test("credit the creators and title, with a link to the item", () => {
    expect(attributionOf({ creator: ["A", "B"], title: "T" }, "x")).toBe(
      'A; B, "T", Internet Archive, https://archive.org/details/x',
    );
    expect(attributionOf({}, "x")).toBe("Internet Archive, https://archive.org/details/x");
  });
});

describe("collections", () => {
  test("split the Word documents into Creative Commons items and the rest", () => {
    const item = (licenseurl: string | null): ScrapeItem => ({
      identifier: "x",
      licenseurl,
      publicdate: null,
    });
    expect(belongsTo("cc", item("https://creativecommons.org/licenses/by-nc/4.0/"))).toBe(true);
    expect(belongsTo("all", item("https://creativecommons.org/licenses/by-nc/4.0/"))).toBe(false);
    expect(belongsTo("cc", item("http://mfma.treasury.gov.za"))).toBe(false);
    expect(belongsTo("all", item("http://mfma.treasury.gov.za"))).toBe(true);
    expect(belongsTo("all", item(null))).toBe(true);
    expect(QUERIES).toEqual({
      cc: 'format:"Word Document" AND licenseurl:*',
      all: 'format:"Word Document"',
    });
  });

  test("read scrape rows and drop the ones without a usable identifier", () => {
    expect(
      scrapeItemOf({
        identifier: "a.b_c-d",
        licenseurl: ["u"],
        publicdate: "2020-01-01T00:00:00Z",
      }),
    ).toEqual({ identifier: "a.b_c-d", licenseurl: "u", publicdate: "2020-01-01T00:00:00Z" });
    expect(scrapeItemOf({ identifier: "a" })).toEqual({
      identifier: "a",
      licenseurl: null,
      publicdate: null,
    });
    for (const bad of [
      null,
      {},
      { identifier: "" },
      { identifier: "../x" },
      { identifier: "a/b" },
    ]) {
      expect(scrapeItemOf(bad)).toBeNull();
    }
  });
});

describe("item metadata", () => {
  test("becomes the candidates recorded for the fixture items", async () => {
    const recorded = `${items
      .map((item) => {
        const listed = scrapeItemOf(item.scrape);
        const collection = listed !== null && belongsTo("cc", listed) ? "cc" : "all";
        return JSON.stringify(
          listed === null ? null : candidatesOf(collection, listed, item.metadata),
        );
      })
      .join("\n")}\n`;
    if (process.env.UPDATE_EXPECT === "1") await Bun.write(RECORDING, recorded);
    else expect(recorded).toBe(await Bun.file(RECORDING).text());
  });

  test("keeps only original .docx files that are not private", () => {
    expect(keysOf("example-derivative-only")).toEqual([]);
    expect(keysOf("example-private-file")).toEqual(["example-private-file/public.docx"]);
    expect(keysOf("rudolf-steiner-ga-058")).toEqual([]);
    expect(keysOf("example-no-license")).toEqual(["example-no-license/notes.docx"]);
    expect(keysOf("example-unlisted-sha1")).toEqual(["example-unlisted-sha1/Upper.DOCX"]);
  });

  test("skips dark, access-restricted, missing and mismatched items", () => {
    expect(keysOf("example-dark")).toEqual([]);
    expect(keysOf("example-restricted")).toEqual([]);
    expect(keysOf("example-gone")).toEqual([]);
    const { listed, metadata } = entry("decaringian-grimoire-large-print");
    expect(candidatesOf("cc", { ...listed, identifier: "other" }, metadata)).toEqual([]);
    expect(candidatesOf("cc", listed, { ...metadata, files: "x" })).toEqual([]);
    expect(candidatesOf("cc", listed, { ...metadata, is_dark: "true" })).toEqual([]);
  });

  test("skips files with no size, a path that climbs out of the item, or a repeated name", () => {
    const { listed, metadata } = entry("decaringian-grimoire-large-print");
    const file = { source: "original", size: "10", md5: "a".repeat(32) };
    const odd = {
      ...metadata,
      files: [
        { ...file, name: "no-size.docx", size: "" },
        { ...file, name: "../up.docx" },
        { ...file, name: "/root.docx" },
        { ...file, name: "a//b.docx" },
        { ...file, name: "same.docx" },
        { ...file, name: "same.docx", size: "11" },
        "not a file",
      ],
    };
    expect(candidatesOf("cc", listed, odd).map((c) => c.itemKey)).toEqual([
      "decaringian-grimoire-large-print/same.docx",
    ]);
  });

  test("points at the download URL and the item page, with the published size and MD5", () => {
    const { listed, metadata } = entry("example-by");
    const [candidate] = candidatesOf("cc", listed, metadata);
    expect(candidate).toMatchObject({
      collection: "cc",
      itemKey: "example-by/chapters/part one.docx",
      sourceUrl: "https://archive.org/download/example-by/chapters/part%20one.docx",
      provenanceUrl: "https://archive.org/details/example-by",
      filename: "part one.docx",
      expected: {
        sizeBytes: 44882,
        checksum: { algorithm: "md5", hex: "cff73fb625d6b033a967ac6e9d0df184" },
      },
      license: {
        id: "CC-BY-4.0",
        url: "https://creativecommons.org/licenses/by/4.0/",
        attribution:
          'Example Author, "An example under CC BY", Internet Archive, https://archive.org/details/example-by',
      },
    });
    expect(candidate?.locator).toEqual({
      v: 1,
      identifier: "example-by",
      file: "chapters/part one.docx",
      size: 44882,
      md5: "cff73fb625d6b033a967ac6e9d0df184",
      sha1: "6884910062eef516ba630d2fe26d4bfd2d41a410",
      mtime: 1767225600,
      licenseurl: "https://creativecommons.org/licenses/by/4.0/deed.en",
      publicdate: "2026-01-01T00:00:00Z",
      collections: ["opensource"],
    });
  });

  test("falls back to the SHA-1 when no MD5 is listed, and to the item's own publish date", () => {
    const { listed, metadata } = entry("decaringian-grimoire-large-print");
    const files = [{ name: "a.docx", source: "original", size: "5", sha1: "B".repeat(40) }];
    const [candidate] = candidatesOf("cc", { ...listed, publicdate: null }, { ...metadata, files });
    expect(candidate?.expected).toEqual({
      sizeBytes: 5,
      checksum: { algorithm: "sha1", hex: "b".repeat(40) },
    });
    expect(candidate?.locator).toMatchObject({
      md5: null,
      mtime: null,
      publicdate: "2026-10-13 06:38:13",
    });
    const bare = candidatesOf("cc", listed, { ...metadata, files: [{ ...files[0], sha1: "x" }] });
    expect(bare[0]?.expected).toEqual({ sizeBytes: 5 });
  });

  test("encodes each part of the file path but keeps the slashes", () => {
    expect(downloadUrl("x", "a b/c#d?.docx")).toBe(
      "https://archive.org/download/x/a%20b/c%23d%3F.docx",
    );
  });
});

describe("locators", () => {
  test("read back from JSON and refuse a field of the wrong type", () => {
    const locators = items.flatMap((item) => {
      const listed = scrapeItemOf(item.scrape);
      return listed === null ? [] : candidatesOf("cc", listed, item.metadata).map((c) => c.locator);
    });
    expect(locators.length).toBeGreaterThan(8);
    for (const locator of locators) {
      expect(parseLocator(JSON.parse(JSON.stringify(locator)))).toEqual(locator);
    }
    const [locator] = locators;
    for (const change of [
      { v: 2 },
      { identifier: "" },
      { identifier: "a/b" },
      { file: "../x.docx" },
      { size: -1 },
      { size: 1.5 },
      { md5: "abc" },
      { sha1: "abc" },
      { mtime: "1" },
      { licenseurl: 1 },
      { publicdate: undefined },
      { collections: "opensource" },
      { collections: [1] },
    ]) {
      expect(parseLocator({ ...locator, ...change })).toBeNull();
    }
  });
});

describe("cursors", () => {
  test("read back what they write and refuse anything else", () => {
    for (const cursor of [
      { page: null, last: null },
      { page: "W3t9XQ==", last: "some-item" },
    ]) {
      expect(parseCursor(formatCursor(cursor))).toEqual(cursor);
    }
    for (const bad of [
      "",
      "null",
      "[]",
      '{"page":null}',
      '{"page":1,"last":null}',
      '{"page":null,"last":1}',
      '{"page":null,"last":""}',
      '{"page":"","last":null}',
    ]) {
      expect(parseCursor(bad)).toBeNull();
    }
  });
});

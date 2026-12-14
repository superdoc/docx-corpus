import { describe, expect, test } from "bun:test";
import { candidateFor, locatorsOf, objectOf, parseLocator, readArticle } from "./articles";
import { fixtureArticle } from "./fake-pmc";

const DATE = "2026-12-13T01-00Z";

describe("PMC article metadata", () => {
  test("lists the docx supplements of the real metadata with their MD5s", async () => {
    const reading = readArticle(await fixtureArticle(), 10079032, 1);
    if (reading.kind !== "article") throw new Error(`skipped: ${reading.skip}`);
    expect(reading.article).toMatchObject({
      pmcid: "PMC10079032",
      version: 1,
      licenseCode: "CC BY",
      manuscript: false,
      openAccess: true,
      pmid: 37023100,
      doi: "10.1371/journal.pone.0283859",
      mid: null,
      xmlKey: "PMC10079032.1/PMC10079032.1.xml",
    });
    expect(reading.article.docx).toEqual([
      { key: "PMC10079032.1/pone.0283859.s001.docx", md5: "34b28c21db1c78c6c7dbf9c96b8ee20f" },
      { key: "PMC10079032.1/pone.0283859.s002.docx", md5: "86da3349ed64193c7e923520f960c26e" },
      { key: "PMC10079032.1/pone.0283859.s003.docx", md5: "d2c22f4882935dfdeb23e679f58470e7" },
    ]);
  });

  test("skips retracted articles, articles without a docx, and metadata for another version", async () => {
    const json = await fixtureArticle();
    expect(readArticle({ ...json, is_retracted: true }, 10079032, 1)).toEqual({
      kind: "skip",
      skip: "retracted",
    });
    expect(readArticle({ ...json, media_urls: null }, 10079032, 1)).toEqual({
      kind: "skip",
      skip: "no-docx",
    });
    expect(readArticle(json, 10079032, 2)).toEqual({ kind: "skip", skip: "unreadable" });
    expect(readArticle(json, 1, 1)).toEqual({ kind: "skip", skip: "unreadable" });
    expect(readArticle([], 1, 1)).toEqual({ kind: "skip", skip: "unreadable" });
  });

  test("keeps only objects of the article version that carry an MD5", () => {
    const md5 = "0123456789abcdef0123456789abcdef";
    const prefix = "PMC1.2/";
    expect(objectOf(`s3://pmc-oa-opendata/PMC1.2/a.docx?md5=${md5.toUpperCase()}`, prefix)).toEqual(
      { key: "PMC1.2/a.docx", md5 },
    );
    for (const url of [
      `s3://other/PMC1.2/a.docx?md5=${md5}`,
      `s3://pmc-oa-opendata/PMC1.1/a.docx?md5=${md5}`,
      `s3://pmc-oa-opendata/PMC1.2/sub/a.docx?md5=${md5}`,
      "s3://pmc-oa-opendata/PMC1.2/a.docx",
      `s3://pmc-oa-opendata/PMC1.2/?md5=${md5}`,
      7,
    ]) {
      expect(objectOf(url, prefix)).toBeNull();
    }
  });

  test("drops repeated media URLs and keeps upper-case DOCX names", async () => {
    const md5 = "0123456789abcdef0123456789abcdef";
    const url = (name: string) => `s3://pmc-oa-opendata/PMC10079032.1/${name}?md5=${md5}`;
    const reading = readArticle(
      {
        ...(await fixtureArticle()),
        media_urls: [url("b.DOCX"), url("a.docx"), url("a.docx"), url("c.doc")],
      },
      10079032,
      1,
    );
    expect(reading.kind === "article" ? reading.article.docx.map((f) => f.key) : []).toEqual([
      "PMC10079032.1/a.docx",
      "PMC10079032.1/b.DOCX",
    ]);
  });

  test("reads back every locator it writes, and refuses anything else", async () => {
    const reading = readArticle(await fixtureArticle(), 10079032, 1);
    if (reading.kind !== "article") throw new Error("skipped");
    const [locator] = locatorsOf(
      reading.article,
      "https://creativecommons.org/licenses/by/4.0/",
      DATE,
    );
    if (locator === undefined) throw new Error("no locator");
    expect(parseLocator(JSON.parse(JSON.stringify(locator)))).toEqual(locator);
    expect(candidateFor(locator, "2026-12-14")).toMatchObject({
      itemKey: "PMC10079032.1/pone.0283859.s001.docx",
      filename: "pone.0283859.s001.docx",
      expected: { checksum: { algorithm: "md5", hex: locator.md5 } },
      license: { id: "CC-BY-4.0" },
    });
    for (const change of [
      { v: 2 },
      { key: "PMC1.1/x.docx" },
      { key: "PMC10079032.1/x.pdf" },
      { pmcid: "pmc1" },
      { version: 0 },
      { md5: "x" },
      { inventory_date: "2026-12-13" },
      { retracted: true },
      { manuscript: "no" },
      { pmid: 0 },
      { doi: 1 },
    ]) {
      expect(parseLocator({ ...locator, ...change })).toBeNull();
    }
  });
});

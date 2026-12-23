import { describe, expect, test } from "bun:test";
import { articleXml } from "./fake-pmc";
import { ccLicensesIn, licenseOf, licenseUrlIn, needsLicenseUrl } from "./license";

const article = {
  pmcid: "PMC9445499",
  doi: "10.3389/fpls.2022.966596",
  citation: "Front Plant Sci. 2022 Aug 23;13:966596. doi: 10.3389/fpls.2022.966596",
};
const ACCESSED = "2026-12-14";

const BY_4 = "https://creativecommons.org/licenses/by/4.0/";

const idOf = (code: string | null, urls: readonly string[]) =>
  licenseOf(
    { ...article, license_code: code, license_url: licenseUrlIn(code, articleXml(urls)) },
    ACCESSED,
  ).id;

describe("PMC licenses", () => {
  test("publishes CC BY only under the exact version the article XML names", () => {
    expect(idOf("CC BY", [BY_4])).toBe("CC-BY-4.0");
    expect(idOf("CC BY", ["http://creativecommons.org/licenses/by/3.0/"])).toBe("CC-BY-3.0");
    expect(idOf("CC BY", ["https://creativecommons.org/licenses/by/2.0/legalcode"])).toBe(
      "CC-BY-2.0",
    );
    expect(idOf("CC BY", ["https://creativecommons.org/licenses/by/3.0/igo/"])).toBe(
      "CC-BY-3.0-IGO",
    );
    expect(idOf("CC BY-SA", ["https://creativecommons.org/licenses/by-sa/4.0/deed.en"])).toBe(
      "CC-BY-SA-4.0",
    );
  });

  test("maps CC0 to CC0-1.0 without reading the XML", () => {
    expect(needsLicenseUrl("CC0")).toBe(false);
    expect(
      licenseOf({ ...article, license_code: "CC0", license_url: null }, ACCESSED),
    ).toMatchObject({
      id: "CC0-1.0",
      url: "https://creativecommons.org/publicdomain/zero/1.0/",
    });
  });

  test("stores but does not publish CC BY when the XML gives no clear version", () => {
    expect(idOf("CC BY", [])).toBeNull();
    expect(idOf("CC BY", ["https://creativecommons.org/licenses/by/5.0/"])).toBeNull();
    expect(idOf("CC BY", ["https://creativecommons.org/licenses/by/3.0/xx/"])).toBeNull();
    expect(idOf("CC BY", [BY_4, "https://creativecommons.org/licenses/by/3.0/"])).toBeNull();
    expect(idOf("CC BY", ["https://creativecommons.org/licenses/by-nc/4.0/"])).toBeNull();
    expect(idOf("CC BY-SA", [BY_4])).toBeNull();
    expect(licenseUrlIn("CC BY", `<permissions>${BY_4}`)).toBeNull();
    expect(licenseUrlIn("CC BY", `<body>${BY_4}</body>`)).toBeNull();
  });

  test("stores but does not publish NC, ND, TDM, unknown and missing license codes", () => {
    for (const code of [
      "CC BY-NC",
      "CC BY-ND",
      "CC BY-NC-SA",
      "CC BY-NC-ND",
      "TDM",
      "PD",
      "cc by",
      null,
    ]) {
      expect(needsLicenseUrl(code)).toBe(false);
      expect(idOf(code, [BY_4])).toBeNull();
      expect(
        licenseOf({ ...article, license_code: code, license_url: BY_4 }, ACCESSED).id,
      ).toBeNull();
    }
  });

  test("reads only the article's permissions block, and normalises the URLs it finds", () => {
    const xml =
      `<front><article-meta><permissions><license xlink:href="http://www.creativecommons.org/licenses/by/4.0">` +
      `<ali:license_ref>${BY_4}</ali:license_ref></license></permissions></article-meta></front>` +
      `<body><permissions>https://creativecommons.org/licenses/by-nc/4.0/</permissions></body>`;
    expect(licenseUrlIn("CC BY", xml)).toBe(BY_4);
    expect(ccLicensesIn("https://creativecommons.org/publicdomain/zero/1.0/")).toEqual([
      { type: "zero", url: "https://creativecommons.org/publicdomain/zero/1.0/", spdx: "CC0-1.0" },
    ]);
  });

  test("takes the version only from permissions directly under article-meta", () => {
    const BY_3 = "https://creativecommons.org/licenses/by/3.0/";
    const figure = `<fig id="f1"><permissions><license>${BY_3}</license></permissions></fig>`;
    const article = `<permissions><license>${BY_4}</license></permissions>`;
    const meta = (inner: string) =>
      `<article><front><article-meta>${inner}</article-meta></front></article>`;
    expect(licenseUrlIn("CC BY", meta(`<author-notes>${figure}</author-notes>`))).toBeNull();
    expect(licenseUrlIn("CC BY", `<front>${figure}</front>${meta("")}`)).toBeNull();
    expect(licenseUrlIn("CC BY", `<front>${figure}<article-meta/>${article}</front>`)).toBeNull();
    expect(licenseUrlIn("CC BY", meta(`<author-notes>${figure}</author-notes>${article}`))).toBe(
      BY_4,
    );
    expect(
      licenseUrlIn("CC BY", meta(`<!-- <permissions>${BY_3}</permissions> -->${article}`)),
    ).toBe(BY_4);
    expect(licenseUrlIn("CC BY", meta(`<title a="x>y" b='/'>T</title>${article}`))).toBe(BY_4);
    expect(licenseUrlIn("CC BY", meta(`${article}<!-- <permissions>${BY_3}</permissions>`))).toBe(
      BY_4,
    );
    expect(licenseUrlIn("CC BY", meta(`<permissions/>${article}`))).toBeNull();
    expect(licenseUrlIn("CC BY", meta(`<permissions><license>${BY_4}</license>`))).toBeNull();
    expect(
      licenseUrlIn("CC BY", `<article-meta><permissions><license>${BY_4}</license>`),
    ).toBeNull();
  });

  test("ignores everything after a comment the read prefix leaves unclosed", () => {
    const BY_3 = "https://creativecommons.org/licenses/by/3.0/";
    const prefix = `<article><front><article-meta><!-- <permissions><license>${BY_3}</license></permissions>`;
    expect(licenseUrlIn("CC BY", prefix)).toBeNull();
    expect(licenseUrlIn("CC BY", `${prefix} -->`)).toBeNull();
  });

  test("ignores everything after a CDATA section the read prefix leaves unclosed", () => {
    const BY_3 = "https://creativecommons.org/licenses/by/3.0/";
    const prefix = `<article><front><article-meta><![CDATA[ <permissions><license>${BY_3}</license></permissions>`;
    expect(licenseUrlIn("CC BY", prefix)).toBeNull();
    expect(licenseUrlIn("CC BY", `${prefix} ]]>`)).toBeNull();
  });

  test("keeps permissions before an unclosed opener, and openers inside closed sections", () => {
    const BY_3 = "https://creativecommons.org/licenses/by/3.0/";
    const article = `<permissions><license>${BY_4}</license></permissions>`;
    const head = (inner: string) => `<article><front><article-meta>${inner}`;
    expect(licenseUrlIn("CC BY", head(`${article}<![CDATA[ <permissions>${BY_3}`))).toBe(BY_4);
    expect(licenseUrlIn("CC BY", head(`<!-- <![CDATA[ -->${article}`))).toBe(BY_4);
    expect(licenseUrlIn("CC BY", head(`<![CDATA[ <!-- ]]>${article}`))).toBe(BY_4);
  });

  test("acknowledges NLM and names the article in the attribution", () => {
    expect(licenseOf({ ...article, license_code: "CC BY", license_url: BY_4 }, ACCESSED)).toEqual({
      id: "CC-BY-4.0",
      url: BY_4,
      attribution:
        "Supplementary material of PMC9445499, Front Plant Sci. 2022 Aug 23;13:966596. " +
        "doi: 10.3389/fpls.2022.966596. Source: National Library of Medicine (NLM), " +
        "PMC Article Datasets on AWS, accessed on 2026-12-14 from https://registry.opendata.aws/ncbi-pmc.",
    });
    expect(
      licenseOf({ ...article, citation: null, license_code: "TDM", license_url: null }, ACCESSED),
    ).toEqual({
      id: null,
      attribution:
        "Supplementary material of PMC9445499 doi:10.3389/fpls.2022.966596. Source: National " +
        "Library of Medicine (NLM), PMC Article Datasets on AWS, accessed on 2026-12-14 from " +
        "https://registry.opendata.aws/ncbi-pmc.",
    });
  });
});

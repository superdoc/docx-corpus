import { describe, expect, test } from "bun:test";
import { FEDERAL_GOV_DOMAINS } from "./federal-domains";
import {
  citation,
  isFederalHost,
  isFederalWork,
  licenseFor,
  THIRD_PARTY_AREAS,
  thirdPartyArea,
  US_GOV_PUBLIC_DOMAIN,
  US_GOV_PUBLIC_DOMAIN_URL,
} from "./license";

describe("End of Term licenses", () => {
  test("treats federal .gov domains, .mil and fed.us hosts as federal", () => {
    for (const host of [
      "usaid.gov",
      "www.usaid.gov",
      "www.vendorportal.ecms.va.gov",
      "armedservices.house.gov",
      "WWW.EPA.GOV.",
      "www.army.mil",
      "www.fs.fed.us",
    ]) {
      expect([host, isFederalHost(host)]).toEqual([host, true]);
    }
  });

  test("treats state, local, foreign and malformed hosts as unknown", () => {
    for (const host of [
      "legislature.maine.gov",
      "www.mass.gov",
      "ilga.gov",
      "notarealagency.gov",
      "gov",
      "fed.us",
      "www.co.example.ca.us",
      "cityofmacomb.com",
      "www.usuhs.edu",
      "usaid.gov.example.com",
      "",
      "www..gov",
    ]) {
      expect([host, isFederalHost(host)]).toEqual([host, false]);
    }
  });

  test("lists registered federal .gov domains only", () => {
    expect(FEDERAL_GOV_DOMAINS.length).toBeGreaterThan(1000);
    expect(FEDERAL_GOV_DOMAINS.every((domain) => /^[a-z0-9-]+\.gov$/.test(domain))).toBe(true);
    expect(new Set(FEDERAL_GOV_DOMAINS).size).toBe(FEDERAL_GOV_DOMAINS.length);
  });

  test("marks federal works public domain and leaves the rest unknown, both with the citation", () => {
    const attribution =
      "End of Term Web Archive Dataset was accessed on 2026-12-13 from https://registry.opendata.aws/eot-web-archive";
    expect(citation("2026-12-13")).toBe(attribution);
    expect(licenseFor("https://www.usaid.gov/a.docx", "2026-12-13")).toEqual({
      id: US_GOV_PUBLIC_DOMAIN,
      url: US_GOV_PUBLIC_DOMAIN_URL,
      attribution,
    });
    expect(licenseFor("https://www.maine.gov/a.docx", "2026-12-13")).toEqual({
      id: null,
      attribution,
    });
    expect(licenseFor("not a url", "2026-12-13")).toEqual({ id: null, attribution });
  });

  test("leaves federal areas that hold other people's works unpublished", () => {
    const thirdParty = [
      "https://www.ncbi.nlm.nih.gov/books/NBK45610/bin/a.docx",
      "https://NCBI.NLM.NIH.GOV./books/NBK1/a.docx",
      "https://ftp.ncbi.nlm.nih.gov/pub/litarch/a.docx",
      "https://collections.nlm.nih.gov/a.docx",
      "https://stacks.cdc.gov/view/cdc/1/a.docx",
      "https://downloads.regulations.gov/EPA-HQ-OAR-2020-0001-0002/attachment_1.docx",
      "https://www.regulations.gov/a.docx",
      "https://apps.fcc.gov/ecfs/document/view?id=1",
      "https://www.fcc.gov/ecfs/filing/1",
      "https://ecfsapi.fcc.gov/file/1.docx",
      "https://elibrary.ferc.gov/eLibrary/filedownload?fileid=1",
      "https://www.sec.gov/Archives/edgar/data/1/a.docx",
      "https://ecf.dcd.uscourts.gov/doc1/1",
      "https://www.vendorportal.ecms.va.gov/FBODocumentServer/a.docx",
      "https://oncprojectracking.healthit.gov/support/secure/attachment/1/a.docx",
      "https://interact.gsa.gov/sites/default/files/a.docx",
    ];
    for (const url of thirdParty) {
      expect([url, isFederalWork(url)]).toEqual([url, false]);
      expect(licenseFor(url, "2026-12-13").id).toBeNull();
    }
    for (const url of [
      "https://www.ncbi.nlm.nih.gov/guide/a.docx",
      "https://www.nlm.nih.gov/a.docx",
      "https://www.cdc.gov/a.docx",
      "https://www.fcc.gov/document/a.docx",
      "https://www.sec.gov/rules/a.docx",
      "https://www.uscourts.gov/forms/a.docx",
      "https://pji.ca11.uscourts.gov/a.docx",
      "https://www.va.gov/a.docx",
    ]) {
      expect([url, isFederalWork(url)]).toEqual([url, true]);
    }
    expect(thirdPartyArea("not a url")).toBeUndefined();
    const bookshelfCopy = ["https://www.ncbi.nlm.nih.gov/books/NBK1/a.docx"];
    expect(licenseFor("https://www.epa.gov/a.docx", "2026-12-13", bookshelfCopy).id).toBeNull();
    expect(
      licenseFor("https://www.epa.gov/a.docx", "2026-12-13", ["https://www.maine.gov/a.docx"]).id,
    ).toBe(US_GOV_PUBLIC_DOMAIN);
    expect(THIRD_PARTY_AREAS.every((area) => isFederalHost(area.host) && area.holds !== "")).toBe(
      true,
    );
  });
});

import { describe, expect, test } from "bun:test";
import { FEDERAL_GOV_DOMAINS } from "./federal-domains";
import {
  citation,
  isFederalHost,
  licenseFor,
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
});

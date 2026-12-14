import type { License } from "../types";

export const DATASET_URL = "https://registry.opendata.aws/ncbi-pmc";
export const CC0_URL = "https://creativecommons.org/publicdomain/zero/1.0/";

const VERSIONED_CODES: Readonly<Record<string, string>> = { "CC BY": "by", "CC BY-SA": "by-sa" };
const CC_VERSIONS = new Set(["1.0", "2.0", "2.5", "3.0", "4.0"]);
const CC_PORTS = new Set([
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
]);
const CC_URL =
  /https?:\/\/(?:www\.)?creativecommons\.org\/(?:licenses\/([a-z-]+)\/(\d\.\d)(?:\/([a-z]{2,3}))?|publicdomain\/(zero)\/1\.0)(?![\w.])/gi;

export interface CcLicense {
  type: string;
  url: string;
  spdx: string | null;
}

export const needsLicenseUrl = (code: string | null): boolean =>
  code !== null && Object.hasOwn(VERSIONED_CODES, code);

function permissionsOf(xml: string): string | null {
  const start = xml.search(/<permissions[\s>]/);
  if (start === -1) return null;
  const end = xml.indexOf("</permissions>", start);
  return end === -1 ? null : xml.slice(start, end);
}

export function ccLicensesIn(text: string): CcLicense[] {
  const found = new Map<string, CcLicense>();
  for (const [, kind, version = "", port, zero] of text.matchAll(CC_URL)) {
    if (zero !== undefined) {
      found.set(CC0_URL, { type: "zero", url: CC0_URL, spdx: "CC0-1.0" });
      continue;
    }
    const type = (kind ?? "").toLowerCase();
    const jurisdiction = port?.toLowerCase();
    const url = `https://creativecommons.org/licenses/${type}/${version}/${jurisdiction === undefined ? "" : `${jurisdiction}/`}`;
    const spdx = `CC-${type.toUpperCase()}-${version}${jurisdiction === undefined ? "" : `-${jurisdiction.toUpperCase()}`}`;
    const known = jurisdiction === undefined ? CC_VERSIONS.has(version) : CC_PORTS.has(spdx);
    found.set(url, { type, url, spdx: known ? spdx : null });
  }
  return [...found.values()];
}

export function licenseUrlIn(code: string | null, xml: string): string | null {
  const type = code === null ? undefined : VERSIONED_CODES[code];
  if (type === undefined) return null;
  const permissions = permissionsOf(xml);
  const licenses = permissions === null ? [] : ccLicensesIn(permissions);
  const [only] = licenses;
  return licenses.length === 1 && only?.type === type && only.spdx !== null ? only.url : null;
}

export interface Attributed {
  pmcid: string;
  doi: string | null;
  citation: string | null;
  inventory_date: string;
}

export function attributionOf({ pmcid, doi, citation, inventory_date }: Attributed): string {
  const accessed = inventory_date.slice(0, 10);
  const article = citation === null ? pmcid : `${pmcid}, ${citation}`;
  const withDoi =
    doi === null || citation?.includes(doi) === true ? article : `${article} doi:${doi}`;
  return (
    `Supplementary material of ${withDoi}. Source: National Library of Medicine (NLM), ` +
    `PMC Article Datasets on AWS, accessed on ${accessed} from ${DATASET_URL}.`
  );
}

export interface Licensed extends Attributed {
  license_code: string | null;
  license_url: string | null;
}

export function licenseOf(article: Licensed): License {
  const attribution = attributionOf(article);
  if (article.license_code === "CC0") return { id: "CC0-1.0", url: CC0_URL, attribution };
  const type = article.license_code === null ? undefined : VERSIONED_CODES[article.license_code];
  const url = article.license_url;
  if (type === undefined || url === null) {
    return url === null ? { id: null, attribution } : { id: null, url, attribution };
  }
  const [only] = ccLicensesIn(url);
  const id = only?.type === type ? only.spdx : null;
  return { id, url, attribution };
}

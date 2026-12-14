export const COMMON_CRAWL = "commoncrawl";

export const DOCUMENT_SOURCE_SQL = `CASE WHEN position('/' in crawl_id) > 0 THEN split_part(crawl_id, '/', 1) ELSE '${COMMON_CRAWL}' END`;

export function crawlIdOf(source: string, collection: string): string {
  return source === COMMON_CRAWL ? collection : `${source}/${collection}`;
}

const SOURCE_NAMES = new Map([
  [COMMON_CRAWL, "Common Crawl"],
  ["eot", "End of Term Web Archive"],
  ["cellar", "EU Publications Office"],
  ["zenodo", "Zenodo"],
  ["archive-org", "archive.org"],
  ["dataverse", "Dataverse"],
  ["pmc", "PubMed Central"],
  ["figshare", "Figshare"],
]);

const LICENSE_NAMES = new Map([
  ["LicenseRef-US-Gov-PD", "US Government work"],
  ["LicenseRef-EU-Reuse-2011-833", "EU reuse notice"],
  ["CC-PDDC", "CC public domain"],
  ["CC-PDM-1.0", "Public Domain Mark 1.0"],
]);

const CREATIVE_COMMONS = /^CC-((?:BY|SA|NC|ND)(?:-(?:BY|SA|NC|ND))*)-(\d+\.\d+)(?:-(\w+))?$/;
const CC0 = /^CC0-(\d+\.\d+)$/;

export function sourceName(id: string): string {
  return SOURCE_NAMES.get(id) ?? id;
}

function licenseIdText(id: string): string {
  const named = LICENSE_NAMES.get(id);
  if (named) return named;
  const cc0 = CC0.exec(id);
  if (cc0) return `CC0 ${cc0[1]}`;
  const cc = CREATIVE_COMMONS.exec(id);
  if (!cc) return id;
  return [`CC ${cc[1]} ${cc[2]}`, cc[3]].filter(Boolean).join(" ");
}

export function licenseText(license: string | null): string {
  if (!license) return "No license recorded";
  return license.replace(/[\w.+-]+/g, licenseIdText);
}

export const COMMON_CRAWL = "commoncrawl";

function crawlIdSourceSql(document: string): string {
  return `CASE WHEN position('/' in ${document}.crawl_id) > 0 THEN split_part(${document}.crawl_id, '/', 1) ELSE '${COMMON_CRAWL}' END`;
}

function legacyCommonCrawlRowSql(document: string): string {
  return `position('/' in ${document}.crawl_id) = 0`;
}

function unrecordedLegacyCaptureSql(document: string): string {
  return `${legacyCommonCrawlRowSql(document)}
    AND NOT EXISTS (SELECT FROM captures s WHERE s.document_id = ${document}.id AND s.outcome = 'stored')`;
}

export function publishingSourcesSql(document: string): string {
  return `COALESCE(${document}.publishing_sources,
    CASE WHEN ${legacyCommonCrawlRowSql(document)} THEN ARRAY['${COMMON_CRAWL}'] ELSE ARRAY[]::text[] END)`;
}

export function publishedBySql(document: string, source: string): string {
  return `${source} = ANY (${publishingSourcesSql(document)})`;
}

export function discoverySourceSql(document: string): string {
  return `COALESCE(
    (SELECT c.source FROM captures c WHERE c.document_id = ${document}.id AND c.outcome = 'stored'
     ORDER BY c.first_attempted_at NULLS LAST, c.id LIMIT 1),
    ${crawlIdSourceSql(document)})`;
}

export function publicationJoinSql(document: string, alias: string): string {
  return `LEFT JOIN LATERAL (
    SELECT source, collection, provenance_url, license FROM (
      SELECT c.source, c.collection, c.provenance_url, c.license, c.first_attempted_at, c.id
      FROM publishing_captures c WHERE c.document_id = ${document}.id
      UNION ALL
      SELECT '${COMMON_CRAWL}', ${document}.crawl_id, NULL, NULL, ${document}.discovered_at, NULL
      WHERE ${unrecordedLegacyCaptureSql(document)}
    ) publishing
    ORDER BY (license ->> 'id') IS NULL, first_attempted_at NULLS LAST, id NULLS FIRST
    LIMIT 1
  ) AS ${alias} ON true`;
}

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

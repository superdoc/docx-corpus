import { isRecord } from "@docx-corpus/shared/is-record";
import type { Candidate, Locator } from "../types";
import { BUCKET, objectUrl } from "./bucket";
import { licenseOf } from "./license";

export const COLLECTION = "oa";
export const ARTICLE_PAGE = "https://pmc.ncbi.nlm.nih.gov/articles/";

const CITATION_LIMIT = 300;
const MD5 = /^[0-9a-f]{32}$/;
const PMCID = /^PMC[1-9]\d{0,8}$/;
const DATE = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}Z$/;
const S3_PREFIX = `s3://${BUCKET}/`;

export interface PmcLocator extends Locator {
  readonly v: 1;
  readonly key: string;
  readonly pmcid: string;
  readonly version: number;
  readonly md5: string;
  readonly license_code: string | null;
  readonly license_url: string | null;
  readonly manuscript: boolean;
  readonly retracted: boolean;
  readonly open_access: boolean;
  readonly pmid: number | null;
  readonly doi: string | null;
  readonly mid: string | null;
  readonly citation: string | null;
  readonly inventory_date: string;
}

export interface DocxFile {
  key: string;
  md5: string;
}

export interface Article {
  pmcid: string;
  version: number;
  licenseCode: string | null;
  manuscript: boolean;
  retracted: boolean;
  openAccess: boolean;
  pmid: number | null;
  doi: string | null;
  mid: string | null;
  citation: string | null;
  xmlKey: string | null;
  docx: DocxFile[];
}

export type Skip = "missing" | "unreadable" | "retracted" | "no-docx";

export type Reading = { kind: "article"; article: Article } | { kind: "skip"; skip: Skip };

const text = (value: unknown): string | null =>
  typeof value === "string" && value.trim() !== "" ? value.trim() : null;

const flag = (value: unknown): boolean => value === true;

const count = (value: unknown, min: number): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= min;

export function objectOf(url: unknown, prefix: string): DocxFile | null {
  if (typeof url !== "string" || !url.startsWith(S3_PREFIX)) return null;
  const [path = "", query = ""] = url.slice(S3_PREFIX.length).split("?", 2);
  const md5 = new URLSearchParams(query).get("md5")?.toLowerCase() ?? "";
  const name = path.slice(prefix.length);
  if (!path.startsWith(prefix) || name === "" || name.includes("/") || !MD5.test(md5)) return null;
  return { key: path, md5 };
}

export const isDocxKey = (key: string): boolean => key.toLowerCase().endsWith(".docx");

export function readArticle(value: unknown, pmcid: number, version: number): Reading {
  if (!isRecord(value)) return { kind: "skip", skip: "unreadable" };
  const name = `PMC${pmcid}`;
  if (value["pmcid"] !== name || value["version"] !== version) {
    return { kind: "skip", skip: "unreadable" };
  }
  if (flag(value["is_retracted"])) return { kind: "skip", skip: "retracted" };
  const prefix = `${name}.${version}/`;
  const media = value["media_urls"];
  const seen = new Set<string>();
  const docx: DocxFile[] = [];
  for (const url of Array.isArray(media) ? media : []) {
    const file = objectOf(url, prefix);
    if (file === null || !isDocxKey(file.key) || seen.has(file.key)) continue;
    seen.add(file.key);
    docx.push(file);
  }
  if (docx.length === 0) return { kind: "skip", skip: "no-docx" };
  const pmid = value["pmid"];
  const citation = text(value["citation"]);
  return {
    kind: "article",
    article: {
      pmcid: name,
      version,
      licenseCode: text(value["license_code"]),
      manuscript: flag(value["is_manuscript"]),
      retracted: false,
      openAccess: flag(value["is_pmc_openaccess"]),
      pmid: count(pmid, 1) ? pmid : null,
      doi: text(value["doi"]),
      mid: text(value["mid"]),
      citation: citation === null ? null : citation.slice(0, CITATION_LIMIT),
      xmlKey: objectOf(value["xml_url"], prefix)?.key ?? null,
      docx: docx.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)),
    },
  };
}

export function locatorsOf(
  article: Article,
  licenseUrl: string | null,
  inventoryDate: string,
): PmcLocator[] {
  return article.docx.map((file) => ({
    v: 1,
    key: file.key,
    pmcid: article.pmcid,
    version: article.version,
    md5: file.md5,
    license_code: article.licenseCode,
    license_url: licenseUrl,
    manuscript: article.manuscript,
    retracted: article.retracted,
    open_access: article.openAccess,
    pmid: article.pmid,
    doi: article.doi,
    mid: article.mid,
    citation: article.citation,
    inventory_date: inventoryDate,
  }));
}

export function candidateFor(locator: PmcLocator, accessed: string): Candidate<PmcLocator> {
  return {
    collection: COLLECTION,
    itemKey: locator.key,
    locator,
    sourceUrl: objectUrl(locator.key),
    provenanceUrl: `${ARTICLE_PAGE}${locator.pmcid}/`,
    filename: locator.key.slice(locator.key.indexOf("/") + 1),
    expected: { checksum: { algorithm: "md5", hex: locator.md5 } },
    license: licenseOf(locator, accessed),
  };
}

const isText = (value: unknown): value is string => typeof value === "string";
const isTextOrNull = (value: unknown): value is string | null => value === null || isText(value);

export function parseLocator(value: unknown): PmcLocator | null {
  if (!isRecord(value) || value["v"] !== 1) return null;
  const { key, pmcid, version, md5, license_code, license_url, pmid, doi, mid, citation } = value;
  const { manuscript, retracted, open_access, inventory_date } = value;
  if (!isText(pmcid) || !PMCID.test(pmcid) || !count(version, 1)) return null;
  if (!isText(key) || !key.startsWith(`${pmcid}.${version}/`) || !isDocxKey(key)) return null;
  if (!isText(md5) || !MD5.test(md5) || !isText(inventory_date) || !DATE.test(inventory_date)) {
    return null;
  }
  if (!isTextOrNull(license_code) || !isTextOrNull(license_url) || !isTextOrNull(doi)) return null;
  if (!isTextOrNull(mid) || !isTextOrNull(citation) || !(pmid === null || count(pmid, 1))) {
    return null;
  }
  if (typeof manuscript !== "boolean" || retracted !== false || typeof open_access !== "boolean") {
    return null;
  }
  return {
    v: 1,
    key,
    pmcid,
    version,
    md5,
    license_code,
    license_url,
    manuscript,
    retracted,
    open_access,
    pmid,
    doi,
    mid,
    citation,
    inventory_date,
  };
}

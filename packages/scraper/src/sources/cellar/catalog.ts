import { isRecord } from "@docx-corpus/shared/is-record";
import type { Candidate, License, Locator } from "../types";
import { CELLAR_RESOURCE, type Partition, type Row } from "./sparql";

export const COLLECTION = "docx";
export const ITEM_URL = "https://publications.europa.eu/resource/cellar/";

export const EU_REUSE: License = {
  id: "LicenseRef-EU-Reuse-2011-833",
  url: "https://eur-lex.europa.eu/eli/dec/2011/833/oj",
  attribution: "© European Union, https://eur-lex.europa.eu",
};

export const EESC_ONLY: License = {
  id: null,
  attribution:
    "EESC legal notice applies the Commission reuse policy and CC BY 4.0 to EU-owned content on its website; scope for EUR-Lex copies unconfirmed",
};

const UNKNOWN_LICENSE: License = { id: null };
const THIRD_PARTY_TYPES = new Set(["MEAS_NATION_IMPL"]);

export interface CellarLocator extends Locator {
  readonly v: 1;
  readonly work: string;
  readonly expression: string;
  readonly manifestation: string;
  readonly lang: string;
  readonly celex: string | null;
  readonly date: string;
  readonly resource_types: readonly string[];
  readonly agents: readonly string[];
  readonly stream_name: string | null;
  readonly size: number | null;
  readonly sha1: string | null;
  readonly modified: string | null;
}

export interface Cursor {
  partition: string;
  after: string;
}

const ITEM_KEY = /^([^./\s"\\]+)\.([^./\s"\\]+)\.([^./\s"\\]+)\/(DOC_\d+)$/;
const SHA1 = /^[0-9a-f]{40}$/;
const MONTH = /^(\d{4})-(\d{2})$/;
const FIRST_MONTH = { year: 2015, month: 1 };

const monthName = (year: number, month: number) => `${year}-${String(month).padStart(2, "0")}`;

export function partitionsAt(now: Date): Partition[] {
  const partitions: Partition[] = [{ name: "pre-2015", from: null, to: "2015-01-01" }];
  const lastYear = now.getUTCFullYear();
  const lastMonth = now.getUTCMonth() + 1;
  let { year, month } = FIRST_MONTH;
  while (year < lastYear || (year === lastYear && month <= lastMonth)) {
    const next = month === 12 ? { year: year + 1, month: 1 } : { year, month: month + 1 };
    const final = year === lastYear && month === lastMonth;
    partitions.push({
      name: monthName(year, month),
      from: `${monthName(year, month)}-01`,
      to: final ? null : `${monthName(next.year, next.month)}-01`,
    });
    ({ year, month } = next);
  }
  return partitions;
}

export const formatCursor = (cursor: Cursor): string => JSON.stringify(cursor);

export function parseCursor(value: string): Cursor | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const { partition, after } = parsed;
  if (typeof partition !== "string" || typeof after !== "string") return null;
  if (partition !== "pre-2015" && !MONTH.test(partition)) return null;
  if (after !== "" && !after.startsWith(CELLAR_RESOURCE)) return null;
  return { partition, after };
}

const lastSegment = (iri: string) => iri.slice(iri.lastIndexOf("/") + 1);

const words = (value: string | undefined): string[] =>
  [...new Set((value ?? "").split(/\s+/).filter((word) => word !== ""))].sort();

function count(value: string | undefined): number | null {
  if (value === undefined || !/^\d+$/.test(value)) return null;
  const n = Number(value);
  return Number.isSafeInteger(n) ? n : null;
}

const text = (value: string | undefined): string | null =>
  value === undefined || value === "" ? null : value;

export function licenseOf(locator: Pick<CellarLocator, "agents" | "resource_types">): License {
  if (locator.resource_types.some((type) => THIRD_PARTY_TYPES.has(type))) return UNKNOWN_LICENSE;
  if (locator.agents.includes("COM")) return EU_REUSE;
  return locator.agents.includes("EESC") ? EESC_ONLY : UNKNOWN_LICENSE;
}

export const itemKeyOf = (itemIri: string): string | null =>
  itemIri.startsWith(CELLAR_RESOURCE) && ITEM_KEY.test(itemIri.slice(CELLAR_RESOURCE.length))
    ? itemIri.slice(CELLAR_RESOURCE.length)
    : null;

export function candidateOf(row: Row): Candidate<CellarLocator> | null {
  const itemKey = itemKeyOf(row["item"] ?? "");
  const parts = itemKey === null ? null : ITEM_KEY.exec(itemKey);
  const date = row["date"];
  const lang = row["lang"];
  if (itemKey === null || parts === null || date === undefined || lang === undefined) return null;
  const [, work = "", expression = "", manifestation = ""] = parts;
  const sha1 = row["sha1"]?.toLowerCase();
  const locator: CellarLocator = {
    v: 1,
    work,
    expression: `${work}.${expression}`,
    manifestation: `${work}.${expression}.${manifestation}`,
    lang: lastSegment(lang),
    celex: text(row["celex"]),
    date: date.slice(0, 10),
    resource_types: words(row["rtypes"]),
    agents: words(row["agents"]),
    stream_name: text(row["name"]),
    size: count(row["size"]),
    sha1: sha1 !== undefined && SHA1.test(sha1) ? sha1 : null,
    modified: text(row["modified"]),
  };
  return candidateFor(itemKey, locator);
}

export function candidateFor(itemKey: string, locator: CellarLocator): Candidate<CellarLocator> {
  const expected: NonNullable<Candidate<CellarLocator>["expected"]> = {
    ...(locator.size === null ? {} : { sizeBytes: locator.size }),
    ...(locator.sha1 === null ? {} : { checksum: { algorithm: "sha1", hex: locator.sha1 } }),
  };
  return {
    collection: COLLECTION,
    itemKey,
    locator,
    sourceUrl: `${ITEM_URL}${itemKey}`,
    provenanceUrl: `${ITEM_URL}${locator.work}`,
    ...(locator.stream_name === null ? {} : { filename: locator.stream_name }),
    ...(Object.keys(expected).length === 0 ? {} : { expected }),
    license: licenseOf(locator),
  };
}

const isText = (value: unknown): value is string => typeof value === "string";
const isTextOrNull = (value: unknown): value is string | null => value === null || isText(value);

function isTextList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(isText);
}

export function parseLocator(value: unknown): CellarLocator | null {
  if (!isRecord(value) || value["v"] !== 1) return null;
  const {
    work,
    expression,
    manifestation,
    lang,
    celex,
    date,
    resource_types,
    agents,
    stream_name,
    size,
    sha1,
    modified,
  } = value;
  if (!isText(work) || !isText(expression) || !isText(manifestation)) return null;
  if (!isText(lang) || !isText(date) || !isTextOrNull(celex)) return null;
  if (!isTextList(resource_types) || !isTextList(agents)) return null;
  if (!isTextOrNull(stream_name) || !isTextOrNull(sha1) || !isTextOrNull(modified)) return null;
  if (size !== null && !(typeof size === "number" && Number.isSafeInteger(size) && size >= 0)) {
    return null;
  }
  return {
    v: 1,
    work,
    expression,
    manifestation,
    lang,
    celex,
    date,
    resource_types,
    agents,
    stream_name,
    size,
    sha1,
    modified,
  };
}

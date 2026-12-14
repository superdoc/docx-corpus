import { isRecord } from "@docx-corpus/shared/is-record";
import type { Candidate, Checksum, License, Locator } from "../types";

export const HOST = "archive.org";
export const ORIGIN = `https://${HOST}`;

export const COLLECTIONS = ["cc", "all"] as const;
export type Collection = (typeof COLLECTIONS)[number];

export const isCollection = (value: string): value is Collection =>
  COLLECTIONS.some((collection) => collection === value);

const WORD_DOCUMENTS = 'format:"Word Document"';

export const QUERIES: Readonly<Record<Collection, string>> = {
  cc: `${WORD_DOCUMENTS} AND licenseurl:*`,
  all: WORD_DOCUMENTS,
};

export interface ArchiveLocator extends Locator {
  readonly v: 1;
  readonly identifier: string;
  readonly file: string;
  readonly size: number;
  readonly md5: string | null;
  readonly sha1: string | null;
  readonly mtime: number | null;
  readonly licenseurl: string | null;
  readonly publicdate: string | null;
  readonly collections: readonly string[];
}

export interface ScrapeItem {
  identifier: string;
  licenseurl: string | null;
  publicdate: string | null;
}

export interface Cursor {
  page: string | null;
  last: string | null;
}

const IDENTIFIER = /^[A-Za-z0-9][\w.-]*$/;
const MD5 = /^[0-9a-f]{32}$/;
const SHA1 = /^[0-9a-f]{40}$/;
const DIGITS = /^\d+$/;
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
const PUBLISHABLE = /^(?:CC0-1\.0|CC-PDM-1\.0|CC-PDDC|CC-BY(?:-SA)?-\d\.\d(?:-[A-Z]+)?)$/;

export const isIdentifier = (value: string): boolean => IDENTIFIER.test(value);

function texts(value: unknown): string[] {
  const values = Array.isArray(value) ? value : [value];
  return values.flatMap((entry) =>
    typeof entry === "string" && entry.trim() !== "" ? [entry.trim()] : [],
  );
}

export function licenseUrlOf(value: unknown): string | null {
  const distinct = [...new Set(texts(value))];
  return distinct.length === 0 ? null : distinct.join(", ");
}

export const isCreativeCommons = (licenseurl: string | null): boolean =>
  licenseurl !== null && /creativecommons\.org/i.test(licenseurl);

export const belongsTo = (collection: Collection, item: ScrapeItem): boolean =>
  isCreativeCommons(item.licenseurl) === (collection === "cc");

export function scrapeItemOf(value: unknown): ScrapeItem | null {
  if (!isRecord(value)) return null;
  const { identifier, publicdate } = value;
  if (typeof identifier !== "string" || !isIdentifier(identifier)) return null;
  return {
    identifier,
    licenseurl: licenseUrlOf(value["licenseurl"]),
    publicdate: typeof publicdate === "string" && publicdate !== "" ? publicdate : null,
  };
}

function canonicalLicense(licenseurl: string): { id: string; url: string } | null {
  const parsed = URL.parse(licenseurl);
  if (parsed === null || !/^https?:$/.test(parsed.protocol)) return null;
  if (parsed.hostname.toLowerCase().replace(/^www\./, "") !== "creativecommons.org") return null;
  const path = parsed.pathname
    .toLowerCase()
    .replace(/\/+$/, "")
    .replace(/\/(?:deed|legalcode)(?:\.[a-z_-]+)?$/, "")
    .replace(/\/+$/, "");
  const by = /^\/licenses\/(by|by-sa)\/(\d\.\d)(?:\/([a-z]+))?$/.exec(path);
  if (by !== null) {
    const [, kind = "", version = "", port] = by;
    if (port === undefined) {
      if (!CC_VERSIONS.has(version)) return null;
      return {
        id: `CC-${kind.toUpperCase()}-${version}`,
        url: `https://creativecommons.org/licenses/${kind}/${version}/`,
      };
    }
    const id = `CC-${kind.toUpperCase()}-${version}-${port.toUpperCase()}`;
    if (!CC_PORTS.has(id)) return null;
    return { id, url: `https://creativecommons.org/licenses/${kind}/${version}/${port}/` };
  }
  if (path === "/licenses/publicdomain") {
    return { id: "CC-PDDC", url: "https://creativecommons.org/licenses/publicdomain/" };
  }
  if (path === "/publicdomain/zero/1.0") {
    return { id: "CC0-1.0", url: "https://creativecommons.org/publicdomain/zero/1.0/" };
  }
  if (path === "/publicdomain/mark/1.0") {
    return { id: "CC-PDM-1.0", url: "https://creativecommons.org/publicdomain/mark/1.0/" };
  }
  return null;
}

export function licenseOf(licenseurl: string | null, attribution: string | null): License {
  const credit = attribution === null ? {} : { attribution };
  if (licenseurl === null) return { id: null, ...credit };
  const known = /[\s,]/.test(licenseurl) ? null : canonicalLicense(licenseurl);
  if (known !== null) return { ...known, ...credit };
  return /^https?:\/\//i.test(licenseurl)
    ? { id: null, url: licenseurl, ...credit }
    : { id: null, ...credit };
}

export function isPublishable(license: License | undefined): boolean {
  const id = license?.id;
  return typeof id === "string" && PUBLISHABLE.test(id);
}

const encodePath = (file: string): string => file.split("/").map(encodeURIComponent).join("/");

export const downloadUrl = (identifier: string, file: string): string =>
  `${ORIGIN}/download/${identifier}/${encodePath(file)}`;

export const detailsUrl = (identifier: string): string => `${ORIGIN}/details/${identifier}`;

export const metadataUrl = (identifier: string): string => `${ORIGIN}/metadata/${identifier}`;

export function attributionOf(metadata: Record<string, unknown>, identifier: string): string {
  const creators = texts(metadata["creator"]).join("; ");
  const title = texts(metadata["title"])[0];
  return [
    creators,
    title === undefined ? "" : `"${title}"`,
    `Internet Archive, ${detailsUrl(identifier)}`,
  ]
    .filter((part) => part !== "")
    .join(", ");
}

const isTrue = (value: unknown): boolean => value === true || value === "true";

function count(value: unknown): number | null {
  if (typeof value === "number") return Number.isSafeInteger(value) && value >= 0 ? value : null;
  if (typeof value !== "string" || !DIGITS.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function digest(value: unknown, pattern: RegExp): string | null {
  const hex = typeof value === "string" ? value.toLowerCase() : "";
  return pattern.test(hex) ? hex : null;
}

function isFileName(name: string): boolean {
  if (name.startsWith("/") || name.length > 1024) return false;
  return name.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

interface OriginalDocx {
  name: string;
  size: number;
  md5: string | null;
  sha1: string | null;
  mtime: number | null;
}

function originalDocx(file: unknown): OriginalDocx | null {
  if (!isRecord(file)) return null;
  const { name } = file;
  if (typeof name !== "string" || !isFileName(name)) return null;
  if (file["source"] !== "original" || !name.toLowerCase().endsWith(".docx")) return null;
  if (isTrue(file["private"])) return null;
  const size = count(file["size"]);
  if (size === null) return null;
  return {
    name,
    size,
    md5: digest(file["md5"], MD5),
    sha1: digest(file["sha1"], SHA1),
    mtime: count(file["mtime"]),
  };
}

export function isWithheld(item: Record<string, unknown>, metadata: Record<string, unknown>) {
  return isTrue(item["is_dark"]) || isTrue(metadata["access-restricted-item"]);
}

function checksumOf({ md5, sha1 }: Pick<OriginalDocx, "md5" | "sha1">): Checksum | null {
  if (md5 !== null) return { algorithm: "md5", hex: md5 };
  return sha1 === null ? null : { algorithm: "sha1", hex: sha1 };
}

export function candidatesOf(
  collection: Collection,
  listed: ScrapeItem,
  item: unknown,
): Candidate<ArchiveLocator>[] {
  if (!isRecord(item) || !isRecord(item["metadata"]) || !Array.isArray(item["files"])) return [];
  const metadata = item["metadata"];
  const { identifier } = listed;
  if (metadata["identifier"] !== identifier || isWithheld(item, metadata)) return [];
  const licenseurl = licenseUrlOf(metadata["licenseurl"]);
  const license = licenseOf(licenseurl, attributionOf(metadata, identifier));
  const publicdate = listed.publicdate ?? texts(metadata["publicdate"])[0] ?? null;
  const collections = texts(metadata["collection"]);
  const seen = new Set<string>();
  return item["files"].flatMap((file): Candidate<ArchiveLocator>[] => {
    const docx = originalDocx(file);
    if (docx === null || seen.has(docx.name)) return [];
    seen.add(docx.name);
    const locator: ArchiveLocator = {
      v: 1,
      identifier,
      file: docx.name,
      size: docx.size,
      md5: docx.md5,
      sha1: docx.sha1,
      mtime: docx.mtime,
      licenseurl,
      publicdate,
      collections,
    };
    const checksum = checksumOf(docx);
    return [
      {
        collection,
        itemKey: `${identifier}/${docx.name}`,
        locator,
        sourceUrl: downloadUrl(identifier, docx.name),
        provenanceUrl: detailsUrl(identifier),
        filename: docx.name.split("/").at(-1) ?? docx.name,
        expected: { sizeBytes: docx.size, ...(checksum === null ? {} : { checksum }) },
        license,
      },
    ];
  });
}

const isText = (value: unknown): value is string => typeof value === "string" && value !== "";
const isTextOrNull = (value: unknown): value is string | null => value === null || isText(value);
const isCountOrNull = (value: unknown): value is number | null =>
  value === null || (typeof value === "number" && Number.isSafeInteger(value) && value >= 0);

export function parseLocator(value: unknown): ArchiveLocator | null {
  if (!isRecord(value) || value["v"] !== 1) return null;
  const { identifier, file, size, md5, sha1, mtime, licenseurl, publicdate, collections } = value;
  if (!isText(identifier) || !isIdentifier(identifier)) return null;
  if (!isText(file) || !isFileName(file)) return null;
  if (typeof size !== "number" || !isCountOrNull(size) || !isCountOrNull(mtime)) return null;
  if (md5 !== null && !(typeof md5 === "string" && MD5.test(md5))) return null;
  if (sha1 !== null && !(typeof sha1 === "string" && SHA1.test(sha1))) return null;
  if (!isTextOrNull(licenseurl) || !isTextOrNull(publicdate)) return null;
  if (!Array.isArray(collections) || !collections.every(isText)) return null;
  return {
    v: 1,
    identifier,
    file,
    size,
    md5,
    sha1,
    mtime,
    licenseurl,
    publicdate,
    collections,
  };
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
  const { page, last } = parsed;
  if (!isTextOrNull(page) || !isTextOrNull(last)) return null;
  return { page, last };
}

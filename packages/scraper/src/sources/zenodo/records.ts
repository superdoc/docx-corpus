import { isRecord } from "@docx-corpus/shared/is-record";
import type { Candidate, License, Locator } from "../types";

export const COLLECTION = "records";
export const API = "https://zenodo.org/api";
export const RECORD_PAGE = "https://zenodo.org/records/";

export type Right = {
  readonly id: string | null;
  readonly title: string | null;
  readonly url: string | null;
};

export type Snapshot = {
  readonly version_id: string;
  readonly created: string;
};

export interface ZenodoLocator extends Locator {
  readonly v: 1;
  readonly recid: string;
  readonly parent_id: string;
  readonly file_id: string;
  readonly key: string;
  readonly size: number;
  readonly md5: string;
  readonly mimetype: string | null;
  readonly url: string;
  readonly doi: string | null;
  readonly is_latest: boolean;
  readonly rights: readonly Right[];
  readonly access: string;
  readonly snapshot: Snapshot;
}

export type Skip =
  | "unreadable"
  | "unpublished"
  | "deleted"
  | "restricted"
  | "embargoed"
  | "old-version"
  | "no-docx";

export type Reading = { kind: "docx"; locators: ZenodoLocator[] } | { kind: "skip"; skip: Skip };

const MD5 = /^[0-9a-f]{32}$/;
const ID = /^\d+$/;
const TITLE_LIMIT = 200;

const text = (value: unknown): string | null =>
  typeof value === "string" && value !== "" ? value : null;

const id = (value: unknown): string | null => {
  const raw = typeof value === "number" && Number.isSafeInteger(value) ? String(value) : value;
  return typeof raw === "string" && ID.test(raw) ? raw : null;
};

const field = (value: unknown, name: string): unknown =>
  isRecord(value) ? value[name] : undefined;

export const contentUrl = (recid: string, key: string): string =>
  `${API}/records/${recid}/files/${encodeURIComponent(key)}/content`;

export const isDocxKey = (key: string): boolean => key.toLowerCase().endsWith(".docx");

function rightOf(value: unknown): Right {
  const title = text(field(field(value, "title"), "en"));
  return {
    id: text(field(value, "id"))?.toLowerCase() ?? null,
    title: title === null ? null : title.slice(0, TITLE_LIMIT),
    url: text(field(field(value, "props"), "url")) ?? text(field(value, "link")),
  };
}

function entriesOf(files: unknown): unknown[] {
  const entries = field(files, "entries");
  if (Array.isArray(entries)) return entries;
  return isRecord(entries) ? Object.values(entries) : [];
}

function skipOf(record: Record<string, unknown>): Skip | null {
  const access = record["access"];
  if (record["is_published"] === false || record["is_draft"] === true) return "unpublished";
  const status = record["status"];
  if (status !== undefined && status !== "published") return "unpublished";
  if (field(record["deletion_status"], "is_deleted") === true) return "deleted";
  if (field(access, "record") !== "public" || field(access, "files") !== "public") {
    return field(field(access, "embargo"), "active") === true ? "embargoed" : "restricted";
  }
  if (field(field(access, "embargo"), "active") === true) return "embargoed";
  if (field(record["files"], "enabled") === false) return "restricted";
  if (field(record["versions"], "is_latest") !== true) return "old-version";
  return null;
}

export function readRecord(value: unknown, snapshot: Snapshot): Reading {
  if (!isRecord(value)) return { kind: "skip", skip: "unreadable" };
  const recid = id(value["id"]);
  const parentId = id(field(value["parent"], "id"));
  if (recid === null || parentId === null) return { kind: "skip", skip: "unreadable" };
  const skip = skipOf(value);
  if (skip !== null) return { kind: "skip", skip };
  const rightsValue = field(value["metadata"], "rights");
  const rights = Array.isArray(rightsValue) ? rightsValue.map(rightOf) : [];
  const doi = text(field(field(value["pids"], "doi"), "identifier"));
  const access = text(field(value["access"], "status")) ?? "open";
  const locators: ZenodoLocator[] = [];
  for (const entry of entriesOf(value["files"])) {
    const key = text(field(entry, "key"));
    const fileId = text(field(entry, "id")) ?? text(field(entry, "file_id"));
    const size = field(entry, "size");
    const md5 = text(field(entry, "checksum"))?.replace(/^md5:/, "").toLowerCase() ?? "";
    if (key === null || fileId === null || !isDocxKey(key)) continue;
    if (field(field(entry, "access"), "hidden") === true) continue;
    if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) continue;
    if (!MD5.test(md5)) continue;
    locators.push({
      v: 1,
      recid,
      parent_id: parentId,
      file_id: fileId,
      key,
      size,
      md5,
      mimetype: text(field(entry, "mimetype")),
      url: contentUrl(recid, key),
      doi,
      is_latest: true,
      rights,
      access,
      snapshot,
    });
  }
  return locators.length === 0
    ? { kind: "skip", skip: "no-docx" }
    : { kind: "docx", locators: locators.sort((a, b) => (a.key < b.key ? -1 : 1)) };
}

const CREATIVE_COMMONS = /^cc-by(?:-sa)?-(\d\.\d)(-[a-z]{2,3})?$/;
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

const OPEN_LICENSES: Readonly<Record<string, string>> = {
  "cc0-1.0": "CC0-1.0",
  "cc-pddc": "CC-PDDC",
  "pddl-1.0": "PDDL-1.0",
  "odc-by-1.0": "ODC-By-1.0",
  "odbl-1.0": "ODbL-1.0",
  mit: "MIT",
  "mit-0": "MIT-0",
  isc: "ISC",
  "0bsd": "0BSD",
  "bsd-2-clause": "BSD-2-Clause",
  "bsd-3-clause": "BSD-3-Clause",
  "apache-2.0": "Apache-2.0",
  "mpl-2.0": "MPL-2.0",
  "epl-2.0": "EPL-2.0",
  "eupl-1.1": "EUPL-1.1",
  "eupl-1.2": "EUPL-1.2",
  "artistic-2.0": "Artistic-2.0",
  zlib: "Zlib",
  unlicense: "Unlicense",
  "gpl-2.0": "GPL-2.0-only",
  "gpl-2.0-only": "GPL-2.0-only",
  "gpl-2.0-or-later": "GPL-2.0-or-later",
  "gpl-3.0": "GPL-3.0-only",
  "gpl-3.0-only": "GPL-3.0-only",
  "gpl-3.0-or-later": "GPL-3.0-or-later",
  "lgpl-2.1-only": "LGPL-2.1-only",
  "lgpl-2.1-or-later": "LGPL-2.1-or-later",
  "lgpl-3.0-only": "LGPL-3.0-only",
  "lgpl-3.0-or-later": "LGPL-3.0-or-later",
  "agpl-3.0-only": "AGPL-3.0-only",
  "agpl-3.0-or-later": "AGPL-3.0-or-later",
};

export function spdxOf(zenodoId: string | null): string | null {
  if (zenodoId === null) return null;
  const lower = zenodoId.toLowerCase();
  const cc = CREATIVE_COMMONS.exec(lower);
  if (cc !== null) {
    const spdx = lower.toUpperCase();
    const known = cc[2] === undefined ? CC_VERSIONS.has(cc[1] ?? "") : CC_PORTS.has(spdx);
    return known ? spdx : null;
  }
  return Object.hasOwn(OPEN_LICENSES, lower) ? (OPEN_LICENSES[lower] ?? null) : null;
}

export function licenseOf(rights: readonly Right[]): License {
  const url = rights.length === 1 ? rights[0]?.url : null;
  const withUrl = url === null || url === undefined ? {} : { url };
  const spdx = rights.map((right) => spdxOf(right.id));
  if (spdx.length === 0 || spdx.some((value) => value === null)) return { id: null, ...withUrl };
  return { id: [...new Set(spdx)].join(" AND "), ...withUrl };
}

export function candidateFor(locator: ZenodoLocator): Candidate<ZenodoLocator> {
  return {
    collection: COLLECTION,
    itemKey: `${locator.recid}:${locator.file_id}`,
    locator,
    sourceUrl: locator.url,
    provenanceUrl: `${RECORD_PAGE}${locator.recid}`,
    filename: locator.key,
    expected: { sizeBytes: locator.size, checksum: { algorithm: "md5", hex: locator.md5 } },
    license: licenseOf(locator.rights),
  };
}

const isText = (value: unknown): value is string => typeof value === "string";
const isTextOrNull = (value: unknown): value is string | null => value === null || isText(value);

function parseRight(value: unknown): Right | null {
  if (!isRecord(value)) return null;
  const { id: rightId, title, url } = value;
  if (!isTextOrNull(rightId) || !isTextOrNull(title) || !isTextOrNull(url)) return null;
  return { id: rightId, title, url };
}

function parseSnapshot(value: unknown): Snapshot | null {
  if (!isRecord(value)) return null;
  const { version_id, created } = value;
  return isText(version_id) && isText(created) ? { version_id, created } : null;
}

export function parseLocator(value: unknown): ZenodoLocator | null {
  if (!isRecord(value) || value["v"] !== 1) return null;
  const { recid, parent_id, file_id, key, size, md5, mimetype, url, doi, is_latest, access } =
    value;
  if (!isText(recid) || !ID.test(recid) || !isText(parent_id) || !ID.test(parent_id)) return null;
  if (!isText(file_id) || !isText(key) || !isText(md5) || !MD5.test(md5)) return null;
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) return null;
  if (!isTextOrNull(mimetype) || !isText(url) || !isTextOrNull(doi) || !isText(access)) {
    return null;
  }
  if (is_latest !== true || !Array.isArray(value["rights"])) return null;
  const rights = value["rights"].map(parseRight);
  const snapshot = parseSnapshot(value["snapshot"]);
  if (snapshot === null || !rights.every((right) => right !== null)) return null;
  return {
    v: 1,
    recid,
    parent_id,
    file_id,
    key,
    size,
    md5,
    mimetype,
    url,
    doi,
    is_latest,
    rights,
    access,
    snapshot,
  };
}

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

const OPEN_CONTENT_LICENSES = [
  "CC0-1.0",
  "CC-PDDC",
  "PDDL-1.0",
  "ODC-By-1.0",
  "ODbL-1.0",
  "OGL-Canada-2.0",
  "OGL-UK-2.0",
  "OGL-UK-3.0",
  "LAL-1.3",
  "GFDL-1.3-no-invariants-only",
  "GFDL-1.3-no-invariants-or-later",
];

const OSI_APPROVED = [
  "0BSD",
  "AAL",
  "AFL-1.1",
  "AFL-1.2",
  "AFL-2.0",
  "AFL-2.1",
  "AFL-3.0",
  "AGPL-3.0-only",
  "AGPL-3.0-or-later",
  "Apache-1.1",
  "Apache-2.0",
  "APL-1.0",
  "APSL-1.0",
  "APSL-1.1",
  "APSL-1.2",
  "APSL-2.0",
  "Artistic-1.0",
  "Artistic-1.0-cl8",
  "Artistic-1.0-Perl",
  "Artistic-2.0",
  "BlueOak-1.0.0",
  "BSD-1-Clause",
  "BSD-2-Clause",
  "BSD-2-Clause-Patent",
  "BSD-3-Clause",
  "BSD-3-Clause-LBNL",
  "BSD-3-Clause-Open-MPI",
  "BSL-1.0",
  "CAL-1.0",
  "CAL-1.0-Combined-Work-Exception",
  "CATOSL-1.1",
  "CDDL-1.0",
  "CDDL-1.1",
  "CECILL-2.1",
  "CERN-OHL-P-2.0",
  "CERN-OHL-S-2.0",
  "CERN-OHL-W-2.0",
  "CNRI-Python",
  "CNRI-Python-GPL-Compatible",
  "CPAL-1.0",
  "CPL-1.0",
  "CUA-OPL-1.0",
  "curl",
  "ECL-1.0",
  "ECL-2.0",
  "EFL-1.0",
  "EFL-2.0",
  "Entessa",
  "EPL-1.0",
  "EPL-2.0",
  "EUDatagrid",
  "EUPL-1.1",
  "EUPL-1.2",
  "Fair",
  "Frameworx-1.0",
  "GPL-2.0-only",
  "GPL-2.0-or-later",
  "GPL-3.0-only",
  "GPL-3.0-or-later",
  "HPND",
  "ICU",
  "Intel",
  "IPA",
  "IPL-1.0",
  "ISC",
  "LGPL-2.0-only",
  "LGPL-2.0-or-later",
  "LGPL-2.1-only",
  "LGPL-2.1-or-later",
  "LGPL-3.0-only",
  "LGPL-3.0-or-later",
  "LiLiQ-P-1.1",
  "LiLiQ-R-1.1",
  "LiLiQ-Rplus-1.1",
  "LPL-1.0",
  "LPL-1.02",
  "LPPL-1.3c",
  "MirOS",
  "MIT",
  "MIT-0",
  "Motosoto",
  "MPL-1.0",
  "MPL-1.1",
  "MPL-2.0",
  "MPL-2.0-no-copyleft-exception",
  "MS-PL",
  "MS-RL",
  "MulanPSL-2.0",
  "Multics",
  "NASA-1.3",
  "Naumen",
  "NCSA",
  "NGPL",
  "Nokia",
  "NPOSL-3.0",
  "NTP",
  "OCLC-2.0",
  "OFL-1.1",
  "OFL-1.1-no-RFN",
  "OFL-1.1-RFN",
  "OGTSL",
  "OLDAP-2.8",
  "OSET-PL-2.1",
  "OSL-1.0",
  "OSL-2.0",
  "OSL-2.1",
  "OSL-3.0",
  "PHP-3.0",
  "PHP-3.01",
  "PostgreSQL",
  "Python-2.0",
  "QPL-1.0",
  "RPL-1.1",
  "RPL-1.5",
  "RPSL-1.0",
  "RSCPL",
  "SimPL-2.0",
  "SISSL",
  "Sleepycat",
  "SPL-1.0",
  "UCL-1.0",
  "Unicode-DFS-2016",
  "Unlicense",
  "UPL-1.0",
  "VSL-1.0",
  "W3C",
  "W3C-20150513",
  "Watcom-1.0",
  "Xnet",
  "Zlib",
  "ZPL-2.0",
  "ZPL-2.1",
];

const ZENODO_IDS: Readonly<Record<string, string>> = {
  "gpl-2.0": "GPL-2.0-only",
  "gpl-3.0": "GPL-3.0-only",
  "lgpl-2.1": "LGPL-2.1-only",
  "lgpl-3.0": "LGPL-3.0-only",
  "agpl-3.0": "AGPL-3.0-only",
  qtpl: "QPL-1.0",
  "lucent-plan9": "LPL-1.0",
  wxwindows: "LGPL-2.0-or-later WITH WxWindows-exception-3.1",
};

const OPEN_LICENSES: ReadonlyMap<string, string> = new Map([
  ...[...OPEN_CONTENT_LICENSES, ...OSI_APPROVED].map((id): [string, string] => [
    id.toLowerCase(),
    id,
  ]),
  ...Object.entries(ZENODO_IDS),
]);

export function spdxOf(zenodoId: string | null): string | null {
  if (zenodoId === null) return null;
  const lower = zenodoId.toLowerCase();
  const cc = CREATIVE_COMMONS.exec(lower);
  if (cc !== null) {
    const spdx = lower.toUpperCase();
    const known = cc[2] === undefined ? CC_VERSIONS.has(cc[1] ?? "") : CC_PORTS.has(spdx);
    return known ? spdx : null;
  }
  return OPEN_LICENSES.get(lower) ?? null;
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

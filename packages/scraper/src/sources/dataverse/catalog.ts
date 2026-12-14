import { isRecord } from "@docx-corpus/shared/is-record";
import type { Candidate, License, Locator } from "../types";

export const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
export const OTHER_LICENSES = "(other)";

export const LICENSE_LABELS = [
  "CC0 1.0",
  "CC BY 4.0",
  "CC BY-SA 4.0",
  "CC BY-NC 4.0",
  "CC BY-NC-SA 4.0",
  "CC BY-NC-ND 4.0",
  "CC BY-ND 4.0",
  "Custom Terms",
  "MIT",
  "PDDL-1.0",
  "ODC-By 1.0",
  "ODbL 1.0",
  "OGL UK 3.0",
] as const;

export interface DataverseLocator extends Locator {
  readonly v: 1;
  readonly host: string;
  readonly file_id: string;
  readonly file_pid: string | null;
  readonly dataset_pid: string;
  readonly version: string | null;
  readonly name: string;
  readonly size: number;
  readonly md5: string | null;
  readonly license: string | null;
}

export interface Partition {
  name: string;
  license: string | null;
  filter: string;
}

export interface Cursor {
  partition: string;
  start: number;
}

const FILE_ID = /^\d+$/;
const MD5 = /^[0-9a-f]{32}$/;
const VERSION = /, V(\d+(?:\.\d+)?)(?=,|$)/g;
const CC_BY = /^CC BY(-SA)? (\d+\.\d+)$/;
const OPEN_LICENSES: ReadonlyMap<string, { id: string; url: string }> = new Map([
  ["CC0 1.0", { id: "CC0-1.0", url: "https://creativecommons.org/publicdomain/zero/1.0/" }],
  ["MIT", { id: "MIT", url: "https://opensource.org/license/MIT" }],
  ["PDDL-1.0", { id: "PDDL-1.0", url: "https://opendatacommons.org/licenses/pddl/1-0/" }],
  ["ODC-By 1.0", { id: "ODC-By-1.0", url: "https://opendatacommons.org/licenses/by/1-0/" }],
  ["ODbL 1.0", { id: "ODbL-1.0", url: "https://opendatacommons.org/licenses/odbl/1-0/" }],
  [
    "OGL UK 3.0",
    {
      id: "OGL-UK-3.0",
      url: "https://www.nationalarchives.gov.uk/doc/open-government-licence/version/3/",
    },
  ],
]);
const OPEN_IDS: ReadonlySet<string> = new Set([...OPEN_LICENSES.values()].map(({ id }) => id));
const PUBLISHABLE_CC_BY = /^CC-BY(?:-SA)?-\d+\.\d+$/;

export const phrase = (value: string): string =>
  `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;

export function partitionsOf(labels: readonly string[]): Partition[] {
  const named = labels.map((label) => ({
    name: label,
    license: label,
    filter: `license:${phrase(label)}`,
  }));
  return [
    ...named,
    {
      name: OTHER_LICENSES,
      license: null,
      filter: `-license:(${labels.map(phrase).join(" OR ")})`,
    },
  ];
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
  const { partition, start } = parsed;
  if (typeof partition !== "string" || typeof start !== "number") return null;
  return Number.isSafeInteger(start) && start >= 0 ? { partition, start } : null;
}

export const accessUrl = (host: string, fileId: string): string =>
  `https://${host}/api/access/datafile/${fileId}`;

export function datasetUrl(host: string, datasetPid: string): string {
  const url = new URL(`https://${host}/dataset.xhtml`);
  url.searchParams.set("persistentId", datasetPid);
  return url.toString();
}

export function licenseOf(label: string | null, citation: string | null): License {
  const attribution = citation === null ? {} : { attribution: citation };
  const open = label === null ? undefined : OPEN_LICENSES.get(label);
  if (open !== undefined) return { ...open, ...attribution };
  const by = label === null ? null : CC_BY.exec(label);
  if (by === null) return { id: null, ...attribution };
  const [, shareAlike = "", version = ""] = by;
  return {
    id: `CC-BY${shareAlike}-${version}`,
    url: `https://creativecommons.org/licenses/by${shareAlike.toLowerCase()}/${version}/`,
    ...attribution,
  };
}

export function isPublishable(license: License | undefined): boolean {
  const id = license?.id;
  return typeof id === "string" && (OPEN_IDS.has(id) || PUBLISHABLE_CC_BY.test(id));
}

export function versionOf(citation: string): string | null {
  return [...citation.matchAll(VERSION)].at(-1)?.[1] ?? null;
}

const text = (value: unknown): string | null =>
  typeof value === "string" && value !== "" ? value : null;

function md5Of(hit: Record<string, unknown>): string | null {
  const { checksum } = hit;
  const declared =
    isRecord(checksum) && checksum["type"] === "MD5" ? checksum["value"] : hit["md5"];
  const hex = typeof declared === "string" ? declared.toLowerCase() : "";
  return MD5.test(hex) ? hex : null;
}

function fileIdOf(value: unknown): string | null {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return String(value);
  return typeof value === "string" && FILE_ID.test(value) ? value : null;
}

const isPublished = (statuses: unknown): boolean =>
  Array.isArray(statuses) && statuses.includes("Published");

export function candidateOf(
  hit: unknown,
  license: string | null,
  host: string,
): Candidate<DataverseLocator> | null {
  if (!isRecord(hit) || hit["type"] !== "file" || hit["file_content_type"] !== DOCX_MIME) {
    return null;
  }
  const fileId = fileIdOf(hit["file_id"]);
  if (fileId === null || hit["restricted"] !== false || !isPublished(hit["publicationStatuses"])) {
    return null;
  }
  const url = accessUrl(host, fileId);
  const datasetPid = text(hit["dataset_persistent_id"]);
  const name = text(hit["name"]);
  const size = hit["size_in_bytes"];
  if (hit["url"] !== url || datasetPid === null || name === null) return null;
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) return null;
  const citation = text(hit["dataset_citation"]);
  const locator: DataverseLocator = {
    v: 1,
    host,
    file_id: fileId,
    file_pid: text(hit["file_persistent_id"]),
    dataset_pid: datasetPid,
    version: citation === null ? null : versionOf(citation),
    name,
    size,
    md5: md5Of(hit),
    license,
  };
  return {
    collection: host,
    itemKey: fileId,
    locator,
    sourceUrl: url,
    provenanceUrl: datasetUrl(host, datasetPid),
    filename: name,
    expected: {
      sizeBytes: size,
      ...(locator.md5 === null ? {} : { checksum: { algorithm: "md5", hex: locator.md5 } }),
    },
    license: licenseOf(license, citation),
  };
}

const isText = (value: unknown): value is string => typeof value === "string" && value !== "";
const isTextOrNull = (value: unknown): value is string | null => value === null || isText(value);

export function parseLocator(value: unknown): DataverseLocator | null {
  if (!isRecord(value) || value["v"] !== 1) return null;
  const { host, file_id, file_pid, dataset_pid, version, name, size, md5, license } = value;
  if (!isText(host) || !isText(file_id) || !FILE_ID.test(file_id)) return null;
  if (!isText(dataset_pid) || !isText(name)) return null;
  if (!isTextOrNull(file_pid) || !isTextOrNull(version) || !isTextOrNull(license)) return null;
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) return null;
  if (md5 !== null && !(typeof md5 === "string" && MD5.test(md5))) return null;
  return { v: 1, host, file_id, file_pid, dataset_pid, version, name, size, md5, license };
}

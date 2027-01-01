import { createHash } from "node:crypto";
import { crc32, createInflateRaw, inflateRawSync } from "node:zlib";
import { INVALID_DOCX, type InvalidDocx } from "@docx-corpus/shared/failure-reasons";

export { INVALID_DOCX };

export const COMMON_CRAWL_TRUNCATION_BYTES = 5 * 1024 * 1024;

export const MAX_INFLATED_BYTES = 512 * 1024 * 1024;

export interface ArchiveProfile {
  name: string;
  truncationCapBytes?: number;
}

export const GENERIC_ARCHIVE: ArchiveProfile = { name: "the archive" };

export const COMMON_CRAWL: ArchiveProfile = {
  name: "Common Crawl",
  truncationCapBytes: COMMON_CRAWL_TRUNCATION_BYTES,
};

const LOCAL_HEADER = 0x04034b50;
const CENTRAL_HEADER = 0x02014b50;
const END_OF_CENTRAL_DIRECTORY = 0x06054b50;
const ZIP64_END_OF_CENTRAL_DIRECTORY = 0x06064b50;
const ZIP64_LOCATOR = 0x07064b50;
const END_LENGTH = 22;
const ZIP64_LOCATOR_LENGTH = 20;
const MAX_COMMENT_LENGTH = 0xffff;
const MAX_END_RECORDS_TRIED = 16;
const ZIP64_EXTRA = 0x0001;

const MAX_PADDED_BYTES = 2;

export const REPAIR_KINDS = ["trimmed_appended_bytes", "padded_end_record"] as const;

export type RepairKind = (typeof REPAIR_KINDS)[number];

export interface Repair {
  kind: RepairKind;
  bytes: number;
}

export type ValidationResult =
  | { isValid: true; repair?: Repair }
  | { isValid: false; code: InvalidDocx; error: string };

interface ZipEntry {
  name: string;
  flags: number;
  method: number;
  crc: number;
  compressedSize: number;
  uncompressedSize: number;
  localOffset: number;
}

class ZipError extends Error {}

const invalid = (code: InvalidDocx, detail = ""): ValidationResult => ({
  isValid: false,
  code,
  error: INVALID_DOCX[code] + detail,
});

const viewOf = (data: Uint8Array) => new DataView(data.buffer, data.byteOffset, data.byteLength);

export async function validateDocx(
  data: Uint8Array,
  { archive = GENERIC_ARCHIVE }: { archive?: ArchiveProfile } = {},
): Promise<ValidationResult> {
  if (data.length < 100) return invalid("invalid_too_small");
  const view = viewOf(data);
  if (view.getUint32(0, true) !== LOCAL_HEADER) return invalid("invalid_not_zip");

  const nearest = findEndOfCentralDirectory(view);
  const asServed = await checkArchive(data, nearest, archive);
  if (asServed.isValid) return asServed;
  const missing = await bytesMissingFromEndRecord(data, archive);
  if (missing !== null)
    return { isValid: true, repair: { kind: "padded_end_record", bytes: missing } };
  const located = locateArchive(data);
  if (located === null || (located.end === nearest && located.length === data.length)) {
    return asServed;
  }
  const kept = await checkArchive(data.subarray(0, located.length), located.end, archive);
  if (!kept.isValid) return nearest === -1 ? invalid("invalid_excess_bytes") : asServed;
  const appendedBytes = data.length - located.length;
  if (appendedBytes === 0) return kept;
  return { isValid: true, repair: { kind: "trimmed_appended_bytes", bytes: appendedBytes } };
}

async function bytesMissingFromEndRecord(
  data: Uint8Array,
  archive: ArchiveProfile,
): Promise<number | null> {
  const short = shortEndRecord(data);
  if (short === null) return null;
  return (await checkArchive(short.whole, short.end, archive)).isValid ? short.missing : null;
}

function shortEndRecord(
  data: Uint8Array,
): { whole: Uint8Array; end: number; missing: number } | null {
  for (let missing = 1; missing <= MAX_PADDED_BYTES; missing++) {
    const end = data.length - END_LENGTH + missing;
    if (end < 0 || viewOf(data).getUint32(end, true) !== END_OF_CENTRAL_DIRECTORY) continue;
    const whole = padded(data, missing);
    if (endRecordDescribesTheFile(whole, end)) return { whole, end, missing };
  }
  return null;
}

function padded(data: Uint8Array, bytes: number): Uint8Array {
  const whole = new Uint8Array(data.length + bytes);
  whole.set(data);
  return whole;
}

function endRecordDescribesTheFile(data: Uint8Array, end: number): boolean {
  const view = viewOf(data);
  const disk = view.getUint16(end + 4, true);
  const directoryDisk = view.getUint16(end + 6, true);
  const onDisk = view.getUint16(end + 8, true);
  const total = view.getUint16(end + 10, true);
  const commentLength = view.getUint16(end + 20, true);
  if (disk !== 0 || directoryDisk !== 0 || onDisk !== total || commentLength !== 0) return false;
  try {
    const { entries, shift } = readCentralDirectory(data, view, end);
    return shift === 0 && entries.length > 0 && (total === 0xffff || entries.length === total);
  } catch (err) {
    if (err instanceof ZipError) return false;
    throw err;
  }
}

async function checkArchive(
  data: Uint8Array,
  end: number,
  archive: ArchiveProfile,
): Promise<ValidationResult> {
  const view = viewOf(data);
  if (end === -1) {
    return invalid(
      data.length === archive.truncationCapBytes ? "invalid_truncated_at_cap" : "invalid_truncated",
    );
  }
  const archiveEnd = end + END_LENGTH + view.getUint16(end + 20, true);
  if (archiveEnd > data.length) return invalid("invalid_truncated");
  if (archiveEnd < data.length) return invalid("invalid_excess_bytes");

  let entries: { entries: ZipEntry[]; shift: number; start: number };
  try {
    entries = readCentralDirectory(data, view, end);
  } catch (err) {
    if (err instanceof ZipError) return invalid("invalid_bad_central_directory");
    throw err;
  }

  const names = new Set(
    entries.entries.map((entry) => entry.name.replaceAll("\\", "/").toLowerCase()),
  );
  if (!names.has("[content_types].xml")) return invalid("invalid_no_content_types");
  if (
    ![...names].some((name) => /^word\/document[^/]*\.xml$/.test(name)) &&
    !declaresWordMainPart({ data, view, entries: entries.entries, shift: entries.shift })
  ) {
    return invalid("invalid_no_document");
  }

  const ordered = [...entries.entries].sort((a, b) => a.localOffset - b.localOffset);
  for (const [i, entry] of ordered.entries()) {
    const next = ordered.at(i + 1);
    const limit = next === undefined ? entries.start : next.localOffset + entries.shift;
    if (!(await entryIsIntact(data, view, entry, entries.shift, limit))) {
      return invalid("invalid_integrity", ` (${entry.name})`);
    }
  }
  return { isValid: true };
}

const WORD_MAIN_TYPES = [
  "wordprocessingml.document.main+xml",
  "wordprocessingml.template.main+xml",
  "ms-word.document.macroEnabled.main+xml",
  "ms-word.template.macroEnabledTemplate.main+xml",
];
const PACKAGE_PART_LIMIT = 1024 * 1024;

interface Package {
  data: Uint8Array;
  view: DataView;
  entries: ZipEntry[];
  shift: number;
}

function partName(uri: string): string {
  const segments: string[] = [];
  for (const segment of uri.replaceAll("\\", "/").split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") segments.pop();
    else segments.push(segment);
  }
  return segments.join("/").toLowerCase();
}

function xmlEncoding(bytes: Uint8Array): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return "utf-16le";
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return "utf-16be";
  return "utf-8";
}

function readPart({ data, view, shift }: Package, entry: ZipEntry | undefined): string | null {
  if (entry === undefined || entry.compressedSize > PACKAGE_PART_LIMIT) return null;
  const header = entry.localOffset + shift;
  if (header + 30 > data.length || view.getUint32(header, true) !== LOCAL_HEADER) return null;
  const start = header + 30 + view.getUint16(header + 26, true) + view.getUint16(header + 28, true);
  if (start + entry.compressedSize > data.length) return null;
  const stored = data.subarray(start, start + entry.compressedSize);
  try {
    const bytes =
      entry.method === 0
        ? stored
        : entry.method === 8
          ? inflateRawSync(stored, { maxOutputLength: PACKAGE_PART_LIMIT })
          : null;
    return bytes === null ? null : new TextDecoder(xmlEncoding(bytes)).decode(bytes);
  } catch {
    return null;
  }
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function unescapeXml(value: string): string {
  return value.replace(
    /&(?:#x0*([\da-fA-F]{1,6})|#0*(\d{1,7})|(amp|lt|gt|quot|apos));/g,
    (whole: string, hex?: string, dec?: string, name?: string) => {
      if (name !== undefined) return ENTITIES[name] ?? whole;
      const code = hex === undefined ? Number(dec) : Number.parseInt(hex, 16);
      return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    },
  );
}

function withoutComments(xml: string): string {
  let out = "";
  let at = 0;
  for (let open = xml.indexOf("<!--"); open !== -1; open = xml.indexOf("<!--", at)) {
    out += xml.slice(at, open);
    const close = xml.indexOf("-->", open + 4);
    if (close === -1) return out;
    at = close + 3;
  }
  return out + xml.slice(at);
}

function elements(xml: string, local: string): Map<string, string>[] {
  const tag = new RegExp(`<(?:[\\w.-]+:)?${local}\\b[^<>]*>`, "g");
  return [...withoutComments(xml).matchAll(tag)].map(
    ([element]) =>
      new Map(
        [...element.matchAll(/(?<![\w:.-])([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)].map(
          ([, attribute = "", double, single]) => [attribute, unescapeXml(double ?? single ?? "")],
        ),
      ),
  );
}

function declaresWordMainPart(pkg: Package): boolean {
  const parts = new Map<string, ZipEntry>();
  for (const entry of pkg.entries) {
    const name = partName(entry.name);
    if (!parts.has(name)) parts.set(name, entry);
  }
  const relationships = readPart(pkg, parts.get("_rels/.rels"));
  const contentTypes = readPart(pkg, parts.get("[content_types].xml"));
  if (relationships === null || contentTypes === null) return false;
  const overrides = new Map(
    elements(contentTypes, "Override").map((override) => [
      partName(override.get("PartName") ?? ""),
      override.get("ContentType") ?? "",
    ]),
  );
  const defaults = new Map(
    elements(contentTypes, "Default").map((fallback) => [
      (fallback.get("Extension") ?? "").toLowerCase(),
      fallback.get("ContentType") ?? "",
    ]),
  );
  return elements(relationships, "Relationship").some((relationship) => {
    if (!relationship.get("Type")?.endsWith("/officeDocument")) return false;
    if (relationship.get("TargetMode")?.toLowerCase() === "external") return false;
    const target = partName(relationship.get("Target") ?? "");
    if (!parts.has(target)) return false;
    const type = (
      overrides.get(target) ??
      defaults.get(target.slice(target.lastIndexOf(".") + 1)) ??
      ""
    ).toLowerCase();
    return WORD_MAIN_TYPES.some((main) => type.endsWith(main.toLowerCase()));
  });
}

function locateArchive(data: Uint8Array): { end: number; length: number } | null {
  const view = viewOf(data);
  let tried = 0;
  for (let at = data.length - END_LENGTH; at >= 0 && tried < MAX_END_RECORDS_TRIED; at--) {
    if (view.getUint32(at, true) !== END_OF_CENTRAL_DIRECTORY) continue;
    const length = at + END_LENGTH + view.getUint16(at + 20, true);
    if (length > data.length) continue;
    tried++;
    if (directoryStartsTheFile(data.subarray(0, length), at)) return { end: at, length };
  }
  return null;
}

function directoryStartsTheFile(archive: Uint8Array, end: number): boolean {
  try {
    const { entries, shift } = readCentralDirectory(archive, viewOf(archive), end);
    return shift === 0 && entries.length > 0;
  } catch (err) {
    if (err instanceof ZipError) return false;
    throw err;
  }
}

export function declaredInflatedBytes(data: Uint8Array): number | null {
  if (data.length < END_LENGTH) return null;
  const located = locateArchive(data);
  const short = shortEndRecord(data);
  const counts = [
    declaredIn(data, findEndOfCentralDirectory(viewOf(data))),
    located === null ? null : declaredIn(data.subarray(0, located.length), located.end),
    short === null ? null : declaredIn(short.whole, short.end),
  ].filter((count) => count !== null);
  return counts.length === 0 ? null : Math.max(...counts);
}

function declaredIn(archive: Uint8Array, end: number): number | null {
  if (end === -1) return null;
  try {
    return readCentralDirectory(archive, viewOf(archive), end).entries.reduce(
      (sum, entry) => sum + entry.uncompressedSize,
      0,
    );
  } catch {
    return null;
  }
}

function findEndOfCentralDirectory(view: DataView): number {
  const lowest = Math.max(0, view.byteLength - END_LENGTH - MAX_COMMENT_LENGTH);
  for (let at = view.byteLength - END_LENGTH; at >= lowest; at--) {
    if (view.getUint32(at, true) === END_OF_CENTRAL_DIRECTORY) return at;
  }
  return -1;
}

function readUint64(view: DataView, at: number): number {
  const value = view.getBigUint64(at, true);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new ZipError("64-bit value out of range");
  return Number(value);
}

function bounded(view: DataView, at: number, length: number) {
  if (at < 0 || length < 0 || at + length > view.byteLength) throw new ZipError("out of bounds");
}

function readCentralDirectory(
  data: Uint8Array,
  view: DataView,
  end: number,
): { entries: ZipEntry[]; shift: number; start: number } {
  let directoryEnd = end;
  let size = view.getUint32(end + 12, true);
  let offset = view.getUint32(end + 16, true);
  const locator = end - ZIP64_LOCATOR_LENGTH;
  if (locator >= 0 && view.getUint32(locator, true) === ZIP64_LOCATOR) {
    const record = readUint64(view, locator + 8);
    bounded(view, record, 56);
    if (view.getUint32(record, true) !== ZIP64_END_OF_CENTRAL_DIRECTORY) {
      throw new ZipError("missing zip64 end of central directory");
    }
    size = readUint64(view, record + 40);
    offset = readUint64(view, record + 48);
    directoryEnd = record;
  }

  const start = directoryEnd - size;
  const shift = start - offset;
  if (start < 0 || shift < 0) throw new ZipError("central directory out of bounds");

  const decoder = new TextDecoder("utf-8", { fatal: false });
  const entries: ZipEntry[] = [];
  let at = start;
  while (at < directoryEnd) {
    bounded(view, at, 46);
    if (view.getUint32(at, true) !== CENTRAL_HEADER) throw new ZipError("bad entry signature");
    const nameLength = view.getUint16(at + 28, true);
    const extraLength = view.getUint16(at + 30, true);
    const commentLength = view.getUint16(at + 32, true);
    bounded(view, at + 46, nameLength + extraLength + commentLength);
    const entry: ZipEntry = {
      name: decoder.decode(data.subarray(at + 46, at + 46 + nameLength)),
      flags: view.getUint16(at + 8, true),
      method: view.getUint16(at + 10, true),
      crc: view.getUint32(at + 16, true),
      compressedSize: view.getUint32(at + 20, true),
      uncompressedSize: view.getUint32(at + 24, true),
      localOffset: view.getUint32(at + 42, true),
    };
    applyZip64Extra(view, at + 46 + nameLength, extraLength, entry);
    entries.push(entry);
    at += 46 + nameLength + extraLength + commentLength;
  }
  if (at !== directoryEnd) throw new ZipError("central directory overruns its end");
  return { entries, shift, start };
}

function applyZip64Extra(view: DataView, start: number, length: number, entry: ZipEntry) {
  const MAX32 = 0xffffffff;
  let at = start;
  while (at + 4 <= start + length) {
    const id = view.getUint16(at, true);
    const size = view.getUint16(at + 2, true);
    if (id === ZIP64_EXTRA) {
      let field = at + 4;
      const fieldEnd = Math.min(at + 4 + size, start + length);
      const next = () => {
        if (field + 8 > fieldEnd) throw new ZipError("short zip64 extra field");
        const value = readUint64(view, field);
        field += 8;
        return value;
      };
      if (entry.uncompressedSize === MAX32) entry.uncompressedSize = next();
      if (entry.compressedSize === MAX32) entry.compressedSize = next();
      if (entry.localOffset === MAX32) entry.localOffset = next();
      return;
    }
    at += 4 + size;
  }
}

async function entryIsIntact(
  data: Uint8Array,
  view: DataView,
  entry: ZipEntry,
  shift: number,
  limit: number,
): Promise<boolean> {
  const header = entry.localOffset + shift;
  if (header + 30 > data.length || view.getUint32(header, true) !== LOCAL_HEADER) return false;
  const nameLength = view.getUint16(header + 26, true);
  const extraLength = view.getUint16(header + 28, true);
  const dataStart = header + 30 + nameLength + extraLength;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > limit) return false;
  const localName = new TextDecoder("utf-8", { fatal: false }).decode(
    data.subarray(header + 30, header + 30 + nameLength),
  );
  if (localName !== entry.name || (entry.flags & 1) === 1) return false;

  const compressed = data.subarray(dataStart, dataEnd);
  const result =
    entry.method === 0
      ? { crc: crc32(compressed), size: compressed.length }
      : entry.method === 8
        ? await inflatedChecksum(compressed, entry.uncompressedSize)
        : null;
  return result !== null && result.size === entry.uncompressedSize && result.crc === entry.crc;
}

function inflatedChecksum(
  compressed: Uint8Array,
  expectedSize: number,
): Promise<{ crc: number; size: number } | null> {
  return new Promise((resolve) => {
    const inflate = createInflateRaw();
    let crc = 0;
    let size = 0;
    inflate.on("data", (chunk: Buffer) => {
      crc = crc32(chunk, crc);
      size += chunk.length;
      if (size > expectedSize) {
        inflate.destroy();
        resolve(null);
      }
    });
    inflate.on("end", () => resolve({ crc, size }));
    inflate.on("error", (err) => {
      const inputRanOut = "code" in err && err.code === "Z_BUF_ERROR";
      resolve(inputRanOut ? { crc, size } : null);
    });
    inflate.end(compressed);
  });
}

export interface DocxRepair extends Repair {
  fetchedSha256: string;
}

export type DocxCheck =
  | { valid: true; sha256: string; sizeBytes: number; content: Uint8Array; repair?: DocxRepair }
  | {
      valid: false;
      sizeBytes: number;
      code: InvalidDocx | "invalid_warc_truncated";
      error: string;
    };

export async function inspectDocx(
  content: Uint8Array,
  {
    warcTruncated,
    archive = GENERIC_ARCHIVE,
    maxInflatedBytes = MAX_INFLATED_BYTES,
  }: { warcTruncated?: string; archive?: ArchiveProfile; maxInflatedBytes?: number } = {},
): Promise<DocxCheck> {
  const inflated = declaredInflatedBytes(content);
  if (inflated !== null && inflated > maxInflatedBytes) {
    return {
      valid: false,
      sizeBytes: content.length,
      code: "invalid_inflate_limit",
      error: `${INVALID_DOCX.invalid_inflate_limit} (${inflated} bytes, over ${maxInflatedBytes})`,
    };
  }
  const validation = await validateDocx(content, { archive });
  if (!validation.isValid && warcTruncated !== undefined) {
    return {
      valid: false,
      sizeBytes: content.length,
      code: "invalid_warc_truncated",
      error: `File is truncated: ${archive.name} cut the record short (WARC-Truncated: ${warcTruncated})`,
    };
  }
  if (!validation.isValid) {
    const { code, error } = validation;
    return { valid: false, sizeBytes: content.length, code, error };
  }
  const { repair } = validation;
  if (repair === undefined) {
    return { valid: true, sha256: await computeHash(content), sizeBytes: content.length, content };
  }
  const kept =
    repair.kind === "trimmed_appended_bytes"
      ? content.slice(0, content.length - repair.bytes)
      : padded(content, repair.bytes);
  return {
    valid: true,
    sha256: await computeHash(kept),
    sizeBytes: kept.length,
    content: kept,
    repair: { ...repair, fetchedSha256: await computeHash(content) },
  };
}

export async function computeHash(data: Uint8Array): Promise<string> {
  return createHash("sha256").update(data).digest("hex");
}

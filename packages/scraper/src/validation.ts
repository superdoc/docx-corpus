import { crc32, createInflateRaw } from "node:zlib";

export const COMMON_CRAWL_TRUNCATION_BYTES = 5 * 1024 * 1024;

const LOCAL_HEADER = 0x04034b50;
const CENTRAL_HEADER = 0x02014b50;
const END_OF_CENTRAL_DIRECTORY = 0x06054b50;
const ZIP64_END_OF_CENTRAL_DIRECTORY = 0x06064b50;
const ZIP64_LOCATOR = 0x07064b50;
const END_LENGTH = 22;
const ZIP64_LOCATOR_LENGTH = 20;
const MAX_COMMENT_LENGTH = 0xffff;
const ZIP64_EXTRA = 0x0001;

export const INVALID_DOCX = {
  tooSmall: "File too small to be valid docx",
  notZip: "Not a valid ZIP file (wrong magic bytes)",
  truncated: "File is truncated: no end of central directory",
  truncatedAtCap: "File is truncated at Common Crawl's 5 MiB limit: no end of central directory",
  excessBytes: "File is corrupt: unexpected bytes after the zip archive",
  badCentralDirectory: "File is corrupt: unreadable central directory",
  integrity: "File is corrupt: zip integrity check failed",
  noContentTypes: "Missing [Content_Types].xml - not a valid Office document",
  noDocument: "Missing word/document.xml - not a valid Word document",
} as const;

export interface ValidationResult {
  isValid: boolean;
  error?: string;
}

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

const invalid = (error: string): ValidationResult => ({ isValid: false, error });

export async function validateDocx(data: Uint8Array): Promise<ValidationResult> {
  if (data.length < 100) return invalid(INVALID_DOCX.tooSmall);

  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (view.getUint32(0, true) !== LOCAL_HEADER) return invalid(INVALID_DOCX.notZip);

  const end = findEndOfCentralDirectory(view);
  if (end === -1) {
    return invalid(
      data.length === COMMON_CRAWL_TRUNCATION_BYTES
        ? INVALID_DOCX.truncatedAtCap
        : INVALID_DOCX.truncated,
    );
  }
  const archiveEnd = end + END_LENGTH + view.getUint16(end + 20, true);
  if (archiveEnd > data.length) return invalid(INVALID_DOCX.truncated);
  if (archiveEnd < data.length) return invalid(INVALID_DOCX.excessBytes);

  let entries: { entries: ZipEntry[]; shift: number; start: number };
  try {
    entries = readCentralDirectory(data, view, end);
  } catch (err) {
    if (err instanceof ZipError) return invalid(INVALID_DOCX.badCentralDirectory);
    throw err;
  }

  const names = new Set(entries.entries.map((entry) => entry.name.toLowerCase()));
  if (!names.has("[content_types].xml")) return invalid(INVALID_DOCX.noContentTypes);
  if (![...names].some((name) => /^word\/document[^/]*\.xml$/.test(name))) {
    return invalid(INVALID_DOCX.noDocument);
  }

  const ordered = [...entries.entries].sort((a, b) => a.localOffset - b.localOffset);
  for (const [i, entry] of ordered.entries()) {
    const next = ordered.at(i + 1);
    const limit = next === undefined ? entries.start : next.localOffset + entries.shift;
    if (!(await entryIsIntact(data, view, entry, entries.shift, limit))) {
      return invalid(`${INVALID_DOCX.integrity} (${entry.name})`);
    }
  }
  return { isValid: true };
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

export type DocxCheck =
  | { valid: true; sha256: string; sizeBytes: number }
  | { valid: false; sizeBytes: number; error: string };

export async function inspectDocx(
  content: Uint8Array,
  { warcTruncated }: { warcTruncated?: string } = {},
): Promise<DocxCheck> {
  if (warcTruncated !== undefined) {
    return {
      valid: false,
      sizeBytes: content.length,
      error: `File is truncated: Common Crawl cut the record short (WARC-Truncated: ${warcTruncated})`,
    };
  }
  const validation = await validateDocx(content);
  if (!validation.isValid) {
    return { valid: false, sizeBytes: content.length, error: validation.error ?? "Not a docx" };
  }
  return { valid: true, sha256: await computeHash(content), sizeBytes: content.length };
}

export async function computeHash(data: Uint8Array): Promise<string> {
  const hashBuffer = await crypto.subtle.digest("SHA-256", new Uint8Array(data));
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map((b) => b.toString(16).padStart(2, "0")).join("");
}

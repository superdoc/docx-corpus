import { createHash } from "node:crypto";
import { gunzipSync, inflateRawSync, inflateSync } from "node:zlib";

export interface WarcResult {
  content: Uint8Array;
  contentLength: number;
  contentDisposition?: string;
  truncated?: string;
}

export function warcRange(offset: number, length: number): string {
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 1) {
    throw new Error(`Invalid WARC byte range: offset ${offset}, length ${length}`);
  }
  return `bytes=${offset}-${offset + length - 1}`;
}

export function decodeWarcBytes(data: Uint8Array): Uint8Array {
  try {
    return new Uint8Array(gunzipSync(data));
  } catch {
    return data;
  }
}

const DEFAULT_MAX_DECODED_BYTES = 512 * 1024 * 1024;

const NEWLINE = 10;
const MAX_ARC_HEADER_LINE = 16 * 1024;
const ARC_URL_IP_DATE_TYPE_LENGTH = /^[a-z][a-z0-9+.-]*:.* \d{14} .*\d$/i;

function httpReplyInArcRecord(data: Uint8Array): Uint8Array | null {
  const lineEnd = data.subarray(0, MAX_ARC_HEADER_LINE).indexOf(NEWLINE);
  if (lineEnd === -1) return null;
  if (!ARC_URL_IP_DATE_TYPE_LENGTH.test(new TextDecoder().decode(data.subarray(0, lineEnd))))
    return null;
  const recordEnd = data.at(-1) === NEWLINE ? -1 : undefined;
  return data.subarray(lineEnd + 1, recordEnd);
}

export function parseWarcRecord(
  data: Uint8Array,
  { maxDecodedBytes = DEFAULT_MAX_DECODED_BYTES }: { maxDecodedBytes?: number } = {},
): WarcResult {
  const arc = httpReplyInArcRecord(data);
  if (arc !== null) return parseHttpReply(arc, { maxDecodedBytes, lengthMayPredateDecoding: true });

  const decoder = new TextDecoder("utf-8", { fatal: false });

  const doubleCrlf = findPattern(data, [13, 10, 13, 10]);
  if (doubleCrlf === -1) {
    throw new Error("Invalid WARC record: no WARC header separator found");
  }

  const warcHeaderText = decoder.decode(data.slice(0, doubleCrlf));
  let warcContentLength: number | null = null;
  let truncated: string | undefined;
  let payloadSha1: string | undefined;
  for (const line of warcHeaderText.split("\r\n")) {
    const digits = line.match(/^Content-Length:\s*(\d+)/i)?.[1];
    if (digits !== undefined && warcContentLength === null) {
      warcContentLength = parseInt(digits, 10);
    }
    const reason = line.match(/^WARC-Truncated:\s*(.*?)\s*$/i)?.[1];
    if (reason !== undefined && truncated === undefined) truncated = reason || "unspecified";
    payloadSha1 ??= line.match(/^WARC-Payload-Digest:\s*sha1:([A-Z2-7]{32})\s*$/i)?.[1];
  }

  const httpStart = doubleCrlf + 4;
  const availableFromHttpStart = data.length - httpStart;
  const warcBlockEnd =
    warcContentLength !== null &&
    warcContentLength >= 0 &&
    warcContentLength <= availableFromHttpStart
      ? httpStart + warcContentLength
      : data.length;
  return {
    ...parseHttpReply(data.slice(httpStart, warcBlockEnd), {
      maxDecodedBytes,
      lengthMayPredateDecoding: false,
      payloadSha1,
    }),
    ...(truncated === undefined ? {} : { truncated }),
  };
}

function parseHttpReply(
  httpData: Uint8Array,
  {
    maxDecodedBytes,
    lengthMayPredateDecoding,
    payloadSha1,
  }: { maxDecodedBytes: number; lengthMayPredateDecoding: boolean; payloadSha1?: string },
): WarcResult {
  const httpHeaderEnd = findPattern(httpData, [13, 10, 13, 10]);
  if (httpHeaderEnd === -1) {
    throw new Error("Invalid WARC record: no HTTP header separator found");
  }

  const httpHeaders = decodeHttpHeaders(httpData.slice(0, httpHeaderEnd));
  const httpLines = httpHeaders.split("\r\n");

  let httpContentLength: number | null = null;
  let contentDisposition: string | undefined;
  const transferCodings: string[] = [];
  const contentCodings: string[] = [];
  for (const line of httpLines) {
    const te = line.match(/^Transfer-Encoding:(.*)$/i)?.[1];
    if (te !== undefined) transferCodings.push(...codings(te));
    const ce = line.match(/^Content-Encoding:(.*)$/i)?.[1];
    if (ce !== undefined) contentCodings.push(...codings(ce));
    const clDigits = line.match(/^Content-Length:\s*(\d+)/i)?.[1];
    if (clDigits !== undefined && httpContentLength === null) {
      httpContentLength = parseInt(clDigits, 10);
    }
    const cdValue = line.match(/^Content-Disposition:\s*(.+)$/i)?.[1];
    if (cdValue !== undefined && contentDisposition === undefined) {
      contentDisposition = cdValue.trim();
    }
  }

  const headersEnd = httpHeaderEnd + 4;
  const bodyStart =
    headersEnd + (hasStrayCrlfBeforePayload(httpData.subarray(headersEnd), payloadSha1) ? 2 : 0);
  const availableInHttp = httpData.length - bodyStart;
  const sliceEnd =
    !lengthMayPredateDecoding &&
    transferCodings.length === 0 &&
    httpContentLength !== null &&
    httpContentLength >= 0 &&
    httpContentLength <= availableInHttp
      ? bodyStart + httpContentLength
      : httpData.length;
  const content = decodeHttpBody(
    httpData.slice(bodyStart, sliceEnd),
    [...contentCodings, ...transferCodings],
    maxDecodedBytes,
  );

  return {
    content,
    contentLength: content.length,
    ...(contentDisposition ? { contentDisposition } : {}),
  };
}

function hasStrayCrlfBeforePayload(stored: Uint8Array, payloadSha1: string | undefined): boolean {
  return (
    payloadSha1 !== undefined &&
    stored[0] === 13 &&
    stored[1] === 10 &&
    sha1Base32(stored.subarray(2)) === payloadSha1.toUpperCase()
  );
}

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function sha1Base32(data: Uint8Array): string {
  const hash = BigInt(`0x${createHash("sha1").update(data).digest("hex")}`);
  const digits = hash.toString(32).padStart(32, "0");
  return Array.from(digits, (digit) => BASE32[parseInt(digit, 32)]).join("");
}

function codings(value: string): string[] {
  return value
    .split(",")
    .map((coding) => coding.trim().toLowerCase())
    .filter((coding) => coding !== "" && coding !== "identity");
}

function decodeHttpBody(
  body: Uint8Array,
  appliedCodings: string[],
  maxDecodedBytes: number,
): Uint8Array {
  const options = { maxOutputLength: maxDecodedBytes };
  let decoded = body;
  for (const coding of appliedCodings.toReversed()) {
    const next = undoCoding(decoded, coding, options);
    if (next === null) return decoded;
    decoded = next;
  }
  return decoded;
}

function undoCoding(
  body: Uint8Array,
  coding: string,
  options: { maxOutputLength: number },
): Uint8Array | null {
  if (coding === "chunked") return dechunk(body);
  const decoders =
    coding === "gzip" || coding === "x-gzip"
      ? [() => gunzipSync(body, options)]
      : coding === "deflate"
        ? [() => inflateSync(body, options), () => inflateRawSync(body, options)]
        : [];
  for (const decoder of decoders) {
    try {
      return new Uint8Array(decoder());
    } catch {}
  }
  return null;
}

const MAX_CHUNK_LINE = 1024;

function dechunk(body: Uint8Array): Uint8Array | null {
  const out = new Uint8Array(body.length);
  let written = 0;
  let at = 0;
  const arrived = () => out.slice(0, written);
  for (;;) {
    const lineEnd = findCrlf(body, at, at + MAX_CHUNK_LINE);
    if (lineEnd === -1) return at > 0 && body.length - at < MAX_CHUNK_LINE ? arrived() : null;
    const size = chunkSize(body, at, lineEnd);
    if (size === null) return null;
    const start = lineEnd + 2;
    if (size === 0) return arrived();
    const end = Math.min(start + size, body.length);
    out.set(body.subarray(start, end), written);
    written += end - start;
    if (end + 2 > body.length) return arrived();
    if (body[end] !== 13 || body[end + 1] !== 10) return null;
    at = end + 2;
  }
}

function findCrlf(data: Uint8Array, from: number, to: number): number {
  const last = Math.min(to, data.length - 1);
  for (let i = from; i < last; i++) {
    if (data[i] === 13 && data[i + 1] === 10) return i;
  }
  return -1;
}

function chunkSize(line: Uint8Array, from: number, to: number): number | null {
  let at = from;
  let size = 0;
  for (; at < to; at++) {
    const digit = hexDigit(line[at]);
    if (digit === -1) break;
    size = size * 16 + digit;
    if (!Number.isSafeInteger(size)) return null;
  }
  if (at === from) return null;
  while (at < to && (line[at] === 32 || line[at] === 9)) at++;
  return at === to || line[at] === 59 ? size : null;
}

function hexDigit(byte: number | undefined): number {
  if (byte === undefined) return -1;
  if (byte >= 48 && byte <= 57) return byte - 48;
  const lower = byte | 32;
  return lower >= 97 && lower <= 102 ? lower - 87 : -1;
}

function decodeHttpHeaders(data: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(data);
  } catch {
    return Array.from(data, (byte) => String.fromCharCode(byte)).join("");
  }
}

export function findPattern(data: Uint8Array, pattern: number[]): number {
  outer: for (let i = 0; i <= data.length - pattern.length; i++) {
    for (let j = 0; j < pattern.length; j++) {
      if (data[i + j] !== pattern[j]) {
        continue outer;
      }
    }
    return i;
  }
  return -1;
}

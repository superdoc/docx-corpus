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

export function parseWarcRecord(
  data: Uint8Array,
  { maxDecodedBytes = DEFAULT_MAX_DECODED_BYTES }: { maxDecodedBytes?: number } = {},
): WarcResult {
  const decoder = new TextDecoder("utf-8", { fatal: false });

  const doubleCrlf = findPattern(data, [13, 10, 13, 10]);
  if (doubleCrlf === -1) {
    throw new Error("Invalid WARC record: no WARC header separator found");
  }

  const warcHeaderText = decoder.decode(data.slice(0, doubleCrlf));
  let warcContentLength: number | null = null;
  let truncated: string | undefined;
  for (const line of warcHeaderText.split("\r\n")) {
    const digits = line.match(/^Content-Length:\s*(\d+)/i)?.[1];
    if (digits !== undefined && warcContentLength === null) {
      warcContentLength = parseInt(digits, 10);
    }
    const reason = line.match(/^WARC-Truncated:\s*(.*?)\s*$/i)?.[1];
    if (reason !== undefined && truncated === undefined) truncated = reason || "unspecified";
  }

  const httpStart = doubleCrlf + 4;
  const availableFromHttpStart = data.length - httpStart;
  const warcBlockEnd =
    warcContentLength !== null &&
    warcContentLength >= 0 &&
    warcContentLength <= availableFromHttpStart
      ? httpStart + warcContentLength
      : data.length;
  const httpData = data.slice(httpStart, warcBlockEnd);

  const httpHeaderEnd = findPattern(httpData, [13, 10, 13, 10]);
  if (httpHeaderEnd === -1) {
    throw new Error("Invalid WARC record: no HTTP header separator found");
  }

  const httpHeaders = decodeHttpHeaders(httpData.slice(0, httpHeaderEnd));
  const httpLines = httpHeaders.split("\r\n");

  let httpContentLength: number | null = null;
  let contentDisposition: string | undefined;
  let transferEncoding = "";
  let contentEncoding = "";
  for (const line of httpLines) {
    const te = line.match(/^Transfer-Encoding:\s*(.*?)\s*$/i)?.[1];
    if (te !== undefined) transferEncoding = te.toLowerCase();
    const ce = line.match(/^Content-Encoding:\s*(.*?)\s*$/i)?.[1];
    if (ce !== undefined) contentEncoding = ce.toLowerCase();
    const clDigits = line.match(/^Content-Length:\s*(\d+)/i)?.[1];
    if (clDigits !== undefined && httpContentLength === null) {
      httpContentLength = parseInt(clDigits, 10);
    }
    const cdValue = line.match(/^Content-Disposition:\s*(.+)$/i)?.[1];
    if (cdValue !== undefined && contentDisposition === undefined) {
      contentDisposition = cdValue.trim();
    }
  }

  const bodyStart = httpHeaderEnd + 4;
  const availableInHttp = httpData.length - bodyStart;
  const sliceEnd =
    httpContentLength !== null && httpContentLength >= 0 && httpContentLength <= availableInHttp
      ? bodyStart + httpContentLength
      : httpData.length;
  const content = decodeHttpBody(httpData.slice(bodyStart, sliceEnd), {
    chunked: transferEncoding.split(",").some((coding) => coding.trim() === "chunked"),
    contentEncoding,
    maxDecodedBytes,
  });

  return {
    content,
    contentLength: content.length,
    ...(contentDisposition ? { contentDisposition } : {}),
    ...(truncated === undefined ? {} : { truncated }),
  };
}

function decodeHttpBody(
  body: Uint8Array,
  {
    chunked,
    contentEncoding,
    maxDecodedBytes,
  }: { chunked: boolean; contentEncoding: string; maxDecodedBytes: number },
): Uint8Array {
  const unchunked = chunked ? (dechunk(body) ?? body) : body;
  const options = { maxOutputLength: maxDecodedBytes };
  const decoders =
    contentEncoding === "gzip" || contentEncoding === "x-gzip"
      ? [() => gunzipSync(unchunked, options)]
      : contentEncoding === "deflate"
        ? [() => inflateSync(unchunked, options), () => inflateRawSync(unchunked, options)]
        : [];
  for (const decoder of decoders) {
    try {
      return new Uint8Array(decoder());
    } catch {}
  }
  return unchunked;
}

const MAX_CHUNK_LINE = 1024;

function dechunk(body: Uint8Array): Uint8Array | null {
  const chunks: Uint8Array[] = [];
  let at = 0;
  for (;;) {
    const lineEnd = findPattern(body.subarray(at), [13, 10]);
    if (lineEnd === -1 || lineEnd > MAX_CHUNK_LINE) return null;
    const sizeField = String.fromCharCode(...body.subarray(at, at + lineEnd))
      .split(";")[0]
      ?.trim();
    if (!sizeField || !/^[0-9a-f]+$/i.test(sizeField)) return null;
    const size = parseInt(sizeField, 16);
    const start = at + lineEnd + 2;
    if (size === 0) break;
    if (start + size > body.length) return null;
    chunks.push(body.subarray(start, start + size));
    at = start + size + 2;
  }
  return bytes(chunks);
}

function bytes(parts: Uint8Array[]): Uint8Array {
  const joined = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    joined.set(part, offset);
    offset += part.length;
  }
  return joined;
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

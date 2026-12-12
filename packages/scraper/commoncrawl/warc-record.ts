import { gunzipSync } from "node:zlib";

export interface WarcResult {
  content: Uint8Array;
  contentLength: number;
  contentDisposition?: string;
}

/** The HTTP Range header for a CDX record's `offset` and `length` within its WARC file. */
export function warcRange(offset: number | string, length: number | string): string {
  const start = byteCount(offset);
  const size = byteCount(length);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(size) || size < 1) {
    throw new Error(`Invalid WARC byte range: offset ${offset}, length ${length}`);
  }
  return `bytes=${start}-${start + size - 1}`;
}

/** Decimal digits only, so blank, signed, fractional, hex, and exponent forms are rejected. */
function byteCount(value: number | string): number {
  return /^\d+$/.test(String(value)) ? Number(value) : Number.NaN;
}

/** A WARC record is one gzip member; bytes that do not gunzip are parsed as they are. */
export function decodeWarcBytes(data: Uint8Array): Uint8Array {
  try {
    return new Uint8Array(gunzipSync(data));
  } catch {
    return data;
  }
}

/**
 * Parse a WARC record and extract the HTTP response body
 *
 * WARC format:
 * ```
 * WARC/1.0
 * WARC-Type: response
 * WARC-Target-URI: https://...
 * Content-Length: ...
 * <blank line>
 * HTTP/1.1 200 OK
 * Content-Type: application/...
 * <blank line>
 * <body bytes>
 * ```
 */
export function parseWarcRecord(data: Uint8Array): WarcResult {
  const decoder = new TextDecoder("utf-8", { fatal: false });

  // Find the double CRLF that separates WARC headers from HTTP response
  const doubleCrlf = findPattern(data, [13, 10, 13, 10]); // \r\n\r\n
  if (doubleCrlf === -1) {
    throw new Error("Invalid WARC record: no WARC header separator found");
  }

  // Parse the WARC headers we care about. The WARC Content-Length is
  // mandatory per spec and bounds the WARC content block; the trailing
  // record separator (\r\n\r\n) sits OUTSIDE this length. Bounding by
  // WARC Content-Length first means the record terminator can't leak
  // into the body even when no HTTP Content-Length is present.
  const warcHeaderText = decoder.decode(data.slice(0, doubleCrlf));
  let warcContentLength: number | null = null;
  for (const line of warcHeaderText.split("\r\n")) {
    const digits = line.match(/^Content-Length:\s*(\d+)/i)?.[1];
    if (digits !== undefined) {
      warcContentLength = parseInt(digits, 10);
      break;
    }
  }

  // Bound the HTTP region by WARC Content-Length when present and sane.
  // If absent or invalid, fall back to slicing through end of buffer
  // (legacy behaviour; preserves backwards-compat with malformed inputs).
  const httpStart = doubleCrlf + 4;
  const availableFromHttpStart = data.length - httpStart;
  const warcBlockEnd =
    warcContentLength !== null &&
    warcContentLength >= 0 &&
    warcContentLength <= availableFromHttpStart
      ? httpStart + warcContentLength
      : data.length;
  const httpData = data.slice(httpStart, warcBlockEnd);

  // Find the double CRLF that separates HTTP headers from body
  const httpHeaderEnd = findPattern(httpData, [13, 10, 13, 10]);
  if (httpHeaderEnd === -1) {
    throw new Error("Invalid WARC record: no HTTP header separator found");
  }

  // Parse HTTP headers
  const httpHeaders = decodeHttpHeaders(httpData.slice(0, httpHeaderEnd));
  const httpLines = httpHeaders.split("\r\n");

  let httpContentLength: number | null = null;
  let contentDisposition: string | undefined;
  for (const line of httpLines) {
    const clDigits = line.match(/^Content-Length:\s*(\d+)/i)?.[1];
    if (clDigits !== undefined && httpContentLength === null) {
      httpContentLength = parseInt(clDigits, 10);
    }
    const cdValue = line.match(/^Content-Disposition:\s*(.+)$/i)?.[1];
    if (cdValue !== undefined && contentDisposition === undefined) {
      contentDisposition = cdValue.trim();
    }
  }

  // Extract body. Within the WARC-bounded httpData, prefer HTTP
  // Content-Length when present (exact entity body, matches CC's
  // payload digest). Otherwise slice to the end of the bounded block
  // (chunked or no-Content-Length responses still avoid the WARC
  // record separator because httpData was already bounded above).
  const bodyStart = httpHeaderEnd + 4;
  const availableInHttp = httpData.length - bodyStart;
  const sliceEnd =
    httpContentLength !== null && httpContentLength >= 0 && httpContentLength <= availableInHttp
      ? bodyStart + httpContentLength
      : httpData.length;
  const content = httpData.slice(bodyStart, sliceEnd);

  return {
    content,
    contentLength: content.length,
    ...(contentDisposition ? { contentDisposition } : {}),
  };
}

/** HTTP header bytes as UTF-8, or as ISO-8859-1 when they are not valid UTF-8. */
function decodeHttpHeaders(data: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(data);
  } catch {
    return Array.from(data, (byte) => String.fromCharCode(byte)).join("");
  }
}

/**
 * Find a byte pattern in a Uint8Array
 */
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

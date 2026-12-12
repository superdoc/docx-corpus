import { gunzipSync } from "node:zlib";

export interface WarcResult {
  content: Uint8Array;
  contentLength: number;
  contentDisposition?: string;
  truncated?: string;
}

export function warcRange(offset: number | string, length: number | string): string {
  const start = byteCount(offset);
  const size = byteCount(length);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(size) || size < 1) {
    throw new Error(`Invalid WARC byte range: offset ${offset}, length ${length}`);
  }
  return `bytes=${start}-${start + size - 1}`;
}

function byteCount(value: number | string): number {
  return /^\d+$/.test(String(value)) ? Number(value) : Number.NaN;
}

export function decodeWarcBytes(data: Uint8Array): Uint8Array {
  try {
    return new Uint8Array(gunzipSync(data));
  } catch {
    return data;
  }
}

export function parseWarcRecord(data: Uint8Array): WarcResult {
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
    ...(truncated === undefined ? {} : { truncated }),
  };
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

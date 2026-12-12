import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import type { CdxRecord } from "../commoncrawl/cdx-r2";
import { fetchWarcRecord } from "../commoncrawl/warc";
import {
  decodeWarcBytes,
  findPattern,
  parseWarcRecord,
  warcRange,
} from "../commoncrawl/warc-record";
import { originalFilename } from "../filename";

describe("findPattern", () => {
  test("finds pattern at start of data", () => {
    const data = new Uint8Array([1, 2, 3, 4, 5]);
    expect(findPattern(data, [1, 2])).toBe(0);
  });

  test("finds pattern in middle of data", () => {
    const data = new Uint8Array([1, 2, 3, 4, 5]);
    expect(findPattern(data, [3, 4])).toBe(2);
  });

  test("finds pattern at end of data", () => {
    const data = new Uint8Array([1, 2, 3, 4, 5]);
    expect(findPattern(data, [4, 5])).toBe(3);
  });

  test("returns -1 when pattern not found", () => {
    const data = new Uint8Array([1, 2, 3, 4, 5]);
    expect(findPattern(data, [6, 7])).toBe(-1);
  });

  test("returns -1 for empty data", () => {
    const data = new Uint8Array([]);
    expect(findPattern(data, [1, 2])).toBe(-1);
  });

  test("finds single-byte pattern", () => {
    const data = new Uint8Array([1, 2, 3]);
    expect(findPattern(data, [2])).toBe(1);
  });

  test("finds CRLF CRLF pattern", () => {
    const data = new Uint8Array([65, 13, 10, 13, 10, 66]);
    expect(findPattern(data, [13, 10, 13, 10])).toBe(1);
  });

  test("handles pattern longer than data", () => {
    const data = new Uint8Array([1, 2]);
    expect(findPattern(data, [1, 2, 3, 4])).toBe(-1);
  });
});

describe("warcRange", () => {
  test("covers length bytes starting at offset, inclusive of the last byte", () => {
    expect(warcRange("1000", "500")).toBe("bytes=1000-1499");
    expect(warcRange(0, 1)).toBe("bytes=0-0");
  });

  test("handles offsets beyond 32 bits", () => {
    expect(warcRange("5368709120", "2048")).toBe("bytes=5368709120-5368711167");
  });

  test("rejects offsets and lengths that are not byte counts", () => {
    expect(() => warcRange("-1", "10")).toThrow("Invalid WARC byte range");
    expect(() => warcRange("10", "0")).toThrow("Invalid WARC byte range");
    expect(() => warcRange("1.5", "10")).toThrow("Invalid WARC byte range");
    expect(() => warcRange("abc", "10")).toThrow("Invalid WARC byte range");
    expect(() => warcRange("", "10")).toThrow("Invalid WARC byte range");
    expect(() => warcRange(" ", "10")).toThrow("Invalid WARC byte range");
    expect(() => warcRange("1e3", "10")).toThrow("Invalid WARC byte range");
    expect(() => warcRange("0x10", "10")).toThrow("Invalid WARC byte range");
    expect(() => warcRange("10", "")).toThrow("Invalid WARC byte range");
    expect(() => warcRange(-1, 10)).toThrow("Invalid WARC byte range");
  });
});

describe("decodeWarcBytes", () => {
  test("gunzips a gzip member and passes other bytes through", () => {
    const raw = new TextEncoder().encode("WARC/1.0\r\n");
    expect(decodeWarcBytes(Bun.gzipSync(raw))).toEqual(raw);
    expect(decodeWarcBytes(raw)).toEqual(raw);
  });
});

const CRLF2 = new Uint8Array([13, 10, 13, 10]);

function bytes(...parts: (string | Uint8Array)[]): Uint8Array {
  const encoded = parts.map((p) => (typeof p === "string" ? new TextEncoder().encode(p) : p));
  const result = new Uint8Array(encoded.reduce((sum, p) => sum + p.length, 0));
  let offset = 0;
  for (const part of encoded) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

function warcRecord(
  httpHeader: string | Uint8Array,
  body: string | Uint8Array,
  terminator = false,
) {
  const block = bytes(httpHeader, body);
  return bytes(
    `WARC/1.0\r\nWARC-Type: response\r\nContent-Length: ${block.length}\r\n\r\n`,
    block,
    terminator ? CRLF2 : new Uint8Array(),
  );
}

const text = (data: Uint8Array) => new TextDecoder().decode(data);

describe("parseWarcRecord", () => {
  test("returns the HTTP body", () => {
    const result = parseWarcRecord(warcRecord("HTTP/1.1 200 OK\r\n\r\n", "hello"));
    expect(text(result.content)).toBe("hello");
    expect(result.contentLength).toBe(5);
  });

  test("returns the HTTP Content-Disposition header", () => {
    const header = 'HTTP/1.1 200 OK\r\ncontent-disposition: attachment; filename="a.docx"\r\n\r\n';
    expect(parseWarcRecord(warcRecord(header, "x")).contentDisposition).toBe(
      'attachment; filename="a.docx"',
    );
    expect(
      parseWarcRecord(warcRecord("HTTP/1.1 200 OK\r\n\r\n", "x")).contentDisposition,
    ).toBeUndefined();
  });

  test("keeps an ISO-8859-1 file name in Content-Disposition", () => {
    const header = bytes(
      'HTTP/1.1 200 OK\r\nContent-Disposition: attachment; filename="caf',
      new Uint8Array([0xe9]),
      '.docx"\r\n\r\n',
    );
    const result = parseWarcRecord(warcRecord(header, "x"));
    expect(result.contentDisposition).toBe('attachment; filename="café.docx"');
    expect(originalFilename("https://example.com/other.docx", result.contentDisposition)).toBe(
      "café.docx",
    );
  });

  test("handles binary body content", () => {
    const binaryBody = new Uint8Array([0x00, 0xff, 0x50, 0x4b, 0x03, 0x04]);
    const result = parseWarcRecord(warcRecord("HTTP/1.1 200 OK\r\n\r\n", binaryBody));
    expect(result.content).toEqual(binaryBody);
  });

  test("handles empty body", () => {
    const result = parseWarcRecord(warcRecord("HTTP/1.1 200 OK\r\n\r\n", ""));
    expect(result.contentLength).toBe(0);
  });

  test("returns the WARC-Truncated reason when Common Crawl cut the record short", () => {
    const record = warcRecord("HTTP/1.1 200 OK\r\n\r\n", "partial");
    const marked = bytes(
      "WARC/1.0\r\nWARC-Truncated: length\r\n",
      record.subarray("WARC/1.0\r\n".length),
    );
    expect(parseWarcRecord(marked).truncated).toBe("length");
    expect(parseWarcRecord(record).truncated).toBeUndefined();
  });

  test("throws when WARC header separator missing", () => {
    expect(() => parseWarcRecord(bytes("WARC/1.0\r\nWARC-Type: response\r\n"))).toThrow(
      "Invalid WARC record: no WARC header separator found",
    );
  });

  test("throws when HTTP header separator missing", () => {
    const data = bytes("WARC/1.0\r\nWARC-Type: response\r\n", CRLF2, "HTTP/1.1 200 OK\r\n");
    expect(() => parseWarcRecord(data)).toThrow(
      "Invalid WARC record: no HTTP header separator found",
    );
  });

  test("respects HTTP Content-Length and excludes WARC record terminator", () => {
    const data = warcRecord("HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\n", "hello", true);
    expect(text(parseWarcRecord(data).content)).toBe("hello");
  });

  test("reads HTTP Content-Length case-insensitively", () => {
    const data = warcRecord("HTTP/1.1 200 OK\r\ncontent-length: 5\r\n\r\n", "hello+extra");
    expect(text(parseWarcRecord(data).content)).toBe("hello");
  });

  test("WARC Content-Length alone excludes record terminator (no HTTP Content-Length)", () => {
    const data = warcRecord("HTTP/1.1 200 OK\r\n\r\n", "no-http-clen", true);
    expect(text(parseWarcRecord(data).content)).toBe("no-http-clen");
  });

  test("falls back to slicing to end when no Content-Length present at all", () => {
    const data = bytes(
      "WARC/1.0\r\nWARC-Type: response\r\n\r\n",
      "HTTP/1.1 200 OK\r\n\r\n",
      "no-clen-anywhere",
    );
    expect(text(parseWarcRecord(data).content)).toBe("no-clen-anywhere");
  });

  test("falls back when Content-Length exceeds available data", () => {
    const data = bytes(
      "WARC/1.0\r\nWARC-Type: response\r\n\r\n",
      "HTTP/1.1 200 OK\r\nContent-Length: 9999999\r\n\r\n",
      "short",
    );
    expect(text(parseWarcRecord(data).content)).toBe("short");
  });
});

describe("fetchWarcRecord", () => {
  const record: CdxRecord = {
    url: "https://example.com/a.docx",
    mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    status: "200",
    digest: "sha1:A",
    length: "100",
    offset: "0",
    filename: "crawl-data/CC-MAIN-2025-01/warc/a.warc.gz",
  };

  afterEach(() => {
    mock.restore();
  });

  test("releases the body of each 503 response it retries", async () => {
    const unavailable = new Response("Service Unavailable", { status: 503 });
    const archived = Bun.gzipSync(new Uint8Array(warcRecord("HTTP/1.1 200 OK\r\n\r\n", "hello")));
    spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(unavailable)
      .mockResolvedValueOnce(new Response(archived, { status: 206 }));

    const result = await fetchWarcRecord(record, { maxBackoffMs: 1 });
    expect(text(result.content)).toBe("hello");
    expect(unavailable.bodyUsed).toBe(true);
  });
});

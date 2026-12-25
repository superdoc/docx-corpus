import { describe, expect, test } from "bun:test";
import { deflateRawSync, deflateSync, gzipSync } from "node:zlib";
import { originalFilename } from "../filename";
import { decodeWarcBytes, findPattern, parseWarcRecord, warcRange } from "./record";
import { arcRecord, bytes, CRLF2, text, warcRecord } from "./test-record";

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
    expect(warcRange(1000, 500)).toBe("bytes=1000-1499");
    expect(warcRange(0, 1)).toBe("bytes=0-0");
  });

  test("handles offsets beyond 32 bits", () => {
    expect(warcRange(5368709120, 2048)).toBe("bytes=5368709120-5368711167");
  });

  test.each([
    [-1, 10],
    [10, 0],
    [1.5, 10],
    [10, Number.NaN],
    [Number.POSITIVE_INFINITY, 10],
    [2 ** 53, 10],
  ])("rejects offset %p and length %p", (offset, length) => {
    expect(() => warcRange(offset, length)).toThrow("Invalid WARC byte range");
  });
});

describe("decodeWarcBytes", () => {
  test("gunzips a gzip member and passes other bytes through", () => {
    const raw = new TextEncoder().encode("WARC/1.0\r\n");
    expect(decodeWarcBytes(Bun.gzipSync(raw))).toEqual(raw);
    expect(decodeWarcBytes(raw)).toEqual(raw);
  });
});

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

  const sha1OfHello = "VL2MMHO4YXUKFWV63YHTWSBM3GXKSQ2N";
  const sha1OfCrlfHello = "GKMUSIVESPEJHVU64GKADPY6LQYNISMX";
  const sha1OfNothing = "3I42H3S6NNFQ2MSVX7XZKYAYSCX5QBYJ";

  test.each([
    ["drops the stray CRLF of CC-MAIN-2018-34", 5, "\r\nhello", sha1OfHello, "hello"],
    ["drops it when there is no HTTP Content-Length", null, "\r\nhello", sha1OfHello, "hello"],
    ["drops it from an empty body", 0, "\r\n", sha1OfNothing, ""],
    ["keeps a leading CRLF the digest covers", null, "\r\nhello", sha1OfCrlfHello, "\r\nhello"],
  ])("%s", (_, length, stored, digest, body) => {
    const lengthHeader = length === null ? "" : `Content-Length: ${length}\r\n`;
    const record = warcRecord(`HTTP/1.1 200 OK\r\n${lengthHeader}\r\n`, stored, true);
    const digested = bytes(
      `WARC/1.0\r\nWARC-Payload-Digest: sha1:${digest}\r\n`,
      record.subarray("WARC/1.0\r\n".length),
    );
    expect(text(parseWarcRecord(digested).content)).toBe(body);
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

describe("parseWarcRecord HTTP body encodings", () => {
  const docx = bytes("PK\x03\x04", "the rest of the file");
  const chunked = (body: Uint8Array) =>
    bytes(
      `${(5).toString(16)};ext=1\r\n`,
      body.subarray(0, 5),
      `\r\n${(body.length - 5).toString(16)}\r\n`,
      body.subarray(5),
      "\r\n0\r\nX-Trailer: yes\r\n\r\n",
    );

  test("joins the chunks of a chunked body", () => {
    const record = warcRecord(
      "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n",
      chunked(docx),
    );
    expect(parseWarcRecord(record).content).toEqual(docx);
  });

  test("inflates a gzip-encoded body, chunked or not", () => {
    const zipped = new Uint8Array(gzipSync(docx));
    const plain = warcRecord(
      `HTTP/1.1 200 OK\r\nContent-Encoding: gzip\r\nContent-Length: ${zipped.length}\r\n\r\n`,
      zipped,
    );
    const both = warcRecord(
      "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nContent-Encoding: x-gzip\r\n\r\n",
      chunked(zipped),
    );
    expect(parseWarcRecord(plain).content).toEqual(docx);
    expect(parseWarcRecord(both).content).toEqual(docx);
  });

  test("keeps a body that does not decode as its headers say", () => {
    const record = warcRecord(
      "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nContent-Encoding: gzip\r\n\r\n",
      docx,
    );
    expect(parseWarcRecord(record).content).toEqual(docx);
  });

  test("joins many small chunks and returns the chunks that arrived when the body ends early", () => {
    const tiny = bytes(
      ...Array.from(docx, (byte) => bytes("1\r\n", new Uint8Array([byte]), "\r\n")),
    );
    const header = "HTTP/1.1 200 OK\r\ntransfer-encoding: Chunked\r\n\r\n";
    expect(parseWarcRecord(warcRecord(header, bytes(tiny, "0\r\n\r\n"))).content).toEqual(docx);
    expect(parseWarcRecord(warcRecord(header, tiny)).content).toEqual(docx);
    expect(parseWarcRecord(warcRecord(header, chunked(docx).subarray(0, 23))).content).toEqual(
      docx.subarray(0, 8),
    );
  });

  test("keeps a chunked body whose framing is broken", () => {
    const body = bytes("5\r\nPK\x03\x04 XX", "the rest\r\n0\r\n\r\n");
    const record = warcRecord("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n", body);
    expect(parseWarcRecord(record).content).toEqual(body);
  });

  test("reads zero-padded chunk sizes and keeps a body whose chunk size is not a safe integer", () => {
    const header = "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n";
    const padded = bytes(`${"0".repeat(40)}${docx.length.toString(16)}\r\n`, docx, "\r\n0\r\n\r\n");
    expect(parseWarcRecord(warcRecord(header, padded)).content).toEqual(docx);
    const huge = bytes(`20000000000000\r\n`, docx, "\r\n0\r\n\r\n");
    expect(parseWarcRecord(warcRecord(header, huge)).content).toEqual(huge);
  });

  test("ignores Content-Length on a chunked body", () => {
    const record = warcRecord(
      `HTTP/1.1 200 OK\r\nContent-Length: ${docx.length}\r\nTransfer-Encoding: chunked\r\n\r\n`,
      chunked(docx),
    );
    expect(parseWarcRecord(record).content).toEqual(docx);
  });

  test("undoes every listed or repeated coding in reverse order", () => {
    const twice = new Uint8Array(gzipSync(gzipSync(docx)));
    const listed = warcRecord(
      "HTTP/1.1 200 OK\r\nContent-Encoding: gzip, identity, gzip\r\nTransfer-Encoding: chunked\r\n\r\n",
      chunked(twice),
    );
    const repeated = warcRecord(
      "HTTP/1.1 200 OK\r\nContent-Encoding: gzip\r\nContent-Encoding: gzip\r\n\r\n",
      twice,
    );
    expect(parseWarcRecord(listed).content).toEqual(docx);
    expect(parseWarcRecord(repeated).content).toEqual(docx);
  });

  test("inflates a deflate body with or without its zlib wrapper", () => {
    const header = "HTTP/1.1 200 OK\r\nContent-Encoding: deflate\r\n\r\n";
    const wrapped = new Uint8Array(deflateSync(docx));
    const raw = new Uint8Array(deflateRawSync(docx));
    expect(parseWarcRecord(warcRecord(header, wrapped)).content).toEqual(docx);
    expect(parseWarcRecord(warcRecord(header, raw)).content).toEqual(docx);
  });

  test("leaves a Common Crawl body alone when the crawler already decoded it", () => {
    const zipped = new Uint8Array(gzipSync(docx));
    const record = warcRecord(
      "HTTP/1.1 200 OK\r\nX-Crawler-Transfer-Encoding: chunked\r\n" +
        `X-Crawler-Content-Encoding: gzip\r\nContent-Length: ${zipped.length}\r\n\r\n`,
      zipped,
    );
    expect(parseWarcRecord(record).content).toEqual(zipped);
  });

  test("keeps the dechunked body when its content coding is unknown", () => {
    const record = warcRecord(
      "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nContent-Encoding: br\r\n\r\n",
      chunked(docx),
    );
    expect(parseWarcRecord(record).content).toEqual(docx);
  });

  test("keeps a gzip body that inflates past the limit", () => {
    const zipped = new Uint8Array(gzipSync(new Uint8Array(1000)));
    const record = warcRecord("HTTP/1.1 200 OK\r\nContent-Encoding: gzip\r\n\r\n", zipped);
    expect(parseWarcRecord(record, { maxDecodedBytes: 100 }).content).toEqual(zipped);
  });
});

describe("parseWarcRecord on the ARC records of crawls up to 2012", () => {
  const docx = bytes("PK\x03\x04", "the rest of the file");

  test.each([true, false])(
    "returns the body without the closing newline, whether the length counts it: %p",
    (countsNewline) => {
      const header =
        "HTTP/1.1 200 OK\r\nContent-Disposition: attachment; filename=a.docx\r\n" +
        `Content-Length: ${docx.length}\r\n\r\n`;
      expect(parseWarcRecord(arcRecord(header, docx, { countsNewline }))).toEqual({
        content: docx,
        contentLength: docx.length,
        contentDisposition: "attachment; filename=a.docx",
      });
    },
  );

  test("keeps the whole body when its headers describe the bytes before the crawler decoded them", () => {
    const gzip = "HTTP/1.1 200 OK\r\nContent-Encoding: gzip\r\nContent-Length: 5\r\n\r\n";
    const chunked = "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n";
    expect(parseWarcRecord(arcRecord(gzip, docx)).content).toEqual(docx);
    expect(parseWarcRecord(arcRecord(chunked, docx)).content).toEqual(docx);
  });

  test("decodes a body that is still encoded", () => {
    const header = "HTTP/1.1 200 OK\r\nContent-Encoding: gzip\r\n\r\n";
    expect(parseWarcRecord(arcRecord(header, gzipSync(docx))).content).toEqual(docx);
  });

  test("drops only one newline from a body that ends in one", () => {
    const record = arcRecord("HTTP/1.1 200 OK\r\n\r\n", "text\n");
    expect(text(parseWarcRecord(record).content)).toBe("text\n");
  });

  test("throws when the HTTP headers do not end", () => {
    expect(() => parseWarcRecord(arcRecord("HTTP/1.1 200 OK\r\n", ""))).toThrow(
      "Invalid WARC record: no HTTP header separator found",
    );
  });
});

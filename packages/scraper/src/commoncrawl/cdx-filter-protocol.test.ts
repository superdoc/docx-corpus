import { describe, expect, test } from "bun:test";
import {
  type CdxCandidate,
  cdxCandidate,
  filterCdxLine,
  filteredShardKey,
  isCdxFilterResponse,
  isCrawlId,
  parseCdxLine,
} from "./cdx-filter-protocol";

const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const OOXML = "application/x-tika-ooxml";
const WARC =
  "crawl-data/CC-MAIN-2026-17/segments/1775805909419.48/warc/CC-MAIN-20260419165041-20260419195041-00558.warc.gz";

function cdxLine(mime: string, detected: string | undefined, extra: Record<string, unknown> = {}) {
  const fields = {
    url: "https://www.example.at/download/file/fid/656",
    mime,
    ...(detected === undefined ? {} : { "mime-detected": detected }),
    status: "200",
    digest: "6E2KU3TEHVWEANDJKRJVDAX7FUYN76MP",
    length: "39574",
    offset: "948503244",
    filename: WARC,
    ...extra,
  };
  return `at,example)/download/file/fid/656 20260419182211 ${JSON.stringify(fields)}`;
}

const kindOf = (line: string) => filterCdxLine(line)?.kind ?? null;

describe("cdxCandidate", () => {
  test.each<[string, string, string, CdxCandidate | null]>([
    ["labeled docx", DOCX, DOCX, "docx"],
    ["docx served as a download", "application/octet-stream", DOCX, "docx"],
    ["docx label Tika could not confirm", DOCX, "application/zip", "docx"],
    ["OOXML served as a Word 97 file", "application/msword", OOXML, "ooxml"],
    ["OOXML served as bytes", "application/octet-stream", OOXML, "ooxml"],
    ["OOXML with a made-up type", "force-download", OOXML, "ooxml"],
    ["OOXML served as Excel", "application/vnd.ms-excel", OOXML, null],
    [
      "OOXML served as xlsx",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      OOXML,
      null,
    ],
    ["OOXML served as PowerPoint", "application/vnd.ms-powerpoint", OOXML, null],
    [
      "OOXML served as pptx",
      "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      OOXML,
      null,
    ],
    ["OOXML served as x-xls", "application/x-xls", OOXML, null],
    ["OOXML with an upper-case Excel label", "application/EXCEL", OOXML, null],
    ["plain zip", "application/zip", "application/zip", null],
    ["Word 97 file", "application/msword", "application/msword", null],
    ["HTML page", "text/html", "text/html", null],
  ])("%s", (_, mime, detected, expected) => {
    expect(cdxCandidate({ status: "200", mime, "mime-detected": detected })).toBe(expected);
    expect(kindOf(cdxLine(mime, detected))).toBe(expected);
  });

  test.each<[string, string, string, string, CdxCandidate | null]>([
    ["docx label, detected as HTML", "https://example.at/a.docx", DOCX, "text/html", null],
    [
      "docx label, detected as XHTML",
      "https://example.at/a.docx",
      DOCX,
      "application/xhtml+xml",
      null,
    ],
    ["docx label, detected as PDF", "https://example.at/a.docx", DOCX, "application/pdf", null],
    ["docx label, detected as text", "https://example.at/a.docx", DOCX, "text/plain", null],
    ["docx label, detected as JSON", "https://example.at/a.docx", DOCX, "application/json", null],
    [
      "docx label, detected as OLE2",
      "https://example.at/a.doc",
      DOCX,
      "application/x-tika-msoffice",
      null,
    ],
    [
      "docx label, detected as Word 97",
      "https://example.at/a.doc",
      DOCX,
      "application/msword",
      null,
    ],
    [
      "docx label, detected as a plain zip",
      "https://example.at/a.docx",
      DOCX,
      "application/zip",
      "docx",
    ],
    ["docx label, nothing detected", "https://example.at/a.docx", DOCX, "", "docx"],
    [
      "OOXML at a NuGet package",
      "https://example.at/Lib.1.0.0.nupkg",
      "application/octet-stream",
      OOXML,
      null,
    ],
    ["OOXML at a 3D model", "https://example.at/part.3mf", "model/3mf", OOXML, null],
    ["OOXML at an xlsx", "https://example.at/book.xlsx", "application/octet-stream", OOXML, null],
    ["OOXML at an xlsm", "https://example.at/book.XLSM", "application/octet-stream", OOXML, null],
    ["OOXML at a pptx", "https://example.at/deck.pptx", "application/octet-stream", OOXML, null],
    ["OOXML at a ppsx", "https://example.at/show.ppsx", "application/octet-stream", OOXML, null],
    ["OOXML at a vsdx", "https://example.at/plan.Vsdx", "application/octet-stream", OOXML, null],
    [
      "OOXML at an xlsx with a query",
      "https://example.at/book.xlsx?v=2",
      "application/octet-stream",
      OOXML,
      null,
    ],
    [
      "OOXML at an xlsx with a fragment",
      "https://example.at/book.xlsx#s",
      "application/octet-stream",
      OOXML,
      null,
    ],
    [
      "OOXML at a docx",
      "https://example.at/report.docx",
      "application/octet-stream",
      OOXML,
      "ooxml",
    ],
    [
      "OOXML at a script",
      "https://example.at/get.php?file=7",
      "application/octet-stream",
      OOXML,
      "ooxml",
    ],
    [
      "OOXML whose query names an xlsx",
      "https://example.at/report.docx?from=book.xlsx",
      "application/octet-stream",
      OOXML,
      "ooxml",
    ],
    [
      "OOXML at an xlsx inside the path",
      "https://example.at/book.xlsx/report",
      "application/octet-stream",
      OOXML,
      "ooxml",
    ],
    [
      "docx detected at an xlsx",
      "https://example.at/book.xlsx",
      "application/vnd.ms-excel",
      DOCX,
      "docx",
    ],
    [
      "docx detected at a NuGet package",
      "https://example.at/Lib.nupkg",
      "application/octet-stream",
      DOCX,
      "docx",
    ],
    ["docx label at an xlsx", "https://example.at/book.xlsx", DOCX, DOCX, "docx"],
    ["docx label, generic OOXML at an xlsx", "https://example.at/book.xlsx", DOCX, OOXML, "docx"],
    [
      "backslash docx Tika calls generic OOXML",
      "https://example.at/report.docx",
      "application/msword",
      OOXML,
      "ooxml",
    ],
    [
      "backslash docx Tika reads as a zip",
      "https://example.at/report.docx",
      DOCX,
      "application/zip",
      "docx",
    ],
  ])("%s", (_, url, mime, detected, expected) => {
    const fields = {
      status: "200",
      url,
      mime,
      ...(detected === "" ? {} : { "mime-detected": detected }),
    };
    expect(cdxCandidate(fields)).toBe(expected);
    expect(kindOf(cdxLine(mime, detected === "" ? undefined : detected, { url }))).toBe(expected);
  });

  test("only successful captures are candidates", () => {
    for (const status of ["301", "404", "500", 200]) {
      expect(cdxCandidate({ status, mime: DOCX, "mime-detected": DOCX })).toBeNull();
      expect(cdxCandidate({ status, mime: "application/msword", "mime-detected": OOXML })).toBe(
        null,
      );
    }
  });

  test("a docx label must be the whole field", () => {
    expect(cdxCandidate({ status: "200", mime: `${DOCX}; charset=binary` })).toBeNull();
    expect(cdxCandidate({ status: "200", mime: "text/html", "mime-detected": `x${DOCX}` })).toBe(
      null,
    );
  });
});

describe("filterCdxLine", () => {
  test("reads a line as Common Crawl writes it", () => {
    const line = `at,example)/wg/de/download/file/fid/656 20260419182211 {"url": "https://www.example.at/wg/de/download/file/fid/656", "mime": "application/msword", "mime-detected": "application/x-tika-ooxml", "status": "200", "digest": "6E2KU3TEHVWEANDJKRJVDAX7FUYN76MP", "length": "3957443", "offset": "948503244", "filename": "${WARC}", "truncated": "length"}`;
    expect(filterCdxLine(line)).toEqual({
      kind: "ooxml",
      record: `{"timestamp":"20260419182211","url":"https://www.example.at/wg/de/download/file/fid/656","mime":"application/msword","mime-detected":"application/x-tika-ooxml","status":"200","digest":"6E2KU3TEHVWEANDJKRJVDAX7FUYN76MP","length":"3957443","offset":"948503244","filename":"${WARC}","truncated":"length"}`,
    });
    expect(kindOf(line.replace('"application/msword"', '"application/vnd.ms-excel"'))).toBeNull();
    expect(kindOf(line.replace('"application/msword"', '"application/octet-stream"'))).toBe(
      "ooxml",
    );
    expect(kindOf(line.replace('"status": "200"', '"status": "404"'))).toBeNull();
  });

  test("keeps the capture timestamp and every CDX field of a candidate", () => {
    const line = cdxLine("force-download", OOXML, { truncated: "length", charset: "UTF-8" });
    const result = filterCdxLine(line);
    if (result?.kind !== "ooxml")
      throw new Error(`Expected an ooxml candidate, got ${JSON.stringify(result)}`);
    expect(result.record).toBe(
      JSON.stringify({
        timestamp: "20260419182211",
        url: "https://www.example.at/download/file/fid/656",
        mime: "force-download",
        "mime-detected": OOXML,
        status: "200",
        digest: "6E2KU3TEHVWEANDJKRJVDAX7FUYN76MP",
        length: "39574",
        offset: "948503244",
        filename: WARC,
        truncated: "length",
        charset: "UTF-8",
      }),
    );
  });

  test("reads lines from crawls before Common Crawl recorded the detected type", () => {
    expect(kindOf(cdxLine(DOCX, undefined))).toBe("docx");
    expect(kindOf(cdxLine("application/msword", undefined))).toBeNull();
  });

  test("ignores lines that only mention a Word type in the URL", () => {
    const line = cdxLine("text/html", "text/html", {
      url: `https://example.com/?type=${DOCX}&x=x-tika-ooxml`,
    });
    expect(filterCdxLine(line)).toBeNull();
  });

  test("ignores other lines without parsing them", () => {
    expect(filterCdxLine("not a cdx line")).toBeNull();
    expect(filterCdxLine(cdxLine("text/html", "text/html"))).toBeNull();
    expect(filterCdxLine("")).toBeNull();
  });

  test("reports candidate-looking lines that are not CDX records", () => {
    const broken = [
      `at,example)/a 2026041918 {"mime": "${DOCX}"}`,
      `at,example)/a 20260419182211 {"mime": "${DOCX}"`,
      `at,example)/a 20260419182211 ["${DOCX}"]`,
      cdxLine(DOCX, DOCX, { filename: 1 }),
      cdxLine("application/msword", OOXML, { truncated: 7 }),
    ];
    expect(broken.map(kindOf)).toEqual(["invalid", "invalid", "invalid", "invalid", "invalid"]);
  });

  test("tolerates Windows line endings", () => {
    expect(kindOf(`${cdxLine(DOCX, DOCX)}\r`)).toBe("docx");
  });
});

describe("one CDX record contract for cdx-filter and the scraper", () => {
  const ROW = `{"timestamp":"20260419182211","url":"https://www.example.at/wg/de/download/file/fid/656","mime":"application/msword","mime-detected":"application/x-tika-ooxml","status":"200","digest":"6E2KU3TEHVWEANDJKRJVDAX7FUYN76MP","length":"3957443","offset":"948503244","filename":"${WARC}","truncated":"length","languages":"deu","charset":"UTF-8"}`;

  test("writes a Common Crawl line as the same v2 row it always has", () => {
    const line = `at,example)/wg/de/download/file/fid/656 20260419182211 {"url": "https://www.example.at/wg/de/download/file/fid/656", "mime": "application/msword", "mime-detected": "application/x-tika-ooxml", "status": "200", "digest": "6E2KU3TEHVWEANDJKRJVDAX7FUYN76MP", "length": "3957443", "offset": "948503244", "filename": "${WARC}", "truncated": "length", "languages": "deu", "charset": "UTF-8"}`;
    expect(filterCdxLine(line)).toEqual({ kind: "ooxml", record: ROW });
  });

  test("reads a v2 row with its byte range as numbers", () => {
    expect(parseCdxLine(ROW)).toEqual({
      timestamp: "20260419182211",
      url: "https://www.example.at/wg/de/download/file/fid/656",
      mime: "application/msword",
      "mime-detected": "application/x-tika-ooxml",
      status: "200",
      digest: "6E2KU3TEHVWEANDJKRJVDAX7FUYN76MP",
      length: 3957443,
      offset: 948503244,
      filename: WARC,
      truncated: "length",
    });
  });

  test("reads a row with no timestamp, detected type or truncation", () => {
    const row = `{"url":"https://a.example/x.docx","mime":"${DOCX}","status":"200","digest":"D","length":"39574","offset":"948503244","filename":"${WARC}"}`;
    expect(parseCdxLine(row)).toEqual({
      url: "https://a.example/x.docx",
      mime: DOCX,
      status: "200",
      digest: "D",
      length: 39574,
      offset: 948503244,
      filename: WARC,
    });
  });

  test("handles offsets beyond 32 bits", () => {
    const row = JSON.stringify({ ...JSON.parse(ROW), offset: "5368709120" });
    expect(parseCdxLine(row)?.offset).toBe(5368709120);
  });

  test.each([
    ["offset", "-1"],
    ["offset", "1.5"],
    ["offset", "abc"],
    ["offset", ""],
    ["offset", " "],
    ["offset", "1e3"],
    ["offset", "0x10"],
    ["offset", "9007199254740993"],
    ["offset", 948503244],
    ["offset", undefined],
    ["length", "0"],
    ["length", ""],
    ["length", 39574],
    ["length", undefined],
    ["filename", 1],
    ["url", undefined],
    ["truncated", 7],
    ["timestamp", 20260419182211],
  ])("rejects a %s of %p when it writes and when it reads", (field, value) => {
    const row = JSON.stringify({ ...JSON.parse(ROW), [field]: value });
    expect(parseCdxLine(row)).toBeNull();
    if (field === "timestamp") return;
    expect(kindOf(cdxLine(DOCX, DOCX, { [field]: value }))).toBe("invalid");
  });

  test("rejects rows that are not JSON objects", () => {
    expect(parseCdxLine("not json")).toBeNull();
    expect(parseCdxLine("[]")).toBeNull();
    expect(parseCdxLine("null")).toBeNull();
  });
});

describe("isCrawlId", () => {
  test.each(["CC-MAIN-2026-17", "CC-MAIN-2012", "CC-MAIN-2009-2010", "C", "preflight"])(
    "accepts %s",
    (crawlId) => {
      expect(isCrawlId(crawlId)).toBe(true);
    },
  );

  test.each(["", ".", "..", "...", "../C", "CC-MAIN-2026-17/", "C C"])("rejects %p", (crawlId) => {
    expect(isCrawlId(crawlId)).toBe(false);
  });
});

describe("filteredShardKey", () => {
  test("puts each shard under the filter version, so older outputs never look complete", () => {
    expect(
      filteredShardKey(
        "CC-MAIN-2026-17",
        "cc-index/collections/CC-MAIN-2026-17/indexes/cdx-00004.gz",
      ),
    ).toBe("cdx-filtered/v3/CC-MAIN-2026-17/cdx-00004.jsonl");
  });

  test("rejects paths that are not CDX shards and crawl IDs that would escape the prefix", () => {
    expect(() => filteredShardKey("C", "cc-index/collections/C/indexes/cluster.idx")).toThrow(
      "Not a CDX shard path",
    );
    expect(() => filteredShardKey("../C", "cdx-00000.gz")).toThrow("Not a crawl ID");
    expect(() => filteredShardKey("..", "cc-index/collections/../indexes/cdx-00000.gz")).toThrow(
      "Not a crawl ID",
    );
  });

  test("rejects a shard from another crawl, so it cannot mark that crawl's shard filtered", () => {
    expect(() =>
      filteredShardKey(
        "CC-MAIN-2026-17",
        "cc-index/collections/CC-MAIN-2025-51/indexes/cdx-00004.gz",
      ),
    ).toThrow("is not in crawl CC-MAIN-2026-17");
    expect(() => filteredShardKey("C", "cc-index/collections/CC/indexes/cdx-00000.gz")).toThrow(
      "is not in crawl C",
    );
    expect(() => filteredShardKey("C", "cdx-00000.gz")).toThrow("is not in crawl C");
  });
});

describe("isCdxFilterResponse", () => {
  const response = {
    filterVersion: 2,
    cdxPath: "cdx-00000.gz",
    outputKey: "cdx-filtered/v2/C/cdx-00000.jsonl",
    records: 3,
    docx: 2,
    ooxml: 1,
    invalid: 0,
  };

  test("accepts the Lambda's response and rejects the old one", () => {
    expect(isCdxFilterResponse(response)).toBe(true);
    expect(isCdxFilterResponse({ statusCode: 200, body: JSON.stringify(response) })).toBe(false);
    expect(isCdxFilterResponse({ ...response, records: "3" })).toBe(false);
    expect(isCdxFilterResponse(null)).toBe(false);
  });
});

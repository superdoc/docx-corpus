import { describe, expect, test } from "bun:test";
import {
  type CdxCandidate,
  cdxCandidate,
  filterCdxLine,
  filteredShardKey,
  isCdxFilterResponse,
} from "../commoncrawl/cdx-filter-protocol";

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

describe("filteredShardKey", () => {
  test("puts each shard under the filter version, so older outputs never look complete", () => {
    expect(
      filteredShardKey(
        "CC-MAIN-2026-17",
        "cc-index/collections/CC-MAIN-2026-17/indexes/cdx-00004.gz",
      ),
    ).toBe("cdx-filtered/v2/CC-MAIN-2026-17/cdx-00004.jsonl");
  });

  test("rejects paths that are not CDX shards and crawl IDs that would escape the prefix", () => {
    expect(() => filteredShardKey("C", "cc-index/collections/C/indexes/cluster.idx")).toThrow(
      "Not a CDX shard path",
    );
    expect(() => filteredShardKey("../C", "cdx-00000.gz")).toThrow("Not a crawl ID");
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

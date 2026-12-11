import { describe, expect, test } from "bun:test";
import { filenameFromContentDisposition, filenameFromUrl, originalFilename } from "../filename";

describe("filenameFromUrl", () => {
  test("takes the last path segment, without the query", () => {
    expect(filenameFromUrl("https://example.com/files/reports/doc.docx?v=1")).toBe("doc.docx");
  });

  test("decodes URL encoding", () => {
    expect(filenameFromUrl("https://example.com/my%20doc.docx")).toBe("my doc.docx");
    expect(filenameFromUrl("https://example.com/file%26name%3D1.DOCX")).toBe("file&name=1.DOCX");
  });

  test("keeps a segment that cannot be decoded as it is", () => {
    expect(filenameFromUrl("https://example.com/100%.docx")).toBe("100%.docx");
  });

  test("ignores a segment without a Word extension", () => {
    expect(filenameFromUrl("https://www.legislation.gov.au/F2020L01234/latest/word")).toBeNull();
    expect(filenameFromUrl("https://example.com/download.php")).toBeNull();
    expect(filenameFromUrl("https://example.com/files/")).toBeNull();
    expect(filenameFromUrl("https://example.com")).toBeNull();
  });

  test("ignores an invalid URL", () => {
    expect(filenameFromUrl("not a valid url")).toBeNull();
  });
});

describe("filenameFromContentDisposition", () => {
  test("reads a quoted or bare filename", () => {
    expect(filenameFromContentDisposition('attachment; filename="Annual Report.docx"')).toBe(
      "Annual Report.docx",
    );
    expect(filenameFromContentDisposition("attachment; filename=report.docx")).toBe("report.docx");
    expect(filenameFromContentDisposition('attachment; filename="say \\"hi\\".docx"')).toBe(
      'say "hi".docx',
    );
  });

  test("prefers the RFC 5987 filename*", () => {
    expect(
      filenameFromContentDisposition(
        "attachment; filename=\"fallback.docx\"; filename*=UTF-8''%E2%82%AC%20rates.docx",
      ),
    ).toBe("€ rates.docx");
  });

  test("decodes an ISO-8859-1 filename*", () => {
    expect(filenameFromContentDisposition("attachment; filename*=ISO-8859-1''caf%E9.docx")).toBe(
      "café.docx",
    );
  });

  test("drops directories and control characters", () => {
    expect(filenameFromContentDisposition('attachment; filename="C:\\\\temp\\\\a.docx"')).toBe(
      "a.docx",
    );
    expect(filenameFromContentDisposition('attachment; filename="../x\u0007.docx"')).toBe("x.docx");
  });

  test("returns null without a filename", () => {
    expect(filenameFromContentDisposition("inline")).toBeNull();
    expect(filenameFromContentDisposition('attachment; filename=""')).toBeNull();
    expect(filenameFromContentDisposition('attachment; filename=".."')).toBeNull();
  });
});

describe("originalFilename", () => {
  const url = "https://www.legislation.gov.au/F2020L01234/latest/word";

  test("prefers the Content-Disposition name", () => {
    expect(originalFilename(url, 'attachment; filename="F2020L01234.docx"')).toBe(
      "F2020L01234.docx",
    );
  });

  test("falls back to the URL's file name, then unknown.docx", () => {
    expect(originalFilename("https://example.com/a.docx", "inline")).toBe("a.docx");
    expect(originalFilename(url)).toBe("unknown.docx");
  });
});

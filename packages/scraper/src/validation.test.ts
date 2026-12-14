import { describe, expect, test } from "bun:test";
import { failureReasonOf, type InvalidDocx } from "@docx-corpus/shared/failure-reasons";
import { buildZip, CONTENT_TYPES, docxBytes, docxEntries, documentXml } from "./test-zip";
import {
  COMMON_CRAWL,
  COMMON_CRAWL_TRUNCATION_BYTES,
  computeHash,
  declaredInflatedBytes,
  INVALID_DOCX,
  inspectDocx,
  validateDocx,
} from "./validation";

const encoder = new TextEncoder();

const rejected = (code: InvalidDocx, detail = "") => ({
  isValid: false,
  code,
  error: INVALID_DOCX[code] + detail,
});

function indexOf(data: Uint8Array, text: string, from = 0): number {
  const needle = encoder.encode(text);
  outer: for (let i = from; i <= data.length - needle.length; i++) {
    for (let j = 0; j < needle.length; j++) if (data[i + j] !== needle[j]) continue outer;
    return i;
  }
  throw new Error(`${text} not found`);
}

function withZip64Records(zip: Uint8Array): Uint8Array {
  const end = zip.length - 22;
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  const entries = view.getUint16(end + 10, true);
  const size = view.getUint32(end + 12, true);
  const offset = view.getUint32(end + 16, true);

  const record = new DataView(new ArrayBuffer(56));
  record.setUint32(0, 0x06064b50, true);
  record.setBigUint64(4, 44n, true);
  record.setUint16(12, 45, true);
  record.setUint16(14, 45, true);
  record.setBigUint64(24, BigInt(entries), true);
  record.setBigUint64(32, BigInt(entries), true);
  record.setBigUint64(40, BigInt(size), true);
  record.setBigUint64(48, BigInt(offset), true);

  const locator = new DataView(new ArrayBuffer(20));
  locator.setUint32(0, 0x07064b50, true);
  locator.setBigUint64(8, BigInt(end), true);
  locator.setUint32(16, 1, true);

  const eocd = new DataView(new ArrayBuffer(22));
  eocd.setUint32(0, 0x06054b50, true);
  eocd.setUint16(8, 0xffff, true);
  eocd.setUint16(10, 0xffff, true);
  eocd.setUint32(12, 0xffffffff, true);
  eocd.setUint32(16, 0xffffffff, true);

  return new Uint8Array([
    ...zip.subarray(0, end),
    ...new Uint8Array(record.buffer),
    ...new Uint8Array(locator.buffer),
    ...new Uint8Array(eocd.buffer),
  ]);
}

function withShortZip64ExtraOnLastEntry(zip: Uint8Array): Uint8Array {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  const end = zip.length - 22;
  let entry = view.getUint32(end + 16, true);
  for (let at = entry; at < end;) {
    entry = at;
    at +=
      46 +
      view.getUint16(at + 28, true) +
      view.getUint16(at + 30, true) +
      view.getUint16(at + 32, true);
  }
  const extraAt = entry + 46 + view.getUint16(entry + 28, true);
  const out = new Uint8Array([
    ...zip.subarray(0, extraAt),
    0x01,
    0x00,
    24,
    0x00,
    ...zip.subarray(extraAt),
  ]);
  const ov = new DataView(out.buffer);
  ov.setUint32(entry + 20, 0xffffffff, true);
  ov.setUint32(entry + 24, 0xffffffff, true);
  ov.setUint32(entry + 42, 0xffffffff, true);
  ov.setUint16(entry + 30, 4, true);
  ov.setUint32(out.length - 22 + 12, view.getUint32(end + 12, true) + 4, true);
  return out;
}

describe("validateDocx", () => {
  test("accepts a complete docx", async () => {
    expect(await validateDocx(docxBytes())).toEqual({ isValid: true });
  });

  test("accepts stored entries and an archive comment", async () => {
    const entries = docxEntries().map((entry) => ({ ...entry, method: 0 as const }));
    expect(await validateDocx(buildZip(entries, "made by a test"))).toEqual({ isValid: true });
  });

  test("accepts a main document part with another name in word/", async () => {
    const zip = buildZip([
      { name: "[Content_Types].xml", data: CONTENT_TYPES },
      { name: "word/document2.xml", data: documentXml() },
    ]);
    expect(await validateDocx(zip)).toEqual({ isValid: true });
  });

  test("accepts part names written with backslashes, which Word opens", async () => {
    const entries = docxEntries().map((entry) => ({
      ...entry,
      name: entry.name.replaceAll("/", "\\"),
    }));
    expect(entries.map((entry) => entry.name)).toEqual([
      "[Content_Types].xml",
      "_rels\\.rels",
      "word\\document.xml",
    ]);
    expect(await validateDocx(buildZip(entries))).toEqual({ isValid: true });
  });

  test("accepts a zip64 end of central directory", async () => {
    expect(await validateDocx(withZip64Records(docxBytes()))).toEqual({ isValid: true });
  });

  test("accepts zip64 sizes and offsets in each entry's extra field", async () => {
    const entries = docxEntries().map((entry) => ({ ...entry, zip64: true }));
    expect(await validateDocx(buildZip(entries))).toEqual({ isValid: true });
  });

  test("accepts entries whose sizes and CRC follow the data in a data descriptor", async () => {
    for (const zip64 of [false, true]) {
      const entries = docxEntries().map((entry) => ({ ...entry, zip64, dataDescriptor: true }));
      expect(await validateDocx(buildZip(entries))).toEqual({ isValid: true });
    }
  });

  test("accepts an empty deflated entry with no compressed bytes", async () => {
    const zip = buildZip([...docxEntries(), { name: "word/empty.bin", data: "", method: 0 }]);
    const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
    const local = indexOf(zip, "word/empty.bin");
    view.setUint16(local - 30 + 8, 8, true);
    view.setUint16(indexOf(zip, "word/empty.bin", local + 1) - 46 + 10, 8, true);
    expect(await validateDocx(zip)).toEqual({ isValid: true });
  });

  test("rejects a file smaller than 100 bytes", async () => {
    expect(await validateDocx(new Uint8Array(50))).toEqual(rejected("invalid_too_small"));
  });

  test("rejects a file that does not start with a zip header", async () => {
    const data = new Uint8Array(150);
    data.set(encoder.encode("NOT_A_ZIP_FILE"), 0);
    expect(await validateDocx(data)).toEqual(rejected("invalid_not_zip"));
  });

  test("rejects a truncated file whose text still names every part", async () => {
    const zip = docxBytes("x".repeat(500));
    const cut = zip.subarray(0, zip.length - 30);
    expect(new TextDecoder().decode(cut)).toContain("[Content_Types].xml");
    expect(new TextDecoder().decode(cut)).toContain("word/document.xml");
    expect(await validateDocx(cut)).toEqual(rejected("invalid_truncated"));
  });

  test("names Common Crawl's 5 MiB limit when a file that size has no end of central directory", async () => {
    const data = new Uint8Array(COMMON_CRAWL_TRUNCATION_BYTES);
    data.set(docxBytes().subarray(0, 200), 0);
    expect(await validateDocx(data, { archive: COMMON_CRAWL })).toEqual(
      rejected("invalid_truncated_at_cap"),
    );
    expect(
      await validateDocx(data.subarray(0, data.length - 1), { archive: COMMON_CRAWL }),
    ).toEqual(rejected("invalid_truncated"));
    expect(await validateDocx(data)).toEqual(rejected("invalid_truncated"));
  });

  test("rejects bytes after the end of the archive", async () => {
    const zip = docxBytes();
    const padded = new Uint8Array([...zip, 13, 10, 13, 10]);
    expect(await validateDocx(padded)).toEqual(rejected("invalid_excess_bytes"));
  });

  test("rejects an entry whose bytes fail the CRC check", async () => {
    const entries = docxEntries("Hello").map((entry) => ({ ...entry, method: 0 as const }));
    const zip = buildZip(entries);
    zip.set(encoder.encode("Jello"), indexOf(zip, "Hello"));
    expect(await validateDocx(zip)).toEqual(rejected("invalid_integrity", " (word/document.xml)"));
  });

  test("rejects a deflated entry that does not inflate to its recorded size", async () => {
    const zip = docxBytes();
    const central = indexOf(zip, "word/document.xml", indexOf(zip, "word/document.xml") + 1) - 46;
    const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
    view.setUint32(central + 24, view.getUint32(central + 24, true) + 1, true);
    expect(await validateDocx(zip)).toEqual(rejected("invalid_integrity", " (word/document.xml)"));
  });

  test("rejects a deflated entry whose compressed bytes stop early", async () => {
    const zip = docxBytes("x".repeat(3000));
    const central = indexOf(zip, "word/document.xml", indexOf(zip, "word/document.xml") + 1) - 46;
    const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
    view.setUint32(central + 20, view.getUint32(central + 20, true) - 4, true);
    expect(await validateDocx(zip)).toEqual(rejected("invalid_integrity", " (word/document.xml)"));
  });

  test("rejects two directory entries that share one local header", async () => {
    const zip = docxBytes();
    const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
    const central = indexOf(zip, "word/document.xml", indexOf(zip, "word/document.xml") + 1) - 46;
    const record = zip.subarray(central, central + 46 + "word/document.xml".length);
    const end = zip.length - 22;
    const out = new Uint8Array([...zip.subarray(0, end), ...record, ...zip.subarray(end)]);
    const ov = new DataView(out.buffer);
    ov.setUint16(out.length - 22 + 8, view.getUint16(end + 8, true) + 1, true);
    ov.setUint16(out.length - 22 + 10, view.getUint16(end + 10, true) + 1, true);
    ov.setUint32(out.length - 22 + 12, view.getUint32(end + 12, true) + record.length, true);
    expect(await validateDocx(out)).toEqual(rejected("invalid_integrity", " (word/document.xml)"));
  });

  test("rejects an entry whose data holds another entry's local header", async () => {
    const inner = buildZip([{ name: "b.bin", data: "Hello", method: 0 }]);
    const innerLocal = inner.subarray(0, 30 + "b.bin".length + "Hello".length);
    const zip = buildZip([
      ...docxEntries(),
      { name: "a.bin", data: innerLocal, method: 0 },
      { name: "b.bin", data: "Hello", method: 0 },
    ]);
    const quoted = indexOf(zip, "b.bin") - 30;
    const real = indexOf(zip, "b.bin", quoted + 31);
    const central = indexOf(zip, "b.bin", real + 1) - 46;
    new DataView(zip.buffer, zip.byteOffset, zip.byteLength).setUint32(central + 42, quoted, true);
    expect(await validateDocx(zip)).toEqual(rejected("invalid_integrity", " (a.bin)"));
  });

  test("rejects a central directory that points past its own end", async () => {
    const zip = docxBytes();
    const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
    view.setUint32(zip.length - 22 + 12, zip.length, true);
    expect(await validateDocx(zip)).toEqual(rejected("invalid_bad_central_directory"));
  });

  test("rejects a zip64 extra field that claims more bytes than the entry has", async () => {
    expect(await validateDocx(withShortZip64ExtraOnLastEntry(docxBytes()))).toEqual(
      rejected("invalid_bad_central_directory"),
    );
  });

  test("rejects a zip without [Content_Types].xml", async () => {
    const zip = buildZip([{ name: "word/document.xml", data: documentXml("x".repeat(100)) }]);
    expect(await validateDocx(zip)).toEqual(rejected("invalid_no_content_types"));
  });

  test("rejects an Office file with no Word document part", async () => {
    const zip = buildZip([
      { name: "[Content_Types].xml", data: CONTENT_TYPES },
      { name: "xl/workbook.xml", data: "<workbook/>" },
    ]);
    expect(await validateDocx(zip)).toEqual(rejected("invalid_no_document"));
  });

  const OFFICE_DOCUMENT =
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument";
  const relationshipTo = (target: string, attributes = `Type="${OFFICE_DOCUMENT}"`) =>
    `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="r1" ${attributes} Target="${target}"/></Relationships>`;
  const contentTypesFor = (part: string, type: string) =>
    `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="${part}" ContentType="${type}"/></Types>`;
  const WORD_MAIN =
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml";
  const rootDocument = (
    relationships = relationshipTo("document.xml"),
    contentTypes = contentTypesFor("/document.xml", WORD_MAIN),
  ) =>
    buildZip([
      { name: "[Content_Types].xml", data: contentTypes },
      { name: "_rels/.rels", data: relationships },
      { name: "document.xml", data: documentXml() },
    ]);

  test("accepts a Word document part outside word/ that the package relationship names", async () => {
    expect(await validateDocx(rootDocument())).toEqual({ isValid: true });
  });

  test("accepts a named Word part given by an absolute or dotted target", async () => {
    for (const target of ["/content/main.xml", "./content/../content/main.xml"]) {
      const zip = buildZip([
        { name: "[Content_Types].xml", data: contentTypesFor("/content/main.xml", WORD_MAIN) },
        { name: "_rels/.rels", data: relationshipTo(target), method: 0 },
        { name: "content/main.xml", data: documentXml() },
      ]);
      expect(await validateDocx(zip)).toEqual({ isValid: true });
    }
  });

  test("rejects a package relationship to a part that is not a Word document", async () => {
    const zip = buildZip([
      {
        name: "[Content_Types].xml",
        data: contentTypesFor(
          "/xl/workbook.xml",
          "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml",
        ),
      },
      { name: "_rels/.rels", data: relationshipTo("xl/workbook.xml") },
      { name: "xl/workbook.xml", data: "<workbook/>" },
    ]);
    expect(await validateDocx(zip)).toEqual(rejected("invalid_no_document"));
  });

  test("rejects a package relationship to a Word part the zip does not hold", async () => {
    const zip = buildZip([
      { name: "[Content_Types].xml", data: contentTypesFor("/document.xml", WORD_MAIN) },
      { name: "_rels/.rels", data: relationshipTo("document.xml") },
      { name: "other.xml", data: documentXml() },
    ]);
    expect(await validateDocx(zip)).toEqual(rejected("invalid_no_document"));
  });

  test("accepts a named Word part whose name is not valid percent-encoding", async () => {
    const zip = buildZip([
      { name: "[Content_Types].xml", data: contentTypesFor("/doc%zz.xml", WORD_MAIN) },
      { name: "_rels/.rels", data: relationshipTo("doc%zz.xml") },
      { name: "doc%zz.xml", data: documentXml() },
    ]);
    expect(await validateDocx(zip)).toEqual({ isValid: true });
  });

  test("rejects a named part whose extension has no content type", async () => {
    const zip = buildZip([
      { name: "[Content_Types].xml", data: CONTENT_TYPES },
      { name: "_rels/.rels", data: relationshipTo("main.bin") },
      { name: "main.bin", data: documentXml() },
    ]);
    expect(await validateDocx(zip)).toEqual(rejected("invalid_no_document"));
  });

  test("rejects a package whose relationships part uses an unknown compression method", async () => {
    const zip = buildZip([
      { name: "[Content_Types].xml", data: contentTypesFor("/document.xml", WORD_MAIN) },
      { name: "_rels/.rels", data: relationshipTo("document.xml") },
      { name: "document.xml", data: documentXml() },
    ]);
    const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
    const local = indexOf(zip, "_rels/.rels") - 30;
    const central = indexOf(zip, "_rels/.rels", local + 31) - 46;
    view.setUint16(local + 8, 12, true);
    view.setUint16(central + 10, 12, true);
    expect(await validateDocx(zip)).toEqual(rejected("invalid_no_document"));
  });

  test("accepts a named Word part given by a backslashed, percent-encoded or upper-case target", async () => {
    for (const { target, part, name } of [
      { target: "CONTENT\\MAIN.XML", part: "/content/main.xml", name: "content/main.xml" },
      { target: "My%20Document.xml", part: "/My%20Document.xml", name: "my%20document.xml" },
      { target: "A&amp;B.xml", part: "/A&amp;B.xml", name: "A&B.xml" },
      { target: "&#x41;&#66;.xml", part: "/AB.xml", name: "ab.xml" },
      { target: "&#x0000041;&#00000066;.xml", part: "/AB.xml", name: "ab.xml" },
    ]) {
      const zip = buildZip([
        { name: "[Content_Types].xml", data: contentTypesFor(part, WORD_MAIN) },
        { name: "_rels/.rels", data: relationshipTo(target) },
        { name, data: documentXml() },
      ]);
      expect(await validateDocx(zip)).toEqual({ isValid: true });
    }
  });

  test("rejects a percent-encoded target whose zip entry holds the decoded name", async () => {
    const zip = buildZip([
      { name: "[Content_Types].xml", data: contentTypesFor("/My%20Document.xml", WORD_MAIN) },
      { name: "_rels/.rels", data: relationshipTo("My%20Document.xml") },
      { name: "My Document.xml", data: documentXml() },
    ]);
    expect(await validateDocx(zip)).toEqual(rejected("invalid_no_document"));
  });

  test("ignores relationships and overrides inside comments", async () => {
    const commented = (xml: string) =>
      xml
        .replace(/<(Relationship|Override) /, "<!--<$1 ")
        .replace(/\/>(<\/(?:Relationships|Types)>)$/, "/>-->$1");
    const relationships = relationshipTo("document.xml");
    const contentTypes = contentTypesFor("/document.xml", WORD_MAIN);
    for (const { rels, types } of [
      { rels: commented(relationships), types: contentTypes },
      { rels: relationships, types: commented(contentTypes) },
      {
        rels: relationships.replace("<Relationship ", "<!-- unterminated <Relationship "),
        types: contentTypes,
      },
    ]) {
      const zip = buildZip([
        { name: "[Content_Types].xml", data: types },
        { name: "_rels/.rels", data: rels },
        { name: "document.xml", data: documentXml() },
      ]);
      expect(await validateDocx(zip)).toEqual(rejected("invalid_no_document"));
    }
    const kept = buildZip([
      {
        name: "[Content_Types].xml",
        data: contentTypes.replace("<Override ", "<!-- note --><Override "),
      },
      {
        name: "_rels/.rels",
        data: relationships.replace("<Relationship ", "<!-- a --><!-- b --><Relationship "),
      },
      { name: "document.xml", data: documentXml() },
    ]);
    expect(await validateDocx(kept)).toEqual({ isValid: true });
  });

  test("reads package relationships and content types encoded as UTF-16 with a byte order mark", async () => {
    const utf16 = (xml: string, littleEndian: boolean) => {
      const text = xml.replace('encoding="UTF-8"', 'encoding="UTF-16"');
      const out = new Uint8Array(2 + text.length * 2);
      const view = new DataView(out.buffer);
      view.setUint16(0, 0xfeff, littleEndian);
      for (let i = 0; i < text.length; i++)
        view.setUint16(2 + i * 2, text.charCodeAt(i), littleEndian);
      return out;
    };
    for (const littleEndian of [true, false]) {
      const zip = buildZip([
        {
          name: "[Content_Types].xml",
          data: utf16(contentTypesFor("/document.xml", WORD_MAIN), littleEndian),
        },
        { name: "_rels/.rels", data: utf16(relationshipTo("document.xml"), littleEndian) },
        { name: "document.xml", data: documentXml() },
      ]);
      expect(await validateDocx(zip)).toEqual({ isValid: true });
    }
  });

  test("accepts a Strict officeDocument relationship and a Word type from a Default", async () => {
    const strict = relationshipTo(
      "document.xml",
      'Type="http://purl.oclc.org/ooxml/officeDocument/relationships/officeDocument"',
    );
    expect(await validateDocx(rootDocument(strict))).toEqual({ isValid: true });
    const byDefault = `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="${WORD_MAIN}"/></Types>`;
    expect(await validateDocx(rootDocument(undefined, byDefault))).toEqual({ isValid: true });
  });

  test("rejects a package relationship to a presentation", async () => {
    const zip = buildZip([
      {
        name: "[Content_Types].xml",
        data: contentTypesFor(
          "/ppt/presentation.xml",
          "application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml",
        ),
      },
      { name: "_rels/.rels", data: relationshipTo("ppt/presentation.xml") },
      { name: "ppt/presentation.xml", data: "<p:presentation/>" },
    ]);
    expect(await validateDocx(zip)).toEqual(rejected("invalid_no_document"));
  });

  test("rejects a Word part reached by an external or non-officeDocument relationship", async () => {
    const external = relationshipTo(
      "document.xml",
      `Type="${OFFICE_DOCUMENT}" TargetMode="External"`,
    );
    const thumbnail = relationshipTo(
      "document.xml",
      'Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/thumbnail"',
    );
    for (const relationships of [external, thumbnail]) {
      expect(await validateDocx(rootDocument(relationships))).toEqual(
        rejected("invalid_no_document"),
      );
    }
  });

  test("rejects package parts that inflate past 1 MiB rather than reading them whole", async () => {
    const padded = relationshipTo("document.xml") + " ".repeat(1024 * 1024);
    for (const method of [0, 8] as const) {
      const zip = buildZip([
        { name: "[Content_Types].xml", data: contentTypesFor("/document.xml", WORD_MAIN) },
        { name: "_rels/.rels", data: padded, method },
        { name: "document.xml", data: documentXml() },
      ]);
      expect(await validateDocx(zip)).toEqual(rejected("invalid_no_document"));
    }
  });

  test("reads package parts with unterminated tags and long attribute runs in linear time", async () => {
    const filler = "<Override ".repeat(20_000) + `<Override ${"a".repeat(600_000)}>`;
    const contentTypes = contentTypesFor("/document.xml", WORD_MAIN).replace(
      "</Types>",
      `${filler}</Types>`,
    );
    const relationships = relationshipTo("document.xml").replace(
      "</Relationships>",
      `<Relationship ${"b".repeat(200_000)}>${"<Relationship ".repeat(20_000)}</Relationships>`,
    );
    expect(await validateDocx(rootDocument(relationships, contentTypes))).toEqual({
      isValid: true,
    });
  });

  test("still checks every entry's integrity when the relationship names the Word part", async () => {
    const zip = buildZip([
      { name: "[Content_Types].xml", data: contentTypesFor("/document.xml", WORD_MAIN) },
      { name: "_rels/.rels", data: relationshipTo("document.xml") },
      { name: "document.xml", data: documentXml("Hello"), method: 0 },
    ]);
    zip.set(encoder.encode("Jello"), indexOf(zip, "Hello"));
    expect(await validateDocx(zip)).toEqual(rejected("invalid_integrity", " (document.xml)"));
  });

  test("rejects a document part nested deeper than word/, even written with backslashes", async () => {
    const zip = buildZip([
      { name: "[Content_Types].xml", data: CONTENT_TYPES },
      { name: "word\\glossary\\document.xml", data: documentXml() },
    ]);
    expect(await validateDocx(zip)).toEqual(rejected("invalid_no_document"));
  });
});

describe("inspectDocx", () => {
  test("rejects a record Common Crawl marked truncated, even when the zip reads", async () => {
    const check = await inspectDocx(docxBytes(), {
      warcTruncated: "length",
      archive: COMMON_CRAWL,
    });
    expect(check).toEqual({
      valid: false,
      sizeBytes: docxBytes().length,
      code: "invalid_warc_truncated",
      error: "File is truncated: Common Crawl cut the record short (WARC-Truncated: length)",
    });
    if (check.valid) throw new Error("expected the record to be rejected");
    expect(failureReasonOf(check.error, false)).toBe("invalid_warc_truncated");
  });

  test("names no archive when the caller does not say which one cut the record", async () => {
    expect(await inspectDocx(docxBytes(), { warcTruncated: "time" })).toMatchObject({
      code: "invalid_warc_truncated",
      error: "File is truncated: the archive cut the record short (WARC-Truncated: time)",
    });
  });

  test("hashes a valid docx", async () => {
    const data = docxBytes();
    expect(await inspectDocx(data)).toEqual({
      valid: true,
      sha256: await computeHash(data),
      sizeBytes: data.length,
    });
  });
});

describe("computeHash", () => {
  test("produces consistent hash for same input", async () => {
    const data = encoder.encode("test data");
    expect(await computeHash(data)).toBe(await computeHash(data));
  });

  test("produces different hash for different input", async () => {
    expect(await computeHash(encoder.encode("test data 1"))).not.toBe(
      await computeHash(encoder.encode("test data 2")),
    );
  });

  test("handles empty data", async () => {
    expect(await computeHash(new Uint8Array(0))).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
  });
});

describe("declaredInflatedBytes", () => {
  test("sums what the central directory says the entries inflate to", () => {
    const body = "x".repeat(10_000);
    const zip = buildZip([
      { name: "[Content_Types].xml", data: CONTENT_TYPES },
      { name: "word/document.xml", data: body },
    ]);
    expect(declaredInflatedBytes(zip)).toBe(encoder.encode(CONTENT_TYPES).length + body.length);
  });

  test("reads the 64-bit sizes of zip64 entries", () => {
    const body = "y".repeat(5000);
    const zip = buildZip([
      { name: "[Content_Types].xml", data: CONTENT_TYPES, zip64: true },
      { name: "word/document.xml", data: body, zip64: true },
    ]);
    expect(declaredInflatedBytes(zip)).toBe(encoder.encode(CONTENT_TYPES).length + body.length);
  });

  test("is null for bytes with no readable central directory", () => {
    expect(declaredInflatedBytes(new Uint8Array(10))).toBeNull();
    expect(declaredInflatedBytes(encoder.encode("not a zip ".repeat(20)))).toBeNull();
  });

  test("is null when the end record points at a central directory that does not parse", () => {
    const zip = docxBytes();
    const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
    const end = zip.length - 22;
    view.setUint32(view.getUint32(end + 16, true), 0, true);
    expect(declaredInflatedBytes(zip)).toBeNull();
  });
});

import { describe, expect, test } from "bun:test";
import {
  EXAMPLE_TYPES,
  examplesCsv,
  filenamePattern,
  likeAnchors,
  parseExampleRows,
  publishedSlices,
} from "../apps/site/src/lib/examples.ts";

const matches = (terms: readonly string[], filename: string) =>
  new RegExp(filenamePattern(terms), "i").test(filename);

describe("filename patterns", () => {
  test("separators between words may be punctuation, digits or nothing", () => {
    for (const name of ["Board_Meeting_Notes.docx", "meeting-notes", "MeetingNotes2024.docx"]) {
      expect(matches(["meeting notes"], name)).toBe(true);
    }
  });

  test("a word must not continue into other letters, including accented ones", () => {
    expect(matches(["minutes"], "minutesheet.docx")).toBe(false);
    expect(matches(["nda"], "13. Hafta Latin Edebiyatında.docx")).toBe(false);
    expect(matches(["nda"], "Mutual-NDA-v2.docx")).toBe(true);
  });

  test("short terms also need a non-digit boundary, so encoded names do not match", () => {
    expect(matches(["nda"], "NDA5NTQxMC40MDI.docx")).toBe(false);
    expect(matches(["sop"], "REB-SOP-103-002.docx")).toBe(true);
    expect(matches(["minutes"], "Minutes2024.docx")).toBe(true);
  });

  test("a star opens the start or end of a term", () => {
    expect(matches(["*vertrag"], "Mietvertrag_Muster.docx")).toBe(true);
    expect(matches(["vertrag"], "Mietvertrag_Muster.docx")).toBe(false);
    expect(matches(["checklist*"], "Checklisten-2024.docx")).toBe(true);
  });
});

describe("example types", () => {
  test("slugs are unique and related types exist", () => {
    const slugs = EXAMPLE_TYPES.map((t) => t.slug);
    expect(new Set(slugs).size).toBe(slugs.length);
    for (const type of EXAMPLE_TYPES) {
      for (const related of type.related) {
        expect(slugs).toContain(related);
        expect(related).not.toBe(type.slug);
      }
    }
  });

  test("every include term matches itself and passes its type's LIKE prefilter", () => {
    for (const type of EXAMPLE_TYPES) {
      const anchors = likeAnchors(type.match.include).map((a) => a.slice(1, -1));
      for (const term of type.match.include) {
        const filename = `2024_${term.replace(/\*/g, "").replace(/ /g, "_")}.docx`;
        expect(matches(type.match.include, filename)).toBe(true);
        expect(anchors.some((a) => filename.toLowerCase().includes(a))).toBe(true);
      }
    }
  });
});

describe("query results", () => {
  const row = {
    slug: "memo",
    slice: {
      total: 2,
      languages: 1,
      english: 2,
      measured: 2,
      quartiles: [100, 150, 200],
      corpusMedianWords: 400,
      facets: { languages: [{ id: "en", count: 2 }], lengths: [{ id: "0", count: 2 }] },
      samples: [
        {
          id: "a",
          filename: 'Staff "memo", June.docx',
          type: "correspondence",
          topic: "education",
          language: "en",
          words: 150,
          confidence: 0.9,
        },
      ],
      rows: [["a", 'Staff "memo", June.docx', "correspondence", null, "en", 150, 0.9]],
    },
  };

  test("rows parse into slices and CSV fields are quoted", () => {
    const [slice] = parseExampleRows([row]);
    expect(slice?.type.slug).toBe("memo");
    expect(slice?.quartiles).toEqual([100, 150, 200]);
    expect(slice?.samples[0]?.topic).toBe("education");
    const csv = examplesCsv(slice?.rows ?? []);
    expect(csv.split("\r\n")[1]).toStartWith(
      'a,"Staff ""memo"", June.docx",correspondence,,en,150,0.9,',
    );
  });

  test("CSV cells that a spreadsheet would run as formulas are neutralised", () => {
    const [slice] = parseExampleRows([row]);
    const doc = slice?.samples[0];
    if (!doc) throw new Error("missing sample");
    const csv = examplesCsv([
      { ...doc, filename: "-084-Complaint-Form.docx" },
      { ...doc, filename: '=HYPERLINK("x"),1' },
      { ...doc, filename: "@SUM(A1)", confidence: null },
    ]);
    expect(csv.split("\r\n").slice(1, 4)).toEqual([
      `a,'-084-Complaint-Form.docx,correspondence,education,en,150,0.9,https://docxcorp.us/documents/a.docx,https://docxcorp.us/extracted/a.txt`,
      `a,"'=HYPERLINK(""x""),1",correspondence,education,en,150,0.9,https://docxcorp.us/documents/a.docx,https://docxcorp.us/extracted/a.txt`,
      `a,'@SUM(A1),correspondence,education,en,150,,https://docxcorp.us/documents/a.docx,https://docxcorp.us/extracted/a.txt`,
    ]);
  });

  test("publishing nothing fails the build", () => {
    const [slice] = parseExampleRows([row]);
    expect(() => publishedSlices(slice ? [slice] : [])).toThrow();
  });

  test("unknown slugs and malformed rows are rejected", () => {
    expect(() => parseExampleRows([{ ...row, slug: "nope" }])).toThrow();
    expect(() =>
      parseExampleRows([{ slug: "memo", slice: { ...row.slice, total: "2" } }]),
    ).toThrow();
  });
});

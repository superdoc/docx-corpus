import { expect, test } from "bun:test";
import type { BrowseDocument, LanguageFacet } from "../apps/site/src/lib/browse-api.ts";
import {
  activeFiltersHtml,
  barWidth,
  confClass,
  confidenceLabel,
  confStr,
  escHtml,
  languageStrip,
  languageStripHtml,
  pagination,
  paginationHtml,
  rowHtml,
  tableHtml,
  taxonomyGridHtml,
  truncHash,
} from "../apps/site/src/lib/browse-render.ts";

const DOC: BrowseDocument = {
  id: "0123456789abcdef",
  filename: '<b>"x"</b>.docx',
  type: "legal",
  topic: null,
  language: null,
  confidence: 0.65,
};

test("confidence formats with two decimals and a colour band", () => {
  expect([0.95, 0.8, 0.7, 0.2, null].map(confClass)).toEqual([
    "conf-g",
    "conf-g",
    "conf-y",
    "conf-r",
    "conf-r",
  ]);
  expect(confStr(0.5)).toBe("0.50");
  expect(confStr(null)).toBe("—");
  expect(confidenceLabel(0)).toBe("any");
  expect(confidenceLabel(0.7)).toBe("0.70");
});

test("hashes shorten to their first eight and last four characters", () => {
  expect(truncHash(DOC.id)).toBe("01234567...cdef");
});

test("text is escaped before it goes into HTML", () => {
  expect(escHtml(`<a href="x">'&'</a>`)).toBe(
    "&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;",
  );
  expect(escHtml(null)).toBe("");
});

test("document rows escape filenames and fall back for missing fields", () => {
  const row = rowHtml(DOC);
  expect(row).toContain("&lt;b&gt;&quot;x&quot;&lt;/b&gt;.docx");
  expect(row).not.toContain("<b>");
  expect(row).toContain('<td class="mono">—</td>');
  expect(row).toContain('class="mono conf-y"');
  expect(rowHtml({ ...DOC, filename: null })).toContain('data-doc-name="unknown.docx"');
  expect(tableHtml([])).toContain("No documents found");
  expect(rowHtml({ ...DOC, id: "<script>x</script>" })).not.toContain("<script>");
});

test("pagination shows five pages around the current one and a jump to the last", () => {
  expect(pagination(25, 1)).toBeNull();
  const middle = pagination(250, 5);
  expect(middle?.info).toBe("page 5 of 10");
  expect(middle?.buttons.map((b) => b.label)).toEqual([
    "&laquo;",
    "3",
    "4",
    "5",
    "6",
    "7",
    "...",
    "10",
    "&raquo;",
  ]);
  expect(middle?.buttons.find((b) => b.active)?.page).toBe(5);
  const last = pagination(250, 10);
  expect(last?.buttons.map((b) => b.page)).toEqual([9, 8, 9, 10, 11]);
  expect(last?.buttons.at(-1)?.disabled).toBe(true);
  expect(pagination(250, 1)?.buttons[0]?.disabled).toBe(true);
});

test("active filters render as removable pills", () => {
  const html = activeFiltersHtml({ type: "legal", topic: "", lang: "en", minConf: 0.6 });
  expect(html.match(/data-clear="(\w+)"/g)).toEqual([
    'data-clear="type"',
    'data-clear="lang"',
    'data-clear="minConf"',
  ]);
  expect(activeFiltersHtml({ type: "", topic: "finance", lang: "", minConf: 0 })).toContain(
    'topic: finance <button data-clear="topic">',
  );
  expect(activeFiltersHtml({ type: "", topic: "", lang: "", minConf: 0 })).toBe("");
});

test("taxonomy bars scale against the largest facet and mark the active one", () => {
  expect(barWidth(1, 3)).toBe("33.3%");
  const html = taxonomyGridHtml(
    [
      { id: "legal", label: "Legal", count: 4 },
      { id: "forms", label: "Forms", count: 1 },
    ],
    "forms",
    "data-type",
  );
  expect(html.match(/class="tax-cell[^"]*"/g)).toEqual([
    'class="tax-cell"',
    'class="tax-cell active"',
  ]);
  expect(html.match(/width:[\d.]+%/g)).toEqual(["width:100.0%", "width:25.0%"]);
});

test("the language strip shows ten languages and folds the rest into one bar", () => {
  const languages: LanguageFacet[] = Array.from({ length: 12 }, (_, i) => ({
    code: `l${i}`,
    name: `Language ${i}`,
    count: 12 - i,
    percentage: 12 - i,
  }));
  const strip = languageStrip(languages, "l3");
  expect(strip.bars).toHaveLength(10);
  expect(strip.bars.map((b) => b.text)).toEqual([
    "#fff",
    "#fff",
    "var(--ink)",
    "var(--ink)",
    "var(--ink)",
    "#fff",
    "#fff",
    "#fff",
    "#fff",
    "#fff",
  ]);
  expect(strip.bars.filter((b) => b.active).map((b) => b.code)).toEqual(["l3"]);
  expect(strip.other).toEqual({ flex: 3, more: 2 });
  expect(strip.bars.map((b) => b.color)).toEqual([
    "#173FC8",
    "#3B5FD6",
    "#6A88E3",
    "#8399E8",
    "#A7B6F0",
    "#4B5563",
    "#434b57",
    "#3b424c",
    "#333a41",
    "#2b3137",
  ]);
  expect(strip.legend).toHaveLength(12);
  expect(strip.legend.map((l) => l.color).slice(9)).toEqual(["#2b3137", "#d0d0d0", "#d0d0d0"]);
  expect(languageStrip(languages.slice(0, 3), "").other).toBeNull();
});

test("language codes and names are escaped in the strip and its legend", () => {
  const { row, legend } = languageStripHtml(
    [{ code: '"x', name: "<i>Lang</i>", count: 1, percentage: 100 }],
    "",
  );
  expect(row).toContain('data-lang="&quot;x" title="&lt;i&gt;Lang&lt;/i&gt; 100%">&quot;X</div>');
  expect(legend).toContain("&lt;i&gt;Lang&lt;/i&gt; 100%");
  expect(`${row}${legend}`).not.toContain("<i>");
});

test("pagination HTML marks the current page, disables dead ends and skips the gap", () => {
  expect(paginationHtml(25, 1)).toBe("");
  const html = paginationHtml(250, 1);
  expect(html).toContain('<div class="pagination-info">page 1 of 10</div>');
  expect(html).toContain('<button class="pg-btn" disabled data-page="0">&laquo;</button>');
  expect(html).toContain('<button class="pg-btn active" data-page="1">1</button>');
  expect(html).toContain('<button class="pg-btn" disabled>...</button>');
  expect(html).toContain('<button class="pg-btn" data-page="2">&raquo;</button>');
});

test("languages past the tenth fold into one grey bar counting the rest", () => {
  const languages: LanguageFacet[] = Array.from({ length: 12 }, (_, i) => ({
    code: `l${i}`,
    name: `Language ${i}`,
    count: 1,
    percentage: 2,
  }));
  const { row } = languageStripHtml(languages, "");
  expect(row).toContain(
    '<div class="lang-bar" style="flex:4;background:#d0d0d0;color:#4B5563;font-size:0.6rem">+2</div>',
  );
  expect(languageStripHtml(languages.slice(0, 2), "").row).not.toContain("+");
});

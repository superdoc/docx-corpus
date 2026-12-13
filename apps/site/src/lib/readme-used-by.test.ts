import { expect, test } from "bun:test";
import { USED_BY_END, USED_BY_START, renderUsedBy, withUsedBy } from "./readme-used-by.ts";

const univer = {
  title: "Univer",
  url: "https://github.com/dream-num/univer",
  summary: "Checked its Word pagination on multi-page documents from the corpus.",
};

test("each featured project becomes one linked line, followed by the link to every project", () => {
  expect(renderUsedBy([univer], 48).split("\n")).toEqual([
    USED_BY_START,
    "- [Univer](https://github.com/dream-num/univer): checked its Word pagination on multi-page documents from the corpus.",
    "",
    "[See all 48 projects built on the corpus](https://docxcorp.us/built-on).",
    USED_BY_END,
  ]);
});

test("only the text between the markers is replaced", () => {
  const readme = `# docx-corpus\n\n## Used by\n\n${USED_BY_START}\nold\n${USED_BY_END}\n\n## Verify\n`;
  expect(withUsedBy(readme, `${USED_BY_START}\nnew\n${USED_BY_END}`)).toBe(
    `# docx-corpus\n\n## Used by\n\n${USED_BY_START}\nnew\n${USED_BY_END}\n\n## Verify\n`,
  );
});

test("a README without the markers is an error, not a silent no-op", () => {
  expect(() => withUsedBy("# docx-corpus\n", "x")).toThrow("used-by:start");
  expect(() => withUsedBy(`${USED_BY_END}\n${USED_BY_START}\n`, "x")).toThrow();
});

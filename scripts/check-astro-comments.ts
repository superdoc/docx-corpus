import { convertToTSX } from "@astrojs/compiler";
import ts from "typescript";

const files = (
  await Bun.$`git ls-files -z --cached --others --exclude-standard -- '*.astro'`.text()
)
  .split("\0")
  .filter(Boolean);

const found: string[] = [];

for (const file of files) {
  const tsx = await convertToTSX(await Bun.file(file).text(), { filename: file });
  const source = ts.createSourceFile(
    file,
    tsx.code,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  const comments = new Map<number, string>();
  const markupText: ts.Node[] = [];
  const collect = (pos: number, end: number): void => {
    comments.set(pos, tsx.code.slice(pos, end).split("\n")[0] ?? "");
  };
  const visit = (node: ts.Node): void => {
    if (ts.isJSDoc(node)) return;
    if (ts.isJsxText(node)) {
      markupText.push(node);
      return;
    }
    const children = node.getChildren(source);
    for (const child of children) visit(child);
    if (children.length > 0) return;
    ts.forEachLeadingCommentRange(tsx.code, node.pos, collect);
    ts.forEachTrailingCommentRange(tsx.code, node.end, collect);
  };
  visit(source);
  const { start, end } = tsx.metaRanges.body;
  for (const [pos, text] of comments) {
    const inTemplate = pos >= start && pos < end;
    const inMarkupText = markupText.some((node) => pos >= node.pos && pos < node.end);
    if (inTemplate && !inMarkupText) found.push(`${file}: ${text}`);
  }
}

if (found.length > 0) {
  process.stderr.write(
    `${found.join("\n")}\nRemove these comments from .astro templates. Make the code say it with a name, a type, a test or a lint rule.\n`,
  );
  process.exit(1);
}

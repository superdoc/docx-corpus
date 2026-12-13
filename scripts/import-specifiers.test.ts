import { expect, test } from "bun:test";
import ts from "typescript";
import { importSpecifiers } from "./import-specifiers";

const everyForm = `
import "side-effect";
import value from "default";
import * as namespace from "namespace";
import { named } from "named";
import type { Only } from "type-only";
import { type Mixed } from "type-specifier";
import legacy = require("import-equals");
export * from "star";
export * as reexported from "../../apps/cli/flags";
export { named as renamed } from "export-named";
export type { Only as Again } from "export-type";
export { value };
type Imported = import("type-node").Thing;
type Queried = typeof import("type-query");
declare module "augmented" {
  import inner from "inside-module";
}
const lazy = await import("dynamic");
const common = require("required");
const templated = await import(\`template\`);
const computed = await import(namespace.path);
const notRequire = load("not-an-import");
`;

const expected = [
  "side-effect",
  "default",
  "namespace",
  "named",
  "type-only",
  "type-specifier",
  "import-equals",
  "star",
  "../../apps/cli/flags",
  "export-named",
  "export-type",
  "type-node",
  "type-query",
  "inside-module",
  "dynamic",
  "required",
  "template",
  "augmented",
];

test("every import and re-export form yields its specifier", () => {
  expect(importSpecifiers("forms.ts", everyForm)).toEqual(expected);
});

test("nothing ts.preProcessFile finds is missed", () => {
  const preProcessed = ts
    .preProcessFile(everyForm, true, true)
    .importedFiles.map((imported) => imported.fileName);
  expect(preProcessed).not.toContain("../../apps/cli/flags");
  const found = importSpecifiers("forms.ts", everyForm);
  expect(preProcessed.filter((specifier) => !found.includes(specifier))).toEqual([]);
});

test("JSX in the TSX that .astro files compile to does not hide imports", () => {
  const tsx = `import Card from "../components/Card.astro";
import { load } from "@docx-corpus/shared/storage/keys";
export default function render() { return <div><Card value={load()} /></div>; }
`;
  expect(importSpecifiers("page.astro.tsx", tsx)).toEqual([
    "../components/Card.astro",
    "@docx-corpus/shared/storage/keys",
  ]);
});

test("an ambient module declared in a script file is not an import", () => {
  expect(importSpecifiers("globals.d.ts", 'declare module "ambient" {}')).toEqual([]);
});

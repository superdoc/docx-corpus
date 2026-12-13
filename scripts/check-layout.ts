import { isRecord } from "@docx-corpus/shared/is-record";
import { existsSync } from "node:fs";
import { dirname } from "node:path";

const NAME = /^@docx-corpus\/[a-z0-9-]+$/;
const TYPESCRIPT = /\.[cm]?tsx?$/;
const CONFIG = /^[^/]+\.config\.ts$/;

async function readJson(path: string): Promise<Record<string, unknown>> {
  const parsed: unknown = await Bun.file(path).json();
  if (!isRecord(parsed)) throw new Error(`${path} is not a JSON object`);
  return parsed;
}

const { workspaces } = await readJson("package.json");
if (!Array.isArray(workspaces)) throw new Error("package.json workspaces is not a list");
const files = (await Bun.$`git ls-files -z --cached --others --exclude-standard`.text())
  .split("\0")
  .filter((file) => file !== "" && existsSync(file));
const found = new Set<string>();

for (const file of files) {
  const dir = /^(?:[^/]+\/)*?__tests__(?=\/)/.exec(file)?.[0];
  if (dir) found.add(`${dir}: put each test beside the code it tests, not in __tests__.`);
}

for (const pattern of workspaces.filter((item) => typeof item === "string")) {
  for await (const manifest of new Bun.Glob(`${pattern}/package.json`).scan(".")) {
    const dir = dirname(manifest);
    const { name, type } = await readJson(manifest);
    if (typeof name !== "string" || !NAME.test(name)) {
      found.add(`${manifest}: name ${JSON.stringify(name)} must be @docx-corpus/<name>.`);
    }
    if (type !== "module") found.add(`${manifest}: set "type": "module".`);
    for (const file of files.filter((path) => path.startsWith(`${dir}/`))) {
      const path = file.slice(dir.length + 1);
      if (TYPESCRIPT.test(path) && !path.startsWith("src/") && !CONFIG.test(path)) {
        found.add(`${file}: put TypeScript under ${dir}/src/.`);
      }
    }
  }
}

if (found.size > 0) {
  process.stderr.write(`${[...found].join("\n")}\n`);
  process.exit(1);
}

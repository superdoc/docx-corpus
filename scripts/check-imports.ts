import { existsSync } from "node:fs";
import { dirname, join, normalize, relative, resolve } from "node:path";
import { convertToTSX } from "@astrojs/compiler";
import ts from "typescript";
import { importSpecifiers } from "./import-specifiers";

const SHARED_BARREL = "@docx-corpus/shared";
const SCRAPER = "@docx-corpus/scraper";
const SCRAPER_CORE = "@docx-corpus/scraper/core";
const LIBRARY = /^(packages\/[^/]+|db)$/;
const APP = /^apps\/[^/]+$/;

type Workspace = { dir: string; name: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const stringList = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];

async function readJson(path: string): Promise<Record<string, unknown>> {
  const parsed: unknown = await Bun.file(path).json();
  if (!isRecord(parsed)) throw new Error(`${path} is not a JSON object`);
  return parsed;
}

function tsconfig(path: string): ts.ParsedCommandLine {
  const parsed = ts.getParsedCommandLineOfConfigFile(
    path,
    {},
    {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
        throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"));
      },
    },
  );
  if (!parsed) throw new Error(`${path} could not be read`);
  return parsed;
}

async function workspaces(): Promise<Workspace[]> {
  const found: Workspace[] = [];
  for (const pattern of stringList((await readJson("package.json")).workspaces)) {
    for await (const manifest of new Bun.Glob(`${pattern}/package.json`).scan(".")) {
      const dir = dirname(manifest);
      const name = (await readJson(manifest)).name;
      found.push({ dir, name: typeof name === "string" ? name : dir });
    }
  }
  return found;
}

async function readSpecifiers(file: string): Promise<string[]> {
  const text = await Bun.file(file).text();
  if (!file.endsWith(".astro")) return importSpecifiers(file, text);
  return importSpecifiers(`${file}.tsx`, (await convertToTSX(text)).code);
}

const specifiersByFile = new Map<string, Promise<string[]>>();
function specifiers(file: string): Promise<string[]> {
  const cached = specifiersByFile.get(file);
  if (cached) return cached;
  const read = readSpecifiers(file);
  specifiersByFile.set(file, read);
  return read;
}

const all = await workspaces();
const ownerOf = (path: string): Workspace | undefined =>
  all
    .filter((workspace) => path === workspace.dir || path.startsWith(`${workspace.dir}/`))
    .sort((a, b) => b.dir.length - a.dir.length)[0];
const byName = new Map(all.map((workspace) => [workspace.name, workspace]));

const packageName = (specifier: string): string =>
  specifier
    .split("/")
    .slice(0, specifier.startsWith("@") ? 2 : 1)
    .join("/");

const found: string[] = [];
const report = (file: string, specifier: string, reason: string): void => {
  found.push(`${file}: "${specifier}" ${reason}`);
};

const tracked = async (...patterns: string[]): Promise<string[]> =>
  (await Bun.$`git ls-files -z --cached --others --exclude-standard -- ${patterns}`.text())
    .split("\0")
    .filter((path) => path !== "" && existsSync(path));

const sources = await tracked(
  "*.ts",
  "*.tsx",
  "*.mts",
  "*.cts",
  "*.js",
  "*.mjs",
  "*.cjs",
  "*.astro",
);

for (const file of sources) {
  const owner = ownerOf(file);
  for (const specifier of await specifiers(file)) {
    const relativePath = specifier.startsWith(".");
    const target = relativePath
      ? ownerOf(normalize(join(dirname(file), specifier)))
      : byName.get(packageName(specifier));
    if (!target || target === owner) continue;
    if (owner && LIBRARY.test(owner.dir) && APP.test(target.dir)) {
      report(file, specifier, `is in ${target.dir}. A library must not depend on an app.`);
    } else if (relativePath) {
      report(file, specifier, `reaches into ${target.dir}. Import ${target.name} by name instead.`);
    }
  }
}

const runsOutsideBun = (specifier: string): string | undefined => {
  if (specifier === "bun" || specifier.startsWith("bun:")) return "is Bun-only.";
  if (specifier === SHARED_BARREL) {
    return "pulls in Bun through its database client. Import a runtime-neutral subpath.";
  }
  if (
    (specifier === SCRAPER || specifier.startsWith(`${SCRAPER}/`)) &&
    specifier !== SCRAPER_CORE
  ) {
    return `is not runtime-neutral. Import ${SCRAPER_CORE}.`;
  }
  return undefined;
};

const projects = (await tracked("tsconfig*.json", "*/tsconfig*.json"))
  .filter((path) => path !== "tsconfig.base.json")
  .map((path) => ({ dir: dirname(path), config: tsconfig(path) }));

const outsideNodeModules = (path: string): boolean => !path.includes("/node_modules/");

async function resolvedImports(file: string, options: ts.CompilerOptions): Promise<string[]> {
  return (await specifiers(file))
    .map(
      (specifier) =>
        ts.resolveModuleName(specifier, resolve(file), options, ts.sys).resolvedModule
          ?.resolvedFileName,
    )
    .filter((path): path is string => path !== undefined && outsideNodeModules(path));
}

for (const { dir, config } of projects) {
  if (config.fileNames.length === 0 || (config.options.types ?? []).includes("bun")) continue;
  const astroFiles = sources.filter(
    (file) => file.endsWith(".astro") && file.startsWith(`${dir}/`),
  );
  const astroImports = await Promise.all(
    astroFiles.map((file) => resolvedImports(file, config.options)),
  );
  const program = ts.createProgram([...config.fileNames, ...astroImports.flat()], config.options);
  const runtimeFiles = new Set([
    ...astroFiles,
    ...program
      .getSourceFiles()
      .map((source) => source.fileName)
      .filter(outsideNodeModules)
      .map((name) => relative(process.cwd(), name)),
  ]);
  for (const file of runtimeFiles) {
    for (const specifier of await specifiers(file)) {
      const reason = runsOutsideBun(specifier);
      if (reason) report(file, specifier, `${reason} ${dir} does not run on Bun.`);
    }
  }
}

if (found.length > 0) {
  process.stderr.write(
    `${[...new Set(found)].join("\n")}\nKeep each runtime's imports inside what it can run. Each tsconfig's types say where its files run.\n`,
  );
  process.exit(1);
}

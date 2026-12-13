import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const ROOT = join(import.meta.dir, "..");

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item) => typeof item === "string") : [];
}

function pushPaths(workflow: string): string[] {
  const parsed: unknown = Bun.YAML.parse(readFileSync(join(ROOT, workflow), "utf8"));
  const on = isRecord(parsed) ? parsed.on : undefined;
  const push = isRecord(on) ? on.push : undefined;
  return isRecord(push) ? strings(push.paths) : [];
}

function workerEntrypoint(app: string): string {
  const config: unknown = Bun.TOML.parse(readFileSync(join(ROOT, app, "wrangler.toml"), "utf8"));
  const main = isRecord(config) ? config.main : undefined;
  if (typeof main !== "string") throw new Error(`${app}/wrangler.toml has no main`);
  return `${app}/${main}`;
}

async function localImports(entrypoints: string[]): Promise<string[]> {
  const build = await Bun.build({
    entrypoints: entrypoints.map((path) => join(ROOT, path)),
    root: ROOT,
    target: "browser",
    external: ["cloudflare:*"],
    metafile: true,
    throw: true,
  });
  return Object.keys(build.metafile?.inputs ?? {})
    .map((path) => relative(ROOT, resolve(path)))
    .filter((path) => !path.includes("node_modules"));
}

test.each([
  [".github/workflows/deploy-worker.yml", "apps/api"],
  [".github/workflows/deploy-files.yml", "apps/files"],
])("%s deploys on a change to any file its Worker bundles", async (workflow, app) => {
  const entrypoint = workerEntrypoint(app);
  const filters = pushPaths(workflow).map((pattern) => new Bun.Glob(pattern));
  const imports = await localImports([entrypoint]);
  expect(imports).toContain(entrypoint);
  expect(imports.filter((path) => !filters.some((filter) => filter.match(path)))).toEqual([]);
});

test("deploy-site.yml deploys on a change to any shared file the site imports", async () => {
  const site = join(ROOT, "apps/site");
  const specifiers = new Set<string>();
  const sources = [...new Bun.Glob("src/**/*.{ts,astro}").scanSync(site), "astro.config.mjs"];
  for (const file of sources) {
    if (file.endsWith(".test.ts")) continue;
    const source = readFileSync(join(site, file), "utf8");
    for (const match of source.matchAll(/["'](@docx-corpus\/shared(?:\/[\w/-]+)?)["']/g)) {
      if (match[1]) specifiers.add(match[1]);
    }
  }
  const entrypoints = [...specifiers].map((specifier) =>
    relative(ROOT, Bun.resolveSync(specifier, site)),
  );
  expect(entrypoints).not.toHaveLength(0);
  const filters = pushPaths(".github/workflows/deploy-site.yml").map(
    (pattern) => new Bun.Glob(pattern),
  );
  const imports = await localImports(entrypoints);
  expect(imports.filter((path) => !filters.some((filter) => filter.match(path)))).toEqual([]);
});

test("the Dockerfile copies the package.json of every workspace before it runs bun install", () => {
  const manifest: unknown = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  const workspaces = strings(isRecord(manifest) ? manifest.workspaces : undefined).flatMap(
    (pattern) =>
      pattern.endsWith("/*")
        ? [...new Bun.Glob(`${pattern}/package.json`).scanSync({ cwd: ROOT })].map((path) =>
            path.slice(0, -"/package.json".length),
          )
        : [pattern],
  );
  const dockerfile = readFileSync(join(ROOT, "Dockerfile"), "utf8");
  const install = dockerfile.search(/^RUN bun install/m);
  expect(install).toBeGreaterThan(0);
  const copied = [
    ...dockerfile.slice(0, install).matchAll(/^COPY (\S+)\/package\.json /gm),
  ].flatMap((match) => match[1] ?? []);
  const sorted = (dirs: string[]) => dirs.toSorted((a, b) => a.localeCompare(b));
  expect(sorted(copied)).toEqual(sorted(workspaces));
});

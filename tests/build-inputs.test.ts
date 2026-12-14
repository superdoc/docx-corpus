import { isRecord } from "@docx-corpus/shared/is-record";
import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const ROOT = join(import.meta.dir, "..");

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
  const sources = [...new Bun.Glob("src/**/*.{ts,astro}").scanSync(site), "astro.config.ts"];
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

test.each(["Dockerfile", "apps/cli/Dockerfile"])(
  "%s copies the package.json of every workspace before it runs bun install",
  (dockerfilePath) => {
    const manifest: unknown = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
    const workspaces = strings(isRecord(manifest) ? manifest.workspaces : undefined).flatMap(
      (pattern) =>
        pattern.endsWith("/*")
          ? [...new Bun.Glob(`${pattern}/package.json`).scanSync({ cwd: ROOT })].map((path) =>
              path.slice(0, -"/package.json".length),
            )
          : [pattern],
    );
    const dockerfile = readFileSync(join(ROOT, dockerfilePath), "utf8");
    const install = dockerfile.search(/^RUN bun install/m);
    expect(install).toBeGreaterThan(0);
    const copied = [
      ...dockerfile.slice(0, install).matchAll(/^COPY (\S+)\/package\.json /gm),
    ].flatMap((match) => match[1] ?? []);
    const sorted = (dirs: string[]) => dirs.toSorted((a, b) => a.localeCompare(b));
    expect(sorted(copied)).toEqual(sorted(workspaces));
  },
);

test("apps/cli/Dockerfile runs a script that exists and that the image copies", () => {
  const dockerfile = readFileSync(join(ROOT, "apps/cli/Dockerfile"), "utf8");
  const command: unknown = JSON.parse(/^CMD (.+)$/m.exec(dockerfile)?.[1] ?? "null");
  const scripts = strings(command).filter((arg) => arg.endsWith(".ts"));
  const copied = [...dockerfile.matchAll(/^COPY (\S+)\/ \.\/\1\/$/gm)].flatMap(
    (match) => match[1] ?? [],
  );
  expect(scripts).toHaveLength(1);
  for (const script of scripts) {
    expect(existsSync(join(ROOT, script))).toBe(true);
    expect(copied.some((dir) => script.startsWith(`${dir}/`))).toBe(true);
  }
});

test("apps/cli/Dockerfile syncs the extractor's Python project from all its local sources", () => {
  const project = "packages/extractor/python";
  const pyproject: unknown = Bun.TOML.parse(
    readFileSync(join(ROOT, project, "pyproject.toml"), "utf8"),
  );
  const tool = isRecord(pyproject) ? pyproject.tool : undefined;
  const uv = isRecord(tool) ? tool.uv : undefined;
  const sources = isRecord(uv) && isRecord(uv.sources) ? Object.values(uv.sources) : [];
  const paths = sources.flatMap((source) =>
    isRecord(source) && typeof source.path === "string" ? [join(project, source.path)] : [],
  );
  expect(paths).not.toHaveLength(0);

  const dockerfile = readFileSync(join(ROOT, "apps/cli/Dockerfile"), "utf8");
  const sync = dockerfile.search(new RegExp(`^RUN cd ${project} && uv sync --frozen `, "m"));
  expect(sync).toBeGreaterThan(0);
  const copied = [...dockerfile.slice(0, sync).matchAll(/^COPY ((?:\S+ )+)\S+$/gm)].flatMap(
    (match) => (match[1] ?? "").trim().split(" "),
  );
  const needed = [
    ...paths.map((path) => `${path}/`),
    `${project}/pyproject.toml`,
    `${project}/uv.lock`,
  ];
  expect(needed.filter((path) => !copied.includes(path))).toEqual([]);
  expect(dockerfile).toContain(
    `\nCOPY --from=extractor-python /app/${project}/.venv/ ./${project}/.venv/\n`,
  );
  const pythons = dockerfile.match(/^ENV UV_PYTHON_INSTALL_DIR=(\S+)/m)?.[1];
  expect(pythons).toBeDefined();
  expect(dockerfile).toContain(`\nCOPY --from=extractor-python ${pythons}/ ${pythons}/\n`);
});

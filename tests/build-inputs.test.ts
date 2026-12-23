import { isRecord } from "@docx-corpus/shared/is-record";
import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item) => typeof item === "string") : [];
}

test("apps/cli/Dockerfile copies the package.json of every workspace before it runs bun install", () => {
  const manifest: unknown = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  const workspaces = strings(isRecord(manifest) ? manifest.workspaces : undefined).flatMap(
    (pattern) =>
      pattern.endsWith("/*")
        ? [...new Bun.Glob(`${pattern}/package.json`).scanSync({ cwd: ROOT })].map((path) =>
            path.slice(0, -"/package.json".length),
          )
        : [pattern],
  );
  const dockerfile = readFileSync(join(ROOT, "apps/cli/Dockerfile"), "utf8");
  const install = dockerfile.search(/^RUN bun install/m);
  expect(install).toBeGreaterThan(0);
  const copied = [
    ...dockerfile.slice(0, install).matchAll(/^COPY (\S+)\/package\.json /gm),
  ].flatMap((match) => match[1] ?? []);
  const sorted = (dirs: string[]) => dirs.toSorted((a, b) => a.localeCompare(b));
  expect(sorted(copied)).toEqual(sorted(workspaces));
});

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

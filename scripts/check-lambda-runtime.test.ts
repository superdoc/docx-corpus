import { isRecord } from "@docx-corpus/shared/is-record";
import { expect, test } from "bun:test";
import { REGION, declaredRuntime, runtimeMismatch } from "./check-lambda-runtime";

test("a matching runtime passes", () => {
  expect(runtimeMismatch("cc-fetch", "nodejs22.x", "nodejs22.x")).toBeUndefined();
});

test("a different runtime names both and the command that changes it", () => {
  const message = runtimeMismatch("cc-fetch", "nodejs22.x", "nodejs20.x");
  expect(message).toContain("cc-fetch runs nodejs20.x in AWS");
  expect(message).toContain("declares lambdaRuntime nodejs22.x");
  expect(message).toContain(
    "aws lambda update-function-configuration --function-name cc-fetch --region us-east-1 --runtime nodejs22.x",
  );
});

test("a missing or malformed lambdaRuntime is rejected", () => {
  expect(() => declaredRuntime({})).toThrow("lambdaRuntime");
  expect(() => declaredRuntime({ lambdaRuntime: "node22" })).toThrow("lambdaRuntime");
});

const lambdas: { path: string; manifest: Record<string, unknown>; deploy: string }[] = [];
for await (const path of new Bun.Glob("apps/*/package.json").scan(`${import.meta.dir}/..`)) {
  const manifest: unknown = await Bun.file(`${import.meta.dir}/../${path}`).json();
  if (!isRecord(manifest) || !isRecord(manifest.scripts)) continue;
  const deploy = manifest.scripts.deploy;
  if (typeof deploy === "string" && deploy.includes("update-function-code")) {
    lambdas.push({ path, manifest, deploy });
  }
}

test("both Lambdas are found", () => {
  expect(lambdas.map(({ path }) => path).toSorted((a, b) => a.localeCompare(b))).toEqual([
    "apps/cc-fetch/package.json",
    "apps/cdx-filter/package.json",
  ]);
});

for (const { path, manifest, deploy } of lambdas) {
  test(`${path} declares the runtime its Node types target`, () => {
    const runtimeMajor = /^nodejs(\d+)\.x$/.exec(declaredRuntime(manifest))?.[1];
    const types = isRecord(manifest.devDependencies) ? manifest.devDependencies["@types/node"] : "";
    const typesMajor = /^[\^~]?(\d+)\./.exec(String(types))?.[1];
    expect(runtimeMajor).toBeDefined();
    expect(runtimeMajor).toBe(typesMajor);
  });

  test(`${path} uploads code only after the live runtime of the same function passes`, () => {
    const [, checked, uploaded, region] =
      /check-lambda-runtime\.ts (\S+) && aws lambda update-function-code --function-name (\S+) --region (\S+) /.exec(
        deploy,
      ) ?? [];
    expect(checked).toBeDefined();
    expect(uploaded).toBe(checked);
    expect(region).toBe(REGION);
  });
}

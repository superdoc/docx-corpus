import { isRecord } from "@docx-corpus/shared/is-record";

export const REGION = "us-east-1";

export function runtimeMismatch(name: string, expected: string, live: string): string | undefined {
  if (live === expected) return undefined;
  return [
    `${name} runs ${live} in AWS, but its package.json declares lambdaRuntime ${expected}. Nothing was deployed.`,
    `To move the function to ${expected}, run:`,
    `  aws lambda update-function-configuration --function-name ${name} --region ${REGION} --runtime ${expected}`,
    `To stay on ${live}, set lambdaRuntime and @types/node to that Node major instead.`,
  ].join("\n");
}

export function declaredRuntime(manifest: unknown): string {
  const runtime = isRecord(manifest) ? manifest.lambdaRuntime : undefined;
  if (typeof runtime !== "string" || !/^nodejs\d+\.x$/.test(runtime)) {
    throw new Error(`package.json needs "lambdaRuntime": "nodejs<major>.x"`);
  }
  return runtime;
}

if (import.meta.main) {
  const name = process.argv[2];
  if (!name) throw new Error("usage: check-lambda-runtime.ts <function-name>");
  const expected = declaredRuntime(await Bun.file("package.json").json());
  const result =
    await Bun.$`aws lambda get-function-configuration --function-name ${name} --region ${REGION} --query Runtime --output text`
      .quiet()
      .nothrow();
  if (result.exitCode !== 0) {
    process.stderr.write(
      `Could not read the live runtime of ${name}:\n${result.stderr.toString()}`,
    );
    process.exit(1);
  }
  const problem = runtimeMismatch(name, expected, result.stdout.toString().trim());
  if (problem) {
    process.stderr.write(`${problem}\n`);
    process.exit(1);
  }
}

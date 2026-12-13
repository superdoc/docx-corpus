import { resolve } from "node:path";
import { writeErrorLine, writeLine } from "@docx-corpus/shared";
import { parseFlags } from "../flags";

const HELP = `
corpus export - Export corpus metadata to HuggingFace

Usage
  corpus export [options]

Exports classified document metadata to a Parquet file and optionally
pushes to HuggingFace. Wraps ml/export-hf.py, run with uv in the ml
project. uv installs its dependencies on first run.

Options
  --push                Push to HuggingFace (default: local export only)
  --private             Create as private dataset
  --output, -o <path>   Local parquet output path (default: docx-corpus.parquet)
  --help, -h            Show this help

Setup
  Install uv (https://docs.astral.sh/uv/).
  uv run --project ml --no-default-groups hf auth login   # Required for --push

Examples
  corpus export                    # Dry run: export parquet locally
  corpus export --push             # Export and push to HuggingFace
  corpus export --push --private   # Push as private dataset
`;

export async function runExport(args: string[]) {
  const flags = parseFlags(args, HELP, {
    push: { type: "boolean", default: false },
    private: { type: "boolean", default: false },
    output: { type: "string", short: "o", default: "docx-corpus.parquet" },
  });
  const projectDir = resolve(import.meta.dir, "../../../../ml");
  const scriptPath = resolve(projectDir, "export-hf.py");

  const uvArgs = ["uv", "run", "--project", projectDir, "--no-default-groups", scriptPath];

  if (flags.push) uvArgs.push("--push");
  if (flags.private) uvArgs.push("--private");
  uvArgs.push("--output", flags.output);

  writeLine("HuggingFace Export");
  writeLine("==================");
  writeLine(`Script: ${scriptPath}`);
  writeLine(`Output: ${flags.output}`);
  writeLine(`Push:   ${flags.push ? "yes" : "no (dry run)"}`);
  writeLine("");

  const proc = Bun.spawn(uvArgs, {
    cwd: resolve(import.meta.dir, "../../../.."),
    stdio: ["inherit", "inherit", "inherit"],
  });

  const exitCode = await proc.exited;

  if (exitCode !== 0) {
    writeErrorLine(`\nExport failed with exit code ${exitCode}`);
    process.exit(1);
  }
}

import { resolve } from "node:path";
import { blank, createDb, header, keyValue, loadDatabaseUrl, section } from "@docx-corpus/shared";
import { parseFlags, positiveInt } from "../flags";

const HELP = `
corpus classify - Classify documents by type and topic

Usage
  corpus classify [options]

Runs the trained XLM-RoBERTa classifiers on all unclassified documents.
Wraps scripts/classification/classify.py, run with uv in the
scripts/classification project. uv installs its dependencies on first run.
Documents extracted with no words are reported as "no text" and skipped.

Options
  --models-dir, -m <dir>   Path to trained models (default: ./models)
  --batch-size, -b <n>     Inference batch size (default: 128)
  --languages, -l <codes>  Comma-separated language filter (e.g. en,ru)
  --modal                  Run on Modal cloud GPUs
  --workers, -w <n>        Modal parallel workers (default: 20)
  --gpu <type>             Modal GPU type (default: a10g)
  --help, -h               Show this help

Setup
  Install uv (https://docs.astral.sh/uv/). --modal also installs the
  project's modal extra and needs Modal set up (see scripts/classification).

Examples
  corpus classify                              # Classify all pending
  corpus classify -m ~/data/models -b 256      # Custom models dir + batch
  corpus classify -l en,ru                     # Only English and Russian
  corpus classify --modal --workers 20         # Cloud GPU classification
`;

export async function runClassify(args: string[]) {
  const flags = parseFlags(args, HELP, {
    "models-dir": { type: "string", short: "m", default: "./models" },
    "batch-size": { type: "string", short: "b", default: "128" },
    languages: { type: "string", short: "l" },
    modal: { type: "boolean", default: false },
    workers: { type: "string", short: "w", default: "20" },
    gpu: { type: "string", default: "a10g" },
  });
  const batchSize = positiveInt(flags["batch-size"], "--batch-size");
  const workers = positiveInt(flags.workers, "--workers");
  const db = await createDb(loadDatabaseUrl());

  try {
    const stats = await db.getClassificationStats();
    header("docx-corpus", "classify");
    section("Current state");
    keyValue("classified", stats.classified);
    keyValue("pending", stats.pending);
    keyValue("no text", stats.noText);
    blank();

    if (stats.pending === 0) {
      console.log("All documents are already classified.");
      return;
    }

    const scriptDir = resolve(import.meta.dir, "../../../scripts/classification");
    const scriptPath = resolve(scriptDir, "classify.py");

    const pythonArgs = [
      "uv",
      "run",
      "--project",
      scriptDir,
      ...(flags.modal ? ["--extra", "modal"] : []),
      "python",
      scriptPath,
      "--models-dir",
      flags["models-dir"],
      "--batch-size",
      String(batchSize),
    ];

    if (flags.languages) {
      pythonArgs.push("--languages", flags.languages);
    }

    if (flags.modal) {
      pythonArgs.push("--modal");
      pythonArgs.push("--workers", String(workers));
      pythonArgs.push("--gpu", flags.gpu);
    }

    section("Running classifier");
    console.log(`Script:    ${scriptPath}`);
    console.log(`Models:    ${flags["models-dir"]}`);
    console.log(`Batch:     ${batchSize}`);
    console.log(
      `Modal:     ${flags.modal ? `yes (${workers} workers, ${flags.gpu})` : "no (local)"}`,
    );
    if (flags.languages) console.log(`Languages: ${flags.languages}`);
    blank();

    const proc = Bun.spawn(pythonArgs, {
      cwd: scriptDir,
      stdio: ["inherit", "inherit", "inherit"],
    });

    const exitCode = await proc.exited;

    if (exitCode !== 0) {
      console.error(`\nClassification failed with exit code ${exitCode}`);
      process.exit(1);
    }

    blank();
    const updated = await db.getClassificationStats();
    section("Updated state");
    keyValue("classified", updated.classified);
    keyValue("pending", updated.pending);
    keyValue("no text", updated.noText);
  } finally {
    await db.close();
  }
}

import { REPO_ROOT } from "../repo-root";
import { resolve } from "node:path";
import {
  blank,
  CHARS_PER_WORD,
  createDb,
  type DbClient,
  DEFAULT_MIN_WORDS,
  header,
  keyValue,
  loadDatabaseUrl,
  section,
  writeErrorLine,
  writeLine,
  positiveInt,
} from "@docx-corpus/shared";
import { parseFlags } from "../flags";
import { version } from "../../../../package.json";

const HELP = `
corpus classify - Classify documents by type and topic

Usage
  corpus classify [options]

Runs the trained XLM-RoBERTa classifiers on all unclassified documents.
Wraps ml/classify.py, run with uv in the ml project. uv installs its
dependencies on first run.
Documents extracted with no words are reported as "no text", and those with
fewer than --min-words words and ${CHARS_PER_WORD} characters per word as "too
short"; both are skipped. The command exits non-zero if the text of any
document could not be fetched or classified.

Options
  --models-dir, -m <dir>   Path to trained models (default: ./models)
  --batch-size, -b <n>     Inference batch size (default: 128)
  --languages, -l <codes>  Comma-separated language filter (e.g. en,ru)
  --limit <n>              Classify at most n pending documents (default: all)
  --min-words <n>          Skip documents with fewer words (default: ${DEFAULT_MIN_WORDS})
  --modal                  Run on Modal cloud GPUs
  --workers, -w <n>        Modal parallel workers (default: 20)
  --gpu <type>             Modal GPU type (default: a10g)
  --help, -h               Show this help

Environment Variables
  Public documents' text is fetched from docxcorp.us (or EXTRACTED_TEXT_BASE_URL
  on local runs). Private documents' text is read from the bucket, and nothing
  is written to it. --modal runs need the docx-r2-read Modal secret and take
  the R2 variables from it.
  DATABASE_URL            PostgreSQL connection string (required)
  CLOUDFLARE_ACCOUNT_ID   Cloudflare account ID (for private documents)
  R2_ACCESS_KEY_ID        R2 access key; read-only is enough (for private documents)
  R2_SECRET_ACCESS_KEY    R2 secret key (for private documents)
  R2_BUCKET_NAME          R2 bucket (default: docx-corpus)
  R2_ENDPOINT             S3-compatible endpoint to use in place of R2 (e.g. local)

Setup
  Install uv (https://docs.astral.sh/uv/). --modal also installs the
  project's modal group and needs Modal set up once, with a read-only R2
  token scoped to the bucket:
    uv run --project ml --only-group modal modal setup
    uv run --project ml --only-group modal modal secret create docx-db DATABASE_URL="postgres://..."
    uv run --project ml --only-group modal modal secret create docx-r2-read \\
      CLOUDFLARE_ACCOUNT_ID=... R2_ACCESS_KEY_ID=... R2_SECRET_ACCESS_KEY=... R2_BUCKET_NAME=docx-corpus

Examples
  corpus classify                              # Classify all pending
  corpus classify -m ~/data/models -b 256      # Custom models dir + batch
  corpus classify -l en,ru                     # Only English and Russian
  corpus classify --limit 2000                 # A sample of 2,000 pending
  corpus classify --modal --workers 20         # Cloud GPU classification
`;

export function parseClassifyFlags(args: string[]) {
  const flags = parseFlags(args, HELP, {
    "models-dir": { type: "string", short: "m", default: "./models" },
    "batch-size": { type: "string", short: "b", default: "128" },
    languages: { type: "string", short: "l" },
    limit: { type: "string" },
    "min-words": { type: "string", default: String(DEFAULT_MIN_WORDS) },
    modal: { type: "boolean", default: false },
    workers: { type: "string", short: "w", default: "20" },
    gpu: { type: "string", default: "a10g" },
  });
  return {
    modelsDir: flags["models-dir"],
    batchSize: positiveInt(flags["batch-size"], "--batch-size") ?? 128,
    languages: flags.languages,
    limit: positiveInt(flags.limit, "--limit"),
    minWords: positiveInt(flags["min-words"], "--min-words") ?? DEFAULT_MIN_WORDS,
    modal: flags.modal,
    workers: positiveInt(flags.workers, "--workers") ?? 20,
    gpu: flags.gpu,
  };
}

type ClassifyOptions = ReturnType<typeof parseClassifyFlags>;

export function classifyScriptArgs(o: ClassifyOptions): string[] {
  return [
    "--models-dir",
    o.modelsDir,
    "--batch-size",
    String(o.batchSize),
    "--min-words",
    String(o.minWords),
    ...(o.limit ? ["--limit", String(o.limit)] : []),
    ...(o.languages ? ["--languages", o.languages] : []),
    ...(o.modal ? ["--modal", "--workers", String(o.workers), "--gpu", o.gpu] : []),
  ];
}

export async function runClassify(args: string[]) {
  const options = parseClassifyFlags(args);
  const { modelsDir, batchSize, languages, limit, minWords, modal, workers, gpu } = options;
  const db = await createDb(loadDatabaseUrl());

  try {
    const stats = await db.getClassificationStats(minWords);
    header("docx-corpus", version);
    section("Current state");
    printStats(stats);
    blank();

    if (stats.pending === 0) {
      writeLine("All documents are already classified.");
      return;
    }

    const scriptDir = resolve(REPO_ROOT, "ml");
    const scriptPath = resolve(scriptDir, "classify.py");

    const pythonArgs = [
      "uv",
      "run",
      "--project",
      scriptDir,
      "--no-default-groups",
      "--group",
      "classify",
      ...(modal ? ["--group", "modal"] : []),
      "python",
      scriptPath,
      ...classifyScriptArgs(options),
    ];

    section("Running classifier");
    writeLine(`Script:    ${scriptPath}`);
    writeLine(`Models:    ${modelsDir}`);
    writeLine(`Batch:     ${batchSize}`);
    writeLine(`Limit:     ${limit ?? "all pending"}`);
    writeLine(`Min words: ${minWords}`);
    writeLine(`Modal:     ${modal ? `yes (${workers} workers, ${gpu})` : "no (local)"}`);
    if (languages) writeLine(`Languages: ${languages}`);
    blank();

    const proc = Bun.spawn(pythonArgs, {
      cwd: scriptDir,
      stdio: ["inherit", "inherit", "inherit"],
    });

    const exitCode = await proc.exited;

    if (exitCode !== 0) {
      writeErrorLine(`\nClassification failed with exit code ${exitCode}`);
      process.exit(1);
    }

    blank();
    const updated = await db.getClassificationStats(minWords);
    section("Updated state");
    printStats(updated);
  } finally {
    await db.close();
  }
}

function printStats(stats: Awaited<ReturnType<DbClient["getClassificationStats"]>>) {
  keyValue("classified", stats.classified);
  keyValue("pending", stats.pending);
  keyValue("no text", stats.noText);
  keyValue("too short", stats.tooShort);
}

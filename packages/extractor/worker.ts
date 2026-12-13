import { dirname, join } from "node:path";

const PYTHON_DIR = join(dirname(import.meta.path), "python");
export const DOCUMENT_TIME_LIMIT_SECONDS = 20;
const PYTHON_COMMAND = [
  join(PYTHON_DIR, ".venv", "bin", "python"),
  join(PYTHON_DIR, "extract_server.py"),
  String(DOCUMENT_TIME_LIMIT_SECONDS),
];

export const timeoutMessage = (seconds: number) =>
  `Document processing timed out after ${seconds}s`;

export const WORKER_CRASHED = "Python process closed unexpectedly";
export const WORKER_NOT_INITIALIZED = "Extractor not initialized";
export const MALFORMED_RESPONSE = "Malformed response from Python extractor";

export class WorkerError extends Error {
  override name = "WorkerError";
}

export const FACETS = [
  "hasTrackedChanges",
  "hasMergedCells",
  "hasNestedTables",
  "hasContentControls",
  "hasFields",
  "hasTextBoxes",
  "hasFootnotes",
  "hasComments",
  "hasRtl",
  "hasEquations",
  "isProtected",
] as const;

export type Facets = Record<(typeof FACETS)[number], boolean>;

export type ExtractionResponse =
  | {
      success: true;
      text: string;
      wordCount: number;
      charCount: number;
      tableCount: number;
      imageCount: number;
      pageCount: number | null;
      sectionCount: number;
      language: string;
      languageConfidence: number;
      extraction: Record<string, unknown>;
      facets: Facets;
      docProps: Record<string, string>;
      extractor: string;
    }
  | { success: false; error: string };

export interface ExtractionWorker {
  readonly extractor: string;
  extract(filePath: string): Promise<ExtractionResponse>;
  stop(): Promise<void>;
}

export type WorkerFactory = (signal?: AbortSignal) => Promise<ExtractionWorker>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseFacets(value: unknown): Facets | undefined {
  if (!isRecord(value)) return undefined;
  const facets: Partial<Facets> = {};
  for (const name of FACETS) {
    const flag = value[name];
    if (typeof flag !== "boolean") return undefined;
    facets[name] = flag;
  }
  return isComplete(facets) ? facets : undefined;
}

function isComplete(facets: Partial<Facets>): facets is Facets {
  return FACETS.every((name) => facets[name] !== undefined);
}

function parseDocProps(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined;
  const props: Record<string, string> = {};
  for (const [key, prop] of Object.entries(value)) {
    if (typeof prop !== "string") return undefined;
    props[key] = prop;
  }
  return props;
}

function parseLine(line: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    throw new WorkerError(MALFORMED_RESPONSE, { cause: line.slice(0, 200) });
  }
  if (!isRecord(value)) throw new WorkerError(MALFORMED_RESPONSE, { cause: line.slice(0, 200) });
  return value;
}

export function parseExtractionResponse(line: string): ExtractionResponse {
  const value = parseLine(line);
  if (value.success === false && typeof value.error === "string") {
    return { success: false, error: value.error };
  }
  const {
    text,
    wordCount,
    charCount,
    tableCount,
    imageCount,
    pageCount,
    sectionCount,
    language,
    languageConfidence,
    extraction,
    extractor,
  } = value;
  const facets = parseFacets(value.facets);
  const docProps = parseDocProps(value.docProps);
  if (
    value.success === true &&
    typeof text === "string" &&
    typeof wordCount === "number" &&
    typeof charCount === "number" &&
    typeof tableCount === "number" &&
    typeof imageCount === "number" &&
    (typeof pageCount === "number" || pageCount === null) &&
    typeof sectionCount === "number" &&
    typeof language === "string" &&
    typeof languageConfidence === "number" &&
    isRecord(extraction) &&
    facets !== undefined &&
    docProps !== undefined &&
    typeof extractor === "string"
  ) {
    return {
      success: true,
      text,
      wordCount,
      charCount,
      tableCount,
      imageCount,
      pageCount,
      sectionCount,
      language,
      languageConfidence,
      extraction,
      facets,
      docProps,
      extractor,
    };
  }
  throw new WorkerError(MALFORMED_RESPONSE, { cause: line.slice(0, 200) });
}

async function* readLines(stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of stream) {
    buffer += decoder.decode(chunk, { stream: true });
    let newline = buffer.indexOf("\n");
    while (newline !== -1) {
      yield buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf("\n");
    }
  }
}

class PythonWorker implements ExtractionWorker {
  private readonly lines: AsyncGenerator<string>;
  extractor = "";

  private constructor(private readonly proc: Bun.Subprocess<"pipe", "pipe", "inherit">) {
    this.lines = readLines(proc.stdout);
  }

  static async start(command: string[], signal?: AbortSignal): Promise<PythonWorker> {
    const proc = Bun.spawn(command, { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
    const worker = new PythonWorker(proc);
    const cancel = () => proc.kill("SIGKILL");
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      if (signal?.aborted) throw new WorkerError("Worker start was cancelled");
      await worker.expectReady();
      worker.extractor = await worker.expectInitialized();
    } catch (err) {
      await worker.stop();
      throw err;
    } finally {
      signal?.removeEventListener("abort", cancel);
    }
    return worker;
  }

  private async expectReady(): Promise<void> {
    if (parseLine(await this.readLine()).ready !== true) {
      throw new WorkerError("Python extractor did not signal ready");
    }
  }

  private async expectInitialized(): Promise<string> {
    const signal = parseLine(await this.readLine());
    if (signal.initialized !== true) {
      throw new WorkerError("Python extractor did not signal initialized");
    }
    if (typeof signal.extractor !== "string" || signal.extractor === "") {
      throw new WorkerError("Python extractor did not name itself when initialized");
    }
    return signal.extractor;
  }

  private async readLine(): Promise<string> {
    let next: IteratorResult<string>;
    try {
      next = await this.lines.next();
    } catch (err) {
      throw new WorkerError(WORKER_CRASHED, { cause: err });
    }
    if (next.done) throw new WorkerError(WORKER_CRASHED);
    return next.value;
  }

  async extract(filePath: string): Promise<ExtractionResponse> {
    if (this.proc.exitCode !== null || this.proc.signalCode !== null) {
      throw new WorkerError(WORKER_CRASHED);
    }
    try {
      await this.proc.stdin.write(`${filePath}\n`);
      await this.proc.stdin.flush();
    } catch (err) {
      throw new WorkerError(WORKER_CRASHED, { cause: err });
    }
    return parseExtractionResponse(await this.readLine());
  }

  async stop(): Promise<void> {
    try {
      await this.proc.stdin.end();
    } catch {}
    this.proc.kill("SIGKILL");
    await this.proc.exited;
  }
}

export function pythonWorkerFactory(command: string[] = PYTHON_COMMAND): WorkerFactory {
  return (signal) => PythonWorker.start(command, signal);
}

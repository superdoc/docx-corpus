import { dirname, join } from "node:path";

const PYTHON_DIR = join(dirname(import.meta.path), "python");
const PYTHON_COMMAND = [
  join(PYTHON_DIR, ".venv", "bin", "python"),
  join(PYTHON_DIR, "extract_server.py"),
];

export const WORKER_CRASHED = "Python process closed unexpectedly";
export const WORKER_NOT_INITIALIZED = "Extractor not initialized";
export const MALFORMED_RESPONSE = "Malformed response from Python extractor";

/** The extraction worker failed, not the document; the worker must be replaced. */
export class WorkerError extends Error {
  override name = "WorkerError";
}

export type ExtractionResponse =
  | {
      success: true;
      text: string;
      wordCount: number;
      charCount: number;
      tableCount: number;
      imageCount: number;
      language: string;
      languageConfidence: number;
      extraction: Record<string, unknown>;
    }
  | { success: false; error: string };

export interface ExtractionWorker {
  /** Extracts one file. Throws WorkerError when the worker itself fails. */
  extract(filePath: string): Promise<ExtractionResponse>;
  stop(): Promise<void>;
}

/** Starts a worker. Aborting the signal cancels a worker that is still starting. */
export type WorkerFactory = (signal?: AbortSignal) => Promise<ExtractionWorker>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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

/** Validates one stdout line from extract_server.py. */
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
    language,
    languageConfidence,
    extraction,
  } = value;
  if (
    value.success === true &&
    typeof text === "string" &&
    typeof wordCount === "number" &&
    typeof charCount === "number" &&
    typeof tableCount === "number" &&
    typeof imageCount === "number" &&
    typeof language === "string" &&
    typeof languageConfidence === "number" &&
    isRecord(extraction)
  ) {
    return {
      success: true,
      text,
      wordCount,
      charCount,
      tableCount,
      imageCount,
      language,
      languageConfidence,
      extraction,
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

/** A long-lived extract_server.py process speaking JSON lines over stdin/stdout. */
class PythonWorker implements ExtractionWorker {
  private readonly lines: AsyncGenerator<string>;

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
      await worker.expectSignal("ready");
      await worker.expectSignal("initialized");
    } catch (err) {
      await worker.stop();
      throw err;
    } finally {
      signal?.removeEventListener("abort", cancel);
    }
    return worker;
  }

  private async expectSignal(key: "ready" | "initialized"): Promise<void> {
    if (parseLine(await this.readLine())[key] !== true) {
      throw new WorkerError(`Python extractor did not signal ${key}`);
    }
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
    } catch {
      // The pipe is already closed when the process has exited.
    }
    this.proc.kill("SIGKILL");
    await this.proc.exited;
  }
}

/** Starts extract_server.py workers; tests pass a different command that speaks the same protocol. */
export function pythonWorkerFactory(command: string[] = PYTHON_COMMAND): WorkerFactory {
  return (signal) => PythonWorker.start(command, signal);
}

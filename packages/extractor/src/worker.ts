import { isRecord } from "@docx-corpus/shared/is-record";
import { mkdtemp, rm } from "node:fs/promises";
import { createConnection, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const PYTHON_DIR = join(dirname(import.meta.path), "..", "python");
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

const FACETS = [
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

function parseExtractionResponse(line: string): ExtractionResponse {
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

async function nextLine(lines: AsyncGenerator<string>): Promise<string> {
  let next: IteratorResult<string>;
  try {
    next = await lines.next();
  } catch (err) {
    throw new WorkerError(WORKER_CRASHED, { cause: err });
  }
  if (next.done) throw new WorkerError(WORKER_CRASHED);
  return next.value;
}

function extractorName(signal: Record<string, unknown>): string {
  if (typeof signal.extractor !== "string" || signal.extractor === "") {
    throw new WorkerError("Python extractor did not name itself when initialized");
  }
  return signal.extractor;
}

class Server {
  private constructor(
    private readonly proc: Bun.Subprocess<"pipe", "pipe", "inherit">,
    readonly socketPath: string,
    readonly extractor: string,
  ) {}

  static async start(command: string[], socketPath: string, signal?: AbortSignal): Promise<Server> {
    const proc = Bun.spawn([...command, socketPath], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "inherit",
    });
    const lines = readLines(proc.stdout);
    const cancel = () => proc.kill("SIGKILL");
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      if (signal?.aborted) throw new WorkerError("Worker start was cancelled");
      if (parseLine(await nextLine(lines)).ready !== true) {
        throw new WorkerError("Python extractor did not signal ready");
      }
      const initialized = parseLine(await nextLine(lines));
      if (initialized.initialized !== true) {
        throw new WorkerError("Python extractor did not signal initialized");
      }
      return new Server(proc, socketPath, extractorName(initialized));
    } catch (err) {
      proc.kill("SIGKILL");
      await proc.exited;
      throw err;
    } finally {
      signal?.removeEventListener("abort", cancel);
    }
  }

  get running(): boolean {
    return this.proc.exitCode === null && this.proc.signalCode === null;
  }

  async stop(): Promise<void> {
    try {
      await this.proc.stdin.end();
    } catch {}
    this.proc.kill("SIGKILL");
    await this.proc.exited;
  }
}

function socketStream(socket: Socket): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      socket.on("data", (chunk: Buffer) => controller.enqueue(chunk));
      socket.on("close", () => controller.close());
    },
  });
}

class ForkedWorker implements ExtractionWorker {
  private closed = false;

  private constructor(
    private readonly socket: Socket,
    private readonly lines: AsyncGenerator<string>,
    private readonly ended: Promise<void>,
    private readonly pid: number,
    readonly extractor: string,
  ) {
    void ended.then(() => {
      this.closed = true;
    });
  }

  static async connect(server: Server, signal?: AbortSignal): Promise<ForkedWorker> {
    if (signal?.aborted) throw new WorkerError("Worker start was cancelled");
    const socket = createConnection(server.socketPath);
    socket.on("error", () => {});
    const ended = new Promise<void>((resolve) => socket.once("close", () => resolve()));
    const lines = readLines(socketStream(socket));
    const cancel = () => socket.destroy();
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      const hello = parseLine(await nextLine(lines));
      if (typeof hello.pid !== "number" || !Number.isSafeInteger(hello.pid) || hello.pid <= 0) {
        throw new WorkerError("Python worker did not send its process ID");
      }
      return new ForkedWorker(socket, lines, ended, hello.pid, extractorName(hello));
    } catch (err) {
      socket.destroy();
      throw err;
    } finally {
      signal?.removeEventListener("abort", cancel);
    }
  }

  async extract(filePath: string): Promise<ExtractionResponse> {
    if (this.closed) throw new WorkerError(WORKER_CRASHED);
    this.socket.write(`${filePath}\n`);
    return parseExtractionResponse(await nextLine(this.lines));
  }

  async stop(): Promise<void> {
    if (!this.closed) {
      try {
        process.kill(this.pid, "SIGKILL");
      } catch {}
    }
    this.socket.destroy();
    await this.ended;
  }
}

export interface WorkerPool {
  start: WorkerFactory;
  stop(): Promise<void>;
}

class PythonPool implements WorkerPool {
  private current: Promise<Server> | undefined;
  private dir: Promise<string> | undefined;
  private launched = 0;

  constructor(private readonly command: string[]) {}

  start = async (signal?: AbortSignal): Promise<ExtractionWorker> => {
    const server = await this.server(signal);
    try {
      return await ForkedWorker.connect(server, signal);
    } catch (err) {
      if (signal?.aborted) throw err;
      return ForkedWorker.connect(await this.server(signal, server), signal);
    }
  };

  stop = async (): Promise<void> => {
    const pending = this.current;
    const dir = this.dir;
    this.current = undefined;
    this.dir = undefined;
    const server = await pending?.catch(() => undefined);
    await server?.stop();
    if (dir) await rm(await dir, { recursive: true, force: true });
  };

  private async server(signal?: AbortSignal, unreachable?: Server): Promise<Server> {
    const pending = this.current;
    if (pending) {
      const server = await pending;
      if (server !== unreachable && server.running) return server;
      if (this.current === pending) {
        this.current = undefined;
        await server.stop();
      }
    }
    this.current ??= this.launch(signal);
    return this.current;
  }

  private launch(signal?: AbortSignal): Promise<Server> {
    const launching = (async () => {
      this.dir ??= mkdtemp(join(tmpdir(), "docx-extract-pool-"));
      const socketPath = join(await this.dir, `${++this.launched}.sock`);
      return Server.start(this.command, socketPath, signal);
    })();
    launching.catch(() => {
      if (this.current === launching) this.current = undefined;
    });
    return launching;
  }
}

export function pythonWorkerPool(command: string[] = PYTHON_COMMAND): WorkerPool {
  return new PythonPool(command);
}

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Storage } from "@docx-corpus/shared";
import {
  type ExtractConfig,
  type ExtractDb,
  IncompleteExtractionError,
  processDirectory,
  RETRYABLE_ERRORS,
} from "../processor";
import {
  type ExtractionResponse,
  type ExtractionWorker,
  MALFORMED_RESPONSE,
  pythonWorkerFactory,
  WORKER_CRASHED,
  WORKER_NOT_INITIALIZED,
  type WorkerFactory,
} from "../worker";

const SERVER = join(import.meta.dir, "fake-extract-server.ts");
const fakePython = pythonWorkerFactory([process.execPath, SERVER]);
const deadPython = pythonWorkerFactory([process.execPath, SERVER, "die-on-start"]);

interface Row {
  extracted: boolean;
  error: string | null;
}

function corpus(docs: Record<string, string>, errors: Record<string, string> = {}) {
  const rows = new Map<string, Row>(
    Object.keys(docs).map((id) => [id, { extracted: false, error: errors[id] ?? null }]),
  );
  const files = new Map<string, Uint8Array | string>(
    Object.entries(docs).map(([id, content]) => [`documents/${id}.docx`, content]),
  );
  const pick = (keep: (row: Row) => boolean, limit?: number) =>
    [...rows]
      .filter(([, row]) => keep(row))
      .slice(0, limit)
      .map(([id]) => ({ id }));

  const extractions: Parameters<ExtractDb["updateExtraction"]>[0][] = [];
  const db: ExtractDb = {
    hasExtractorColumn: async () => true,
    getExtractionStats: async () => ({ extracted: 0, pending: 0, errors: 0 }),
    getUnextractedDocuments: async (limit) => pick((r) => !r.extracted && !r.error, limit),
    getDocumentsWithExtractionErrors: async (errs, limit) =>
      pick((r) => !r.extracted && r.error !== null && errs.includes(r.error), limit),
    updateExtraction: async (data) => {
      extractions.push(data);
      rows.set(data.id, { extracted: true, error: null });
    },
    updateExtractionError: async (id, error) => {
      rows.set(id, { extracted: false, error });
    },
  };
  const storage: Storage = {
    read: async (key) => {
      const content = files.get(key);
      if (content === "hang-storage") return new Promise(() => {});
      return typeof content === "string" ? new TextEncoder().encode(content) : (content ?? null);
    },
    write: async (key, content) => {
      files.set(key, content);
    },
    writeIfNotExists: async () => true,
    delete: async () => {},
  };
  const outputs = (id: string) =>
    [`extracted/${id}.txt`, `extracted/${id}.json`].filter((key) => files.has(key));

  return { db, storage, rows, outputs, extractions };
}

function run(
  { db, storage }: ReturnType<typeof corpus>,
  options: Partial<ExtractConfig> & { startWorker: WorkerFactory },
) {
  return processDirectory({ db, storage, workers: 1, ...options }, true);
}

const ok: ExtractionResponse = {
  success: true,
  text: "late text",
  wordCount: 2,
  charCount: 9,
  tableCount: 0,
  imageCount: 0,
  language: "en",
  languageConfidence: 1,
  extraction: {},
  extractor: "fake/1",
};

let scratch: string;
let quiet: { mockRestore(): void }[] = [];

beforeEach(async () => {
  quiet = [
    spyOn(process.stdout, "write").mockImplementation(() => true),
    spyOn(process.stderr, "write").mockImplementation(() => true),
    spyOn(console, "log").mockImplementation(() => {}),
    spyOn(console, "error").mockImplementation(() => {}),
  ];
  scratch = await mkdtemp(join(tmpdir(), "extractor-test-"));
});

afterEach(async () => {
  for (const spy of quiet) spy.mockRestore();
  await rm(scratch, { recursive: true, force: true });
});

describe("extraction", () => {
  test("the text, the JSON and the extractor that wrote them are recorded", async () => {
    const c = corpus({ a: "ok" });

    await run(c, { startWorker: fakePython });

    expect(c.outputs("a")).toEqual(["extracted/a.txt", "extracted/a.json"]);
    expect(
      c.extractions.map(({ id, word_count, extractor }) => ({ id, word_count, extractor })),
    ).toEqual([{ id: "a", word_count: 3, extractor: "fake/1" }]);
  });
});

describe("schema", () => {
  test("a database without migration 017 stops the run before any document or worker", async () => {
    const c = corpus({ a: "ok" });
    c.db.hasExtractorColumn = async () => false;
    let starts = 0;
    const startWorker = () => {
      starts++;
      return fakePython();
    };

    await expect(run(c, { startWorker })).rejects.toThrow("corpus db migrate --apply");

    expect(starts).toBe(0);
    expect(c.rows.get("a")).toEqual({ extracted: false, error: null });
    expect(c.outputs("a")).toEqual([]);
  });
});

describe("worker crashes", () => {
  test("a document whose worker crashes is retried on a fresh worker and not marked bad", async () => {
    const c = corpus({ a: "ok", b: `crash-once:${join(scratch, "crashed")}`, c: "ok" });

    await run(c, { startWorker: fakePython });

    expect(Object.fromEntries(c.rows)).toEqual({
      a: { extracted: true, error: null },
      b: { extracted: true, error: null },
      c: { extracted: true, error: null },
    });
    expect(c.outputs("b")).toEqual(["extracted/b.txt", "extracted/b.json"]);
  });

  test("a document that also crashes its fresh worker is recorded, and the run continues", async () => {
    const c = corpus({ a: "crash", b: "ok" });

    await run(c, { startWorker: fakePython });

    expect(c.rows.get("a")).toEqual({ extracted: false, error: WORKER_CRASHED });
    expect(c.rows.get("b")).toEqual({ extracted: true, error: null });
  });

  test("when no fresh worker can start, the run stops and leaves the remaining documents untouched", async () => {
    const c = corpus({ a: "ok", b: "crash", c: "ok", d: "ok" });
    let starts = 0;
    const startWorker = () => (starts++ === 0 ? fakePython() : deadPython());

    const result = run(c, { startWorker });

    await expect(result).rejects.toBeInstanceOf(IncompleteExtractionError);
    await expect(result).rejects.toMatchObject({ unprocessed: 3, total: 4 });
    expect(c.rows.get("a")).toEqual({ extracted: true, error: null });
    for (const id of ["b", "c", "d"]) {
      expect(c.rows.get(id)).toEqual({ extracted: false, error: null });
      expect(c.outputs(id)).toEqual([]);
    }
  });

  test("a worker that never starts fails the run before any document is touched", async () => {
    const c = corpus({ a: "ok", b: "ok" });
    const reason: unknown = expect.stringContaining("Could not start");

    await expect(run(c, { startWorker: deadPython, workers: 2 })).rejects.toMatchObject({
      unprocessed: 2,
      reason,
    });
    expect(c.rows.get("a")).toEqual({ extracted: false, error: null });
  });

  test("a worker that does not finish starting within the start budget is killed", async () => {
    const c = corpus({ a: "ok" });
    const pidFile = join(scratch, "pid");
    const hanging = pythonWorkerFactory([process.execPath, SERVER, "hang-on-start", pidFile]);
    const reason: unknown = expect.stringContaining("did not start");

    await expect(
      run(c, { startWorker: hanging, timeouts: { startMs: 1_000 } }),
    ).rejects.toMatchObject({ unprocessed: 1, reason });

    const pid = Number(await Bun.file(pidFile).text());
    const alive = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    for (let i = 0; i < 50 && alive(); i++) await Bun.sleep(20);
    expect(alive()).toBe(false);
  });
});

describe("malformed responses", () => {
  test.each(["malformed", "incomplete"])(
    "a %s response replaces the worker, retries once, then records the protocol error",
    async (behavior) => {
      const c = corpus({ a: behavior, b: "ok" });
      const extracts: { worker: number; doc: string }[] = [];
      let starts = 0;
      const startWorker = async (): Promise<ExtractionWorker> => {
        const id = ++starts;
        const worker = await fakePython();
        return {
          extract: async (path) => {
            extracts.push({ worker: id, doc: path.split("/").pop() ?? path });
            return worker.extract(path);
          },
          stop: () => worker.stop(),
        };
      };

      await run(c, { startWorker });

      expect(extracts).toEqual([
        { worker: 1, doc: "a.docx" },
        { worker: 2, doc: "a.docx" },
        { worker: 3, doc: "b.docx" },
      ]);
      expect(c.rows.get("a")).toEqual({ extracted: false, error: MALFORMED_RESPONSE });
      expect(c.outputs("a")).toEqual([]);
      expect(c.rows.get("b")).toEqual({ extracted: true, error: null });
      expect(c.outputs("b")).toEqual(["extracted/b.txt", "extracted/b.json"]);
    },
  );

  test("a document error from the extractor is recorded without retrying", async () => {
    const c = corpus({ a: "fail", b: "ok" });
    let starts = 0;
    const startWorker = () => {
      starts++;
      return fakePython();
    };

    await run(c, { startWorker });

    expect(c.rows.get("a")).toEqual({ extracted: false, error: "Unreadable document: not a zip" });
    expect(starts).toBe(1);
  });
});

describe("recording errors", () => {
  test.each([
    ["is rejected", () => Promise.reject(new Error("connection lost"))],
    ["misses its deadline", () => new Promise<void>(() => {})],
  ])("a document whose error write %s is left unprocessed and fails the run", async (_, write) => {
    const c = corpus({ a: "fail", b: "ok" });
    c.db.updateExtractionError = write;

    const result = run(c, { startWorker: fakePython, timeouts: { errorWriteMs: 50 } });

    await expect(result).rejects.toBeInstanceOf(IncompleteExtractionError);
    await expect(result).rejects.toMatchObject({ unprocessed: 1, total: 2 });
    expect(c.rows.get("a")).toEqual({ extracted: false, error: null });
    expect(c.rows.get("b")).toEqual({ extracted: true, error: null });
  });
});

describe("timeouts", () => {
  test("an attempt that finishes after its timeout writes nothing", async () => {
    const c = corpus({ a: "ok" });
    const slow: ExtractionWorker = {
      extract: () => new Promise((resolve) => setTimeout(() => resolve(ok), 100)),
      stop: async () => {},
    };

    await run(c, {
      startWorker: async () => slow,
      timeouts: { documentMs: 20, settleMs: 1_000 },
    });

    expect(c.rows.get("a")).toEqual({
      extracted: false,
      error: "Document processing timed out after 0.02s",
    });
    expect(c.outputs("a")).toEqual([]);
  });

  test("an attempt already in its final write at the timeout counts as extracted", async () => {
    const c = corpus({ a: "ok", b: "ok" });
    const updateExtraction = c.db.updateExtraction;
    c.db.updateExtraction = async (data) => {
      if (data.id === "a") await Bun.sleep(100);
      await updateExtraction(data);
    };
    const usedAfterStop: string[] = [];
    const startWorker = async (): Promise<ExtractionWorker> => {
      let stopped = false;
      return {
        extract: async (path) => {
          if (stopped) usedAfterStop.push(path);
          return ok;
        },
        stop: async () => {
          stopped = true;
        },
      };
    };

    await run(c, { startWorker, timeouts: { documentMs: 50, settleMs: 1_000 } });

    expect(c.rows.get("a")).toEqual({ extracted: true, error: null });
    expect(c.rows.get("b")).toEqual({ extracted: true, error: null });
    expect(usedAfterStop).toEqual([]);
  });

  test("a hung worker is replaced and the documents after it are still extracted", async () => {
    const c = corpus({ a: "hang", b: "ok", c: "ok" });

    await run(c, { startWorker: fakePython, timeouts: { documentMs: 1_000 } });

    expect(c.rows.get("a")).toEqual({
      extracted: false,
      error: "Document processing timed out after 1s",
    });
    expect(c.rows.get("b")).toEqual({ extracted: true, error: null });
    expect(c.rows.get("c")).toEqual({ extracted: true, error: null });
  });

  test("an attempt that never stops is left untouched and the run reports it", async () => {
    const c = corpus({ a: "hang-storage", b: "ok" });

    const worker: ExtractionWorker = { extract: async () => ok, stop: async () => {} };

    const result = run(c, {
      startWorker: async () => worker,
      timeouts: { documentMs: 50, settleMs: 50 },
    });

    await expect(result).rejects.toMatchObject({ unprocessed: 1, total: 2 });
    expect(c.rows.get("a")).toEqual({ extracted: false, error: null });
    expect(c.rows.get("b")).toEqual({ extracted: true, error: null });
  });
});

describe("--retry-errors", () => {
  const errors = {
    crashed: WORKER_CRASHED,
    uninitialized: WORKER_NOT_INITIALIZED,
    malformed: MALFORMED_RESPONSE,
    timedOut: "Document processing timed out after 30s",
    overTimeLimit: "Document processing timed out after 20s",
    docling: "Input document x.docx is not valid.",
  };

  test("worker selects only documents that failed because of the worker", async () => {
    const c = corpus(
      {
        crashed: "ok",
        uninitialized: "ok",
        malformed: "ok",
        timedOut: "ok",
        overTimeLimit: "ok",
        docling: "ok",
        new: "ok",
      },
      errors,
    );

    await run(c, { startWorker: fakePython, retryErrors: "worker" });

    const extracted = [...c.rows].filter(([, row]) => row.extracted).map(([id]) => id);
    expect(extracted).toEqual(["crashed", "uninitialized", "malformed"]);
    expect(c.rows.get("docling")?.error).toBe(errors.docling);
  });

  test("timeout selects documents over the extractor's time limit or the worker's timeout", () => {
    expect(RETRYABLE_ERRORS.timeout).toEqual([errors.overTimeLimit, errors.timedOut]);
    expect(RETRYABLE_ERRORS.worker).not.toContain(errors.timedOut);
    expect(RETRYABLE_ERRORS.worker).not.toContain(errors.overTimeLimit);
  });
});

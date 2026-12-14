import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Storage } from "@docx-corpus/shared";
import { SQL } from "bun";
import {
  type ExtractConfig,
  type ExtractDb,
  IncompleteExtractionError,
  processDirectory,
  RETRYABLE_ERRORS,
} from "./processor";
import {
  type ExtractionResponse,
  type ExtractionWorker,
  MALFORMED_RESPONSE,
  pythonWorkerPool,
  WORKER_CRASHED,
  WORKER_NOT_INITIALIZED,
  type WorkerFactory,
} from "./worker";

const SERVER = join(import.meta.dir, "..", "python", "fake_extract_server.py");
const fakeServer = (...mode: string[]) => pythonWorkerPool(["python3", SERVER, ...mode]);
const python = fakeServer();
const dead = fakeServer("die-on-start");
const fakePython = python.start;
const deadPython = dead.start;

afterAll(() => Promise.all([python.stop(), dead.stop()]));

interface Row {
  extracted: boolean;
  error: string | null;
}

function matchesAny(patterns: readonly string[], error: string): boolean {
  const like = (pattern: string, at: number, from: number): boolean => {
    if (at === pattern.length) return from === error.length;
    const c = pattern[at];
    if (c === "%") {
      for (let i = from; i <= error.length; i++) if (like(pattern, at + 1, i)) return true;
      return false;
    }
    if (c === "_") return from < error.length && like(pattern, at + 1, from + 1);
    const literal = c === "\\" ? pattern[at + 1] : c;
    const width = c === "\\" ? 2 : 1;
    return error[from] === literal && like(pattern, at + width, from + 1);
  };
  return patterns.some((pattern) => like(pattern, 0, 0));
}

const named = (key: string) =>
  key.replace(/^(private\/extracted\/[^/]+\/)[0-9a-f]{64}\./, "$1{sha256}.");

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

  const extractions: Parameters<ExtractDb["recordExtraction"]>[0][] = [];
  const failures: Parameters<ExtractDb["recordExtractionError"]>[0][] = [];
  const db: ExtractDb = {
    getExtractionStats: async () => ({ extracted: 0, pending: 0, errors: 0 }),
    getUnextractedDocuments: async (limit) => pick((r) => !r.extracted && !r.error, limit),
    getDocumentsWithExtractionErrors: async (patterns, limit) =>
      pick((r) => !r.extracted && r.error !== null && matchesAny(patterns, r.error), limit),
    countExtractionTargets: async () => pick((r) => !r.extracted).length,
    getExtractionTargets: async (_target, after, limit) =>
      pick((r) => !r.extracted)
        .filter(({ id }) => id > after)
        .slice(0, limit),
    recordExtraction: async (data) => {
      extractions.push(data);
      rows.set(data.document_id, { extracted: true, error: null });
      return true;
    },
    checkExtraction: async ({ document_id, extracted_at }) =>
      extractions.some((e) => e.document_id === document_id && e.extracted_at === extracted_at)
        ? "recorded"
        : "uploaded",
    recordExtractionError: async (failure) => {
      failures.push(failure);
      rows.set(failure.document_id, { extracted: false, error: failure.error });
    },
    isPublic: async (id) => rows.has(id) && files.has(`documents/${id}.docx`),
    committedPublication: async (id) => {
      const recorded = extractions.findLast((e) => e.document_id === id);
      return {
        isPublic: await db.isPublic(id),
        extraction: recorded ? { text: recorded.text_sha256, json: recorded.json_sha256 } : null,
      };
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
    exists: async (key) => files.has(key),
    writeIfNotExists: async () => true,
    copy: async (from, to) => {
      const content = files.get(from);
      if (content === undefined) return false;
      files.set(to, content);
      return true;
    },
    delete: async (key) => {
      files.delete(key);
    },
  };
  const outputs = (id: string) =>
    [...files.keys()].filter((key) => key.startsWith(`private/extracted/${id}/`)).map(named);
  const published = (id: string) =>
    [`extracted/${id}.txt`, `extracted/${id}.json`].filter((key) => files.has(key));
  const keep = (id: string) => {
    const content = files.get(`documents/${id}.docx`);
    if (content === undefined) throw new Error(`no document ${id}`);
    files.set(`private/documents/${id}.docx`, content);
    files.delete(`documents/${id}.docx`);
  };
  return { db, storage, rows, files, keep, outputs, published, extractions, failures };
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
  pageCount: null,
  sectionCount: 1,
  language: "en",
  languageConfidence: 1,
  extraction: {},
  facets: {
    hasTrackedChanges: false,
    hasMergedCells: false,
    hasNestedTables: false,
    hasContentControls: false,
    hasFields: false,
    hasTextBoxes: false,
    hasFootnotes: false,
    hasComments: false,
    hasRtl: false,
    hasEquations: false,
    isProtected: false,
  },
  docProps: {},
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
  test("a privately kept document's text and JSON go to private/extracted/ only, and a public one's are copied to extracted/ after the record", async () => {
    const kept = "b".repeat(64);
    const published = "c".repeat(64);
    const c = corpus({ [kept]: "tracked", [published]: "tracked" });
    c.keep(kept);
    c.files.set(`private/documents/${published}.docx`, "tracked");

    await run(c, { startWorker: fakePython });

    expect(c.extractions.map((e) => e.document_id).sort()).toEqual([kept, published]);
    expect([...c.files.keys()].map(named).sort()).toEqual([
      `documents/${published}.docx`,
      `extracted/${published}.json`,
      `extracted/${published}.txt`,
      `private/documents/${kept}.docx`,
      `private/documents/${published}.docx`,
      `private/extracted/${kept}/{sha256}.json`,
      `private/extracted/${kept}/{sha256}.txt`,
      `private/extracted/${published}/{sha256}.json`,
      `private/extracted/${published}/{sha256}.txt`,
    ]);
  });

  test("a kept document published while it is extracted gets its text and JSON under extracted/ too", async () => {
    const id = "e".repeat(64);
    const c = corpus({ [id]: "tracked" });
    c.keep(id);
    const read = c.storage.read;
    c.storage.read = async (key) => {
      const content = await read(key);
      if (key === `private/documents/${id}.docx` && content) {
        c.files.set(`documents/${id}.docx`, content);
      }
      return content;
    };

    await run(c, { startWorker: fakePython });

    expect([...c.files.keys()].map(named).sort()).toEqual([
      `documents/${id}.docx`,
      `extracted/${id}.json`,
      `extracted/${id}.txt`,
      `private/documents/${id}.docx`,
      `private/extracted/${id}/{sha256}.json`,
      `private/extracted/${id}/{sha256}.txt`,
    ]);
    const [recorded] = c.extractions;
    expect(c.files.get(`extracted/${id}.txt`)).toEqual(
      c.files.get(`private/extracted/${id}/${recorded?.text_sha256}.txt`),
    );
  });

  test("a document whose file cannot be read from storage is left unrecorded for the next run", async () => {
    const c = corpus({ a: "ok", b: "ok" });
    const read = c.storage.read;
    c.storage.read = async (key) => {
      if (key === "documents/a.docx") throw new Error("read ECONNRESET");
      return read(key);
    };

    const result = run(c, { startWorker: fakePython });

    await expect(result).rejects.toMatchObject({ unprocessed: 1, total: 2 });
    expect(c.failures).toEqual([]);
    expect(c.rows.get("a")).toEqual({ extracted: false, error: null });
    expect(c.rows.get("b")).toEqual({ extracted: true, error: null });
  });

  test("a document missing from both prefixes fails with its public key", async () => {
    const id = "d".repeat(64);
    const c = corpus({ [id]: "tracked" });
    c.files.delete(`documents/${id}.docx`);

    await run(c, { startWorker: fakePython }).catch(() => {});

    expect(c.failures.map((f) => f.error)).toEqual([`File not found: documents/${id}.docx`]);
    expect([...c.files.keys()]).toEqual([]);
  });

  test("the text and JSON are written, then the extraction with its facets is recorded", async () => {
    const c = corpus({ a: "tracked" });

    await run(c, { startWorker: fakePython });

    expect(c.outputs("a")).toEqual([
      "private/extracted/a/{sha256}.txt",
      "private/extracted/a/{sha256}.json",
    ]);
    expect(c.published("a")).toEqual(["extracted/a.txt", "extracted/a.json"]);
    expect(
      c.extractions.map(({ text_sha256: _text, json_sha256: _json, ...e }) => ({
        ...e,
        extracted_at: Date.parse(e.extracted_at) > 0,
      })),
    ).toEqual([
      {
        document_id: "a",
        extracted_at: true,
        extractor: "fake/1",
        word_count: 3,
        char_count: 20,
        table_count: 0,
        image_count: 0,
        page_count: 2,
        section_count: 1,
        language: "en",
        language_confidence: 0.9,
        facets: {
          has_tracked_changes: true,
          has_merged_cells: false,
          has_nested_tables: false,
          has_content_controls: false,
          has_fields: false,
          has_text_boxes: false,
          has_footnotes: false,
          has_comments: false,
          has_rtl: false,
          has_equations: false,
          is_protected: false,
        },
        doc_props: { title: "Doc" },
      },
    ]);
    const [recorded] = c.extractions;
    for (const [hash, key] of [
      [recorded?.text_sha256, `private/extracted/a/${recorded?.text_sha256}.txt`],
      [recorded?.json_sha256, `private/extracted/a/${recorded?.json_sha256}.json`],
    ]) {
      const content = c.files.get(key ?? "");
      expect(content).toBeDefined();
      expect(new Bun.CryptoHasher("sha256").update(content ?? "").digest("hex")).toBe(hash ?? "");
    }
  });

  test("an undetected language is recorded as unknown, not as a language", async () => {
    const c = corpus({ a: "ok" });
    const worker: ExtractionWorker = {
      extractor: "fake/1",
      extract: async () => ({ ...ok, language: "unknown", languageConfidence: 0 }),
      stop: async () => {},
    };

    await run(c, { startWorker: async () => worker });

    expect(c.extractions.map((e) => [e.language, e.language_confidence])).toEqual([[null, null]]);
  });

  test("an error is recorded under the version of the worker that hit it", async () => {
    const c = corpus({ a: "fail" });

    await run(c, { startWorker: fakePython });

    expect(c.failures.map((e) => ({ ...e, extracted_at: Date.parse(e.extracted_at) > 0 }))).toEqual(
      [
        {
          document_id: "a",
          extracted_at: true,
          extractor: "fake/1",
          error: "Unreadable document: not a zip",
        },
      ],
    );
    expect(c.outputs("a")).toEqual([]);
  });

  test("an error after a crash is recorded under the version of the fresh worker", async () => {
    const c = corpus({ a: "crash" });
    let starts = 0;
    const startWorker = async (): Promise<ExtractionWorker> => {
      const worker = await fakePython();
      const extractor = `fake/${++starts}`;
      return {
        extractor,
        extract: async (path) => {
          const result = await worker.extract(path);
          return result.success ? { ...result, extractor } : result;
        },
        stop: () => worker.stop(),
      };
    };

    await run(c, { startWorker });

    expect(c.failures.map(({ extractor, error }) => ({ extractor, error }))).toEqual([
      { extractor: "fake/2", error: WORKER_CRASHED },
    ]);
  });

  test("a response naming another extractor than the worker's is recorded as an error", async () => {
    const c = corpus({ a: "ok" });
    const worker: ExtractionWorker = {
      extractor: "fake/1",
      extract: async () => ({ ...ok, extractor: "fake/2" }),
      stop: async () => {},
    };

    await run(c, { startWorker: async () => worker });

    expect(c.failures.map(({ extractor, error }) => ({ extractor, error }))).toEqual([
      { extractor: "fake/1", error: "fake/2 answered for fake/1" },
    ]);
    expect(c.extractions).toEqual([]);
    expect(c.outputs("a")).toEqual([]);
  });
});

describe("publication", () => {
  const instant: WorkerFactory = async () => ({
    extractor: "fake/1",
    extract: async () => ok,
    stop: async () => {},
  });

  test("a document no longer uploaded when it is recorded has its files deleted and is not counted extracted", async () => {
    const c = corpus({ a: "ok" });
    c.db.recordExtraction = async () => false;

    await run(c, { startWorker: instant });

    expect(c.outputs("a")).toEqual([]);
    expect(c.failures.map((f) => f.error)).toEqual(["Document is no longer uploaded"]);
  });

  test("a text delete that fails still deletes the JSON and leaves the document unprocessed", async () => {
    const c = corpus({ a: "ok" });
    c.db.recordExtraction = async () => false;
    const remove = c.storage.delete;
    c.storage.delete = async (key) => {
      if (key.endsWith(".txt")) throw new Error("delete failed");
      return remove(key);
    };

    await expect(run(c, { startWorker: instant })).rejects.toMatchObject({ unprocessed: 1 });

    expect(c.outputs("a")).toEqual(["private/extracted/a/{sha256}.txt"]);
    expect(c.published("a")).toEqual([]);
    expect(c.failures).toEqual([]);
  });

  const failingJson = (c: ReturnType<typeof corpus>) => {
    const write = c.storage.write;
    c.storage.write = async (key, content) => {
      if (key.endsWith(".json")) throw new Error("upload failed");
      return write(key, content);
    };
  };

  test("a JSON write that fails for a document still uploaded keeps the text, records no error and is left unprocessed", async () => {
    const c = corpus({ a: "ok" });
    failingJson(c);

    await expect(run(c, { startWorker: instant })).rejects.toMatchObject({ unprocessed: 1 });

    expect(c.outputs("a")).toEqual(["private/extracted/a/{sha256}.txt"]);
    expect(c.published("a")).toEqual([]);
    expect(c.extractions).toEqual([]);
    expect(c.failures).toEqual([]);
  });

  test("a JSON write that fails for a document taken down meanwhile deletes the text", async () => {
    const c = corpus({ a: "ok" });
    failingJson(c);
    c.db.checkExtraction = async () => "gone";

    await expect(run(c, { startWorker: instant })).rejects.toMatchObject({ unprocessed: 1 });

    expect(c.outputs("a")).toEqual([]);
    expect(c.failures).toEqual([]);
  });

  test("an attempt that times out between its writes records no error, is left unprocessed and replaces its worker", async () => {
    const c = corpus({ a: "ok", b: "ok" });
    const write = c.storage.write;
    c.storage.write = async (key, content) => {
      await write(key, content);
      if (named(key) === "private/extracted/a/{sha256}.txt") await Bun.sleep(200);
    };
    const usedAfterStop: string[] = [];
    const startWorker = async (): Promise<ExtractionWorker> => {
      let stopped = false;
      return {
        extractor: "fake/1",
        extract: async (path) => {
          if (stopped) usedAfterStop.push(path);
          return ok;
        },
        stop: async () => {
          stopped = true;
        },
      };
    };

    const result = run(c, {
      startWorker,
      timeouts: { documentMs: 100, settleMs: 1_000 },
    });

    await expect(result).rejects.toMatchObject({ unprocessed: 1, total: 2 });
    expect(c.outputs("a")).toEqual(["private/extracted/a/{sha256}.txt"]);
    expect(c.published("a")).toEqual([]);
    expect(c.failures).toEqual([]);
    expect(c.rows.get("b")).toEqual({ extracted: true, error: null });
    expect(usedAfterStop).toEqual([]);
  });

  test("a record that fails keeps the files of a document still uploaded, records no error and leaves it unprocessed", async () => {
    const c = corpus({ a: "ok" });
    c.db.recordExtraction = async () => {
      throw new Error("connection lost");
    };

    const result = run(c, { startWorker: instant });

    await expect(result).rejects.toMatchObject({ unprocessed: 1, total: 1 });
    expect(c.outputs("a")).toEqual([
      "private/extracted/a/{sha256}.txt",
      "private/extracted/a/{sha256}.json",
    ]);
    expect(c.published("a")).toEqual([]);
    expect(c.failures).toEqual([]);
  });

  test("a record the database rejects as invalid is recorded as an error and keeps the files of a document still uploaded", async () => {
    const c = corpus({ a: "ok" });
    c.db.recordExtraction = async () => {
      throw new SQL.PostgresError("violates check constraint", {
        code: "ERR_POSTGRES_SERVER_ERROR",
        errno: "23514",
      });
    };

    await run(c, { startWorker: instant });

    expect(c.failures.map((f) => f.error)).toEqual(["violates check constraint"]);
    expect(c.outputs("a")).toEqual([
      "private/extracted/a/{sha256}.txt",
      "private/extracted/a/{sha256}.json",
    ]);
    expect(c.published("a")).toEqual([]);
  });

  test("a record that committed but lost its reply keeps the files and counts as extracted", async () => {
    const c = corpus({ a: "ok" });
    const recordExtraction = c.db.recordExtraction;
    c.db.recordExtraction = async (data) => {
      await recordExtraction(data);
      throw new Error("connection lost");
    };

    await run(c, { startWorker: instant });

    expect(c.outputs("a")).toEqual([
      "private/extracted/a/{sha256}.txt",
      "private/extracted/a/{sha256}.json",
    ]);
    expect(c.published("a")).toEqual(["extracted/a.txt", "extracted/a.json"]);
    expect(c.rows.get("a")).toEqual({ extracted: true, error: null });
    expect(c.failures).toEqual([]);
  });

  const lostReply = (c: ReturnType<typeof corpus>, failedChecks: number) => {
    const recordExtraction = c.db.recordExtraction;
    c.db.recordExtraction = async (data) => {
      await recordExtraction(data);
      throw new Error("connection lost");
    };
    const checkExtraction = c.db.checkExtraction;
    let checks = 0;
    c.db.checkExtraction = async (data) => {
      checks++;
      if (checks <= failedChecks) throw new Error("connection refused");
      return checkExtraction(data);
    };
    return () => checks;
  };

  test("a record that committed but lost its reply, whose check fails until the database answers, keeps the files and counts as extracted", async () => {
    const c = corpus({ a: "ok" });
    const checks = lostReply(c, 3);

    await run(c, {
      startWorker: instant,
      timeouts: { documentMs: 50, checkRetryMs: 40, checkMs: 5_000 },
    });

    expect(checks()).toBe(4);
    expect(c.outputs("a")).toEqual([
      "private/extracted/a/{sha256}.txt",
      "private/extracted/a/{sha256}.json",
    ]);
    expect(c.published("a")).toEqual(["extracted/a.txt", "extracted/a.json"]);
    expect(c.rows.get("a")).toEqual({ extracted: true, error: null });
    expect(c.failures).toEqual([]);
  });

  test("a check that never answers keeps the files, records no error and ends the run incomplete, pointing at the sweep and the repair", async () => {
    const c = corpus({ a: "ok" });
    const checks = lostReply(c, Number.POSITIVE_INFINITY);

    const result = run(c, {
      startWorker: instant,
      timeouts: { checkRetryMs: 10, checkMs: 100 },
    });

    await expect(result).rejects.toBeInstanceOf(IncompleteExtractionError);
    await expect(result).rejects.toMatchObject({ unprocessed: 1, total: 1 });
    await expect(result).rejects.toThrow("corpus takedown --sweep --delete");
    await expect(result).rejects.toThrow("corpus publish --repair --apply");
    expect(checks()).toBeGreaterThan(1);
    expect(c.outputs("a")).toEqual([
      "private/extracted/a/{sha256}.txt",
      "private/extracted/a/{sha256}.json",
    ]);
    expect(c.published("a")).toEqual([]);
    expect(c.failures).toEqual([]);
  });

  test("a check that hangs is given up on once its time is spent, and keeps the files", async () => {
    const c = corpus({ a: "ok" });
    lostReply(c, 0);
    c.db.checkExtraction = () => new Promise(() => {});

    await expect(
      run(c, { startWorker: instant, timeouts: { checkRetryMs: 10, checkMs: 100 } }),
    ).rejects.toMatchObject({ unprocessed: 1 });

    expect(c.outputs("a")).toEqual([
      "private/extracted/a/{sha256}.txt",
      "private/extracted/a/{sha256}.json",
    ]);
    expect(c.published("a")).toEqual([]);
  });

  test("a takedown between the lost reply and the check that answers deletes the files", async () => {
    const c = corpus({ a: "ok" });
    const checks = lostReply(c, 2);
    const checkExtraction = c.db.checkExtraction;
    c.db.checkExtraction = async (data) => {
      if (checks() === 1) c.rows.delete("a");
      const state = await checkExtraction(data);
      return c.rows.has("a") ? state : "gone";
    };

    await expect(
      run(c, { startWorker: instant, timeouts: { checkRetryMs: 10, checkMs: 5_000 } }),
    ).rejects.toMatchObject({ unprocessed: 1, reason: undefined });

    expect(c.outputs("a")).toEqual([]);
    expect(c.failures).toEqual([]);
  });

  test("the time a check takes is not counted against the document, and the attempt gets no more than its own time after it", async () => {
    const c = corpus({ a: "ok" });
    const checks = lostReply(c, 2);
    const checkExtraction = c.db.checkExtraction;
    c.db.checkExtraction = async (data) => {
      c.rows.delete("a");
      await checkExtraction(data);
      return "gone";
    };
    c.storage.delete = () => new Promise(() => {});

    const started = Date.now();
    const result = run(c, {
      startWorker: instant,
      timeouts: { documentMs: 50, settleMs: 50, checkRetryMs: 40, checkMs: 5_000 },
    });

    await expect(result).rejects.toMatchObject({ unprocessed: 1 });
    await expect(result).rejects.toThrow("corpus takedown --sweep --delete");
    expect(checks()).toBe(3);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  test("a record the database rejects as invalid is still recorded as an error when the check cannot answer", async () => {
    const c = corpus({ a: "ok" });
    c.db.recordExtraction = async () => {
      throw new SQL.PostgresError("violates check constraint", {
        code: "ERR_POSTGRES_SERVER_ERROR",
        errno: "23514",
      });
    };
    c.db.checkExtraction = async () => {
      throw new Error("connection refused");
    };

    const errors = spyOn(console, "error").mockImplementation(() => {});

    await run(c, { startWorker: instant, timeouts: { checkRetryMs: 10, checkMs: 50 } });

    expect(c.failures.map((f) => f.error)).toEqual(["violates check constraint"]);
    expect(c.outputs("a")).toEqual([
      "private/extracted/a/{sha256}.txt",
      "private/extracted/a/{sha256}.json",
    ]);
    expect(c.published("a")).toEqual([]);
    expect(errors).toHaveBeenCalledWith(
      expect.stringContaining("corpus takedown --sweep --delete"),
    );
  });

  test("a record the database rejects as invalid, whose check and error record both fail, ends the run incomplete, pointing at the sweep", async () => {
    const c = corpus({ a: "ok" });
    c.db.recordExtraction = async () => {
      throw new SQL.PostgresError("violates check constraint", {
        code: "ERR_POSTGRES_SERVER_ERROR",
        errno: "23514",
      });
    };
    c.db.checkExtraction = async () => {
      throw new Error("connection refused");
    };
    c.db.recordExtractionError = async () => {
      throw new Error("connection refused");
    };

    const result = run(c, { startWorker: instant, timeouts: { checkRetryMs: 10, checkMs: 50 } });

    await expect(result).rejects.toMatchObject({ unprocessed: 1, total: 1 });
    await expect(result).rejects.toThrow("corpus takedown --sweep --delete");
    expect(c.outputs("a")).toEqual([
      "private/extracted/a/{sha256}.txt",
      "private/extracted/a/{sha256}.json",
    ]);
    expect(c.published("a")).toEqual([]);
  });

  test("a publication the database never confirms deletes the public text it copied, counts the document extracted and points at the repair", async () => {
    const c = corpus({ a: "ok" });
    let asked = 0;
    c.db.isPublic = async () => {
      asked++;
      if (asked === 1) return true;
      throw new Error("connection refused");
    };
    const errors = spyOn(console, "error").mockImplementation(() => {});

    await run(c, { startWorker: instant, timeouts: { checkRetryMs: 10, checkMs: 50 } });

    expect(asked).toBeGreaterThan(2);
    expect(c.rows.get("a")).toEqual({ extracted: true, error: null });
    expect(c.outputs("a")).toEqual([
      "private/extracted/a/{sha256}.txt",
      "private/extracted/a/{sha256}.json",
    ]);
    expect(c.published("a")).toEqual([]);
    expect(errors).toHaveBeenCalledWith(expect.stringContaining("corpus publish --repair --apply"));
  });

  test("a public text the extractor cannot delete again stops the run and names it", async () => {
    const c = corpus({ a: "ok", b: "ok" });
    let asked = 0;
    c.db.isPublic = async () => asked++ === 0;
    const remove = c.storage.delete;
    c.storage.delete = async (key) => {
      if (key === "extracted/a.json") throw new Error("R2 is down");
      return remove(key);
    };

    const result = run(c, { startWorker: instant });

    await expect(result).rejects.toThrow(`a: could not delete extracted/a.json`);
    await expect(result).rejects.toThrow("corpus publish --repair --apply");
    expect(c.rows.get("b")).toEqual({ extracted: false, error: null });
  });

  test("public texts two workers cannot delete again at once are all named, and no further document is started", async () => {
    const c = corpus({ a: "ok", b: "ok", c: "ok" });
    const asked = new Map<string, number>();
    c.db.isPublic = async (id) => {
      const count = asked.get(id) ?? 0;
      asked.set(id, count + 1);
      return count === 0;
    };
    let arrivals = 0;
    let bothArrived = () => {};
    const together = new Promise<void>((resolve) => {
      bothArrived = resolve;
    });
    const remove = c.storage.delete;
    c.storage.delete = async (key) => {
      if (key === "extracted/a.json" || key === "extracted/b.json") {
        arrivals++;
        if (arrivals === 2) bothArrived();
        await together;
        throw new Error("R2 is down");
      }
      return remove(key);
    };

    const result = run(c, { startWorker: instant, workers: 2 });

    await expect(result).rejects.toThrow(`a: could not delete extracted/a.json`);
    await expect(result).rejects.toThrow(`b: could not delete extracted/b.json`);
    await expect(result).rejects.toThrow("corpus publish --repair --apply");
    expect(c.rows.get("c")).toEqual({ extracted: false, error: null });
  });

  test("a copy to extracted/ that keeps failing leaves the document unprocessed and points at the repair", async () => {
    const c = corpus({ a: "ok" });
    const copy = c.storage.copy;
    c.storage.copy = async (from, to) => {
      if (to === "extracted/a.json") throw new Error("R2 is down");
      return copy(from, to);
    };

    const result = run(c, { startWorker: instant });

    await expect(result).rejects.toMatchObject({ unprocessed: 1, total: 1 });
    await expect(result).rejects.toThrow("corpus publish --repair --apply");
    expect(c.rows.get("a")).toEqual({ extracted: true, error: null });
    expect(c.outputs("a")).toEqual([
      "private/extracted/a/{sha256}.txt",
      "private/extracted/a/{sha256}.json",
    ]);
  });

  test("a record that lands after the document deadline is not published, and the run points at the repair", async () => {
    const c = corpus({ a: "ok" });
    const record = c.db.recordExtraction;
    c.db.recordExtraction = async (extraction) => {
      await Bun.sleep(150);
      return record(extraction);
    };
    const errors = spyOn(console, "error").mockImplementation(() => {});

    await run(c, { startWorker: instant, timeouts: { documentMs: 50, settleMs: 2_000 } });

    expect(c.rows.get("a")).toEqual({ extracted: true, error: null });
    expect(c.outputs("a")).toEqual([
      "private/extracted/a/{sha256}.txt",
      "private/extracted/a/{sha256}.json",
    ]);
    expect(c.published("a")).toEqual([]);
    expect(errors).toHaveBeenCalledWith(expect.stringContaining("corpus publish --repair --apply"));
  });

  test("a record that lands after its attempt was abandoned publishes nothing in the background", async () => {
    const c = corpus({ a: "ok" });
    const record = c.db.recordExtraction;
    let recorded: Promise<boolean> | undefined;
    c.db.recordExtraction = (extraction) => {
      recorded = Bun.sleep(300).then(() => record(extraction));
      return recorded;
    };

    const result = run(c, { startWorker: instant, timeouts: { documentMs: 50, settleMs: 50 } });

    await expect(result).rejects.toThrow("corpus publish --repair --apply");
    await recorded;
    await Bun.sleep(50);
    expect(c.rows.get("a")).toEqual({ extracted: true, error: null });
    expect(c.outputs("a")).toEqual([
      "private/extracted/a/{sha256}.txt",
      "private/extracted/a/{sha256}.json",
    ]);
    expect(c.published("a")).toEqual([]);
  });

  test("an attempt abandoned while its record is in flight keeps the files and ends the run incomplete, pointing at the sweep", async () => {
    const c = corpus({ a: "ok" });
    c.db.recordExtraction = () => new Promise(() => {});

    const result = run(c, { startWorker: instant, timeouts: { documentMs: 50, settleMs: 50 } });

    await expect(result).rejects.toMatchObject({ unprocessed: 1, total: 1 });
    await expect(result).rejects.toThrow("corpus takedown --sweep --delete");
    await expect(result).rejects.toThrow("corpus publish --repair --apply");
    expect(c.outputs("a")).toEqual([
      "private/extracted/a/{sha256}.txt",
      "private/extracted/a/{sha256}.json",
    ]);
    expect(c.published("a")).toEqual([]);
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
    expect(c.published("b")).toEqual(["extracted/b.txt", "extracted/b.json"]);
  });

  test("a document that also crashes its fresh worker is recorded, and the run continues", async () => {
    const c = corpus({ a: "crash", b: "ok" });

    await run(c, { startWorker: fakePython });

    expect(c.rows.get("a")).toEqual({ extracted: false, error: WORKER_CRASHED });
    expect(c.rows.get("b")).toEqual({ extracted: true, error: null });
  });

  test("a worker is replaced once it has served its share of documents", async () => {
    const c = corpus({ a: "ok", b: "ok", c: "ok", d: "ok", e: "ok" });
    let starts = 0;
    const startWorker: WorkerFactory = (signal) => {
      starts++;
      return fakePython(signal);
    };

    await run(c, { startWorker, documentsPerWorker: 2 });

    expect(starts).toBe(3);
    expect(c.extractions.map((e) => e.document_id)).toEqual(["a", "b", "c", "d", "e"]);
  });

  test("a worker that has served its share is not replaced when no documents are left", async () => {
    const c = corpus({ a: "ok", b: "ok" });
    let starts = 0;
    const startWorker: WorkerFactory = (signal) => {
      starts++;
      if (starts > 1) return Promise.reject(new Error("no second worker"));
      return fakePython(signal);
    };

    await run(c, { startWorker, documentsPerWorker: 2 });

    expect(starts).toBe(1);
    expect(c.extractions.map((e) => e.document_id)).toEqual(["a", "b"]);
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

  test("a worker that does not name its extractor when initialized fails the run", async () => {
    const c = corpus({ a: "ok" });
    const nameless = fakeServer("nameless");
    const reason: unknown = expect.stringContaining("did not name itself");

    await expect(run(c, { startWorker: nameless.start })).rejects.toMatchObject({
      unprocessed: 1,
      reason,
    });
    await nameless.stop();
    expect(c.rows.get("a")).toEqual({ extracted: false, error: null });
  });

  test("a worker that does not finish starting within the start budget is killed", async () => {
    const c = corpus({ a: "ok" });
    const pidFile = join(scratch, "pid");
    const hanging = fakeServer("hang-on-start", pidFile);
    const reason: unknown = expect.stringContaining("did not start");

    await expect(
      run(c, { startWorker: hanging.start, timeouts: { startMs: 1_000 } }),
    ).rejects.toMatchObject({ unprocessed: 1, reason });
    await hanging.stop();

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
  test("an incomplete response replaces the worker, retries once, then records the protocol error", async () => {
    const c = corpus({ a: "incomplete", b: "ok" });
    const extracts: { worker: number; doc: string }[] = [];
    let starts = 0;
    const startWorker = async (): Promise<ExtractionWorker> => {
      const id = ++starts;
      const worker = await fakePython();
      return {
        extractor: worker.extractor,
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
    expect(c.published("b")).toEqual(["extracted/b.txt", "extracted/b.json"]);
  });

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
    c.db.recordExtractionError = write;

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
      extractor: "fake/1",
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
    const recordExtraction = c.db.recordExtraction;
    c.db.recordExtraction = async (data) => {
      if (data.document_id === "a") await Bun.sleep(100);
      return recordExtraction(data);
    };
    const usedAfterStop: string[] = [];
    const startWorker = async (): Promise<ExtractionWorker> => {
      let stopped = false;
      return {
        extractor: "fake/1",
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

    const worker: ExtractionWorker = {
      extractor: "fake/1",
      extract: async () => ok,
      stop: async () => {},
    };

    const result = run(c, {
      startWorker: async () => worker,
      timeouts: { documentMs: 50, settleMs: 50 },
    });

    await expect(result).rejects.toMatchObject({ unprocessed: 1, total: 2, reason: undefined });
    expect(c.rows.get("a")).toEqual({ extracted: false, error: null });
    expect(c.rows.get("b")).toEqual({ extracted: true, error: null });
  });

  test("a storage read that fails after the timeout is left unrecorded, not recorded as a timeout", async () => {
    const c = corpus({ a: "ok", b: "ok" });
    const read = c.storage.read;
    c.storage.read = async (key) => {
      if (key !== "documents/a.docx") return read(key);
      await Bun.sleep(100);
      throw new Error("read ECONNRESET");
    };
    let started = 0;
    const startWorker = async (): Promise<ExtractionWorker> => {
      started++;
      return { extractor: "fake/1", extract: async () => ok, stop: async () => {} };
    };

    const result = run(c, { startWorker, timeouts: { documentMs: 50, settleMs: 1_000 } });

    await expect(result).rejects.toMatchObject({ unprocessed: 1, total: 2 });
    expect(c.failures).toEqual([]);
    expect(c.rows.get("a")).toEqual({ extracted: false, error: null });
    expect(c.rows.get("b")).toEqual({ extracted: true, error: null });
    expect(started).toBe(2);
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

  test("storage selects documents whose file was missing or could not be read", async () => {
    const c = corpus(
      {
        missing: "ok",
        reset: "ok",
        crashed: "ok",
        docling: "ok",
        unreadable: "ok",
      },
      {
        missing: "File not found: documents/missing.docx",
        reset: "read ECONNRESET",
        crashed: WORKER_CRASHED,
        docling: errors.docling,
        unreadable: "Unreadable document: not a zip: File is not a zip file",
      },
    );

    await run(c, { startWorker: fakePython, retryErrors: "storage" });

    const extracted = [...c.rows].filter(([, row]) => row.extracted).map(([id]) => id);
    expect(extracted).toEqual(["missing", "reset"]);
  });

  test("timeout selects documents over the extractor's time limit or the worker's timeout", () => {
    expect(RETRYABLE_ERRORS.timeout).toEqual([errors.overTimeLimit, errors.timedOut]);
    expect(RETRYABLE_ERRORS.worker).not.toContain(errors.timedOut);
    expect(RETRYABLE_ERRORS.worker).not.toContain(errors.overTimeLimit);
  });
});

describe("--reextract", () => {
  test("pages through the targets and finishes when fewer remain than were counted", async () => {
    const c = corpus({ a: "ok", b: "ok", c: "ok" });
    c.db.countExtractionTargets = async () => 4;
    const pages: string[] = [];
    const getTargets = c.db.getExtractionTargets;
    c.db.getExtractionTargets = async (target, after, limit) => {
      pages.push(
        `${"extractor" in target ? target.extractor : "?"} after "${after}" limit ${limit}`,
      );
      return getTargets(target, after, limit);
    };

    await run(c, { startWorker: fakePython, reextract: "fake/1", pageSize: 2 });

    expect(pages).toEqual([
      'fake/1 after "" limit 2',
      'fake/1 after "b" limit 2',
      'fake/1 after "c" limit 2',
    ]);
    expect(c.extractions.map((e) => e.document_id)).toEqual(["a", "b", "c"]);
  });

  test("keeps paging past the count when more targets appear during the run", async () => {
    const c = corpus({ a: "ok", b: "ok", c: "ok" });
    c.db.countExtractionTargets = async () => 1;

    await run(c, { startWorker: fakePython, reextract: "fake/1", pageSize: 1 });

    expect(c.extractions.map((e) => e.document_id)).toEqual(["a", "b", "c"]);
  });

  test("stops at --batch even when more targets remain", async () => {
    const c = corpus({ a: "ok", b: "ok", c: "ok" });

    await run(c, { startWorker: fakePython, reextract: "fake/1", pageSize: 1, limit: 2 });

    expect(c.extractions.map((e) => e.document_id)).toEqual(["a", "b"]);
  });

  test("retries a page that fails to load", async () => {
    const c = corpus({ a: "ok" });
    let calls = 0;
    const getTargets = c.db.getExtractionTargets;
    c.db.getExtractionTargets = async (target, after, limit) => {
      if (calls++ === 0) throw new Error("connection reset");
      return getTargets(target, after, limit);
    };

    await run(c, { startWorker: fakePython, reextract: "fake/1", pageRetryMs: 0 });

    expect(c.extractions.map((e) => e.document_id)).toEqual(["a"]);
  });

  test("a page that keeps failing stops the run as incomplete, even after the counted documents", async () => {
    const c = corpus({ a: "ok" });
    const getTargets = c.db.getExtractionTargets;
    c.db.getExtractionTargets = async (target, after, limit) => {
      if (after !== "") throw new Error("connection reset");
      return getTargets(target, after, limit);
    };

    await expect(
      run(c, { startWorker: fakePython, reextract: "fake/1", pageRetryMs: 0 }),
    ).rejects.toThrow(
      "The run stopped before selecting every document: Could not select documents: connection reset",
    );
    expect(c.extractions.map((e) => e.document_id)).toEqual(["a"]);
  });
});

import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import {
  ConfigError,
  createDb,
  type DbClient,
  manifestIds,
  type TakedownPlan,
} from "@docx-corpus/shared";
import { SQL } from "bun";
import { runTakedown, type TakedownDeps } from "./commands/takedown";
import { nullable, rows, text } from "@docx-corpus/shared/rows";
import { testDatabaseUrl } from "@docx-corpus/shared/test-database";
import { publicUrl } from "@docx-corpus/shared/storage/keys";

const URL_A = "https://a.example/1.docx";
const URL_B = "https://b.example/1.docx";

function fakeDeps(plan: TakedownPlan, { r2 = true, failDelete = "" } = {}) {
  const calls: string[] = [];
  const output: string[] = [];
  const deps: TakedownDeps = {
    openDb: async () => ({
      getTakedownPlan: async () => plan,
      markRemoved: async (ids, reason) => {
        calls.push(`mark ${ids.join(",")} (${reason})`);
        return ids.length;
      },
      getRemovedFileIds: async () => ["gone"],
      close: async () => {
        calls.push("close");
      },
    }),
    openStorage: () => {
      if (!r2) throw new ConfigError("no R2");
      return {
        delete: async (key) => {
          if (key === failDelete) throw new Error(`could not delete ${key}`);
          calls.push(`delete ${key}`);
        },
      };
    },
    publishManifest: async () => {
      calls.push("manifest");
      return 41;
    },
    log: (line) => output.push(line),
  };
  return { deps, calls, output };
}

const plan: TakedownPlan = {
  rows: [
    { id: "dup-1", source_url: URL_B, status: "duplicate" },
    { id: "raw", source_url: URL_A, status: "uploaded" },
  ],
  fileIds: ["clean", "raw"],
};
const keys = [
  "documents/clean.docx",
  "extracted/clean.txt",
  "extracted/clean.json",
  "documents/raw.docx",
  "extracted/raw.txt",
  "extracted/raw.json",
];

describe("corpus takedown", () => {
  test("by default prints the rows and files it would remove and changes nothing", async () => {
    const { deps, calls, output } = fakeDeps(plan, { r2: false });
    await runTakedown(["--id", "raw", "--reason", "Owner request"], deps);
    expect(calls).toEqual(["close"]);
    for (const line of [
      `  raw  uploaded  ${URL_A}`,
      `  dup-1  duplicate  ${URL_B}`,
      ...keys.map((k) => `  ${k}`),
    ]) {
      expect(output).toContain(line);
    }
  });

  test("with --delete marks every row removed, deletes the files, then rewrites the manifest", async () => {
    const { deps, calls, output } = fakeDeps(plan);
    await runTakedown(["--url", URL_A, "--reason", "Owner request", "--delete"], deps);
    expect(calls).toEqual([
      "mark dup-1,raw (Owner request)",
      ...keys.map((k) => `delete ${k}`),
      "manifest",
      "close",
    ]);
    expect(output).toContain("Rewrote manifest.txt with 41 documents.");
    expect(output).toContain("  https://docxcorp.us/documents/raw.docx");
  });

  test("still rewrites the manifest when a file fails to delete, then reports the failure", async () => {
    const { deps, calls } = fakeDeps(plan, { failDelete: "extracted/clean.txt" });
    await expect(
      runTakedown(["--id", "raw", "--reason", "Owner request", "--delete"], deps),
    ).rejects.toThrow("could not delete extracted/clean.txt");
    expect(calls).toEqual([
      "mark dup-1,raw (Owner request)",
      "delete documents/clean.docx",
      "manifest",
      "close",
    ]);
  });

  test("changes nothing when --delete has no R2 credentials", async () => {
    const { deps, calls } = fakeDeps(plan, { r2: false });
    await expect(
      runTakedown(["--id", "raw", "--reason", "Owner request", "--delete"], deps),
    ).rejects.toThrow("no R2");
    expect(calls).toEqual([]);
  });

  test("refuses --delete before touching the database when R2_ENDPOINT points elsewhere", async () => {
    const env = {
      R2_ACCESS_KEY_ID: "key",
      R2_SECRET_ACCESS_KEY: "secret",
      R2_ENDPOINT: "http://localhost:9000",
    };
    const saved = Object.entries(env).map(([k]) => [k, process.env[k]] as const);
    Object.assign(process.env, env);
    try {
      await expect(
        runTakedown(["--id", "raw", "--reason", "Owner request", "--delete"]),
      ).rejects.toThrow("unset R2_ENDPOINT");
    } finally {
      for (const [k, v] of saved) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  test("an id that names only corrected bytes counts as matched", async () => {
    const { deps, calls } = fakeDeps(plan);
    await runTakedown(["--id", "clean", "--reason", "Owner request", "--delete"], deps);
    expect(calls[0]).toBe("mark dup-1,raw (Owner request)");
  });

  test("refuses, changing nothing, when an id or URL matches no document", async () => {
    const { deps, calls } = fakeDeps(plan);
    await expect(
      runTakedown(
        ["--id", "raw", "--url", "https://typo.example/", "--reason", "x", "--delete"],
        deps,
      ),
    ).rejects.toThrow("no document matches https://typo.example/");
    expect(calls).toEqual(["close"]);
  });

  test("--sweep by default lists the files of removed documents and deletes nothing", async () => {
    const { deps, calls, output } = fakeDeps(plan, { r2: false });
    await runTakedown(["--sweep"], deps);
    expect(calls).toEqual(["close"]);
    for (const key of ["documents/gone.docx", "extracted/gone.txt", "extracted/gone.json"]) {
      expect(output).toContain(`  ${key}`);
    }
  });

  test("--sweep --delete deletes the files of removed documents and changes no rows", async () => {
    const { deps, calls, output } = fakeDeps(plan);
    await runTakedown(["--sweep", "--delete"], deps);
    expect(calls).toEqual([
      "delete documents/gone.docx",
      "delete extracted/gone.txt",
      "delete extracted/gone.json",
      "close",
    ]);
    expect(output.slice(output.indexOf("Purge these URLs from the CDN cache:") + 1)).toEqual(
      ["documents/gone.docx", "extracted/gone.txt", "extracted/gone.json"].map(
        (key) => `  ${publicUrl(key)}`,
      ),
    );
  });

  test("--sweep takes no target", async () => {
    const { deps, calls } = fakeDeps(plan);
    await expect(runTakedown(["--sweep", "--id", "raw", "--delete"], deps)).rejects.toThrow(
      "--sweep takes no --id",
    );
    expect(calls).toEqual([]);
  });

  test("needs a target and a short reason", async () => {
    const { deps } = fakeDeps(plan);
    await expect(runTakedown(["--reason", "x"], deps)).rejects.toThrow("at least one --id");
    await expect(runTakedown(["--id", "raw"], deps)).rejects.toThrow("needs a --reason");
    await expect(runTakedown(["--id", "raw", "--reason", "  "], deps)).rejects.toThrow(
      "needs a --reason",
    );
    await expect(runTakedown(["--id", "raw", "--reason", "x".repeat(201)], deps)).rejects.toThrow(
      "at most 200 characters",
    );
  });
});

const url = testDatabaseUrl() ?? "";
const CLEAN = "c".repeat(64);
const OTHER_CLEAN = "0".repeat(64);

describe.skipIf(!url)("getTakedownPlan and markRemoved", () => {
  let db: DbClient;
  let sql: SQL;

  beforeEach(async () => {
    db ??= await createDb(url);
    sql ??= new SQL({ url: url });
    await sql`DELETE FROM documents`;
    await sql`
      INSERT INTO documents (id, source_url, crawl_id, status, error_message, served_sha256) VALUES
        ('raw', ${URL_A}, 'C1', 'uploaded', NULL, ${CLEAN}),
        (${CLEAN}, 'https://b.example/clean.docx', 'C2', 'duplicate', 'duplicate content of raw', ${CLEAN}),
        ('sibling', 'https://s.example/1.docx', 'C1', 'uploaded', NULL, ${CLEAN}),
        ('dup-copy', ${URL_B}, 'C2', 'duplicate', 'duplicate content of raw', NULL),
        ('dup-crawl', ${URL_A}, 'C2', 'duplicate', 'cross-crawl duplicate', NULL),
        ('failed-a', ${URL_A}, 'C3', 'failed', 'WARC fetch failed: 404', NULL),
        ('other', 'https://o.example/1.docx', 'C1', 'uploaded', NULL, ${OTHER_CLEAN}),
        ('dup-other', 'https://p.example/1.docx', 'C2', 'duplicate', 'duplicate content of other', NULL)
    `;
  });

  afterAll(async () => {
    await db?.close();
    await sql?.close();
  });

  const ids = (p: TakedownPlan) => p.rows.map((r) => r.id);
  const sameFile = [CLEAN, "dup-copy", "raw", "sibling"];

  test("an id removes the file's document, its copies, and documents serving the same bytes", async () => {
    const p = await db.getTakedownPlan({ ids: ["raw"], urls: [] });
    expect(ids(p)).toEqual(sameFile);
    expect(p.fileIds).toEqual([CLEAN, "raw", "sibling"]);
  });

  test("the SHA-256 of the served bytes finds the same file", async () => {
    expect(await db.getTakedownPlan({ ids: [CLEAN], urls: [] })).toEqual(
      await db.getTakedownPlan({ ids: ["raw"], urls: [] }),
    );
  });

  test("a URL whose capture duplicated a document removes that document", async () => {
    const p = await db.getTakedownPlan({ ids: [], urls: [URL_B] });
    expect(ids(p)).toEqual(sameFile);
  });

  test("a URL removes every row scraped from it", async () => {
    const p = await db.getTakedownPlan({ ids: [], urls: [URL_A] });
    expect(ids(p)).toEqual([CLEAN, "dup-copy", "dup-crawl", "failed-a", "raw", "sibling"]);
  });

  test("marks rows removed once, and a rerun plans the same files", async () => {
    const before = await db.getTakedownPlan({ ids: ["raw"], urls: [] });
    expect(await db.markRemoved(ids(before), "Owner request")).toBe(4);
    expect(await db.markRemoved(ids(before), "Another reason")).toBe(0);
    expect((await db.getTakedownPlan({ ids: ["raw"], urls: [] })).fileIds).toEqual(before.fileIds);

    const removed = rows(
      "removed documents",
      { id: text, status: text, reason: nullable(text) },
      await sql`
        SELECT id, status, removal_reason AS reason FROM documents
        WHERE removed_at IS NOT NULL ORDER BY id
      `,
    );
    expect(removed.map((r) => `${r.id} ${r.status} ${r.reason}`)).toEqual(
      sameFile.map((id) => `${id} removed Owner request`),
    );
  });

  test("removing a document deletes its extraction", async () => {
    await sql`
      INSERT INTO extractions (document_id, extractor, status, extracted_at, word_count, doc_props)
      VALUES ('raw', 'docxir/1.0.0', 'ok', NOW(), 3, '{"title": "A title"}'),
             ('other', 'docxir/1.0.0', 'ok', NOW(), 3, '{"title": "Another"}')
    `;
    await db.markRemoved(
      ids(await db.getTakedownPlan({ ids: ["raw"], urls: [] })),
      "Owner request",
    );

    const left = rows(
      "extractions",
      { document_id: text },
      await sql`SELECT document_id FROM extractions`,
    );
    expect(left.map((r) => r.document_id)).toEqual(["other"]);
  });

  test("markRemoved deletes the labels of the documents it removes", async () => {
    await sql`
      INSERT INTO labels (document_id, labeler, taxonomy_version, type, rationale) VALUES
        ('raw', 'llm', '2.0.0', 'legal', 'Quotes the document'),
        ('other', 'llm', '2.0.0', 'forms', 'Quotes another document')
    `;
    const p = await db.getTakedownPlan({ ids: ["raw"], urls: [] });
    await db.markRemoved(ids(p), "Owner request");
    const left = rows(
      "labels left",
      { document_id: text },
      await sql`SELECT document_id FROM labels ORDER BY document_id`,
    );
    expect(left.map((r) => r.document_id)).toEqual(["other"]);
  });

  test("the manifest stops listing removed documents", async () => {
    expect(await manifestIds(url)).toEqual(["other", "raw", "sibling"]);
    const p = await db.getTakedownPlan({ ids: ["raw"], urls: [] });
    await db.markRemoved(ids(p), "Owner request");
    expect(await manifestIds(url)).toEqual(["other"]);
  });

  test("a URL or id of an uploaded clean copy removes the documents serving its bytes", async () => {
    const cleanUrl = "https://b.example/clean.docx";
    await sql`UPDATE documents SET status = 'uploaded', error_message = NULL WHERE id = ${CLEAN}`;
    const byUrl = await db.getTakedownPlan({ ids: [], urls: [cleanUrl] });
    expect(ids(byUrl)).toEqual(sameFile);
    expect(byUrl.fileIds).toEqual([CLEAN, "raw", "sibling"]);
    expect(await db.getTakedownPlan({ ids: [CLEAN], urls: [] })).toEqual(byUrl);
  });

  test("a clean copy leaves out documents that serve other bytes", async () => {
    await sql`UPDATE documents SET status = 'uploaded', error_message = NULL WHERE id = ${CLEAN}`;
    await sql`UPDATE documents SET served_sha256 = NULL WHERE id = 'sibling'`;
    const byUrl = await db.getTakedownPlan({ ids: [], urls: ["https://b.example/clean.docx"] });
    expect(ids(byUrl)).toEqual([CLEAN, "dup-copy", "raw"]);
    expect(byUrl.fileIds).toEqual([CLEAN, "raw"]);
    expect(await db.getTakedownPlan({ ids: [CLEAN], urls: [] })).toEqual(byUrl);
  });

  test("getRemovedFileIds lists every removed document", async () => {
    expect(await db.getRemovedFileIds()).toEqual([]);
    await db.markRemoved(
      ids(await db.getTakedownPlan({ ids: ["raw"], urls: [] })),
      "Owner request",
    );
    expect(await db.getRemovedFileIds()).toEqual(sameFile);
  });

  test("getRemovedFileIds includes the corrected bytes of a removed document", async () => {
    await sql`DELETE FROM documents WHERE id = ${CLEAN}`;
    const p = await db.getTakedownPlan({ ids: ["raw"], urls: [] });
    expect(p.fileIds).toContain(CLEAN);
    await db.markRemoved(ids(p), "Owner request");
    expect(await db.getRemovedFileIds()).toContain(CLEAN);
  });

  test("getRemovedFileIds leaves out bytes an uploaded document still serves", async () => {
    await db.markRemoved(["raw"], "Owner request");
    expect(await db.getRemovedFileIds()).toEqual(["raw"]);
  });

  test("names nothing for an unknown id or URL", async () => {
    expect(await db.getTakedownPlan({ ids: ["nope"], urls: ["https://x.example/"] })).toEqual({
      rows: [],
      fileIds: [],
    });
  });
});

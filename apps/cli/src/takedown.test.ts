import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import {
  ConfigError,
  createDb,
  type DbClient,
  type TakedownPlan,
  type UnpublishedDocument,
} from "@docx-corpus/shared";
import { createStoreGuard, postgresCaptureStore } from "@docx-corpus/scraper";
import { SQL } from "bun";
import { runTakedown, type TakedownDeps } from "./commands/takedown";
import { nullable, rows, text } from "@docx-corpus/shared/rows";
import { manifestIds, testDatabaseUrl } from "@docx-corpus/shared/test-database";
import { publicUrl } from "@docx-corpus/shared/storage/keys";

const URL_A = "https://a.example/1.docx";
const URL_B = "https://b.example/1.docx";
const KEPT_HASH = "9".repeat(64);
const keptExtraction = (id: string) => [
  `list private/extracted/${id}/`,
  `delete private/extracted/${id}/${KEPT_HASH}.txt`,
];

function fakeDeps(
  plan: TakedownPlan,
  {
    r2 = true,
    failDelete = "",
    hiccups = 0,
    unpublished = [],
    failManifest = false,
    failListing = false,
  }: {
    r2?: boolean;
    failDelete?: string;
    hiccups?: number;
    unpublished?: UnpublishedDocument[];
    failManifest?: boolean;
    failListing?: boolean;
  } = {},
) {
  const calls: string[] = [];
  const output: string[] = [];
  let transient = hiccups;
  const deps: TakedownDeps = {
    openDb: async () => ({
      getTakedownPlan: async () => plan,
      markRemoved: async (ids, reason, removals) => {
        calls.push(`mark ${ids.join(",")} (${reason}) ${removals?.urls.length ?? 0} URLs`);
        return { rows: ids.length, removals: 3, unpublished };
      },
      previewRemoval: async (ids, reason) => {
        calls.push(`preview ${ids.join(",")} (${reason})`);
        return unpublished;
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
          if (key === failDelete) throw new Error("access denied");
          if (transient-- > 0) throw Object.assign(new Error("try again"), { name: "SlowDown" });
          calls.push(`delete ${key}`);
        },
        modified: async (key) => {
          calls.push(`modified ${key}`);
          return key.startsWith("private/") ? null : 1;
        },
        copy: async (from, to) => {
          calls.push(`copy ${from} ${to}`);
          return true;
        },
        async *list(prefix) {
          calls.push(`list ${prefix}`);
          yield { key: `${prefix}${KEPT_HASH}.txt`, modified: 1, etag: '"1"' };
          if (failListing) throw new Error("listing cut short");
        },
      };
    },
    publishManifest: async () => {
      calls.push("manifest");
      if (failManifest) throw new Error("database gone");
      return 41;
    },
    log: (line) => output.push(line),
    storeGuard: createStoreGuard({ attempts: 3, sleep: async () => {} }),
  };
  return { deps, calls, output };
}

const plan: TakedownPlan = {
  rows: [
    { id: "dup-1", source_url: URL_B, status: "duplicate" },
    { id: "raw", source_url: URL_A, status: "uploaded" },
  ],
  captures: [
    {
      id: "7",
      source: "pmc",
      collection: "oa",
      item_key: "PMC1",
      outcome: "duplicate",
      source_url: "https://pmc.example/1.docx",
      document_id: "raw",
      sha256: "clean",
    },
  ],
  fileIds: ["clean", "raw"],
  removals: {
    urls: [URL_A, URL_B, "https://pmc.example/1.docx"],
    items: [{ source: "pmc", itemKey: "PMC1" }],
    content: [],
  },
  unmatched: [],
};
const filesOf = (id: string) => [
  `documents/${id}.docx`,
  `extracted/${id}.txt`,
  `extracted/${id}.json`,
  `private/documents/${id}.docx`,
  `private/extracted/${id}.txt`,
  `private/extracted/${id}.json`,
];
const keys = [...filesOf("clean"), ...filesOf("raw")];
const servedKeys = keys.filter((key) => !key.startsWith("private/"));

describe("corpus takedown", () => {
  test("by default prints the rows and files it would remove and changes nothing", async () => {
    const { deps, calls, output } = fakeDeps(plan, { r2: false });
    await runTakedown(["--id", "raw", "--reason", "Owner request"], deps);
    expect(calls).toEqual(["preview dup-1,raw (Owner request)", "close"]);
    for (const line of [
      `  raw  uploaded  ${URL_A}`,
      `  dup-1  duplicate  ${URL_B}`,
      "  pmc:PMC1  oa  duplicate  raw  https://pmc.example/1.docx",
      `  url  ${URL_B}`,
      "  item  pmc:PMC1",
      ...keys.map((k) => `  ${k}`),
      "  private/extracted/clean/",
      "  private/extracted/raw/",
    ]) {
      expect(output).toContain(line);
    }
  });

  test("by default also lists the public files of other documents its removals would leave private", async () => {
    const { deps, calls, output } = fakeDeps(plan, {
      r2: false,
      unpublished: [
        { id: "clean", stored: true },
        { id: "kept", stored: true },
        { id: "failed", stored: false },
      ],
    });
    await runTakedown(["--url", URL_A, "--reason", "Owner request"], deps);
    expect(calls).toEqual(["preview dup-1,raw (Owner request)", "close"]);
    expect(output.slice(output.indexOf(`  ${keys.at(-1)}`) + 1)).toEqual([
      "Kept extractions to delete, every file under (2):",
      "  private/extracted/clean/",
      "  private/extracted/raw/",
      "Public files of other documents it makes private, to keep privately (3):",
      "  documents/kept.docx",
      "  extracted/kept.txt",
      "  extracted/kept.json",
      "Public files of other documents it leaves unstored, to delete (3):",
      "  documents/failed.docx",
      "  extracted/failed.txt",
      "  extracted/failed.json",
    ]);
  });

  test("with --delete marks every row removed, deletes the files, then rewrites the manifest", async () => {
    const { deps, calls, output } = fakeDeps(plan);
    await runTakedown(["--url", URL_A, "--reason", "Owner request", "--delete"], deps);
    expect(calls).toEqual([
      "mark dup-1,raw (Owner request) 3 URLs",
      ...keys.map((k) => `delete ${k}`),
      ...keptExtraction("clean"),
      ...keptExtraction("raw"),
      "manifest",
      "close",
    ]);
    expect(output).toContain(
      "Marked 2 rows removed, recorded 3 new removals and deleted 14 files.",
    );
    expect(output).toContain("Rewrote manifest.txt with 41 documents.");
    expect(output.slice(output.indexOf("Purge these URLs from the CDN cache:") + 1, -1)).toEqual([
      ...servedKeys.map((key) => `  ${publicUrl(key)}`),
      "  https://docxcorp.us/manifest.txt",
    ]);
  });

  test("withdraws, after the commit, the public files of documents its removals left private", async () => {
    const { deps, calls, output } = fakeDeps(plan, {
      unpublished: [
        { id: "clean", stored: true },
        { id: "kept", stored: true },
        { id: "failed", stored: false },
      ],
    });
    await runTakedown(["--url", URL_A, "--reason", "Owner request", "--delete"], deps);
    const parts = ["documents/{id}.docx", "extracted/{id}.txt", "extracted/{id}.json"];
    expect(calls).toEqual([
      "mark dup-1,raw (Owner request) 3 URLs",
      ...keys.map((k) => `delete ${k}`),
      ...keptExtraction("clean"),
      ...keptExtraction("raw"),
      ...parts.flatMap((part) => {
        const key = part.replace("{id}", "kept");
        return [
          `modified ${key}`,
          `modified private/${key}`,
          `copy ${key} private/${key}`,
          `delete ${key}`,
        ];
      }),
      ...parts.map((part) => `delete ${part.replace("{id}", "failed")}`),
      "manifest",
      "close",
    ]);
    expect(output).toContain("Withdrew the public files of 2 documents left private:");
    expect(output).toContain(`  ${publicUrl("extracted/failed.json")}`);
  });

  const takeDown = (deps: TakedownDeps) =>
    runTakedown(["--id", "raw", "--reason", "Owner request", "--delete"], deps).catch(
      (err: unknown) => err,
    );

  test("deletes every other file when one fails, then names it and fails", async () => {
    const { deps, calls, output } = fakeDeps(plan, { failDelete: "extracted/clean.txt" });
    const failed = await takeDown(deps);
    expect(failed).toBeInstanceOf(ConfigError);
    expect(String(failed)).toContain("  extracted/clean.txt\nRun the same command again");
    expect(calls).toEqual([
      "mark dup-1,raw (Owner request) 3 URLs",
      ...keys.filter((k) => k !== "extracted/clean.txt").map((k) => `delete ${k}`),
      ...keptExtraction("clean"),
      ...keptExtraction("raw"),
      "manifest",
      "close",
    ]);
    expect(output).toContain("Failed: extracted/clean.txt: access denied");
    expect(output).toContain(
      "Marked 2 rows removed, recorded 3 new removals and deleted 13 files.",
    );
    expect(output).toContain(`  ${publicUrl("extracted/clean.txt")}`);
  });

  test("tries a file again after a temporary storage error", async () => {
    const { deps, output } = fakeDeps(plan, { hiccups: 2 });
    expect(await takeDown(deps)).toBeUndefined();
    expect(output).toContain(
      "Marked 2 rows removed, recorded 3 new removals and deleted 14 files.",
    );
  });

  test("withdraws every other file when one fails, then names it and fails", async () => {
    const { deps, calls, output } = fakeDeps(plan, {
      failDelete: "documents/kept.docx",
      unpublished: [
        { id: "kept", stored: true },
        { id: "later", stored: false },
      ],
    });
    expect(String(await takeDown(deps))).toContain(
      "Not done (1):\n  documents/kept.docx\nRun the same command again",
    );
    expect(calls).toContain("delete extracted/kept.txt");
    expect(calls).toContain("delete extracted/kept.json");
    expect(calls).toContain("delete documents/later.docx");
    expect(output).toContain("Withdrew the public files of 1 documents left private:");
    expect(calls).toContain("manifest");
  });

  test("reports a manifest it could not rewrite", async () => {
    const { deps, output } = fakeDeps(plan, { failManifest: true });
    expect(String(await takeDown(deps))).toContain("  manifest.txt\nRun the same command again");
    expect(output.some((line) => line.startsWith("Rewrote"))).toBe(false);
  });

  test("--sweep deletes every other file when one fails, then fails", async () => {
    const { deps, calls, output } = fakeDeps(plan, { failDelete: "documents/gone.docx" });
    await expect(runTakedown(["--sweep", "--delete"], deps)).rejects.toThrow(
      "  documents/gone.docx\nRun the same command again",
    );
    expect(calls).toContain("delete extracted/gone.json");
    expect(output).toContain("Deleted 6 files.");
  });

  test("deletes the files a listing named before it failed, then fails", async () => {
    const { deps, calls } = fakeDeps(plan, { failListing: true });
    await expect(runTakedown(["--sweep", "--delete"], deps)).rejects.toThrow(
      "Not done (1):\n  every file under private/extracted/gone/",
    );
    expect(calls).toContain(`delete private/extracted/gone/${KEPT_HASH}.txt`);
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

  test("refuses, changing nothing, when an id, URL or item matches no document", async () => {
    const { deps, calls } = fakeDeps({ ...plan, unmatched: ["https://typo.example/"] });
    await expect(
      runTakedown(
        ["--id", "raw", "--url", "https://typo.example/", "--reason", "x", "--delete"],
        deps,
      ),
    ).rejects.toThrow("no document matches https://typo.example/");
    expect(calls).toEqual(["close"]);
  });

  test("an --item names a source and its item key", async () => {
    const { deps } = fakeDeps(plan);
    await expect(runTakedown(["--item", "PMC1", "--reason", "x"], deps)).rejects.toThrow(
      "--item takes <source>:<item key>",
    );
    await runTakedown(["--item", "pmc:PMC1", "--reason", "x"], deps);
  });

  test("--sweep by default lists the files of removed documents and deletes nothing", async () => {
    const { deps, calls, output } = fakeDeps(plan, { r2: false });
    await runTakedown(["--sweep"], deps);
    expect(calls).toEqual(["close"]);
    for (const key of filesOf("gone")) expect(output).toContain(`  ${key}`);
    expect(output).toContain("  private/extracted/gone/");
  });

  test("--sweep --delete deletes the files of removed documents and changes no rows", async () => {
    const { deps, calls, output } = fakeDeps(plan);
    await runTakedown(["--sweep", "--delete"], deps);
    expect(calls).toEqual([
      ...filesOf("gone").map((key) => `delete ${key}`),
      ...keptExtraction("gone"),
      "close",
    ]);
    expect(output).toContain("Deleted 7 files.");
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
    await expect(runTakedown(["--sweep", "--item", "pmc:1"], deps)).rejects.toThrow(
      "--sweep takes no --id, --url, --item",
    );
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

describe.skipIf(!url)("getTakedownPlan and markRemoved on documents alone", () => {
  let db: DbClient;
  let sql: SQL;

  beforeEach(async () => {
    db ??= await createDb(url);
    sql ??= new SQL({ url: url });
    await sql`DELETE FROM captures`;
    await sql`DELETE FROM removals`;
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
    await sql?.unsafe("DELETE FROM removals");
    await db?.close();
    await sql?.close();
  });

  const ids = (p: TakedownPlan) => p.rows.map((r) => r.id);
  const remove = (p: TakedownPlan, reason: string) => db.markRemoved(ids(p), reason, p.removals);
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
    expect((await remove(before, "Owner request")).rows).toBe(4);
    expect((await remove(before, "Another reason")).rows).toBe(0);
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
    await remove(await db.getTakedownPlan({ ids: ["raw"], urls: [] }), "Owner request");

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
    await remove(p, "Owner request");
    const left = rows(
      "labels left",
      { document_id: text },
      await sql`SELECT document_id FROM labels ORDER BY document_id`,
    );
    expect(left.map((r) => r.document_id)).toEqual(["other"]);
  });

  test("records every URL and file it removes, which scrapes and source runs then refuse", async () => {
    await remove(await db.getTakedownPlan({ ids: ["raw"], urls: [] }), "Owner request");
    const recorded = rows(
      "removals",
      { match: text, value: text },
      await sql`SELECT match, value FROM removals ORDER BY match, value`,
    );
    expect(recorded.map((r) => `${r.match} ${r.value}`)).toEqual([
      `content ${CLEAN}`,
      `url ${URL_A}`,
      `url ${URL_B}`,
      "url https://b.example/clean.docx",
      "url https://s.example/1.docx",
    ]);

    expect(await db.findRemoved(OTHER_CLEAN, URL_B)).toMatchObject({ match: "url" });
    const store = postgresCaptureStore(url, { max: 1 });
    try {
      const removed = await store.removedItems("zenodo", [{ itemKey: "z1", urls: [URL_B] }]);
      expect(removed.get("z1")?.match).toBe("url");
      expect(await store.removedContent(CLEAN)).toMatchObject({ match: "content" });
    } finally {
      await store.close();
    }
  });

  test("the manifest stops listing removed documents", async () => {
    expect(await manifestIds(url)).toEqual(["other", "raw", "sibling"]);
    const p = await db.getTakedownPlan({ ids: ["raw"], urls: [] });
    await remove(p, "Owner request");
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
    await remove(await db.getTakedownPlan({ ids: ["raw"], urls: [] }), "Owner request");
    expect(await db.getRemovedFileIds()).toEqual(sameFile);
  });

  test("getRemovedFileIds includes the corrected bytes of a removed document", async () => {
    await sql`DELETE FROM documents WHERE id = ${CLEAN}`;
    const p = await db.getTakedownPlan({ ids: ["raw"], urls: [] });
    expect(p.fileIds).toContain(CLEAN);
    await remove(p, "Owner request");
    expect(await db.getRemovedFileIds()).toContain(CLEAN);
  });

  test("getRemovedFileIds leaves out bytes an uploaded document still serves", async () => {
    await db.markRemoved(["raw"], "Owner request");
    expect(await db.getRemovedFileIds()).toEqual(["raw"]);
  });

  test("markRemoved without a plan still records each row's URL and served bytes", async () => {
    expect((await db.markRemoved(["raw"], "Owner request")).removals).toBe(2);
    const recorded = rows(
      "removals",
      { entry: text },
      await sql`SELECT match || ' ' || value AS entry FROM removals ORDER BY entry`,
    );
    expect(recorded.map((r) => r.entry)).toEqual([`content ${CLEAN}`, `url ${URL_A}`]);
  });

  test("findRemoved refuses recorded content, URLs and Common Crawl items without their rows", async () => {
    const GONE = "9".repeat(64);
    const FRESH = "8".repeat(64);
    const BY_URL = "https://u.example/1.docx";
    const BY_ITEM = "https://i.example/1.docx";
    const OTHER_SOURCE = "https://p.example/2.docx";
    await sql`
      INSERT INTO removals (match, source, value, reason) VALUES
        ('content', NULL, ${GONE}, 'By content'),
        ('url', NULL, ${BY_URL}, 'By URL'),
        ('item', 'commoncrawl', md5(${BY_ITEM}), 'By item'),
        ('item', 'pmc', md5(${OTHER_SOURCE}), 'Another source')
    `;
    expect(await db.findRemoved(GONE, "https://new.example/1.docx")).toEqual({
      id: GONE,
      removal_reason: "By content",
      match: "content",
    });
    expect(await db.findRemoved(FRESH, BY_URL)).toEqual({
      id: BY_URL,
      removal_reason: "By URL",
      match: "url",
    });
    expect(await db.findRemoved(FRESH, BY_ITEM)).toEqual({
      id: BY_ITEM,
      removal_reason: "By item",
      match: "url",
    });
    expect(await db.findRemoved(FRESH, OTHER_SOURCE)).toBeNull();
  });

  test("names nothing for an unknown id or URL", async () => {
    expect(await db.getTakedownPlan({ ids: ["nope"], urls: ["https://x.example/"] })).toEqual({
      rows: [],
      captures: [],
      fileIds: [],
      removals: { urls: ["https://x.example/"], items: [], content: [] },
      unmatched: ["nope", "https://x.example/"],
    });
  });
});

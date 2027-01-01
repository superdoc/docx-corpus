import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import {
  createSourceContext,
  defineSource,
  type PostgresCaptureStore,
  postgresCaptureStore,
  runSource,
  type SourceAdapter,
} from "@docx-corpus/scraper";
import {
  createDb,
  createMemoryStorage,
  type DbClient,
  type MemoryStorage,
} from "@docx-corpus/shared";
import type { FailureReason } from "@docx-corpus/shared/failure-reasons";
import { nullable, rows, text } from "@docx-corpus/shared/rows";
import { everyDocumentKey } from "@docx-corpus/shared/storage/keys";
import { testDatabaseUrl } from "@docx-corpus/shared/test-database";
import { SQL } from "bun";
import { runTakedown, type TakedownDeps } from "./commands/takedown";

const url = testDatabaseUrl() ?? "";
const SAME = "a".repeat(64);
const OTHER = "b".repeat(64);
const THIRD = "c".repeat(64);
const URL_A = "https://a.example/report.docx";
const URL_B = "https://b.example/copy-of-report.docx";
const URL_C = "https://c.example/another-copy.docx";

interface StubItem {
  itemKey: string;
  url: string;
  sha256?: string;
  fails?: FailureReason;
}

type StubLocator = { readonly v: 1; readonly n: number };

function stubSource(id: "pmc" | "zenodo", collections: Record<string, StubItem[]>) {
  const fetched: string[] = [];
  const itemAt = (collection: string, n: number) => {
    const item = collections[collection]?.[n];
    if (!item) throw new Error(`no stub item ${collection}/${n}`);
    return item;
  };
  const adapter: SourceAdapter<StubLocator> = {
    id,
    name: "Stub",
    enumeratorVersion: 1,
    urlSkip: "collection",
    publishable: () => true,
    parseLocator: () => null,
    collections: async () => Object.keys(collections),
    async *enumerate(collection) {
      const items = collections[collection] ?? [];
      yield {
        candidates: items.map((item, n) => ({
          collection,
          itemKey: item.itemKey,
          locator: { v: 1, n },
          sourceUrl: item.url,
        })),
        cursor: null,
      };
    },
    open(ctx) {
      return {
        concurrency: 1,
        async fetch(wanted) {
          const item = itemAt(wanted.collection, wanted.locator.n);
          fetched.push(`${wanted.collection}/${wanted.itemKey}`);
          if (item.fails) return { kind: "failed", reason: item.fails, detail: "stub failure" };
          const sha256 = item.sha256 ?? SAME;
          return {
            kind: "docx",
            sha256,
            sizeBytes: 10,
            save: () => ctx.storage.writeIfNotExists(sha256, new Uint8Array(10)),
            discard: async () => {},
          };
        },
      };
    },
  };
  return { entry: defineSource(adapter), fetched };
}

describe.skipIf(!url)("takedown across captures and documents", () => {
  let sql: SQL;
  let db: DbClient;
  let store: PostgresCaptureStore;
  const context = createSourceContext({
    storage: createMemoryStorage(),
    env: {},
  });

  const run = async (
    id: "pmc" | "zenodo",
    collections: Record<string, StubItem[]>,
    retryFailed = false,
  ) => {
    const stub = stubSource(id, collections);
    await runSource(stub.entry, { store, context, retryFailed });
    return stub.fetched;
  };

  const takedown = async (args: string[], files?: MemoryStorage) => {
    const deleted: string[] = [];
    const output: string[] = [];
    const deps: TakedownDeps = {
      openDb: () => createDb(url),
      openStorage: () => ({
        delete: async (key) => {
          deleted.push(key);
          await files?.delete(key);
        },
        modified: async (key) => files?.modified(key) ?? null,
        copy: async (from, to) => files?.copy(from, to) ?? true,
        async *list(prefix) {
          if (files) yield* files.list(prefix);
        },
      }),
      publishManifest: async () => 0,
      log: (line) => output.push(line),
    };
    await runTakedown([...args, "--reason", "Owner request"], deps);
    return { deleted, output };
  };

  const filesOf = (...ids: string[]) => ids.flatMap(everyDocumentKey);

  const outcomes = async () =>
    rows(
      "captures",
      { at: text, outcome: text, document_id: nullable(text) },
      await sql`
        SELECT source || ':' || collection || '/' || item_key AS at, outcome, document_id
        FROM captures ORDER BY source, collection, item_key, id
      `,
    ).map((c) => `${c.at} ${c.outcome}${c.document_id ? ` ${c.document_id.slice(0, 4)}` : ""}`);

  const removals = async () =>
    rows(
      "removals",
      { entry: text },
      await sql`
        SELECT match || ' ' || COALESCE(source || ':', '') || value AS entry FROM removals
        ORDER BY match, source, value
      `,
    ).map((r) => r.entry);

  const statusOf = async (id: string) =>
    rows("status", { status: text }, await sql`SELECT status FROM documents WHERE id = ${id}`)[0]
      ?.status;

  beforeEach(async () => {
    db ??= await createDb(url);
    sql ??= new SQL({ url });
    store ??= postgresCaptureStore(url, { max: 2 });
    await sql`DELETE FROM captures`;
    await sql`DELETE FROM removals`;
    await sql`DELETE FROM source_collections`;
    await sql`DELETE FROM documents`;
  });

  afterAll(async () => {
    await sql?.unsafe("DELETE FROM captures; DELETE FROM removals; DELETE FROM source_collections");
    await store?.close();
    await db?.close();
    await sql?.close();
  });

  describe("identical bytes from two sources", () => {
    beforeEach(async () => {
      await run("pmc", { oa: [{ itemKey: "PMC1", url: URL_A }] });
      await run("zenodo", { r1: [{ itemKey: "z1", url: URL_B }] });
    });

    test("leave a stored capture for one URL and a duplicate capture for the other", async () => {
      expect(await outcomes()).toEqual(["pmc:oa/PMC1 stored aaaa", "zenodo:r1/z1 duplicate aaaa"]);
    });

    for (const named of [URL_A, URL_B]) {
      test(`a takedown by ${named} removes the document and deletes its files`, async () => {
        const { deleted } = await takedown(["--url", named, "--delete"]);
        expect(deleted).toEqual(filesOf(SAME));
        expect(await statusOf(SAME)).toBe("removed");
        expect(await removals()).toEqual([
          `content ${SAME}`,
          "item pmc:PMC1",
          "item zenodo:z1",
          `url ${URL_A}`,
          `url ${URL_B}`,
        ]);
      });
    }

    test("after a takedown, every source refuses the URLs, the items and the bytes", async () => {
      await takedown(["--url", URL_B, "--delete"]);
      const pmcFetched = await run("pmc", {
        later: [{ itemKey: "PMC1", url: "https://a.example/moved.docx", sha256: OTHER }],
      });
      const zenodoFetched = await run("zenodo", {
        r2: [
          { itemKey: "z2", url: URL_B, sha256: OTHER },
          { itemKey: "z3", url: URL_C, sha256: SAME },
        ],
      });
      expect(pmcFetched).toEqual([]);
      expect(zenodoFetched).toEqual(["r2/z3"]);
      expect(await outcomes()).toEqual([
        "pmc:later/PMC1 removed",
        "pmc:oa/PMC1 stored aaaa",
        "zenodo:r1/z1 duplicate aaaa",
        "zenodo:r2/z2 removed",
        "zenodo:r2/z3 removed",
      ]);
      expect(await db.findRemoved(THIRD, URL_B)).toMatchObject({ match: "url" });
      expect(await db.findRemoved(SAME, URL_C)).toMatchObject({ match: "content" });
    });

    test("a rerun of the takedown finds the same files and records nothing new", async () => {
      await takedown(["--url", URL_A, "--delete"]);
      const { deleted, output } = await takedown(["--url", URL_B, "--delete"]);
      expect(deleted).toEqual(filesOf(SAME));
      expect(output).toContain(
        "Marked 0 rows removed, recorded 0 new removals and deleted 6 files.",
      );
    });

    test("a takedown by the document's id reaches both URLs", async () => {
      await takedown(["--id", SAME, "--delete"]);
      expect(await removals()).toContain(`url ${URL_B}`);
    });
  });

  describe("a source item", () => {
    test("removed while it has no file is refused when the run retries it", async () => {
      await run("pmc", { oa: [{ itemKey: "PMC9", url: URL_C, fails: "warc_not_found" }] });
      const { deleted } = await takedown(["--item", "pmc:PMC9", "--delete"]);
      expect(deleted).toEqual([]);
      expect(await removals()).toEqual(["item pmc:PMC9"]);

      const fetched = await run("pmc", { oa: [{ itemKey: "PMC9", url: URL_C }] }, true);
      expect(fetched).toEqual([]);
      expect(await outcomes()).toEqual(["pmc:oa/PMC9 removed"]);
    });

    test("removed after it was stored loses its document and is refused in a later collection", async () => {
      await run("pmc", { oa: [{ itemKey: "PMC2", url: URL_A, sha256: OTHER }] });
      const { deleted } = await takedown(["--item", "pmc:PMC2", "--delete"]);
      expect(deleted).toEqual(filesOf(OTHER));
      expect(await statusOf(OTHER)).toBe("removed");

      const fetched = await run("pmc", {
        later: [{ itemKey: "PMC2", url: "https://a.example/elsewhere.docx", sha256: THIRD }],
      });
      expect(fetched).toEqual([]);
      expect(await outcomes()).toEqual(["pmc:later/PMC2 removed", "pmc:oa/PMC2 stored bbbb"]);
    });

    test("that no capture names is refused", async () => {
      await expect(takedown(["--item", "pmc:PMC404", "--delete"])).rejects.toThrow(
        "no document matches pmc:PMC404",
      );
    });
  });

  describe("documents outside the catalog", () => {
    const KEPT = "d".repeat(64);
    const RETIRED = "e".repeat(64);
    const QUARANTINED = "f".repeat(64);

    beforeEach(async () => {
      await sql`
        INSERT INTO documents (id, source_url, crawl_id, status, served_sha256,
                               quarantine_reason, canonical_id)
        VALUES (${KEPT}, ${URL_A}, 'C1', 'uploaded', ${KEPT}, NULL, NULL),
               (${QUARANTINED}, ${URL_C}, 'C1', 'quarantined', ${QUARANTINED}, 'stored_truncated', NULL)
      `;
      await sql`
        INSERT INTO documents (id, source_url, crawl_id, status, served_sha256, canonical_id)
        VALUES (${RETIRED}, ${URL_B}, 'C2', 'retired', ${RETIRED}, ${KEPT})
      `;
    });

    test("a quarantined document is planned, marked removed and its file deleted", async () => {
      const plan = await db.getTakedownPlan({ ids: [QUARANTINED], urls: [] });
      expect(plan.rows).toEqual([{ id: QUARANTINED, source_url: URL_C, status: "quarantined" }]);
      const { deleted } = await takedown(["--id", QUARANTINED, "--delete"]);
      expect(deleted).toEqual(filesOf(QUARANTINED));
      expect(await statusOf(QUARANTINED)).toBe("removed");
    });

    test("a retired copy and the document it kept are removed together, from either", async () => {
      const byCopy = await db.getTakedownPlan({ ids: [RETIRED], urls: [] });
      expect(byCopy.rows.map((r) => `${r.id.slice(0, 4)} ${r.status}`)).toEqual([
        "dddd uploaded",
        "eeee retired",
      ]);
      expect(byCopy.fileIds).toEqual([KEPT, RETIRED]);
      expect(await db.getTakedownPlan({ ids: [KEPT], urls: [] })).toEqual(byCopy);
      const { deleted } = await takedown(["--url", URL_B, "--delete"]);
      expect(deleted).toEqual(filesOf(KEPT, RETIRED));
      expect([await statusOf(KEPT), await statusOf(RETIRED)]).toEqual(["removed", "removed"]);
    });
  });

  describe("a legacy duplicate row", () => {
    const STORED = "1".repeat(64);
    const STALE = "2".repeat(64);
    const DUP_URL = "https://legacy.example/dup.docx";

    beforeEach(async () => {
      await sql`
        INSERT INTO documents (id, source_url, crawl_id, status, error_message, served_sha256)
        VALUES (${STORED}, ${URL_A}, 'C1', 'uploaded', NULL, ${STORED}),
               (${STALE}, ${URL_C}, 'C1', 'uploaded', NULL, ${STALE}),
               ('dup-1', ${DUP_URL}, 'C2', 'duplicate', ${`duplicate content of ${STALE}`}, NULL)
      `;
    });

    test("names its document in error_message while no capture links it", async () => {
      const plan = await db.getTakedownPlan({ ids: [], urls: [DUP_URL] });
      expect(plan.fileIds).toEqual([STALE]);
    });

    test("follows its capture, not error_message, once one links it", async () => {
      await sql`
        INSERT INTO captures (source, collection, item_key, outcome, document_id, source_url,
                              publishable)
        VALUES ('commoncrawl', 'C2', md5(${DUP_URL}), 'duplicate', ${STORED}, ${DUP_URL}, true)
      `;
      const byUrl = await db.getTakedownPlan({ ids: [], urls: [DUP_URL] });
      expect(byUrl.fileIds).toEqual([STORED]);
      const byRow = await db.getTakedownPlan({ ids: ["dup-1"], urls: [] });
      expect(byRow).toEqual(byUrl);
      const byDocument = await db.getTakedownPlan({ ids: [STORED], urls: [] });
      expect(byDocument.rows.map((r) => r.id)).toEqual([STORED, "dup-1"]);
      const byStale = await db.getTakedownPlan({ ids: [STALE], urls: [] });
      expect(byStale.rows.map((r) => r.id)).toEqual([STALE]);
    });

    test("that is a stored copy is found, with its file, from the document it names", async () => {
      const COPY = "3".repeat(64);
      await sql`
        INSERT INTO documents (id, source_url, crawl_id, status, error_message, served_sha256)
        VALUES (${COPY}, ${URL_B}, 'C3', 'duplicate', ${`duplicate content of ${STORED}`}, ${COPY})
      `;
      const byDocument = await db.getTakedownPlan({ ids: [STORED], urls: [] });
      expect(byDocument.fileIds).toEqual([STORED, COPY]);
      expect(await db.getTakedownPlan({ ids: [COPY], urls: [] })).toEqual(byDocument);
    });
  });

  describe("two files stored from one Common Crawl URL in one crawl", () => {
    const FIRST = "4".repeat(64);
    const SECOND = "5".repeat(64);
    const LATER = "6".repeat(64);

    beforeEach(async () => {
      await sql`
        INSERT INTO documents (id, source_url, crawl_id, status, served_sha256)
        VALUES (${FIRST}, ${URL_A}, 'C1', 'uploaded', ${FIRST}),
               (${SECOND}, ${URL_A}, 'C1', 'uploaded', ${SECOND}),
               (${LATER}, ${URL_A}, 'C2', 'uploaded', ${LATER})
      `;
      await sql`
        INSERT INTO captures (source, collection, item_key, outcome, document_id, sha256,
                              source_url, publishable)
        SELECT 'commoncrawl', 'C1', md5(${URL_A}), 'stored', id, id, ${URL_A}, true
        FROM documents WHERE id IN (${FIRST}, ${SECOND})
      `;
    });

    test("a takedown by one file's id leaves the other", async () => {
      expect((await db.getTakedownPlan({ ids: [FIRST], urls: [] })).fileIds).toEqual([FIRST]);
      expect((await db.getTakedownPlan({ ids: [SECOND], urls: [] })).fileIds).toEqual([SECOND]);
    });

    test("a preview of a takedown by one file's id lists the public files of the other and changes nothing", async () => {
      const files = createMemoryStorage();
      for (const id of [FIRST, SECOND, LATER]) {
        await files.write(`documents/${id}.docx`, id);
        await files.write(`extracted/${id}.txt`, id);
      }
      const state = async () => ({
        documents: rows(
          "documents",
          { id: text, status: text, visibility: text },
          await sql`SELECT id, status, visibility FROM documents ORDER BY id`,
        ),
        removals: await removals(),
        captures: await outcomes(),
        files: [...files.objects.keys()].sort(),
      });
      const before = await state();

      const { deleted, output } = await takedown(["--id", FIRST], files);

      expect(deleted).toEqual([]);
      expect(await state()).toEqual(before);
      const kept = output.indexOf(
        "Public files of other documents it makes private, to keep privately (3):",
      );
      expect(output.slice(kept + 1)).toEqual([
        `  documents/${SECOND}.docx`,
        `  extracted/${SECOND}.txt`,
        `  extracted/${SECOND}.json`,
        "Public files of other documents it leaves unstored, to delete (0):",
      ]);
      expect(output.join("\n")).not.toContain(LATER);
    });

    test("a takedown by one file's id withdraws the public files of the other, which its URL removal leaves private", async () => {
      const files = createMemoryStorage();
      for (const id of [FIRST, SECOND, LATER]) {
        await files.write(`documents/${id}.docx`, id);
        await files.write(`extracted/${id}.txt`, id);
      }
      await files.write(`private/extracted/${FIRST}/${"9".repeat(64)}.txt`, FIRST);

      const { output } = await takedown(["--id", FIRST, "--delete"], files);

      expect(await statusOf(SECOND)).toBe("uploaded");
      const [second] = rows(
        "visibility",
        { visibility: text },
        await sql`SELECT visibility FROM documents WHERE id = ${SECOND}`,
      );
      expect(second?.visibility).toBe("private");
      expect([...files.objects.keys()].sort()).toEqual([
        `documents/${LATER}.docx`,
        `extracted/${LATER}.txt`,
        `private/documents/${SECOND}.docx`,
        `private/extracted/${SECOND}.txt`,
      ]);
      expect(output).toContain("Withdrew the public files of 1 documents left private:");
      expect(output).toContain(`  https://docxcorp.us/documents/${SECOND}.docx`);
    });

    test("a rerun finishes the deletions and withdrawals that failed", async () => {
      const files = createMemoryStorage();
      for (const id of [FIRST, SECOND]) await files.write(`documents/${id}.docx`, id);
      const refusing = {
        ...files,
        delete: async () => {
          throw new Error("access denied");
        },
      };

      await expect(takedown(["--id", FIRST, "--delete"], refusing)).rejects.toThrow(
        `  documents/${SECOND}.docx`,
      );
      expect([...files.objects.keys()]).toContain(`documents/${SECOND}.docx`);

      const { output } = await takedown(["--id", FIRST, "--delete"], files);
      expect([...files.objects.keys()]).toEqual([`private/documents/${SECOND}.docx`]);
      expect(output).toContain(`  https://docxcorp.us/documents/${SECOND}.docx`);
    });

    test("a takedown by the URL, or by its Common Crawl item, takes every file from it", async () => {
      const byUrl = await db.getTakedownPlan({ ids: [], urls: [URL_A] });
      expect(byUrl.fileIds).toEqual([FIRST, SECOND, LATER]);
      const byItem = await db.getTakedownPlan({
        ids: [],
        urls: [],
        items: [
          {
            source: "commoncrawl",
            itemKey: new Bun.CryptoHasher("md5").update(URL_A).digest("hex"),
          },
        ],
      });
      expect(byItem.fileIds).toEqual(byUrl.fileIds);
      expect(byItem.unmatched).toEqual([]);
    });

    test("another source's item with the same key matches no legacy row", async () => {
      const key = new Bun.CryptoHasher("md5").update(URL_A).digest("hex");
      const plan = await db.getTakedownPlan({
        ids: [],
        urls: [],
        items: [{ source: "pmc", itemKey: key }],
      });
      expect(plan.fileIds).toEqual([]);
      expect(plan.unmatched).toEqual([`pmc:${key}`]);
    });
  });

  describe("a Common Crawl item at a URL another source also stored", () => {
    const PMC_FILE = "7".repeat(64);
    const CC_FILE = "8".repeat(64);
    const key = new Bun.CryptoHasher("md5").update(URL_B).digest("hex");
    const item = { source: "commoncrawl", itemKey: key };

    beforeEach(async () => {
      await sql`
        INSERT INTO documents (id, source_url, crawl_id, status, served_sha256)
        VALUES (${PMC_FILE}, ${URL_B}, 'pmc/oa', 'uploaded', ${PMC_FILE})
      `;
    });

    test("matches nothing while only the other source has a row there", async () => {
      const plan = await db.getTakedownPlan({ ids: [], urls: [], items: [item] });
      expect(plan.fileIds).toEqual([]);
      expect(plan.unmatched).toEqual([`commoncrawl:${key}`]);
    });

    test("takes only the Common Crawl row and its file", async () => {
      await sql`
        INSERT INTO documents (id, source_url, crawl_id, status, served_sha256)
        VALUES (${CC_FILE}, ${URL_B}, 'C1', 'uploaded', ${CC_FILE})
      `;
      const plan = await db.getTakedownPlan({ ids: [], urls: [], items: [item] });
      expect(plan.fileIds).toEqual([CC_FILE]);
      expect(plan.rows.map((r) => r.id)).toEqual([CC_FILE]);
      expect(plan.removals.items).toEqual([{ source: "commoncrawl", itemKey: key }]);
      expect(plan.unmatched).toEqual([]);
    });
  });
});

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { resolve, join } from "node:path";
import { lambdaSource, scrape } from "@docx-corpus/scraper";
import { createDb } from "@docx-corpus/shared";
import { failureReasonOf } from "@docx-corpus/shared/failure-reasons";
import { boolean, nullable, rows, text } from "@docx-corpus/shared/rows";
import { testDatabaseUrl } from "@docx-corpus/shared/test-database";
import { SQL } from "bun";
import { backfillCaptures, mismatches } from "./commands/capture-backfill";
import { runWithPsql } from "./commands/db";
import { runRequeueDuplicates } from "./commands/requeue-duplicates";

const url = testDatabaseUrl() ?? "";
const repoDb = resolve(import.meta.dir, "../../../db");

const h = (n: number) => n.toString(16).padStart(64, "0");
const u = (name: string) => `https://requeue.example/${name}.docx`;
const scoped = (sourceUrl: string, crawlId: string) =>
  new Bun.CryptoHasher("sha256").update(sourceUrl + crawlId).digest("hex");
const dup = (sourceUrl: string, crawlId: string) => `dup-${scoped(sourceUrl, crawlId)}`;

const OLD = "CC-MAIN-2024-22";
const CRAWL = "CC-MAIN-2025-08";
const OTHER = "CC-MAIN-2025-51";

const NEVER_STORED = h(1);
const INVALID = h(2);
const STORED = h(3);
const ELSEWHERE = h(4);
const CROSS_CRAWL = h(5);
const RETIRED = h(6);

const FIXTURE: [string, string, string, string, string | null, boolean | null][] = [
  [
    NEVER_STORED,
    u("never-stored"),
    OLD,
    "failed",
    "backfill: valid docx but not uploaded to R2",
    true,
  ],
  [
    dup(u("recoverable"), CRAWL),
    u("recoverable"),
    CRAWL,
    "duplicate",
    `duplicate content of ${NEVER_STORED}`,
    null,
  ],
  [
    dup(u("stored-elsewhere"), CRAWL),
    u("stored-elsewhere"),
    CRAWL,
    "duplicate",
    `duplicate content of ${NEVER_STORED}`,
    null,
  ],
  [ELSEWHERE, u("stored-elsewhere"), OTHER, "uploaded", null, true],
  [INVALID, u("invalid"), OLD, "failed", "Not a valid ZIP file (wrong magic bytes)", false],
  [
    dup(u("copy-of-invalid"), CRAWL),
    u("copy-of-invalid"),
    CRAWL,
    "duplicate",
    `duplicate content of ${INVALID}`,
    null,
  ],
  [STORED, u("stored"), OLD, "uploaded", null, true],
  [
    dup(u("copy-of-stored"), CRAWL),
    u("copy-of-stored"),
    CRAWL,
    "duplicate",
    `duplicate content of ${STORED}`,
    null,
  ],
  [
    dup(u("retired-elsewhere"), CRAWL),
    u("retired-elsewhere"),
    CRAWL,
    "duplicate",
    `duplicate content of ${NEVER_STORED}`,
    null,
  ],
  [RETIRED, u("retired-elsewhere"), OTHER, "retired", null, true],
  [dup(u("cross-crawl"), CRAWL), u("stored"), CRAWL, "duplicate", "cross-crawl duplicate", null],
  [CROSS_CRAWL, u("cross-crawl-named"), OLD, "duplicate", "cross-crawl duplicate", null],
  [
    dup(u("copy-of-cross-crawl"), CRAWL),
    u("copy-of-cross-crawl"),
    CRAWL,
    "duplicate",
    `duplicate content of ${CROSS_CRAWL}`,
    null,
  ],
];

describe.skipIf(!url)("corpus db requeue-duplicates", () => {
  const name = `corpus_requeue_test_${process.pid}`;
  const target = new URL(url || "postgres://localhost/x");
  target.pathname = `/${name}`;
  const databaseUrl = target.toString();
  let admin: SQL;
  let db: SQL;

  const requeue = async (args: string[] = []) => {
    const output: string[] = [];
    await runRequeueDuplicates(args, {
      databaseUrl: () => databaseUrl,
      log: (line) => output.push(line),
    });
    return output.join("\n");
  };
  const documents = async () =>
    rows(
      "documents",
      {
        id: text,
        source_url: text,
        crawl_id: text,
        status: text,
        error_message: nullable(text),
        is_valid_docx: nullable(boolean),
      },
      await db`SELECT id, source_url, crawl_id, status, error_message, is_valid_docx FROM documents ORDER BY source_url, crawl_id`,
    );
  const capturesInSync = async () => {
    const sql = new SQL({ url: databaseUrl, max: 1 });
    try {
      return mismatches(
        await backfillCaptures(sql, { apply: false, batchSize: 100, log: () => {} }),
      );
    } finally {
      await sql.close();
    }
  };

  beforeAll(() => {
    admin = new SQL({ url, max: 1 });
  });

  beforeEach(async () => {
    await db?.close();
    await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin.unsafe(`CREATE DATABASE ${name}`);
    await runWithPsql(databaseUrl, join(repoDb, "schema.sql"));
    db = new SQL({ url: databaseUrl, max: 1 });
    for (const [id, sourceUrl, crawlId, status, message, valid] of FIXTURE) {
      await db`
        INSERT INTO documents (id, source_url, crawl_id, status, error_message, is_valid_docx,
                               served_sha256, canonical_id)
        VALUES (${id}, ${sourceUrl}, ${crawlId}, ${status}, ${message}, ${valid},
                ${/^[0-9a-f]{64}$/.test(id) ? id : null}, ${status === "retired" ? STORED : null})
      `;
    }
    const sql = new SQL({ url: databaseUrl, max: 1 });
    try {
      await backfillCaptures(sql, { apply: true, batchSize: 100, log: () => {} });
    } finally {
      await sql.close();
    }
  });

  afterAll(async () => {
    await db?.close();
    await admin?.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin?.close();
  });

  test("a dry run reports the duplicates by the row they name and what it would do, and changes nothing", async () => {
    const before = await documents();
    const report = await requeue();
    expect(await documents()).toEqual(before);
    const recording = new URL("expect/requeue-duplicates-dry-run.txt", import.meta.url);
    if (process.env.UPDATE_EXPECT === "1") {
      await Bun.write(recording, `${report}\n`);
      return;
    }
    expect(`${report}\n`).toBe(await Bun.file(recording).text());
  });

  test("--apply turns each recoverable duplicate into the failed row the scraper writes, and its capture with it", async () => {
    const before = await documents();
    await requeue(["--apply"]);
    const after = await documents();
    const requeued = (name: string, named: string, valid: boolean | null) => ({
      id: `failed-${scoped(u(name), CRAWL)}`,
      source_url: u(name),
      crawl_id: CRAWL,
      status: "failed",
      error_message: `backfill: valid docx but not uploaded, as a duplicate of ${named}, which was never stored`,
      is_valid_docx: valid,
    });
    const added = after.filter((row) => !before.some((old) => old.id === row.id));
    expect(added).toEqual([
      requeued("copy-of-cross-crawl", CROSS_CRAWL, null),
      requeued("recoverable", NEVER_STORED, true),
    ]);
    expect(
      before.filter((row) => !after.some((now) => now.id === row.id)).map((row) => row.id),
    ).toEqual([dup(u("copy-of-cross-crawl"), CRAWL), dup(u("recoverable"), CRAWL)]);
    expect(added.map((row) => failureReasonOf(row.error_message ?? "", row.is_valid_docx))).toEqual(
      ["legacy_not_uploaded", "legacy_not_uploaded"],
    );
    expect(await capturesInSync()).toEqual([]);
  });

  test("a rerun requeues nothing", async () => {
    expect(await requeue(["--apply"])).toContain("Requeued 2 duplicate rows");
    const before = await documents();
    expect(await requeue(["--apply"])).toContain("Requeued 0 duplicate rows");
    expect(await documents()).toEqual(before);
  });

  test("the backfill's scrape fetches only the requeued records, and stores their files", async () => {
    await requeue(["--apply"]);
    const invoked: string[] = [];
    const staged = (sha256: string) => ({
      status: "staged",
      sha256,
      sizeBytes: 10,
      stagingKey: `incoming/${sha256}/00000000-0000-0000-0000-000000000001.docx`,
    });
    const config = {
      crawl: { id: "", concurrency: 1, rateLimitRps: 1, maxRps: 1, minRps: 1, timeoutMs: 1000 },
      storage: { localPath: "/nonexistent" },
      database: { url: databaseUrl },
      r2: { accountId: "test", accessKeyId: "test", secretAccessKey: "test", bucket: "bucket" },
    };
    const client = await createDb(databaseUrl);
    try {
      const result = await scrape(
        { config, retryFailed: true, crawlIds: [CRAWL], version: "test" },
        {
          createDb: async () => client,
          createStorage: () => ({
            read: async () => null,
            write: async () => {},
            writeIfNotExists: async () => true,
            exists: async () => false,
            copy: async () => false,
            delete: async () => {},
          }),
          createSource: () =>
            lambdaSource({
              invoke: async ({ records }) => ({
                results: records.map(({ url: recordUrl }) => {
                  invoked.push(recordUrl);
                  const sha256 =
                    recordUrl === u("copy-of-cross-crawl") ? CROSS_CRAWL : NEVER_STORED;
                  return { url: recordUrl, ...staged(sha256) };
                }),
              }),
              staging: { promote: async () => true, drop: async () => {} },
              invocations: 1,
              lingerMs: 1,
            }),
          streamCdx: async function* () {
            for (const [, sourceUrl, crawlId] of FIXTURE) {
              if (crawlId !== CRAWL) continue;
              yield {
                url: sourceUrl,
                mime: "",
                status: "200",
                digest: "",
                length: 50,
                offset: 100,
                filename: "f.warc.gz",
              };
            }
          },
          crawlCompleteness: async () => ({
            crawlId: CRAWL,
            status: "complete",
            expected: [],
            present: [],
            missing: [],
          }),
          generateManifest: async () => null,
        },
      );
      expect(result).toMatchObject({ saved: 2, retryable: 0 });
    } finally {
      await client.close();
    }
    expect(invoked.sort()).toEqual([u("copy-of-cross-crawl"), u("recoverable")]);
    expect(
      (await documents()).filter((row) =>
        [NEVER_STORED, CROSS_CRAWL, u("recoverable"), u("copy-of-cross-crawl")].some(
          (key) => row.id === key || row.source_url === key,
        ),
      ),
    ).toEqual([
      {
        id: CROSS_CRAWL,
        source_url: u("copy-of-cross-crawl"),
        crawl_id: CRAWL,
        status: "uploaded",
        error_message: null,
        is_valid_docx: true,
      },
      {
        id: NEVER_STORED,
        source_url: u("recoverable"),
        crawl_id: CRAWL,
        status: "uploaded",
        error_message: null,
        is_valid_docx: true,
      },
    ]);
  });
});

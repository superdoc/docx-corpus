import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { createDb, type DbClient, type Storage } from "@docx-corpus/shared";
import { SQL } from "bun";
import type { CdxRecord } from "./commoncrawl/cdx-filter-protocol";
import { CommonCrawlRefusing, HttpError } from "./commoncrawl/warc";
import type { WarcResult } from "./warc/record";
import type { Config } from "./config";
import { createRateLimiter } from "./rate-limiter";
import { type ProcessContext, processRecord } from "./scraper";
import { type FetchWarcRecord, httpsSource, SourceError, type WarcSource } from "./source";
import { computeHash } from "./validation";
import { QUARANTINE_MESSAGES } from "@docx-corpus/shared/failure-reasons";
import { boolean, nullable, rows, text } from "@docx-corpus/shared/rows";
import { testDatabaseUrl } from "@docx-corpus/shared/test-database";
import { docxBytes } from "./test-zip";

const url = testDatabaseUrl() ?? "";

const config: Config = {
  crawl: { id: "", concurrency: 1, rateLimitRps: 1, maxRps: 1, minRps: 1, timeoutMs: 1000 },
  storage: { localPath: "/nonexistent" },
  database: { url: "postgres://unused" },
  r2: null,
};

const stored: string[] = [];
const storage: Storage = {
  read: async () => null,
  write: async () => {},
  writeIfNotExists: async (key) => {
    stored.push(key);
    return true;
  },
  exists: async () => false,
  copy: async () => false,
  delete: async () => {},
};

const INVALID = new TextEncoder().encode("not a docx file ".repeat(10));
const DOCX = docxBytes();
const URL_A = "https://a.example/x.docx";
const URL_B = "https://b.example/x.docx";
const URL_C = "https://c.example/x.docx";
const EDITED_DOCX = docxBytes("edited");

const returns = (content: Uint8Array) => async (): Promise<WarcResult> => ({
  content,
  contentLength: content.length,
});
const fails = async (): Promise<WarcResult> => {
  throw new Error("WARC fetch failed: 404");
};

describe.skipIf(!url)("processRecord outcomes", () => {
  let db: DbClient;
  let sql: SQL;

  beforeEach(async () => {
    db ??= await createDb(url);
    sql ??= new SQL({ url: url });
    await sql`DELETE FROM documents`;
  });

  afterAll(async () => {
    await db?.close();
    await sql?.close();
  });

  function run(
    source: string,
    crawlId: string,
    fetch: FetchWarcRecord,
    ctxDb: ProcessContext["db"] = db,
  ) {
    const record: CdxRecord = {
      url: source,
      mime: "",
      status: "200",
      digest: "",
      length: 1,
      offset: 0,
      filename: "f",
    };
    return processRecord(record, {
      db: ctxDb,
      source: httpsSource(storage, 1, fetch),
      config,
      crawlId,
      stats: { saved: 0, skipped: 0, failed: 0, retryable: 0 },
      rateLimiter: createRateLimiter({ initialRps: 1000, minRps: 1, maxRps: 1000 }),
      processedHashes: new Set(),
    });
  }

  async function captures() {
    const result = rows(
      "documents",
      { crawl_id: text, status: text, source_url: text },
      await sql`SELECT crawl_id, status, source_url FROM documents`,
    );
    return result.map((r) => `${r.crawl_id} ${r.status} ${r.source_url}`).sort();
  }

  test("two URLs with the same new content at once keep one upload and one duplicate", async () => {
    await Promise.all([run(URL_A, "C1", returns(DOCX)), run(URL_B, "C1", returns(DOCX))]);
    const recorded = await captures();
    expect(recorded).toHaveLength(2);
    expect(recorded.filter((r) => r.startsWith("C1 uploaded "))).toHaveLength(1);
    expect(recorded.filter((r) => r.startsWith("C1 duplicate "))).toHaveLength(1);
    expect(recorded.map((r) => r.split(" ")[2] ?? "").sort()).toEqual([URL_A, URL_B].sort());
  });

  test("two URLs with the same invalid content keep one record each", async () => {
    await run(URL_A, "C1", returns(INVALID));
    await run(URL_B, "C1", returns(INVALID));
    expect(await captures()).toEqual([`C1 failed ${URL_A}`, `C1 failed ${URL_B}`]);
  });

  test("a URL that fails in two crawls keeps one record per crawl", async () => {
    await run(URL_A, "C1", fails);
    await run(URL_A, "C2", fails);
    expect(await captures()).toEqual([`C1 failed ${URL_A}`, `C2 failed ${URL_A}`]);
  });

  const urlHash = (source: string) => new Bun.CryptoHasher("md5").update(source).digest("hex");

  test("a URL is a permanent failure only when every failure of it is invalid content", async () => {
    await run(URL_A, "C1", returns(INVALID));
    await run(URL_A, "C2", returns(INVALID));
    await run(URL_B, "C1", returns(INVALID));
    await run(URL_B, "C2", fails);
    await run(URL_C, "C1", fails);
    expect(await db.getPermanentlyFailedUrlHashes()).toEqual(new Set([urlHash(URL_A)]));
  });

  test("Common Crawl refusing a record leaves it for --retry-failed, as older 403 rows already are", async () => {
    await run(URL_A, "C1", async () => {
      throw new HttpError(403, "WARC fetch HTTP 403 after 21 attempts");
    });
    await sql`
      INSERT INTO documents (id, source_url, crawl_id, status, error_message, is_valid_docx)
      VALUES
        ('failed-old-1', ${URL_B}, 'C1', 'failed', 'WARC fetch HTTP 403', NULL),
        ('failed-old-2', ${URL_C}, 'C1', 'failed',
         'WARC fetch blocked (403 Forbidden) - IP likely blocked for 24h. URL: x', NULL)
    `;
    const all = new Set([URL_A, URL_B, URL_C].map(urlHash));
    expect(await db.getProcessedUrlHashes()).toEqual(all);
    expect(await db.getProcessedUrlHashes({ excludeFailed: true })).toEqual(new Set());
    expect(await db.getPermanentlyFailedUrlHashes()).toEqual(new Set());
  });

  test("a scrape stopped by Common Crawl refusing everything retries the record without a flag", async () => {
    const refused = run(URL_A, "C1", async () => {
      throw new CommonCrawlRefusing(503, 30 * 60_000);
    });
    expect(await refused.catch((e: unknown) => e)).toBeInstanceOf(SourceError);
    expect(await captures()).toEqual([`C1 failed ${URL_A}`]);
    expect(await db.getProcessedUrlHashes()).toEqual(new Set());
    expect(await db.getPermanentlyFailedUrlHashes()).toEqual(new Set());
  });

  test("a download error after invalid content makes the URL retryable again", async () => {
    await run(URL_A, "C1", returns(INVALID));
    await run(URL_A, "C1", fails);
    await run(URL_A, "C2", returns(INVALID));
    expect(await db.getPermanentlyFailedUrlHashes()).toEqual(new Set());
  });

  test("a later crawl records cross-crawl duplicates only for settled URLs", async () => {
    await run(URL_A, "C1", fails);
    await run(URL_B, "C1", returns(DOCX));
    await run(URL_C, "C1", returns(DOCX));
    await db.upsertDuplicateBatch(
      [URL_A, URL_B, URL_C].map((sourceUrl, i) => ({
        id: `dup-${i}`,
        sourceUrl,
        crawlId: "C2",
        filename: "x.docx",
      })),
    );
    expect(await captures()).toEqual([
      `C1 duplicate ${URL_C}`,
      `C1 failed ${URL_A}`,
      `C1 uploaded ${URL_B}`,
      `C2 duplicate ${URL_B}`,
      `C2 duplicate ${URL_C}`,
    ]);
    expect(await db.getProcessedUrlHashes({ excludeFailed: true })).toEqual(
      new Set([urlHash(URL_B), urlHash(URL_C)]),
    );
  });

  test("a queued cross-crawl skip waits for a concurrent capture and keeps its outcome", async () => {
    await run(URL_A, "C1", returns(DOCX));
    const { batch } = await sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtext(${URL_A}), hashtext('C2'))`;
      const batch = db.upsertDuplicateBatch([
        { id: "dup-stale", sourceUrl: URL_A, crawlId: "C2", filename: "x.docx" },
      ]);
      const deadline = Date.now() + 2000;
      while (true) {
        const [row] = rows(
          "advisory lock waiters",
          { waiting: boolean },
          await tx`
            SELECT EXISTS (
              SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted
                AND pg_backend_pid() = ANY(pg_blocking_pids(pid))
            ) AS waiting
          `,
        );
        if (row?.waiting) break;
        if (Date.now() >= deadline) throw new Error("Skip never waited for the capture");
        await Bun.sleep(5);
      }
      await tx`
        INSERT INTO documents (id, source_url, crawl_id, status)
        VALUES ('actual', ${URL_A}, 'C2', 'uploaded')
      `;
      return { batch };
    });
    await batch;
    expect(await captures()).toEqual([`C1 uploaded ${URL_A}`, `C2 uploaded ${URL_A}`]);
  });

  test("an old cross-crawl duplicate allows a retry and gives way to its outcome", async () => {
    await run(URL_A, "C1", fails);
    await sql`
      INSERT INTO documents (id, source_url, crawl_id, status, error_message)
      VALUES ('dup-old', ${URL_A}, 'C2', 'duplicate', 'cross-crawl duplicate')
    `;
    const hash = urlHash(URL_A);
    expect((await db.getProcessedUrlHashes()).has(hash)).toBe(true);
    expect((await db.getProcessedUrlHashes({ excludeFailed: true })).has(hash)).toBe(false);

    await run(URL_A, "C2", fails);
    expect(await captures()).toEqual([`C1 failed ${URL_A}`, `C2 failed ${URL_A}`]);
    await run(URL_A, "C2", returns(DOCX));
    expect(await captures()).toEqual([`C1 failed ${URL_A}`, `C2 uploaded ${URL_A}`]);
    expect((await db.getProcessedUrlHashes({ excludeFailed: true })).has(hash)).toBe(true);
  });

  test("a successful retry replaces the failure in its own crawl only", async () => {
    await run(URL_A, "C1", fails);
    await run(URL_A, "C2", fails);
    await run(URL_A, "C2", returns(DOCX));
    expect(await captures()).toEqual([`C1 failed ${URL_A}`, `C2 uploaded ${URL_A}`]);
  });

  test("a stored file serves its own SHA-256, and rows without a file serve none", async () => {
    await run(URL_A, "C1", returns(DOCX));
    await run(URL_B, "C1", returns(DOCX));
    await run(URL_C, "C1", fails);
    const result = await sql<{ status: string; served: boolean | null }[]>`
      SELECT status, (served_sha256 = id) AS served FROM documents ORDER BY status
    `;
    expect(result.map((r) => `${r.status} ${r.served}`)).toEqual([
      "duplicate null",
      "failed null",
      "uploaded true",
    ]);
  });

  test("recording a file again keeps the hash it serves", async () => {
    const hash = await computeHash(DOCX);
    const other = "f".repeat(64);
    await run(URL_A, "C1", returns(DOCX));
    await sql`UPDATE documents SET served_sha256 = ${other} WHERE id = ${hash}`;
    await run(URL_A, "C1", returns(DOCX));
    const [row] = await sql<{ served_sha256: string }[]>`
      SELECT served_sha256 FROM documents WHERE id = ${hash}
    `;
    expect(row).toEqual({ served_sha256: other });
  });

  test("a download failure followed by invalid content leaves one failed record", async () => {
    await run(URL_A, "C1", fails);
    await run(URL_A, "C1", returns(INVALID));
    expect(await captures()).toEqual([`C1 failed ${URL_A}`]);
  });

  test("a retry replaces failed rows written with older ID formats", async () => {
    await sql`
      INSERT INTO documents (id, source_url, crawl_id, status) VALUES
        ('failed-legacy-url-hash', ${URL_A}, 'C1', 'failed'),
        ('legacy-content-hash', ${URL_A}, 'C1', 'failed')
    `;
    await run(URL_A, "C1", fails);
    expect(await captures()).toEqual([`C1 failed ${URL_A}`]);
  });

  describe.each([
    ["failed", "backfill: valid docx but not uploaded to R2"],
    ["duplicate", "cross-crawl duplicate"],
  ])("a valid file a legacy row recorded as %s (%s) and never stored", (status, message) => {
    let hash: string;

    beforeEach(async () => {
      hash = await computeHash(DOCX);
      stored.length = 0;
      await sql`
        INSERT INTO documents (id, source_url, crawl_id, status, error_message, is_valid_docx, served_sha256)
        VALUES (${hash}, ${URL_A}, 'C0', ${status}, ${message}, true, ${hash})
      `;
    });

    async function document() {
      return rows(
        "the legacy document",
        { source_url: text, crawl_id: text, status: text, error_message: nullable(text) },
        await sql`SELECT source_url, crawl_id, status, error_message FROM documents`,
      );
    }

    test("is stored from another URL, not recorded as its duplicate", async () => {
      await run(URL_B, "C1", returns(DOCX));
      expect(stored).toEqual([`documents/${hash}.docx`]);
      expect(await document()).toEqual([
        { source_url: URL_B, crawl_id: "C1", status: "uploaded", error_message: null },
      ]);
    });

    test("is stored from its own URL", async () => {
      await run(URL_A, "C1", returns(DOCX));
      expect(stored).toEqual([`documents/${hash}.docx`]);
      expect(await document()).toEqual([
        { source_url: URL_A, crawl_id: "C1", status: "uploaded", error_message: null },
      ]);
    });
  });

  test.each([
    [
      "a failed row with a quarantine message",
      "failed",
      QUARANTINE_MESSAGES.stored_truncated,
      null,
    ],
    ["a failed row with a quarantine reason", "failed", null, "stored_truncated"],
    ["a quarantined row", "quarantined", null, "stored_truncated"],
  ])("a capture from another URL stays a duplicate of %s", async (_, status, message, reason) => {
    const hash = await computeHash(DOCX);
    stored.length = 0;
    await sql`
      INSERT INTO documents (id, source_url, crawl_id, status, error_message, quarantine_reason, served_sha256)
      VALUES (${hash}, ${URL_A}, 'C0', ${status}, ${message}, ${reason}, ${hash})
    `;
    await run(URL_B, "C1", returns(DOCX));
    expect(stored).toEqual([]);
    expect(
      rows(
        "the quarantined document and its duplicate",
        { original: boolean, source_url: text, status: text, error_message: nullable(text) },
        await sql`
          SELECT id = ${hash} AS original, source_url, status, error_message
          FROM documents ORDER BY source_url
        `,
      ),
    ).toEqual([
      { original: true, source_url: URL_A, status, error_message: message },
      {
        original: false,
        source_url: URL_B,
        status: "duplicate",
        error_message: `duplicate content of ${hash}`,
      },
    ]);
  });

  test("an earlier failure stays until the retry has an outcome", async () => {
    await run(URL_A, "C1", fails);
    let release = () => {};
    const pending = run(URL_A, "C1", async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return returns(DOCX)();
    });
    await Bun.sleep(20);
    expect(await captures()).toEqual([`C1 failed ${URL_A}`]);
    release();
    await pending;
    expect(await captures()).toEqual([`C1 uploaded ${URL_A}`]);
  });

  test("a failing capture that finishes first does not survive beside a success", async () => {
    let release = () => {};
    const slowSuccess = run(URL_A, "C1", async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return returns(DOCX)();
    });
    await run(URL_A, "C1", fails);
    release();
    await slowSuccess;
    expect(await captures()).toEqual([`C1 uploaded ${URL_A}`]);
  });

  test("a failing capture that finishes last does not replace a success", async () => {
    await run(URL_A, "C1", returns(DOCX));
    await run(URL_A, "C1", fails);
    expect(await captures()).toEqual([`C1 uploaded ${URL_A}`]);
  });

  test("a later failure clears stale failed rows beside an existing success", async () => {
    await sql`
      INSERT INTO documents (id, source_url, crawl_id, status) VALUES
        ('legacy-success', ${URL_A}, 'C1', 'uploaded'),
        ('failed-legacy-url-hash', ${URL_A}, 'C1', 'failed')
    `;
    await run(URL_A, "C1", fails);
    expect(await captures()).toEqual([`C1 uploaded ${URL_A}`]);
  });

  test("concurrent failures and one success leave only the success", async () => {
    await Promise.all([
      run(URL_A, "C1", fails),
      run(URL_A, "C1", returns(DOCX)),
      run(URL_A, "C1", returns(INVALID)),
      run(URL_A, "C1", fails),
    ]);
    expect(await captures()).toEqual([`C1 uploaded ${URL_A}`]);
  });

  describe("bytes that were served as a correction", () => {
    const RAW_ID = "raw-id-whose-key-now-serves-corrected-bytes";
    let correctedId: string;

    beforeEach(async () => {
      correctedId = await computeHash(DOCX);
      await sql`
        INSERT INTO documents (id, source_url, crawl_id, status, served_sha256)
        VALUES (${RAW_ID}, ${URL_A}, 'C0', 'uploaded', ${correctedId})
      `;
    });

    async function outcomes() {
      const result = rows(
        "documents besides the raw capture",
        { id: text, status: text, error_message: nullable(text) },
        await sql`SELECT id, status, error_message FROM documents WHERE id <> ${RAW_ID}`,
      );
      return result.map((r) => `${r.status} ${r.error_message ?? ""}`.trim());
    }

    test("are recorded as a duplicate of the corrected document, not a new document", async () => {
      await run(URL_B, "C1", returns(DOCX));
      expect(await outcomes()).toEqual([`duplicate duplicate content of ${RAW_ID}`]);
    });

    test("from the corrected document's own URL are not a new document either", async () => {
      await run(URL_A, "C1", returns(DOCX));
      expect(await outcomes()).toEqual([`duplicate duplicate content of ${RAW_ID}`]);
    });

    test("do not revive a copy already marked as a duplicate", async () => {
      await sql`
        INSERT INTO documents (id, source_url, crawl_id, status, error_message, served_sha256)
        VALUES (${correctedId}, ${URL_B}, 'C0', 'duplicate', ${`duplicate content of ${RAW_ID}`},
                ${correctedId})
      `;
      await run(URL_B, "C1", returns(DOCX));
      await run(URL_C, "C1", returns(DOCX));
      expect(await outcomes()).toEqual([
        `duplicate duplicate content of ${RAW_ID}`,
        `duplicate duplicate content of ${RAW_ID}`,
        `duplicate duplicate content of ${RAW_ID}`,
      ]);
    });

    test("count as new while the original URL serves other bytes", async () => {
      await sql`UPDATE documents SET served_sha256 = NULL WHERE id = ${RAW_ID}`;
      await run(URL_B, "C1", returns(DOCX));
      expect(await outcomes()).toEqual(["uploaded"]);
    });
  });

  describe("a removed document", () => {
    let removedId: string;

    beforeEach(async () => {
      removedId = await computeHash(DOCX);
      stored.length = 0;
      await sql`
        INSERT INTO documents (id, source_url, crawl_id, status, removed_at, removal_reason, served_sha256)
        VALUES (${removedId}, ${URL_A}, 'C0', 'removed', NOW(), 'Owner request', ${removedId})
      `;
    });

    async function outcomes() {
      const result = rows(
        "documents besides the removed one",
        { source_url: text, status: text, error_message: text, removal_reason: text },
        await sql`
          SELECT source_url, status, error_message, removal_reason FROM documents
          WHERE id <> ${removedId} ORDER BY source_url
        `,
      );
      return result.map(
        (r) => `${r.source_url} ${r.status} (${r.removal_reason}) ${r.error_message}`,
      );
    }

    test("is not stored again from another URL", async () => {
      await run(URL_B, "C1", returns(DOCX));
      expect(stored).toEqual([]);
      expect(await outcomes()).toEqual([
        `${URL_B} removed (Owner request) duplicate content of ${removedId}`,
      ]);
    });

    test("is not stored again from its own URL", async () => {
      await run(URL_A, "C1", returns(DOCX));
      expect(stored).toEqual([]);
      expect(await outcomes()).toEqual([
        `${URL_A} removed (Owner request) duplicate content of ${removedId}`,
      ]);
    });

    test("keeps its URL down after the file there changes", async () => {
      await run(URL_A, "C1", returns(EDITED_DOCX));
      expect(stored).toEqual([]);
      expect(await outcomes()).toEqual([
        `${URL_A} removed (Owner request) same URL as ${removedId}`,
      ]);
    });

    test("is not stored again as the corrected bytes it served", async () => {
      await sql`UPDATE documents SET id = 'raw-id', source_url = ${URL_C} WHERE id = ${removedId}`;
      await run(URL_B, "C1", returns(DOCX));
      expect(stored).toEqual([]);
      const [row] = rows(
        "document at URL_B",
        { status: text, error_message: text },
        await sql`SELECT status, error_message FROM documents WHERE source_url = ${URL_B}`,
      );
      expect(row).toEqual({ status: "removed", error_message: "duplicate content of raw-id" });
    });

    test("stays removed when a scrape that passed the removal check records it afterward", async () => {
      await run(URL_A, "C1", returns(DOCX), { ...db, findRemoved: async () => null });
      const [row] = rows(
        "removed document",
        { status: text, removal_reason: text },
        await sql`SELECT status, removal_reason FROM documents WHERE id = ${removedId}`,
      );
      expect(row).toEqual({ status: "removed", removal_reason: "Owner request" });
    });

    test("leaves other files and URLs alone", async () => {
      await run(URL_B, "C1", returns(EDITED_DOCX));
      expect(stored).toEqual([`documents/${await computeHash(EDITED_DOCX)}.docx`]);
    });

    test("stays in the URLs a retry of failed captures skips", async () => {
      await run(URL_B, "C1", returns(DOCX));
      const skipped = await db.getProcessedUrlHashes({ excludeFailed: true });
      expect([URL_A, URL_B].map((u) => skipped.has(urlHash(u)))).toEqual([true, true]);
    });
  });
});

describe("a fetched duplicate", () => {
  const HASH = "a".repeat(64);

  async function process(existing: { id: string; source_url: string }) {
    const calls: string[] = [];
    const source: WarcSource = {
      concurrency: 1,
      fetch: async () => ({
        kind: "docx",
        sha256: HASH,
        sizeBytes: 1,
        save: async () => {
          calls.push("save");
          return true;
        },
        discard: async () => {
          calls.push("discard");
        },
      }),
    };
    const record: CdxRecord = {
      url: URL_B,
      mime: "",
      status: "200",
      digest: "",
      length: 1,
      offset: 0,
      filename: "f",
    };
    await processRecord(record, {
      db: {
        findRemoved: async () => null,
        getDocument: async () => existing,
        recordOutcome: async (doc) => {
          calls.push(doc.status ?? "");
        },
      },
      source,
      config,
      crawlId: "C1",
      stats: { saved: 0, skipped: 0, failed: 0, retryable: 0 },
      rateLimiter: createRateLimiter({ initialRps: 1000, minRps: 1, maxRps: 1000 }),
      processedHashes: new Set(),
    });
    return calls;
  }

  test("is discarded when the same bytes are stored for another URL", async () => {
    expect(await process({ id: HASH, source_url: URL_A })).toEqual(["discard", "duplicate"]);
  });

  test("is discarded when it matches the corrected bytes of another document", async () => {
    expect(await process({ id: "raw-id", source_url: URL_B })).toEqual(["discard", "duplicate"]);
  });
});

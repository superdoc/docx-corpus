import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { boolean, integer, nullable, rows, text } from "@docx-corpus/shared/rows";
import { cuttableProxy, manifestIds, testDatabaseUrl } from "@docx-corpus/shared/test-database";
import { SQL } from "bun";
import {
  askPublic,
  createDb,
  createMemoryStorage,
  isTransientDbError,
  type MemoryStorage,
  publish,
} from "@docx-corpus/shared";
import { documentKeys, promotionCopies, type Visibility } from "@docx-corpus/shared/storage/keys";
import { createDbGuard, guardCaptureStore, guardPromotions } from "../db-retry";
import { docxBytes } from "../test-zip";
import type { CaptureWrite } from "./capture-store";
import { createSourceContext } from "./context";
import { fakeSource } from "./fake-source";
import { runSource } from "./runner";
import { describeCaptureStore } from "./capture-store-contract";
import { candidateOf } from "./commoncrawl";
import { postgresCaptureStore } from "./postgres-capture-store";

const url = testDatabaseUrl();
const hex = (c: string) => c.repeat(64);
const name = `capture_store_test_${process.pid}`;
const SCHEMA = new URL("../../../../db/schema.sql", import.meta.url);

function scratchUrl(): string {
  const target = new URL(url ?? "postgres://localhost/x");
  target.pathname = `/${name}`;
  return target.toString();
}

let admin: SQL;
let db: SQL;

const reset = () =>
  db.unsafe(
    `TRUNCATE captures, removals, source_collections, upstream_deletions, documents RESTART IDENTITY CASCADE`,
  );

describe.skipIf(!url)("the PostgreSQL capture store", () => {
  beforeAll(async () => {
    admin = new SQL({ url: url ?? "", max: 1 });
    await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin.unsafe(`CREATE DATABASE ${name}`);
    db = new SQL({ url: scratchUrl(), max: 1 });
    await db.unsafe(await Bun.file(SCHEMA).text());
  });

  afterAll(async () => {
    await db?.close();
    await admin?.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin?.close();
  });

  describeCaptureStore("the PostgreSQL capture store", async () => {
    await reset();
    const store = postgresCaptureStore(scratchUrl(), "pmc", { max: 2 });
    const removal = async (match: string, source: string | null, value: string, reason: string) => {
      await db`INSERT INTO removals (match, source, value, reason) VALUES (${match}, ${source}, ${value}, ${reason})`;
    };
    return {
      store,
      removeContent: (value, reason) => removal("content", null, value, reason),
      removeUrl: (value, reason) => removal("url", null, value, reason),
      removeItem: (source, itemKey, reason) => removal("item", source, itemKey, reason),
      close: () => store.close(),
    };
  });

  describe("beyond the contract", () => {
    let store: ReturnType<typeof postgresCaptureStore>;

    beforeEach(async () => {
      await reset();
      await store?.close();
      store = postgresCaptureStore(scratchUrl(), "pmc", { max: 2 });
    });

    afterAll(async () => {
      await store?.close();
    });

    describe("publishing", () => {
      const bytes = docxBytes("published");
      const id = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
      const keys = (files: MemoryStorage) => [...files.objects.keys()].sort();
      const visibility = async () =>
        rows(
          "document",
          { status: text, visibility: text },
          await db`SELECT status, visibility FROM documents WHERE id = ${id}`,
        )[0];

      const deleteKeys = async (files: MemoryStorage, visibility: Visibility) => {
        const { document, text, json } = documentKeys(id, visibility);
        for (const key of [document, text, json]) await files.delete(key);
      };

      const racingTakedown = (files: MemoryStorage) => {
        let raced = false;
        return {
          storage: {
            ...files,
            copy: async (from: string, to: string) => {
              if (raced || to !== `documents/${id}.docx`) return files.copy(from, to);
              raced = true;
              const client = await createDb(scratchUrl());
              try {
                await client.markRemoved([id], "Owner request");
              } finally {
                await client.close();
              }
              await deleteKeys(files, "public");
              const copied = await files.copy(from, to);
              await deleteKeys(files, "private");
              return copied;
            },
          },
          raced: () => raced,
        };
      };

      test("a capture that fails to record leaves a publishable file under private/ only", async () => {
        const files = createMemoryStorage();
        const { entry } = fakeSource({
          collections: { c1: [{ itemKey: "open", bytes, license: "CC0-1.0" }] },
        });
        const failing = {
          ...store,
          recordCaptures: async () => {
            throw new Error("check constraint violated");
          },
        };
        const ran = await runSource(entry, {
          store: failing,
          context: createSourceContext({ env: {}, storage: files }),
        }).catch((err: unknown) => err);
        expect(ran).toEqual(new Error("check constraint violated"));
        expect(keys(files)).toEqual([`private/documents/${id}.docx`]);
        expect(await visibility()).toEqual({ status: "uploaded", visibility: "private" });
      });

      test("rechecks publication on a fresh connection when a reply disappears", async () => {
        const proxy = cuttableProxy(scratchUrl());
        const flaky = postgresCaptureStore(proxy.url, "pmc", { max: 1, publicationReadMs: 100 });
        const files = createMemoryStorage();
        try {
          await db`INSERT INTO documents (id, source_url, crawl_id, status, served_sha256)
                   VALUES (${id}, 'https://example.org/a', 'example', 'uploaded', ${id})`;
          await files.write(documentKeys(id, "private").document, bytes);
          expect(await flaky.isPublic(id)).toBe(true);
          const lost = proxy.dropReplies();
          const errors: unknown[] = [];
          const result = publish(id, promotionCopies(id, null), {
            db: flaky,
            storage: files,
            retry: { giveUpMs: 1500, firstDelayMs: 10 },
            onCheckError: (err) => errors.push(err),
          });
          await lost;
          proxy.resumeReplies();
          expect(keys(files)).toEqual([`private/documents/${id}.docx`]);
          expect((await result).state).toBe("published");
          expect(errors.some(isTransientDbError)).toBe(true);
          expect(await files.exists(documentKeys(id, "public").document)).toBe(true);
        } finally {
          proxy.stop();
          await flaky.close();
        }
      });

      test("closes with the last read still unanswered when authorization expires", async () => {
        const proxy = cuttableProxy(scratchUrl());
        const flaky = postgresCaptureStore(proxy.url, "pmc", { max: 1, publicationReadMs: 500 });
        try {
          expect(await flaky.isPublic(id)).toBe(false);
          const lost = proxy.dropReplies();
          const errors: unknown[] = [];
          const result = askPublic(id, {
            db: flaky,
            retry: { giveUpMs: 100 },
            onCheckError: (err) => errors.push(err),
          });
          await lost;
          expect(await result).toBeUndefined();
          expect(errors).toHaveLength(0);
          const closed = flaky.close().then(() => true);
          expect(await Promise.race([closed, Bun.sleep(1000).then(() => false)])).toBe(true);
        } finally {
          proxy.stop();
          await flaky.close();
        }
      });

      test("retries a lost extraction read and gets the latest committed hashes", async () => {
        const proxy = cuttableProxy(scratchUrl());
        const flaky = postgresCaptureStore(proxy.url, "pmc", { max: 1, publicationReadMs: 150 });
        try {
          await db`INSERT INTO documents (id, source_url, crawl_id, status, served_sha256)
                   VALUES (${id}, 'https://example.org/a', 'example', 'uploaded', ${id})`;
          expect(await flaky.committedExtraction(id)).toBeNull();
          const extraction = { text: hex("a"), json: hex("b") };
          const guard = createDbGuard({
            attempts: 2,
            sleep: async () => {
              proxy.resumeReplies();
              await db`UPDATE documents SET extracted_at = NOW(),
                       extracted_text_sha256 = ${extraction.text},
                       extracted_json_sha256 = ${extraction.json} WHERE id = ${id}`;
            },
          });
          const lost = proxy.dropReplies();
          const result = guardPromotions(flaky, guard).committedExtraction(id);
          await lost;
          expect(await result).toEqual(extraction);
        } finally {
          proxy.stop();
          await flaky.close();
        }
      });

      test("a fresh confirmation removes all copies if access changed during a lost reply", async () => {
        const proxy = cuttableProxy(scratchUrl());
        const flaky = postgresCaptureStore(proxy.url, "pmc", { max: 1, publicationReadMs: 150 });
        const files = createMemoryStorage();
        const extraction = { text: hex("a"), json: hex("b") };
        const copies = promotionCopies(id, extraction);
        try {
          await db`INSERT INTO documents (id, source_url, crawl_id, status, served_sha256,
                                         extracted_at, extracted_text_sha256, extracted_json_sha256)
                   VALUES (${id}, 'https://example.org/a', 'example', 'uploaded', ${id},
                           NOW(), ${extraction.text}, ${extraction.json})`;
          for (const { from } of copies) await files.write(from, from);
          const errors: unknown[] = [];
          const outcome = await publish(
            id,
            copies,
            {
              db: flaky,
              storage: {
                ...files,
                async copy(from, to) {
                  const copied = await files.copy(from, to);
                  if (to !== documentKeys(id, "public").json) return copied;
                  await db`UPDATE documents SET visibility = 'private' WHERE id = ${id}`;
                  void proxy.dropReplies().then(() => proxy.resumeReplies());
                  return copied;
                },
              },
              retry: { giveUpMs: 1500, firstDelayMs: 10 },
              onCheckError: (err) => errors.push(err),
            },
            extraction,
          );
          expect(errors.some(isTransientDbError)).toBe(true);
          expect(outcome).toEqual({
            state: "hidden",
            written: copies.map(({ to }) => to),
          });
          expect(keys(files)).toEqual(copies.map(({ from }) => from).sort());
        } finally {
          proxy.stop();
          await flaky.close();
        }
      });

      test("a takedown racing the publication of a stored file leaves no file", async () => {
        const files = createMemoryStorage();
        const { storage, raced } = racingTakedown(files);
        const { entry } = fakeSource({
          collections: { c1: [{ itemKey: "open", bytes, license: "CC0-1.0" }] },
        });
        await runSource(entry, { store, context: createSourceContext({ env: {}, storage }) });
        expect(raced()).toBe(true);
        expect(keys(files)).toEqual([]);
        expect(await visibility()).toMatchObject({ status: "removed" });
      });

      test("a takedown racing a promotion leaves no file", async () => {
        const files = createMemoryStorage();
        const { entry } = fakeSource({
          collections: {
            c1: [{ itemKey: "kept", bytes }],
            c2: [{ itemKey: "licensed", bytes, license: "CC0-1.0" }],
          },
        });
        await runSource(entry, {
          store,
          context: createSourceContext({ env: {}, storage: files }),
          collections: ["c1"],
        });
        await files.write(`private/extracted/${id}.txt`, "kept text");
        const { storage, raced } = racingTakedown(files);
        await runSource(entry, {
          store,
          context: createSourceContext({ env: {}, storage }),
          collections: ["c2"],
        });
        expect(raced()).toBe(true);
        expect(keys(files)).toEqual([]);
        expect(await visibility()).toMatchObject({ status: "removed" });
      });

      test("a promotion that copies the files is confirmed and leaves them public", async () => {
        const files = createMemoryStorage();
        const { entry } = fakeSource({
          collections: {
            c1: [{ itemKey: "kept", bytes }],
            c2: [{ itemKey: "licensed", bytes, license: "CC0-1.0" }],
          },
        });
        const context = createSourceContext({ env: {}, storage: files });
        await runSource(entry, { store, context, collections: ["c1"] });
        await runSource(entry, { store, context, collections: ["c2"] });
        expect(keys(files)).toEqual([`documents/${id}.docx`, `private/documents/${id}.docx`]);
        expect(await visibility()).toEqual({ status: "uploaded", visibility: "public" });
      });

      test("a publishable duplicate matched by the served hash publishes the document that holds it", async () => {
        const holder = hex("a");
        await db`INSERT INTO documents (id, source_url, crawl_id, status, served_sha256, visibility)
          VALUES (${holder}, 'https://x.example/holder.docx', 'pmc', 'uploaded', ${id}, 'private')`;
        const files = createMemoryStorage();
        await files.write(`private/documents/${holder}.docx`, "held");
        const { entry } = fakeSource({
          collections: { c1: [{ itemKey: "licensed", bytes, license: "CC0-1.0" }] },
        });
        await runSource(entry, {
          store,
          context: createSourceContext({ env: {}, storage: files }),
        });
        expect(keys(files)).toEqual([
          `documents/${holder}.docx`,
          `private/documents/${holder}.docx`,
        ]);
        expect(await store.isPublic(holder)).toBe(true);
      });
    });

    const legacyDocument = (id: string, status: string, message: string | null = null) => db`
      INSERT INTO documents (id, source_url, crawl_id, status, error_message, served_sha256,
                             removed_at, removal_reason)
      VALUES (${id}, ${`https://legacy.example/${id.slice(0, 4)}.docx`}, 'C1', ${status}, ${message},
              ${id}, ${status === "removed" ? new Date() : null},
              ${status === "removed" ? "Owner request" : null})
    `;
    const captureRows = async () =>
      rows(
        "captures",
        {
          collection: text,
          item_key: text,
          outcome: text,
          document_id: nullable(text),
          attempts: integer,
          publishable: boolean,
        },
        await db`
          SELECT collection, item_key, outcome, document_id, attempts, publishable FROM captures
          ORDER BY id
        `,
      );
    const write = (fields: Partial<CaptureWrite>): CaptureWrite => ({
      source: "commoncrawl",
      collection: "C1",
      itemKey: "k",
      outcome: "failed",
      failureReason: "warc_network",
      publishable: true,
      locator: { v: 1, filename: "f.warc.gz", offset: 1, length: 2, digest: "A".repeat(32) },
      ...fields,
    });
    const stored = (id: string) =>
      write({ outcome: "stored", documentId: id, sha256: id, failureReason: undefined });

    test("keeps a row for each file stored under one item, and counts later attempts on them", async () => {
      await legacyDocument(hex("a"), "uploaded");
      await legacyDocument(hex("b"), "uploaded");
      await store.recordCaptures([stored(hex("a"))]);
      await store.recordCaptures([stored(hex("b"))]);
      await store.recordCaptures([write({})]);
      expect(await captureRows()).toEqual([
        {
          collection: "C1",
          item_key: "k",
          outcome: "stored",
          document_id: hex("a"),
          attempts: 2,
          publishable: true,
        },
        {
          collection: "C1",
          item_key: "k",
          outcome: "stored",
          document_id: hex("b"),
          attempts: 1,
          publishable: true,
        },
      ]);
    });

    test("does not count a backfilled interruption of an item that also stored a file", async () => {
      await legacyDocument(hex("a"), "uploaded");
      await db`
        INSERT INTO captures (source, collection, item_key, outcome, failure_reason, document_id,
                              sha256, publishable)
        VALUES ('commoncrawl', 'C1', 'k', 'stored', NULL, ${hex("a")}, ${hex("a")}, true),
               ('commoncrawl', 'C1', 'k', 'interrupted', 'store_failed', NULL, NULL, true),
               ('commoncrawl', 'C1', 'other', 'interrupted', 'store_failed', NULL, NULL, true)
      `;
      expect(await store.interruptedCount("commoncrawl", "C1")).toBe(1);
      expect((await store.priorCaptures("commoncrawl", "C1", ["k"])).here.get("k")?.outcome).toBe(
        "stored",
      );
    });

    test("turns an item's unsettled row into its stored file's row", async () => {
      await legacyDocument(hex("a"), "uploaded");
      await store.recordCaptures([
        write({ outcome: "interrupted", failureReason: "store_failed" }),
      ]);
      await store.recordCaptures([stored(hex("a"))]);
      expect(await captureRows()).toEqual([
        {
          collection: "C1",
          item_key: "k",
          outcome: "stored",
          document_id: hex("a"),
          attempts: 2,
          publishable: true,
        },
      ]);
    });

    test("lets two runs record the same items at once, keeping one row per item and every attempt", async () => {
      const other = postgresCaptureStore(scratchUrl(), "pmc", { max: 2 });
      try {
        await legacyDocument(hex("a"), "uploaded");
        const keys = Array.from({ length: 10 }, (_, i) => `k${i}`);
        await Promise.all([
          ...keys.flatMap((itemKey) => [
            store.recordCaptures([write({ itemKey })]),
            other.recordCaptures([write({ itemKey, outcome: "interrupted" })]),
          ]),
          store.recordCaptures([{ ...stored(hex("a")), itemKey: "s" }]),
          other.recordCaptures([write({ itemKey: "s" })]),
        ]);
        const found = rows(
          "captures",
          { item_key: text, n: integer, attempts: integer, settled: integer },
          await db`
            SELECT item_key, count(*)::int AS n, sum(attempts)::int AS attempts,
                   count(*) FILTER (WHERE outcome = 'stored')::int AS settled
            FROM captures GROUP BY item_key ORDER BY item_key
          `,
        );
        expect(found).toEqual(
          [...keys, "s"].sort().map((item_key) => ({
            item_key,
            n: 1,
            attempts: 2,
            settled: item_key === "s" ? 1 : 0,
          })),
        );
      } finally {
        await other.close();
      }
    });

    test("finds a backfilled Common Crawl capture under the key the adapter enumerates", async () => {
      const record = {
        url: "https://a.example/1.docx",
        mime: "application/msword",
        status: "200",
        digest: "A".repeat(32),
        offset: 1,
        length: 2,
        filename: "f.warc.gz",
      };
      await db`
        INSERT INTO captures (source, collection, item_key, source_url, outcome, publishable)
        VALUES ('commoncrawl', 'CC-MAIN-2026-01', md5(${record.url}), ${record.url}, 'skipped', true)
      `;
      const candidate = candidateOf("CC-MAIN-2026-01", record);
      const prior = await store.priorCaptures("commoncrawl", candidate.collection, [
        candidate.itemKey,
      ]);
      expect(prior.here.get(candidate.itemKey)?.outcome).toBe("skipped");
    });

    test("keeps the source's locator, license and checksum, and Common Crawl's capture time", async () => {
      await store.recordCaptures([
        write({
          locator: {
            v: 1,
            filename: "f.warc.gz",
            offset: 1,
            length: 2,
            digest: "A".repeat(32),
            timestamp: "20260102030405",
          },
          license: { id: null },
          expected: { sizeBytes: 10, checksum: { algorithm: "md5", hex: "ab" } },
          provenanceUrl: "https://a.example/record/1",
        }),
      ]);
      const [row] = rows(
        "capture",
        {
          captured_at: text,
          license: text,
          expected: text,
          cdx_digest: text,
          provenance_url: text,
        },
        await db`
          SELECT to_char(captured_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS') AS captured_at,
                 license::text, expected::text, cdx_digest, provenance_url FROM captures
        `,
      );
      expect(row).toEqual({
        captured_at: "2026-01-02 03:04:05",
        license: '{"id": null}',
        expected: '{"checksum": {"hex": "ab", "algorithm": "md5"}, "sizeBytes": 10}',
        cdx_digest: "A".repeat(32),
        provenance_url: "https://a.example/record/1",
      });
    });

    test("records a capture's repair and the fetched hash, and clears them when replaced", async () => {
      await legacyDocument(hex("a"), "uploaded");
      const repaired = async () =>
        rows(
          "trim",
          {
            repair: nullable(text),
            repair_bytes: nullable(integer),
            fetched_sha256: nullable(text),
          },
          await db`SELECT repair, repair_bytes::int, fetched_sha256 FROM captures`,
        );
      await store.recordCaptures([
        write({
          outcome: "interrupted",
          failureReason: "store_failed",
          sha256: hex("a"),
          sizeBytes: 9,
          repair: { kind: "trimmed_appended_bytes", bytes: 4, fetchedSha256: hex("f") },
        }),
      ]);
      expect(await repaired()).toEqual([
        { repair: "trimmed_appended_bytes", repair_bytes: 4, fetched_sha256: hex("f") },
      ]);
      await store.recordCaptures([stored(hex("a"))]);
      expect(await repaired()).toEqual([
        { repair: null, repair_bytes: null, fetched_sha256: null },
      ]);
    });

    test("stores again a file a legacy row never stored, but never one removed, quarantined or retired", async () => {
      const ids = {
        failed: hex("1"),
        crossCrawl: hex("2"),
        removed: hex("3"),
        quarantined: hex("4"),
        retired: hex("5"),
        legacyQuarantined: hex("6"),
        unexplainedDuplicate: hex("7"),
      };
      await legacyDocument(ids.failed, "failed", "backfill: valid docx but not uploaded to R2");
      await legacyDocument(ids.crossCrawl, "duplicate", "cross-crawl duplicate");
      await legacyDocument(ids.removed, "removed");
      await db`
        INSERT INTO documents (id, source_url, crawl_id, status, quarantine_reason, served_sha256)
        VALUES (${ids.quarantined}, 'https://q.example/1', 'C1', 'quarantined', 'stored_truncated', ${ids.quarantined})
      `;
      await legacyDocument(
        ids.legacyQuarantined,
        "failed",
        "stored file is truncated: no end of central directory",
      );
      await legacyDocument(ids.unexplainedDuplicate, "duplicate");
      await legacyDocument(hex("9"), "uploaded");
      await db`
        INSERT INTO documents (id, source_url, crawl_id, status, canonical_id, served_sha256)
        VALUES (${ids.retired}, 'https://r.example/1', 'C1', 'retired', ${hex("9")}, ${ids.retired})
      `;
      const found: Record<string, boolean> = {};
      const inserted: Record<string, boolean> = {};
      for (const [kind, id] of Object.entries(ids)) {
        found[kind] = (await store.findDocument(id)) !== null;
        inserted[kind] = await store.insertDocument({
          id,
          source: "zenodo",
          collection: "records",
          sourceUrl: `https://zenodo.example/${kind}`,
          sizeBytes: 5,
        });
      }
      expect(found).toEqual({
        failed: false,
        crossCrawl: false,
        removed: true,
        quarantined: true,
        retired: true,
        legacyQuarantined: true,
        unexplainedDuplicate: true,
      });
      expect(inserted).toEqual({
        failed: true,
        crossCrawl: true,
        removed: false,
        quarantined: false,
        retired: false,
        legacyQuarantined: false,
        unexplainedDuplicate: false,
      });
      const revived = rows(
        "revived",
        { id: text, status: text, crawl_id: text, error_message: nullable(text), visibility: text },
        await db`
          SELECT id, status, crawl_id, error_message, visibility FROM documents
          WHERE id IN (${ids.failed}, ${ids.crossCrawl}) ORDER BY id
        `,
      );
      const uploaded = { status: "uploaded", crawl_id: "zenodo/records", error_message: null };
      expect(revived).toEqual([
        { id: ids.failed, ...uploaded, visibility: "private" },
        { id: ids.crossCrawl, ...uploaded, visibility: "private" },
      ]);
    });

    test("leaves a stored document private until the publishable capture that stored it is recorded", async () => {
      const visibility = async (id: string) =>
        rows(
          "visibility",
          { visibility: text },
          await db`SELECT visibility FROM documents WHERE id = ${id}`,
        )[0]?.visibility;
      const id = hex("c");
      await store.insertDocument({
        id,
        source: "pmc",
        collection: "c1",
        sourceUrl: "https://pmc.example/c",
        sizeBytes: 1,
      });
      expect(await visibility(id)).toBe("private");
      await legacyDocument(hex("d"), "uploaded");
      expect(await visibility(hex("d"))).toBe("public");
      expect(await manifestIds(scratchUrl())).toEqual([hex("d")]);
      await store.recordCaptures([
        write({
          source: "pmc",
          collection: "c1",
          outcome: "stored",
          documentId: id,
          sha256: id,
          failureReason: undefined,
          locator: { v: 1 },
        }),
      ]);
      expect(await visibility(id)).toBe("public");
      expect(await manifestIds(scratchUrl())).toEqual([id, hex("d")].sort());
      await db`UPDATE documents SET status = 'removed', removed_at = NOW(), removal_reason = 'x' WHERE id = ${id}`;
      expect(await store.promoteDocument(id)).toBe("gone");
    });

    test("finds a file served in place of another document's bytes as that document", async () => {
      await legacyDocument(hex("a"), "uploaded");
      await db`UPDATE documents SET served_sha256 = ${hex("b")} WHERE id = ${hex("a")}`;
      await legacyDocument(hex("b"), "duplicate", `duplicate content of ${hex("a")}`);
      expect(await store.findDocument(hex("b"))).toEqual({ id: hex("a") });
      expect(await store.findDocument(hex("a"))).toEqual({ id: hex("a") });
      await db`UPDATE documents SET status = 'failed' WHERE id = ${hex("a")}`;
      expect(await store.findDocument(hex("b"))).toEqual({ id: hex("b") });
    });

    test("honors a takedown recorded only in documents, by content and by URL", async () => {
      await legacyDocument(hex("a"), "removed");
      await db`UPDATE documents SET served_sha256 = ${hex("b")} WHERE id = ${hex("a")}`;
      expect(await store.removedContent(hex("a"))).toEqual({
        match: "content",
        reason: "Owner request",
      });
      expect(await store.removedContent(hex("b"))).toEqual({
        match: "content",
        reason: "Owner request",
      });
      const legacyUrl = `https://legacy.example/${hex("a").slice(0, 4)}.docx`;
      const found = await store.removedItems("commoncrawl", [{ itemKey: "x", urls: [legacyUrl] }]);
      expect(Object.fromEntries(found)).toEqual({ x: { match: "url", reason: "Owner request" } });
    });

    test("names the tables a run needs when the database lacks them", async () => {
      expect(await store.missingTables()).toEqual([]);
      await db.unsafe("ALTER TABLE source_collections RENAME TO source_collections_gone");
      try {
        expect(await store.missingTables()).toEqual(["source_collections"]);
      } finally {
        await db.unsafe("ALTER TABLE source_collections_gone RENAME TO source_collections");
      }
    });

    test("names the column a run needs when the table predates it", async () => {
      await db.unsafe("ALTER TABLE captures RENAME COLUMN unlisted TO unlisted_gone");
      try {
        expect(await store.missingTables()).toEqual(["captures.unlisted"]);
      } finally {
        await db.unsafe("ALTER TABLE captures RENAME COLUMN unlisted_gone TO unlisted");
      }
    });

    test("keeps when a deletion was first seen, and drops it once the source no longer lists it", async () => {
      const listed = async () =>
        rows(
          "upstream deletions",
          { item_key: text, reason: text, old: boolean },
          await db`
            SELECT item_key, reason, first_seen_at < now() - interval '1 day' AS old
            FROM upstream_deletions WHERE source = 'pmc' ORDER BY item_key
          `,
        );
      await store.recordDeletionChecks("pmc", [
        { itemKey: "a", reason: "gone" },
        { itemKey: "b", reason: "gone" },
        { itemKey: "c", reason: null },
      ]);
      await db`UPDATE upstream_deletions SET first_seen_at = now() - interval '2 days'`;
      await store.recordDeletionChecks("zenodo", [{ itemKey: "a", reason: null }]);
      await store.recordDeletionChecks("pmc", [
        { itemKey: "a", reason: "gone again" },
        { itemKey: "b", reason: null },
      ]);
      expect(await listed()).toEqual([{ item_key: "a", reason: "gone again", old: true }]);
    });

    test("owes each source only what its own run made public", async () => {
      const other = postgresCaptureStore(scratchUrl(), "zenodo", { max: 1 });
      try {
        await store.insertDocument({
          id: hex("a"),
          source: "pmc",
          collection: "c1",
          sizeBytes: 1,
          sourceUrl: "https://example.org/a",
        });
        await store.recordCaptures([stored(hex("a"))]);
        expect(await other.owedPublications(10)).toEqual([]);
        await other.settlePublications([hex("a")]);
        expect(await store.owedPublications(10)).toEqual([hex("a")]);
      } finally {
        await other.close();
      }
    });

    test("refuses to insert a document without a source URL", async () => {
      await expect(
        store.insertDocument({ id: hex("a"), source: "pmc", collection: "c1", sizeBytes: 1 }),
      ).rejects.toThrow("needs a source URL");
    });

    test("gives up on any query the database never answers, and closes", async () => {
      const calls: Record<string, (silent: typeof store) => Promise<unknown>> = {
        collectionState: (s) => s.collectionState("pmc", "C1"),
        saveCursor: (s) => s.saveCursor("pmc", "C1", 1, "next"),
        completeCollection: (s) => s.completeCollection("pmc", "C1", 1),
        priorCaptures: (s) => s.priorCaptures("pmc", "C1", ["k"]),
        removedItems: (s) => s.removedItems("pmc", [{ itemKey: "k", urls: [] }]),
        removedContent: (s) => s.removedContent(hex("a")),
        findDocument: (s) => s.findDocument(hex("a")),
        insertDocument: (s) =>
          s.insertDocument({
            id: hex("a"),
            source: "pmc",
            collection: "C1",
            sizeBytes: 1,
            sourceUrl: "https://example.org/a",
          }),
        recordCaptures: (s) => s.recordCaptures([write({ itemKey: "k" })]),
        startListing: (s) => s.startListing("pmc", "C1"),
        interruptedCount: (s) => s.interruptedCount("pmc", "C1"),
        unlistedCount: (s) => s.unlistedCount("pmc", "C1"),
        heldItems: (s) => s.heldItems("pmc", "C1", 10),
        recordDeletionChecks: (s) =>
          s.recordDeletionChecks("pmc", [{ itemKey: "k", reason: "gone" }]),
        pendingPromotions: (s) => s.pendingPromotions(10),
        pendingAmong: (s) => s.pendingAmong([hex("a")]),
        promoteDocument: (s) => s.promoteDocument(hex("a")),
        owedPublications: (s) => s.owedPublications(10),
        settlePublications: (s) => s.settlePublications([hex("a")]),
        missingTables: (s) => s.missingTables(),
      };
      const gaveUp = await Promise.all(
        Object.entries(calls).map(async ([name, call]) => {
          const proxy = cuttableProxy(scratchUrl());
          const silent = postgresCaptureStore(proxy.url, "pmc", {
            max: 1,
            queryMs: 300,
            searchMs: 300,
          });
          try {
            void proxy.dropReplies();
            const outcome = await Promise.race([
              call(silent).then(
                () => "answered",
                (err: unknown) => (isTransientDbError(err) ? "gave up" : err),
              ),
              Bun.sleep(3000).then(() => "still waiting"),
            ]);
            const closed = await Promise.race([
              silent.close().then(() => "closed"),
              Bun.sleep(1000).then(() => "not closed"),
            ]);
            return [name, outcome, closed];
          } finally {
            proxy.stop();
          }
        }),
      );
      expect(gaveUp).toEqual(Object.keys(calls).map((name) => [name, "gave up", "closed"]));
    });

    test("closes once a query still waiting on a silent database reaches its limit", async () => {
      const proxy = cuttableProxy(scratchUrl());
      const silent = postgresCaptureStore(proxy.url, "pmc", { max: 1, queryMs: 500 });
      try {
        expect(await silent.interruptedCount("pmc", "C1")).toBe(0);
        const lost = proxy.dropReplies();
        const query = silent.interruptedCount("pmc", "C1").catch((err: unknown) => err);
        await lost;
        const closed = await Promise.race([
          silent.close().then(() => "closed"),
          Bun.sleep(3000).then(() => "still closing"),
        ]);
        expect(closed).toBe("closed");
        expect(isTransientDbError(await query)).toBe(true);
      } finally {
        proxy.stop();
      }
    });

    test("saves once on a fresh connection after the database goes silent", async () => {
      const proxy = cuttableProxy(scratchUrl());
      const flaky = postgresCaptureStore(proxy.url, "pmc", { max: 1, queryMs: 300 });
      const guard = createDbGuard({ attempts: 2, sleep: async () => proxy.resumeReplies() });
      const guarded = guardCaptureStore(flaky, guard);
      try {
        await flaky.recordCaptures([write({ itemKey: "warm" })]);
        const lost = proxy.dropReplies();
        const saved = guarded.recordCaptures([write({ itemKey: "k" })]);
        await lost;
        await saved;
        const [captures] = rows(
          "captures",
          { n: integer },
          await db`SELECT count(*)::int AS n FROM captures WHERE item_key = 'k'`,
        );
        expect(captures?.n).toBe(1);
      } finally {
        await flaky.close();
        proxy.stop();
      }
    });

    test("keeps one document when the database saves it but its reply is lost", async () => {
      const proxy = cuttableProxy(scratchUrl());
      const flaky = postgresCaptureStore(proxy.url, "pmc", { max: 1, queryMs: 300 });
      const guard = createDbGuard({ attempts: 2, sleep: async () => proxy.resumeReplies() });
      const guarded = guardCaptureStore(flaky, guard);
      const document = (id: string) => ({
        id,
        source: "pmc" as const,
        collection: "C1",
        sizeBytes: 1,
        sourceUrl: `https://example.org/${id}`,
      });
      const saved = async () =>
        rows(
          "documents",
          { id: text, status: text },
          await db`SELECT id, status FROM documents WHERE id = ${hex("b")}`,
        );
      try {
        expect(await flaky.insertDocument(document(hex("a")))).toBe(true);
        const lost = proxy.dropReplies();
        const inserted = guarded.insertDocument(document(hex("b")));
        await lost;
        expect(await saved()).toEqual([{ id: hex("b"), status: "uploaded" }]);
        expect(await inserted).toBe(false);
        expect(await saved()).toEqual([{ id: hex("b"), status: "uploaded" }]);
      } finally {
        await flaky.close();
        proxy.stop();
      }
    });

    test("lets the search for waiting documents take longer than other queries", async () => {
      const patient = postgresCaptureStore(scratchUrl(), "pmc", {
        max: 2,
        queryMs: 200,
        searchMs: 5000,
      });
      const blocker = new SQL({ url: scratchUrl(), max: 1 });
      const locked = Promise.withResolvers<void>();
      try {
        expect(await patient.pendingPromotions(10)).toEqual([]);
        const held = blocker.begin(async (tx) => {
          await tx`LOCK TABLE documents IN ACCESS EXCLUSIVE MODE`;
          locked.resolve();
          await Bun.sleep(600);
        });
        await locked.promise;
        expect(await patient.pendingPromotions(10)).toEqual([]);
        await held;
      } finally {
        await blocker.close();
        await patient.close();
      }
    });

    test("reconnects after the database drops the connection", async () => {
      const proxy = cuttableProxy(scratchUrl());
      const flaky = postgresCaptureStore(proxy.url, "pmc", { max: 1 });
      try {
        expect(await flaky.interruptedCount("pmc", "c1")).toBe(0);
        proxy.cut();
        const dropped = await flaky.interruptedCount("pmc", "c1").catch((err: unknown) => err);
        expect(isTransientDbError(dropped)).toBe(true);
        expect(await flaky.interruptedCount("pmc", "c1")).toBe(0);
      } finally {
        await flaky.close();
        proxy.stop();
      }
    });
  });
});

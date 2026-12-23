import { describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { createDb } from "./db";
import { askPublic } from "./publication";
import { cuttableProxy, testDatabaseUrl } from "./test-database";

const POOL = 4;

describe.skipIf(!testDatabaseUrl())("createDb", () => {
  const databaseUrl = testDatabaseUrl() ?? "";

  test("shutdown finishes when authorization expires before the last read times out", async () => {
    const proxy = cuttableProxy(databaseUrl);
    const db = await createDb(proxy.url, { max: 1, publicationReadMs: 500 });
    try {
      expect(await db.isPublic("missing")).toBe(false);
      const lost = proxy.dropReplies();
      const result = askPublic("missing", { db, retry: { giveUpMs: 100 } });
      await lost;
      expect(await result).toBeUndefined();
      const closed = db.close().then(() => true);
      expect(await Promise.race([closed, Bun.sleep(1500).then(() => false)])).toBe(true);
    } finally {
      proxy.stop();
      await db.close();
    }
  });

  for (const max of [1, 2]) {
    const phase = max === 1 ? "in the queue" : "in flight";
    test(`a publication timeout ${phase} preserves a concurrent write and pool capacity`, async () => {
      const db = await createDb(databaseUrl, { max, publicationReadMs: 250 });
      const admin = new SQL({ url: databaseUrl, max: 1 });
      const id = crypto.randomUUID();
      try {
        await admin`INSERT INTO documents (id, source_url, crawl_id, status)
                    VALUES (${id}, ${`https://example.org/${id}`}, 'C', 'uploaded')`;
        let writing: Promise<void> | undefined;
        await admin.begin(async (tx) => {
          await tx`SELECT FROM documents WHERE id = ${id} FOR UPDATE`;
          writing = db.recordExtractionError({
            document_id: id,
            extractor: "test",
            extracted_at: new Date().toISOString(),
            error: "bad input",
          });
          const deadline = Date.now() + 1500;
          while (true) {
            const waiting: unknown = await tx`SELECT FROM pg_locks WHERE NOT granted
                                 AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`;
            if (Array.isArray(waiting) && waiting.length > 0) break;
            if (Date.now() >= deadline) throw new Error("write did not reach the row lock");
            await Bun.sleep(10);
          }
          await expect(db.isPublic(id)).rejects.toMatchObject({
            code: "ERR_POSTGRES_CONNECTION_TIMEOUT",
          });
        });
        await writing;
        expect(await db.isPublic(id)).toBe(true);
        expect(
          await admin`SELECT FROM documents WHERE id = ${id} AND extraction_error = 'bad input'`,
        ).toHaveLength(1);
      } finally {
        await db.close();
        await admin`DELETE FROM documents WHERE id = ${id}`;
        await admin.close();
      }
    });
  }

  test("replaces its pool when a connection drops, so no dead connection answers again", async () => {
    const proxy = cuttableProxy(databaseUrl);
    const db = await createDb(proxy.url, { max: POOL });
    const admin = new SQL({ url: databaseUrl, max: 1 });
    const holder = await admin.reserve();
    const url = `https://example.org/${crypto.randomUUID()}.docx`;
    const lock = () => holder`SELECT pg_advisory_lock(hashtext(${url}), hashtext(${"C"}))`;
    const unlock = () => holder`SELECT pg_advisory_unlock(hashtext(${url}), hashtext(${"C"}))`;
    const record = (i: number) =>
      db.recordOutcome({
        id: `failed-${i}-${url}`,
        source_url: url,
        crawl_id: "C",
        status: "failed",
        error_message: "404",
      });
    try {
      await lock();
      const opening = Array.from({ length: POOL }, (_, i) => record(i));
      await Bun.sleep(200);
      await unlock();
      await Promise.all(opening);

      await lock();
      const cutMidTransaction = record(POOL).catch((err: unknown) => err);
      await Bun.sleep(200);
      proxy.cut();
      expect(Reflect.get(Object(await cutMidTransaction), "code")).toBe(
        "ERR_POSTGRES_CONNECTION_CLOSED",
      );
      const answers = await Promise.allSettled(
        Array.from({ length: POOL }, () => db.getUrlsForCrawl("C")),
      );
      await unlock();
      expect(answers.map((answer) => answer.status)).toEqual(
        Array.from({ length: POOL }, () => "fulfilled"),
      );
    } finally {
      holder.release();
      await admin`DELETE FROM documents WHERE source_url = ${url}`;
      await admin.close();
      await db.close();
      proxy.stop();
    }
  });
});

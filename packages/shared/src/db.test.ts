import { describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { createDb } from "./db";
import { cuttableProxy, testDatabaseUrl } from "./test-database";

const POOL = 4;

describe.skipIf(!testDatabaseUrl())("createDb", () => {
  const databaseUrl = testDatabaseUrl() ?? "";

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
      await unlock();

      const answers = await Promise.allSettled(
        Array.from({ length: POOL }, () => db.getUrlsForCrawl("C")),
      );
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

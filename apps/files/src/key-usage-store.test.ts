import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { KeyUsageStore } from "./key-usage-store";
import type { Sql } from "./usage-store";

function sqlite(): Sql {
  const db = new Database(":memory:");
  return {
    exec: (query, ...bindings) => {
      const result = db
        .query<Record<string, string | number | null>, typeof bindings>(query)
        .all(...bindings);
      return { toArray: () => result };
    },
  };
}

const PREFIX = "0123456789ab";
const NOW = new Date("2026-12-11T12:00:00Z");

describe("KeyUsageStore", () => {
  test("counts a key's downloads per day", () => {
    const store = new KeyUsageStore(sqlite());
    expect(store.record(PREFIX, "2026-12-11")).toBe(1);
    expect(store.record(PREFIX, "2026-12-11")).toBe(2);
    expect(store.record(PREFIX, "2026-12-12")).toBe(1);
    expect(store.unflushed()).toEqual([
      { prefix: PREFIX, day: "2026-12-11", downloads: 2 },
      { prefix: PREFIX, day: "2026-12-12", downloads: 1 },
    ]);
  });

  test("after a flush, only days with new downloads are unflushed, with their totals", () => {
    const store = new KeyUsageStore(sqlite());
    store.record(PREFIX, "2026-12-10");
    store.record(PREFIX, "2026-12-11");
    store.markFlushed(store.unflushed(), NOW);
    expect(store.unflushed()).toEqual([]);
    store.record(PREFIX, "2026-12-11");
    expect(store.unflushed()).toEqual([{ prefix: PREFIX, day: "2026-12-11", downloads: 2 }]);
  });

  test("downloads during a flush stay unflushed", () => {
    const store = new KeyUsageStore(sqlite());
    store.record(PREFIX, "2026-12-11");
    const flushing = store.unflushed();
    store.record(PREFIX, "2026-12-11");
    store.markFlushed(flushing, NOW);
    expect(store.unflushed()).toEqual([{ prefix: PREFIX, day: "2026-12-11", downloads: 2 }]);
  });

  test("drops flushed days older than two days", () => {
    const sql = sqlite();
    const store = new KeyUsageStore(sql);
    for (const day of ["2026-12-08", "2026-12-09", "2026-12-10"]) store.record(PREFIX, day);
    store.markFlushed(store.unflushed(), NOW);
    const days = sql.exec("SELECT day FROM key_downloads ORDER BY day").toArray();
    expect(days.map((row) => row.day)).toEqual(["2026-12-09", "2026-12-10"]);
  });
});

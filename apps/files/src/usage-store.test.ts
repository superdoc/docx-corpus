import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { clientHash, createMeter, type UsageShard } from "./metering";
import { nextClose, type Sql, UsageStore } from "./usage-store";

function sqlite(): Sql & { rows(query: string): unknown[] } {
  const db = new Database(":memory:");
  return {
    exec: (query, ...bindings) => {
      const rows = db.query<Record<string, string | number | null>, typeof bindings>(query);
      const result = rows.all(...bindings);
      return { toArray: () => result };
    },
    rows: (query) => db.query(query).all(),
  };
}

function store() {
  const sql = sqlite();
  return { sql, store: new UsageStore(sql) };
}

function times<T>(count: number, fn: () => T): T[] {
  return Array.from({ length: count }, fn);
}

describe("UsageStore.record", () => {
  test("returns the client's running count for the day", () => {
    const { store: usage } = store();
    expect(usage.record("2026-12-11", "a", "python")).toBe(1);
    expect(usage.record("2026-12-11", "a", "python")).toBe(2);
    expect(usage.record("2026-12-11", "b", "browser")).toBe(1);
    expect(usage.record("2026-12-12", "a", "python")).toBe(1);
  });
});

describe("UsageStore.usage", () => {
  test("measures an open day: clients, downloads, limits and kinds", () => {
    const { store: usage } = store();
    times(12, () => usage.record("2026-12-11", "heavy", "python"));
    times(60, () => usage.record("2026-12-11", "bulk", "curl-wget"));
    usage.record("2026-12-11", "light", "browser");
    expect(usage.usage()).toEqual([
      {
        day: "2026-12-11",
        clients: 3,
        downloads: 73,
        limits: [
          { limit: 10, clients: 2, excess: 52 },
          { limit: 50, clients: 1, excess: 10 },
          { limit: 100, clients: 0, excess: 0 },
          { limit: 500, clients: 0, excess: 0 },
          { limit: 1000, clients: 0, excess: 0 },
          { limit: 5000, clients: 0, excess: 0 },
        ],
        kinds: [
          { kind: "browser", downloads: 1 },
          { kind: "curl-wget", downloads: 60 },
          { kind: "python", downloads: 12 },
        ],
      },
    ]);
  });
});

describe("UsageStore.close", () => {
  test("keeps only aggregates for past days and drops their client rows", () => {
    const { sql, store: usage } = store();
    times(11, () => usage.record("2026-12-10", "a", "python"));
    usage.record("2026-12-10", "b", "browser");
    usage.record("2026-12-11", "c", "node");
    const before = usage.usage();

    usage.close(new Date("2026-12-11T00:05:00Z"));

    expect(sql.rows("SELECT day, client FROM client_downloads")).toEqual([
      { day: "2026-12-11", client: "c" },
    ]);
    expect(usage.usage()).toEqual(before);
  });

  test("is idempotent and ignores a late download for a closed day", () => {
    const { sql, store: usage } = store();
    usage.record("2026-12-10", "a", "python");
    usage.close(new Date("2026-12-11T00:05:00Z"));
    const closed = usage.usage();

    usage.record("2026-12-10", "late", "python");
    usage.close(new Date("2026-12-11T00:06:00Z"));
    usage.close(new Date("2026-12-11T00:07:00Z"));

    expect(sql.rows("SELECT * FROM client_downloads")).toEqual([]);
    expect(usage.usage()[0]?.clients).toBe(closed[0]?.clients ?? -1);
    expect(usage.usage()[0]?.downloads).toBe(closed[0]?.downloads ?? -1);
  });

  test("deletes days older than the 30-day retention", () => {
    const { store: usage } = store();
    usage.record("2026-11-11", "a", "python");
    usage.record("2026-11-12", "a", "python");
    usage.record("2026-12-10", "a", "python");
    usage.close(new Date("2026-12-11T00:05:00Z"));
    expect(usage.usage().map(({ day }) => day)).toEqual(["2026-11-12", "2026-12-10"]);
  });
});

describe("nextClose", () => {
  test("is 00:05 UTC today before then", () => {
    expect(nextClose(new Date("2026-12-11T00:04:59Z")).toISOString()).toBe(
      "2026-12-11T00:05:00.000Z",
    );
  });

  test("is 00:05 UTC tomorrow from then on", () => {
    expect(nextClose(new Date("2026-12-11T00:05:00Z")).toISOString()).toBe(
      "2026-12-12T00:05:00.000Z",
    );
    expect(nextClose(new Date("2026-12-31T23:59:00Z")).toISOString()).toBe(
      "2027-01-01T00:05:00.000Z",
    );
  });
});

describe("aggregate report", () => {
  const IPS = ["203.0.113.7", "198.51.100.23", "2001:db8:1:2::1"];
  const SECRET = "test-secret";

  async function report(closeFirst: boolean) {
    const stores = new Map<number, UsageStore>();
    const shard = (index: number): UsageShard => {
      const usage = stores.get(index) ?? new UsageStore(sqlite());
      stores.set(index, usage);
      return { record: async (...args) => usage.record(...args), usage: async () => usage.usage() };
    };
    const meter = createMeter(SECRET, shard);
    for (const [i, ip] of IPS.entries()) {
      for (let n = 0; n < 20 * (i + 1); n++) {
        await meter.record({ ip, kind: "python", day: "2026-12-10" });
      }
      await meter.record({ ip, kind: "browser", day: "2026-12-11" });
    }
    if (closeFirst) for (const usage of stores.values()) usage.close(new Date("2026-12-11T00:05Z"));
    return meter.usage();
  }

  for (const closeFirst of [false, true]) {
    test(`has counts but no IPs or client hashes (${closeFirst ? "closed" : "open"} days)`, async () => {
      const result = await report(closeFirst);
      const text = JSON.stringify(result);
      const hashes = await Promise.all(
        IPS.flatMap((ip) => ["2026-12-10", "2026-12-11"].map((day) => clientHash(SECRET, day, ip))),
      );
      for (const value of [...IPS, ...hashes, ...hashes.map((hash) => hash.slice(0, 16))]) {
        expect(text).not.toContain(value);
      }
      expect(text).not.toMatch(/[0-9a-f]{16}/);
      expect(Object.keys(result)).toEqual(["retention_days", "days"]);
      for (const day of result.days) {
        expect(Object.keys(day)).toEqual(["day", "downloads", "clients", "limits", "client_kinds"]);
      }
      expect(
        result.days.map(({ day, clients, downloads }) => ({ day, clients, downloads })),
      ).toEqual([
        { day: "2026-12-11", clients: 3, downloads: 3 },
        { day: "2026-12-10", clients: 3, downloads: 120 },
      ]);
      expect(result.days[1]?.limits.slice(0, 2)).toEqual([
        { limit: 10, clients_over: 3, downloads_over: 90 },
        { limit: 50, clients_over: 1, downloads_over: 10 },
      ]);
    });
  }
});

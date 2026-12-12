import { describe, expect, test } from "bun:test";
import {
  type ClientKind,
  clientAddress,
  clientHash,
  clientKind,
  createMeter,
  type DayUsage,
  mergeUsage,
  SHARDS,
  type UsageShard,
  utcDay,
} from "./metering";

const SECRET = "test-secret";

function memoryShards() {
  const counts = new Map<string, number>();
  const used = new Set<number>();
  const shard = (index: number): UsageShard => ({
    async record(day, client) {
      used.add(index);
      const key = `${index}/${day}/${client}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
      return counts.get(key) ?? 0;
    },
    async usage() {
      return [];
    },
  });
  return { shard, counts, used };
}

describe("clientHash", () => {
  test("is stable for one IP on one day", async () => {
    const first = await clientHash(SECRET, "2026-12-11", "203.0.113.7");
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(await clientHash(SECRET, "2026-12-11", "203.0.113.7")).toBe(first);
  });

  test("changes with the day, the IP and the secret", async () => {
    const base = await clientHash(SECRET, "2026-12-11", "203.0.113.7");
    expect(await clientHash(SECRET, "2026-12-12", "203.0.113.7")).not.toBe(base);
    expect(await clientHash(SECRET, "2026-12-11", "203.0.113.8")).not.toBe(base);
    expect(await clientHash("other-secret", "2026-12-11", "203.0.113.7")).not.toBe(base);
  });

  test("treats addresses in one IPv6 /64 as one client", async () => {
    const a = await clientHash(SECRET, "2026-12-11", "2001:db8:1:2::1");
    const b = await clientHash(SECRET, "2026-12-11", "2001:0db8:0001:0002:abcd:0:0:9");
    const c = await clientHash(SECRET, "2026-12-11", "2001:db8:1:3::1");
    expect(b).toBe(a);
    expect(c).not.toBe(a);
  });
});

describe("clientAddress", () => {
  const cases: [string, string][] = [
    ["203.0.113.7", "203.0.113.7"],
    ["2001:db8:1:2:3:4:5:6", "2001:db8:1:2::/64"],
    ["2001:DB8:0001:0002::", "2001:db8:1:2::/64"],
    ["2001:db8::1", "2001:db8:0:0::/64"],
    ["::1", "0:0:0:0::/64"],
    ["fe80::", "fe80:0:0:0::/64"],
    ["::ffff:203.0.113.7", "203.0.113.7"],
    ["::FFFF:198.51.100.1", "198.51.100.1"],
    ["::ffff:cb00:7107", "203.0.113.7"],
    ["0:0:0:0:0:ffff:203.0.113.7", "203.0.113.7"],
    ["0000:0000:0000:0000:0000:FFFF:CB00:7107", "203.0.113.7"],
    ["::ffff:0:203.0.113.7", "0:0:0:0::/64"],
    ["64:ff9b::203.0.113.7", "64:ff9b:0:0::/64"],
    ["2001:db8:1:2:3:4:203.0.113.7", "2001:db8:1:2::/64"],
  ];
  for (const [ip, expected] of cases) {
    test(`${ip} -> ${expected}`, () => {
      expect(clientAddress(ip)).toBe(expected);
    });
  }
});

describe("clientKind", () => {
  const cases: [string | null, ClientKind][] = [
    [
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
      "browser",
    ],
    ["Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0", "browser"],
    ["curl/8.7.1", "curl-wget"],
    ["Wget/1.21.4", "curl-wget"],
    ["Wget2/2.1.0", "curl-wget"],
    ["python-requests/2.32.3", "python"],
    ["Python-urllib/3.12", "python"],
    ["python-httpx/0.27.0", "python"],
    ["Python/3.12 aiohttp/3.10.5", "python"],
    ["datasets/3.1.0; hf_hub/0.26.2; python/3.12.7", "python"],
    ["node", "node"],
    ["undici", "node"],
    ["axios/1.7.7", "node"],
    ["node-fetch/1.0 (+https://github.com/bitinn/node-fetch)", "node"],
    ["Bun/1.3.10", "node"],
    ["Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)", "other"],
    ["Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 HeadlessChrome/131.0", "other"],
    ["aria2/1.37.0", "other"],
    ["", "other"],
    [null, "other"],
  ];
  for (const [ua, kind] of cases) {
    test(`${ua === null ? "no User-Agent" : JSON.stringify(ua)} is ${kind}`, () => {
      expect(clientKind(ua)).toBe(kind);
    });
  }
});

test("utcDay uses the UTC date", () => {
  expect(utcDay(new Date("2026-12-11T22:30:00-03:00"))).toBe("2026-12-12");
  expect(utcDay(new Date("2026-12-11T00:00:00Z"))).toBe("2026-12-11");
});

describe("createMeter", () => {
  test("counts each client's downloads per day", async () => {
    const { shard } = memoryShards();
    const meter = createMeter(SECRET, shard);
    const day = "2026-12-11";
    expect(await meter.record({ ip: "203.0.113.7", kind: "python", day })).toBe(1);
    expect(await meter.record({ ip: "203.0.113.7", kind: "python", day })).toBe(2);
    expect(await meter.record({ ip: "198.51.100.1", kind: "browser", day })).toBe(1);
    expect(await meter.record({ ip: "203.0.113.7", kind: "curl-wget", day })).toBe(3);
  });

  test("starts every client from zero on a new UTC day", async () => {
    const { shard, counts } = memoryShards();
    const meter = createMeter(SECRET, shard);
    await meter.record({ ip: "203.0.113.7", kind: "python", day: "2026-12-11" });
    await meter.record({ ip: "203.0.113.7", kind: "python", day: "2026-12-11" });
    expect(await meter.record({ ip: "203.0.113.7", kind: "python", day: "2026-12-12" })).toBe(1);
    const clients = [...counts.keys()].map((key) => key.split("/")[2]);
    expect(new Set(clients).size).toBe(2);
  });

  test("never sends the raw IP to a shard", async () => {
    const seen: string[] = [];
    const meter = createMeter(SECRET, () => ({
      async record(day, client) {
        seen.push(day, client);
        return 1;
      },
      async usage() {
        return [];
      },
    }));
    await meter.record({ ip: "203.0.113.7", kind: "python", day: "2026-12-11" });
    expect(seen.join(" ")).not.toContain("203.0.113.7");
    expect(seen[1]).toBe(await clientHash(SECRET, "2026-12-11", "203.0.113.7"));
  });

  test("spreads clients over the shards", async () => {
    const { shard, used } = memoryShards();
    const meter = createMeter(SECRET, shard);
    for (let i = 0; i < 200; i++) {
      await meter.record({ ip: `198.51.100.${i}`, kind: "other", day: "2026-12-11" });
    }
    expect(used.size).toBe(SHARDS);
  });

  test("refuses to record without a secret", async () => {
    const meter = createMeter(undefined, memoryShards().shard);
    await expect(
      meter.record({ ip: "203.0.113.7", kind: "python", day: "2026-12-11" }),
    ).rejects.toThrow("METER_SECRET is not set");
  });

  test("asks every shard for usage", async () => {
    const asked: number[] = [];
    const meter = createMeter(SECRET, (index) => ({
      record: async () => 0,
      async usage() {
        asked.push(index);
        return [];
      },
    }));
    expect(await meter.usage()).toEqual({ retention_days: 30, days: [] });
    expect(asked.sort((a, b) => a - b)).toEqual(Array.from({ length: SHARDS }, (_, i) => i));
  });
});

describe("mergeUsage", () => {
  function part(day: string, clients: number, downloads: number, over10: number[]): DayUsage {
    return {
      day,
      clients,
      downloads,
      limits: [{ limit: 10, clients: over10[0] ?? 0, excess: over10[1] ?? 0 }],
      kinds: [
        { kind: "python", downloads: downloads - 1 },
        { kind: "browser", downloads: 1 },
      ],
    };
  }

  test("adds shards up per day, newest first, with every limit and kind", () => {
    const report = mergeUsage([
      part("2026-12-10", 2, 5, []),
      part("2026-12-11", 3, 40, [1, 25]),
      part("2026-12-11", 1, 15, [1, 5]),
    ]);
    expect(report).toEqual({
      retention_days: 30,
      days: [
        {
          day: "2026-12-11",
          downloads: 55,
          clients: 4,
          limits: [
            { limit: 10, clients_over: 2, downloads_over: 30 },
            { limit: 50, clients_over: 0, downloads_over: 0 },
            { limit: 100, clients_over: 0, downloads_over: 0 },
            { limit: 500, clients_over: 0, downloads_over: 0 },
            { limit: 1000, clients_over: 0, downloads_over: 0 },
            { limit: 5000, clients_over: 0, downloads_over: 0 },
          ],
          client_kinds: [
            { kind: "browser", downloads: 2, share: 0.036 },
            { kind: "curl-wget", downloads: 0, share: 0 },
            { kind: "python", downloads: 53, share: 0.964 },
            { kind: "node", downloads: 0, share: 0 },
            { kind: "other", downloads: 0, share: 0 },
          ],
        },
        {
          day: "2026-12-10",
          downloads: 5,
          clients: 2,
          limits: [
            { limit: 10, clients_over: 0, downloads_over: 0 },
            { limit: 50, clients_over: 0, downloads_over: 0 },
            { limit: 100, clients_over: 0, downloads_over: 0 },
            { limit: 500, clients_over: 0, downloads_over: 0 },
            { limit: 1000, clients_over: 0, downloads_over: 0 },
            { limit: 5000, clients_over: 0, downloads_over: 0 },
          ],
          client_kinds: [
            { kind: "browser", downloads: 1, share: 0.2 },
            { kind: "curl-wget", downloads: 0, share: 0 },
            { kind: "python", downloads: 4, share: 0.8 },
            { kind: "node", downloads: 0, share: 0 },
            { kind: "other", downloads: 0, share: 0 },
          ],
        },
      ],
    });
  });
});

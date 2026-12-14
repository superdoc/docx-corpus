import { describe, expect, test } from "bun:test";
import { createHostPacer, parseRetryAfter } from "./pacing";

function clock() {
  let now = 0;
  const slept: number[] = [];
  return {
    now: () => now,
    sleep: async (ms: number) => {
      slept.push(Math.round(ms));
      now += ms;
    },
    slept,
  };
}

describe("the host pacer", () => {
  test("gives each host its own rate, the declared one or the fallback", async () => {
    const time = clock();
    const pacer = createHostPacer({
      rates: { "Fast.Example": { rps: 10 } },
      fallback: { rps: 1 },
      ...time,
    });
    const fast = pacer.limiter("https://fast.example/a");
    expect(pacer.limiter("https://FAST.example/b")).toBe(fast);
    const slow = pacer.limiter("https://slow.example/a");
    expect(fast.currentRps()).toBe(10);
    expect(slow.currentRps()).toBe(1);
    for (let i = 0; i < 12; i++) await fast.acquire();
    expect(time.now()).toBeLessThan(500);
    await slow.acquire();
    await slow.acquire();
    expect(pacer.hosts()).toEqual(["fast.example", "slow.example"]);
  });

  test("holds a host's requests for a Retry-After, capped, without holding other hosts", async () => {
    const time = clock();
    const pacer = createHostPacer({ fallback: { rps: 1000 }, maxRetryAfterMs: 60_000, ...time });
    const host = pacer.limiter("https://a.example/");
    host.retryAfter(5_000);
    await host.acquire();
    expect(time.now()).toBeGreaterThanOrEqual(5_000);
    const before = time.now();
    host.retryAfter(3_600_000);
    await pacer.limiter("https://b.example/").acquire();
    expect(time.now() - before).toBeLessThan(100);
    await host.acquire();
    expect(time.now() - before).toBeGreaterThanOrEqual(60_000);
    expect(time.now() - before).toBeLessThan(61_000);
  });
});

test("Retry-After is read as seconds or as an HTTP date", () => {
  const now = Date.parse("2026-12-13T00:00:00Z");
  expect(parseRetryAfter("120", now)).toBe(120_000);
  expect(parseRetryAfter("Sun, 13 Dec 2026 00:00:30 GMT", now)).toBe(30_000);
  expect(parseRetryAfter("Sat, 12 Dec 2026 00:00:30 GMT", now)).toBe(0);
  expect(parseRetryAfter("soon", now)).toBeUndefined();
  expect(parseRetryAfter(null, now)).toBeUndefined();
});

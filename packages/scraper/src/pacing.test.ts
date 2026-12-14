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
    const before = time.now();
    await slow.acquire();
    await slow.acquire();
    expect(time.now() - before).toBeGreaterThanOrEqual(1_000);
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

  test("holds a request already waiting for its turn when a Retry-After arrives", async () => {
    const time = clock();
    let onSleep = () => {};
    const pacer = createHostPacer({
      fallback: { rps: 1 },
      now: time.now,
      sleep: async (ms) => {
        await time.sleep(ms);
        onSleep();
        onSleep = () => {};
      },
    });
    const host = pacer.limiter("https://a.example/");
    await host.acquire();
    onSleep = () => host.retryAfter(30_000);
    await host.acquire();
    expect(time.now()).toBeGreaterThanOrEqual(31_000);
  });

  test("lets a stop end a Retry-After hold and ignores a wait that is not a number", async () => {
    const controller = new AbortController();
    let held = 0;
    const pacer = createHostPacer({
      fallback: { rps: 1000 },
      now: () => 0,
      sleep: () => {
        held++;
        controller.abort();
        return new Promise(() => {});
      },
      signal: controller.signal,
    });
    const host = pacer.limiter("https://a.example/");
    host.retryAfter(Number.NaN);
    host.retryAfter(600_000);
    host.retryAfter(Number.NaN);
    await host.acquire();
    expect(held).toBe(1);
    await host.acquire();
    expect(held).toBe(1);
  });

  test("lets a stop end waits whose sleep never returns", async () => {
    const controller = new AbortController();
    const pacer = createHostPacer({
      fallback: { rps: 1 },
      now: () => 0,
      sleep: () => new Promise(() => {}),
      signal: controller.signal,
    });
    const held = pacer.limiter("https://held.example/");
    held.retryAfter(5_000);
    const limited = pacer.limiter("https://limited.example/");
    await limited.acquire();
    const waits = Promise.all([held.acquire(), limited.acquire()]);
    controller.abort();
    expect(await waits).toEqual([undefined, undefined]);
  });

  test("sleeps in real time by default and paces a URL it cannot parse at the fallback rate", async () => {
    const pacer = createHostPacer();
    const unparsed = pacer.limiter("not a url");
    expect(pacer.limiter("also not a url")).toBe(unparsed);
    expect(pacer.hosts()).toEqual([""]);
    expect(unparsed.currentRps()).toBe(1);
    unparsed.retryAfter(20);
    const start = performance.now();
    await unparsed.acquire();
    expect(performance.now() - start).toBeGreaterThanOrEqual(15);
  });

  test("cancels its real timers on a stop, so the process can exit without waiting for them", async () => {
    const script = `
      const { createHostPacer } = await import(${JSON.stringify(`${import.meta.dir}/pacing.ts`)});
      const controller = new AbortController();
      const pacer = createHostPacer({ rates: { "slow.example": { rps: 0.01 } }, signal: controller.signal });
      const held = pacer.limiter("https://held.example/");
      held.retryAfter(60_000);
      const waits = [held.acquire(), pacer.limiter("https://slow.example/").acquire()];
      setTimeout(() => controller.abort(), 10);
      await Promise.all(waits);
    `;
    const child = Bun.spawn([process.execPath, "-e", script], { timeout: 10_000 });
    await child.exited;
    expect({ exitCode: child.exitCode, signalCode: child.signalCode }).toEqual({
      exitCode: 0,
      signalCode: null,
    });
  }, 20_000);

  test("lets the garbage collector reclaim waits a stop abandoned", async () => {
    async function abandonedWaits(): Promise<WeakRef<AbortSignal>> {
      const controller = new AbortController();
      const pacer = createHostPacer({
        rates: { "slow.example": { rps: 0.01 } },
        signal: controller.signal,
      });
      const held = pacer.limiter("https://held.example/");
      held.retryAfter(60_000);
      const waits = Promise.all([held.acquire(), pacer.limiter("https://slow.example/").acquire()]);
      controller.abort();
      await waits;
      return new WeakRef(controller.signal);
    }
    const signals: WeakRef<AbortSignal>[] = [];
    for (let i = 0; i < 50; i++) signals.push(await abandonedWaits());
    await Bun.sleep(0);
    Bun.gc(true);
    await Bun.sleep(0);
    Bun.gc(true);
    const reclaimed = signals.filter((signal) => signal.deref() === undefined).length;
    expect(reclaimed).toBeGreaterThan(25);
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

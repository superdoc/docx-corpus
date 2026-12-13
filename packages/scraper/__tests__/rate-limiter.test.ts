import { describe, expect, test } from "bun:test";
import { createRateLimiter } from "../rate-limiter";

function fakeClock() {
  let time = 0;
  const sleeps: number[] = [];
  return {
    sleeps,
    now: () => time,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      time += ms;
    },
  };
}

const limiterAt = (rps: number) => createRateLimiter({ initialRps: rps, minRps: rps, maxRps: rps });

describe("createRateLimiter", () => {
  test("starts with a full bucket, then waits", async () => {
    const limiter = limiterAt(5);
    const start = Date.now();
    for (let i = 0; i < 5; i++) await limiter.acquire();
    expect(Date.now() - start).toBeLessThan(100);

    await limiter.acquire();
    expect(Date.now() - start).toBeGreaterThanOrEqual(150);
  });

  test("limiters do not share tokens", async () => {
    const a = limiterAt(2);
    const b = limiterAt(2);
    await a.acquire();
    await a.acquire();

    const start = Date.now();
    await b.acquire();
    expect(Date.now() - start).toBeLessThan(50);

    await a.acquire();
    expect(Date.now() - start).toBeGreaterThanOrEqual(400);
  });

  test("waits when tokens exhausted", async () => {
    const rate = 2;
    const limiter = limiterAt(rate);

    await limiter.acquire();
    await limiter.acquire();

    const start = Date.now();
    await limiter.acquire();
    const elapsed = Date.now() - start;

    expect(elapsed).toBeGreaterThanOrEqual(400);
    expect(elapsed).toBeLessThan(700);
  });

  test("handles fractional rates", async () => {
    const limiter = limiterAt(0.5);

    const start = Date.now();
    await limiter.acquire();
    const elapsed = Date.now() - start;

    expect(elapsed).toBeGreaterThanOrEqual(900);
    expect(elapsed).toBeLessThan(1200);
  });

  test("a token waited for is spent, so the next caller waits its own turn", async () => {
    const clock = fakeClock();
    const limiter = createRateLimiter({ initialRps: 5, minRps: 5, maxRps: 5, ...clock });

    for (let i = 0; i < 7; i++) await limiter.acquire();
    expect(clock.sleeps).toEqual([200, 200]);
  });

  test("callers waiting at the same time queue behind each other instead of bursting", async () => {
    const sleeps: number[] = [];
    const limiter = createRateLimiter({
      initialRps: 2,
      minRps: 2,
      maxRps: 2,
      now: () => 0,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    await Promise.all([1, 2, 3, 4].map(() => limiter.acquire()));
    expect(sleeps).toEqual([500, 1000]);
  });

  test("tracks success and error stats", () => {
    const limiter = limiterAt(100);

    limiter.reportSuccess();
    limiter.reportSuccess();
    limiter.reportError(503);

    const stats = limiter.getStats();
    expect(stats.successCount).toBe(2);
    expect(stats.errorCount).toBe(1);
  });

  test("reduces RPS once per slow-down pause, down to the minimum", async () => {
    const clock = fakeClock();
    const limiter = createRateLimiter({
      initialRps: 100,
      minRps: 10,
      maxRps: 200,
      backoffFactor: 0.5,
      ...clock,
    });

    expect(limiter.getCurrentRps()).toBe(100);

    limiter.reportError(503);
    expect(limiter.getCurrentRps()).toBe(50);
    limiter.reportError(403);
    expect(limiter.getCurrentRps()).toBe(50);

    for (const status of [429, 503, 403]) {
      await limiter.acquire();
      limiter.reportError(status);
    }
    expect(limiter.getCurrentRps()).toBe(10);
  });

  test("a slow-down reply pauses every caller, then lets them through one interval apart", async () => {
    const clock = fakeClock();
    const limiter = createRateLimiter({
      initialRps: 4,
      minRps: 4,
      maxRps: 4,
      firstPauseMs: 1000,
      random: () => 1,
      ...clock,
    });

    limiter.reportError(403);
    await Promise.all([1, 2, 3].map(() => limiter.acquire()));
    expect(clock.sleeps).toEqual([1000, 250, 250]);
  });

  test("callers already waiting for a token when a pause starts take a new one after it", async () => {
    const clock = fakeClock();
    let pauseStarted = false;
    const limiter = createRateLimiter({
      initialRps: 1,
      minRps: 1,
      maxRps: 1,
      firstPauseMs: 10_000,
      random: () => 1,
      now: clock.now,
      sleep: async (ms) => {
        if (!pauseStarted) {
          pauseStarted = true;
          limiter.reportError(429);
        }
        await clock.sleep(ms);
      },
    });

    await limiter.acquire();
    await Promise.all([limiter.acquire(), limiter.acquire()]);
    expect(clock.sleeps).toEqual([1000, 9000, 1000]);
  });

  test("each later pause doubles up to the cap", async () => {
    const clock = fakeClock();
    const limiter = createRateLimiter({
      initialRps: 1000,
      minRps: 1,
      maxRps: 1000,
      firstPauseMs: 1000,
      maxPauseMs: 3000,
      random: () => 1,
      ...clock,
    });

    for (const expected of [1000, 3000, 6000, 9000]) {
      limiter.reportError(503);
      await limiter.acquire();
      expect(clock.now()).toBe(expected);
    }
  });

  test("slow-down replies during a pause neither extend it nor make the next one longer", async () => {
    const clock = fakeClock();
    const limiter = createRateLimiter({
      initialRps: 1000,
      minRps: 1,
      maxRps: 1000,
      firstPauseMs: 1000,
      random: () => 1,
      ...clock,
    });

    for (let i = 0; i < 5; i++) limiter.reportError(403);
    await limiter.acquire();
    expect(clock.now()).toBe(1000);
    expect(limiter.getCurrentRps()).toBe(800);

    limiter.reportError(403);
    await limiter.acquire();
    expect(clock.now()).toBe(3000);
  });

  test("pauses are jittered between half and all of their length", async () => {
    const pausedFor = async (random: number) => {
      const clock = fakeClock();
      const limiter = createRateLimiter({
        initialRps: 1000,
        minRps: 1,
        maxRps: 1000,
        firstPauseMs: 1000,
        random: () => random,
        ...clock,
      });
      limiter.reportError(429);
      await limiter.acquire();
      return clock.now();
    };
    expect(await pausedFor(0)).toBe(500);
    expect(await pausedFor(0.5)).toBe(750);
  });

  test("slowDown counts from the first slow-down reply until a success and keeps the last status", async () => {
    const clock = fakeClock();
    const limiter = createRateLimiter({ initialRps: 1000, minRps: 1, maxRps: 1000, ...clock });

    expect(limiter.slowDown()).toBeUndefined();
    limiter.reportError(500);
    expect(limiter.slowDown()).toBeUndefined();
    limiter.reportError(403);
    await clock.sleep(5000);
    limiter.reportError(503);
    expect(limiter.slowDown()).toEqual({ status: 503, forMs: 5000 });

    limiter.reportSuccess();
    expect(limiter.slowDown()).toBeUndefined();
  });

  test("acquire waits no longer than the refusal budget allows", async () => {
    const clock = fakeClock();
    const limiter = createRateLimiter({
      initialRps: 1000,
      minRps: 1,
      maxRps: 1000,
      firstPauseMs: 60_000,
      random: () => 1,
      ...clock,
    });
    limiter.reportError(503);
    await clock.sleep(4000);

    await limiter.acquire(10_000);
    expect(clock.now()).toBe(10_000);
    await limiter.acquire(10_000);
    expect(clock.sleeps).toEqual([4000, 6000]);

    await limiter.acquire();
    expect(clock.now()).toBe(60_000);
  });

  test("a success restarts pauses at their first length", async () => {
    const clock = fakeClock();
    const limiter = createRateLimiter({
      initialRps: 1000,
      minRps: 1,
      maxRps: 1000,
      firstPauseMs: 1000,
      random: () => 1,
      ...clock,
    });
    limiter.reportError(403);
    await limiter.acquire();
    limiter.reportError(403);
    await limiter.acquire();
    expect(clock.now()).toBe(3000);

    limiter.reportSuccess();
    limiter.reportError(403);
    await limiter.acquire();
    expect(clock.now()).toBe(4000);
  });

  test("other errors neither pause nor slow down", async () => {
    const clock = fakeClock();
    const limiter = createRateLimiter({ initialRps: 1000, minRps: 1, maxRps: 1000, ...clock });
    limiter.reportError(500);
    limiter.reportError(404);
    await limiter.acquire();
    expect(clock.now()).toBe(0);
    expect(limiter.getCurrentRps()).toBe(1000);
  });

  test("increases RPS after success streak", () => {
    const limiter = createRateLimiter({
      initialRps: 50,
      minRps: 10,
      maxRps: 200,
      recoveryFactor: 2,
      successStreakThreshold: 5,
    });

    expect(limiter.getCurrentRps()).toBe(50);

    for (let i = 0; i < 5; i++) {
      limiter.reportSuccess();
    }

    expect(limiter.getCurrentRps()).toBe(100);
  });

  test("resets success streak on error", () => {
    const limiter = createRateLimiter({
      initialRps: 50,
      minRps: 10,
      maxRps: 200,
      successStreakThreshold: 5,
    });

    for (let i = 0; i < 3; i++) {
      limiter.reportSuccess();
    }

    limiter.reportError(500);

    for (let i = 0; i < 4; i++) {
      limiter.reportSuccess();
    }

    expect(limiter.getCurrentRps()).toBe(50);
  });
});

import { describe, expect, test } from "bun:test";
import { createRateLimiter } from "../rate-limiter";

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

  test("wait time followed by immediate due to refill", async () => {
    const rate = 5;
    const limiter = limiterAt(rate);

    for (let i = 0; i < rate; i++) {
      await limiter.acquire();
    }

    const start = Date.now();
    await limiter.acquire();
    await limiter.acquire();
    const elapsed = Date.now() - start;

    expect(elapsed).toBeGreaterThanOrEqual(150);
    expect(elapsed).toBeLessThan(400);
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

  test("reduces RPS on 503 errors", async () => {
    const limiter = createRateLimiter({
      initialRps: 100,
      minRps: 10,
      maxRps: 200,
      backoffFactor: 0.5,
    });

    expect(limiter.getCurrentRps()).toBe(100);

    limiter.reportError(503);
    expect(limiter.getCurrentRps()).toBe(50);

    limiter.reportError(503);
    expect(limiter.getCurrentRps()).toBe(25);

    limiter.reportError(503);
    limiter.reportError(503);
    expect(limiter.getCurrentRps()).toBeGreaterThanOrEqual(10);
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

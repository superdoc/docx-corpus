import { sleep as realSleep } from "./retry";

export interface RateLimiter {
  acquire(budgetMs?: number): Promise<void>;
  reportSuccess(): void;
  reportError(status: number): void;
  slowDown(): SlowDown | undefined;
  getCurrentRps(): number;
  getStats(): { successCount: number; errorCount: number };
}

export interface SlowDown {
  status: number;
  forMs: number;
}

export interface RateLimiterConfig {
  initialRps: number;
  minRps: number;
  maxRps: number;
  backoffFactor?: number;
  recoveryFactor?: number;
  successStreakThreshold?: number;
  firstPauseMs?: number;
  maxPauseMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

const SLOW_DOWN_STATUSES = new Set([403, 429, 503]);

export function isSlowDown(status: number): boolean {
  return SLOW_DOWN_STATUSES.has(status);
}

export function createRateLimiter(config: RateLimiterConfig): RateLimiter {
  const {
    initialRps,
    minRps,
    maxRps,
    backoffFactor = 0.8,
    recoveryFactor = 1.05,
    successStreakThreshold = 100,
    firstPauseMs = 2000,
    maxPauseMs = 300_000,
    now = Date.now,
    sleep = realSleep,
    random = Math.random,
  } = config;

  let currentRps = initialRps;
  let tokens = currentRps;
  let lastRefill = now();
  let successStreak = 0;
  let successCount = 0;
  let errorCount = 0;
  let pausedUntil = 0;
  let pauses = 0;
  let slow: { since: number; status: number } | undefined;

  function refillTokens() {
    const time = now();
    if (time <= lastRefill) return;
    tokens = Math.min(currentRps, tokens + ((time - lastRefill) / 1000) * currentRps);
    lastRefill = time;
  }

  async function acquire(budgetMs = Number.POSITIVE_INFINITY): Promise<void> {
    for (;;) {
      const giveUpAt = slow === undefined ? Number.POSITIVE_INFINITY : slow.since + budgetMs;
      const time = now();
      if (time >= giveUpAt) return;
      const pause = pausedUntil;
      if (pause > time) {
        await sleep(Math.min(pause, giveUpAt) - time);
        continue;
      }
      refillTokens();
      tokens -= 1;
      if (tokens < 0) await sleep((-tokens / currentRps) * 1000);
      if (pausedUntil === pause) return;
    }
  }

  function reportSuccess(): void {
    successCount++;
    successStreak++;
    pauses = 0;
    slow = undefined;

    if (successStreak >= successStreakThreshold && currentRps < maxRps) {
      currentRps = Math.min(maxRps, currentRps * recoveryFactor);
      successStreak = 0;
    }
  }

  function reportError(status: number): void {
    errorCount++;
    successStreak = 0;
    if (!isSlowDown(status)) return;

    const time = now();
    slow = { since: slow?.since ?? time, status };
    if (time < pausedUntil) return;

    currentRps = Math.max(minRps, currentRps * backoffFactor);
    const pause = Math.min(maxPauseMs, firstPauseMs * 2 ** pauses);
    pauses++;
    pausedUntil = time + pause / 2 + (random() * pause) / 2;
    tokens = Math.min(1, currentRps);
    lastRefill = pausedUntil;
  }

  function slowDown(): SlowDown | undefined {
    return slow === undefined ? undefined : { status: slow.status, forMs: now() - slow.since };
  }

  function getCurrentRps(): number {
    return Math.round(currentRps);
  }

  function getStats(): { successCount: number; errorCount: number } {
    return { successCount, errorCount };
  }

  return {
    acquire,
    reportSuccess,
    reportError,
    slowDown,
    getCurrentRps,
    getStats,
  };
}

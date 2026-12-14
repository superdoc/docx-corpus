export function backoffDelay(attempt: number, maxBackoffMs: number): number {
  const base = Math.min(2 ** attempt * 1000, maxBackoffMs);
  return base + Math.random() * 0.3 * base;
}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export interface Backoff {
  baseMs: number;
  maxMs: number;
}

export function jitteredBackoff(
  attempt: number,
  { baseMs, maxMs }: Backoff,
  random: () => number = Math.random,
): number {
  const ceiling = Math.min(maxMs, baseMs * 2 ** attempt);
  return ceiling / 2 + random() * (ceiling / 2);
}

export interface RetryOptions {
  attempts?: number;
  baseMs?: number;
  maxMs?: number;
  breakerThreshold?: number;
  breakerPauseMs?: number;
  breakerMaxPauseMs?: number;
  sleep?: (ms: number) => Promise<void>;
  onPause?: (ms: number, failures: number) => void;
}

export const RETRY_ATTEMPTS = 4;
export const BREAKER_THRESHOLD = 5;
export const BREAKER_PAUSE_MS = 30_000;
export const BREAKER_MAX_PAUSE_MS = 300_000;

export interface RetryGuard {
  run<T>(operation: () => Promise<T>): Promise<T>;
  consecutiveFailures(): number;
}

export function createRetryGuard(
  isTransient: (err: unknown) => boolean,
  {
    attempts = RETRY_ATTEMPTS,
    baseMs = 1000,
    maxMs = 15_000,
    breakerThreshold = BREAKER_THRESHOLD,
    breakerPauseMs = BREAKER_PAUSE_MS,
    breakerMaxPauseMs = BREAKER_MAX_PAUSE_MS,
    sleep: wait = sleep,
    onPause,
  }: RetryOptions,
): RetryGuard {
  let failures = 0;
  let pauses = 0;
  let paused: Promise<void> | undefined;

  const waitIfOpen = async () => {
    while (paused) await paused;
    if (failures < breakerThreshold) return;
    const ms = jitteredBackoff(pauses++, { baseMs: breakerPauseMs, maxMs: breakerMaxPauseMs });
    onPause?.(ms, failures);
    paused = wait(ms).finally(() => {
      failures = Math.min(failures, breakerThreshold - 1);
      paused = undefined;
    });
    await paused;
  };

  return {
    async run(operation) {
      for (let attempt = 1; ; attempt++) {
        await waitIfOpen();
        try {
          const result = await operation();
          failures = 0;
          pauses = 0;
          return result;
        } catch (err) {
          if (!isTransient(err)) throw err;
          if (attempt >= attempts) {
            failures++;
            throw err;
          }
          await wait(jitteredBackoff(attempt - 1, { baseMs, maxMs }));
        }
      }
    },
    consecutiveFailures: () => failures,
  };
}

/** Exponential backoff from 1 second, capped at `maxBackoffMs`, plus up to 30% jitter. */
export function backoffDelay(attempt: number, maxBackoffMs: number): number {
  const base = Math.min(2 ** attempt * 1000, maxBackoffMs);
  return base + Math.random() * 0.3 * base;
}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

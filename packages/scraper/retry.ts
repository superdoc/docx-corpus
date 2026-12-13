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

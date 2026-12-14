import { createRateLimiter, type RateLimiter } from "./rate-limiter";
import { sleep as realSleep } from "./retry";

export interface HostRate {
  rps: number;
  minRps?: number;
  maxRps?: number;
}

export interface HostLimiter {
  acquire(): Promise<void>;
  reportSuccess(): void;
  reportError(status: number): void;
  retryAfter(ms: number): void;
  currentRps(): number;
}

export interface HostPacer {
  limiter(url: string): HostLimiter;
  hosts(): string[];
}

export interface HostPacerOptions {
  rates?: Readonly<Record<string, HostRate>>;
  fallback?: HostRate;
  maxRetryAfterMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  signal?: AbortSignal;
}

export const DEFAULT_HOST_RATE: HostRate = { rps: 1, minRps: 1, maxRps: 2 };
export const MAX_RETRY_AFTER_MS = 10 * 60_000;

function hostOf(url: string): string {
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return "";
  }
}

function sleepUnlessStopped(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (signal === undefined) return realSleep(ms);
  return new Promise((resolve) => {
    if (signal.aborted) return;
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", cancel);
      resolve();
    }, ms);
    function cancel() {
      clearTimeout(timer);
    }
    signal.addEventListener("abort", cancel, { once: true });
  });
}

async function until(wait: Promise<void>, signal: AbortSignal | undefined): Promise<void> {
  if (signal === undefined) return wait;
  if (signal.aborted) return;
  let onAbort = () => {};
  const stopped = new Promise<void>((resolve) => {
    onAbort = () => resolve();
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    await Promise.race([wait, stopped]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

function hostLimiter(
  rate: HostRate,
  {
    now,
    sleep,
    maxRetryAfterMs,
    signal,
  }: Required<Pick<HostPacerOptions, "now" | "sleep" | "maxRetryAfterMs">> &
    Pick<HostPacerOptions, "signal">,
): HostLimiter {
  const limiter: RateLimiter = createRateLimiter({
    initialRps: rate.rps,
    minRps: Math.min(rate.minRps ?? rate.rps, rate.rps),
    maxRps: Math.max(rate.maxRps ?? rate.rps, rate.rps),
    now,
    sleep,
  });
  let resumeAt = 0;
  return {
    async acquire() {
      for (;;) {
        for (let wait = resumeAt - now(); wait > 0; wait = resumeAt - now()) {
          if (signal?.aborted) return;
          await until(sleep(wait), signal);
        }
        if (signal?.aborted) return;
        await until(limiter.acquire(), signal);
        if (signal?.aborted || resumeAt <= now()) return;
      }
    },
    reportSuccess: () => limiter.reportSuccess(),
    reportError: (status) => limiter.reportError(status),
    retryAfter(ms) {
      if (Number.isNaN(ms)) return;
      resumeAt = Math.max(resumeAt, now() + Math.min(Math.max(0, ms), maxRetryAfterMs));
    },
    currentRps: () => limiter.getCurrentRps(),
  };
}

export function createHostPacer({
  rates = {},
  fallback = DEFAULT_HOST_RATE,
  maxRetryAfterMs = MAX_RETRY_AFTER_MS,
  now = Date.now,
  sleep = (ms) => sleepUnlessStopped(ms, signal),
  signal,
}: HostPacerOptions = {}): HostPacer {
  const limiters = new Map<string, HostLimiter>();
  const configured = new Map(
    Object.entries(rates).map(([host, rate]) => [host.toLowerCase(), rate]),
  );
  return {
    limiter(url) {
      const host = hostOf(url);
      const existing = limiters.get(host);
      if (existing) return existing;
      const created = hostLimiter(configured.get(host) ?? fallback, {
        now,
        sleep,
        maxRetryAfterMs,
        signal,
      });
      limiters.set(host, created);
      return created;
    },
    hosts: () => [...limiters.keys()].sort(),
  };
}

export function parseRetryAfter(
  header: string | null,
  now: number = Date.now(),
): number | undefined {
  if (header === null) return undefined;
  const value = header.trim();
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  const at = Date.parse(value);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}

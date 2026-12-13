import { jitteredBackoff } from "./retry";

export type Congestion = "clear" | "congested" | "overloaded";

export interface AdmissionOptions {
  max: number;
  min?: number;
  backOffOn?: "congested" | "overloaded";
  pauseMs?: number;
  maxPauseMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

export interface Ticket {
  release(congestion?: Congestion): void;
}

export interface AdmissionState {
  limit: number;
  inFlight: number;
  pausedForMs: number;
}

export interface Admission {
  acquire(): Promise<Ticket | undefined>;
  close(): void;
  state(): AdmissionState;
}

export function createAdmission({
  max,
  min = 1,
  backOffOn = "congested",
  pauseMs = 0,
  maxPauseMs = pauseMs,
  now = Date.now,
  sleep,
  random = Math.random,
}: AdmissionOptions): Admission {
  if (!Number.isInteger(max) || max < 1 || !Number.isInteger(min) || min < 1 || min > max) {
    throw new RangeError(`admission needs integers 1 <= min <= max, got min ${min}, max ${max}`);
  }
  let limit = max;
  let inFlight = 0;
  let epoch = 0;
  let pauseEpoch = 0;
  let pauses = 0;
  let clearStreak = 0;
  let resumeAt = 0;
  let closed = false;
  let waiters: (() => void)[] = [];
  let signalClosed = () => {};
  const closing = new Promise<void>((resolve) => {
    signalClosed = resolve;
  });

  const timers = new Set<() => void>();

  function pause(ms: number): Promise<void> {
    if (sleep) return Promise.race([sleep(ms), closing]);
    return new Promise<void>((resolve) => {
      const end = () => {
        clearTimeout(timer);
        timers.delete(end);
        resolve();
      };
      const timer = setTimeout(end, ms);
      timers.add(end);
    });
  }

  const wakeAll = () => {
    const woken = waiters;
    waiters = [];
    for (const wake of woken) wake();
  };

  function settle(started: number, congestion: Congestion) {
    if (congestion === "clear" || (congestion === "congested" && backOffOn === "overloaded")) {
      if (congestion === "clear") pauses = 0;
      clearStreak++;
      if (clearStreak >= limit) {
        clearStreak = 0;
        limit = Math.min(max, limit + 1);
      }
      return;
    }
    clearStreak = 0;
    if (started === epoch) {
      limit = Math.max(min, Math.floor(limit / 2));
      epoch++;
    }
    if (congestion === "overloaded" && pauseMs > 0 && started >= pauseEpoch) {
      const pause = jitteredBackoff(pauses, { baseMs: pauseMs, maxMs: maxPauseMs }, random);
      resumeAt = Math.max(resumeAt, now() + pause);
      pauses++;
      pauseEpoch = epoch;
    }
  }

  return {
    async acquire() {
      for (;;) {
        if (closed) return undefined;
        const wait = resumeAt - now();
        if (wait > 0) await pause(wait);
        else if (inFlight < limit) break;
        else await new Promise<void>((resolve) => waiters.push(resolve));
      }
      inFlight++;
      const started = epoch;
      let released = false;
      return {
        release(congestion) {
          if (released) return;
          released = true;
          inFlight--;
          if (congestion) settle(started, congestion);
          wakeAll();
        },
      };
    },
    close() {
      closed = true;
      signalClosed();
      for (const end of timers) end();
      wakeAll();
    },
    state: () => ({ limit, inFlight, pausedForMs: Math.max(0, resumeAt - now()) }),
  };
}

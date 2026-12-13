import { describe, expect, test } from "bun:test";
import { type Congestion, createAdmission, type Ticket } from "./admission";

function fakeClock() {
  const clock: { now: number; sleeps: number[] } = { now: 0, sleeps: [] };
  return {
    clock,
    now: () => clock.now,
    sleep: async (ms: number) => {
      clock.sleeps.push(ms);
      clock.now += ms;
    },
  };
}

async function take(admission: ReturnType<typeof createAdmission>, n: number) {
  const tickets: Ticket[] = [];
  for (let i = 0; i < n; i++) {
    const ticket = await admission.acquire();
    if (!ticket) throw new Error("admission closed");
    tickets.push(ticket);
  }
  return tickets;
}

const releaseAll = (tickets: Ticket[], congestion: Congestion) => {
  for (const ticket of tickets) ticket.release(congestion);
};

describe("createAdmission", () => {
  test("starts at max and admits no more than the limit at once", async () => {
    const admission = createAdmission({ max: 3 });
    const tickets = await take(admission, 3);
    let fourth = false;
    const waiting = admission.acquire().then((ticket) => {
      fourth = true;
      return ticket;
    });
    await Bun.sleep(1);
    expect(fourth).toBe(false);
    expect(admission.state()).toMatchObject({ limit: 3, inFlight: 3 });
    tickets[0]?.release("clear");
    expect(await waiting).toBeDefined();
    expect(fourth).toBe(true);
  });

  test("halves the limit once for every request in flight when it was throttled", async () => {
    const admission = createAdmission({ max: 8 });
    releaseAll(await take(admission, 8), "congested");
    expect(admission.state().limit).toBe(4);
    releaseAll(await take(admission, 4), "overloaded");
    expect(admission.state().limit).toBe(2);
  });

  test("with backOffOn overloaded, throttled requests that succeeded never halve the limit and count toward growing it back", async () => {
    const admission = createAdmission({ max: 4, backOffOn: "overloaded" });
    releaseAll(await take(admission, 4), "congested");
    expect(admission.state().limit).toBe(4);
    releaseAll(await take(admission, 4), "overloaded");
    expect(admission.state().limit).toBe(2);
    releaseAll(await take(admission, 1), "congested");
    expect(admission.state().limit).toBe(2);
    releaseAll(await take(admission, 1), "clear");
    expect(admission.state().limit).toBe(3);
    releaseAll(await take(admission, 3), "congested");
    expect(admission.state().limit).toBe(4);
  });

  test("with backOffOn overloaded, an overload still halves the limit and restarts the round", async () => {
    const admission = createAdmission({ max: 8, backOffOn: "overloaded" });
    releaseAll(await take(admission, 1), "overloaded");
    expect(admission.state().limit).toBe(4);
    releaseAll(await take(admission, 3), "congested");
    releaseAll(await take(admission, 1), "overloaded");
    releaseAll(await take(admission, 1), "congested");
    expect(admission.state().limit).toBe(2);
    releaseAll(await take(admission, 1), "congested");
    expect(admission.state().limit).toBe(3);
  });

  test("by default, a throttled request restarts the round of clear requests the limit grows after", async () => {
    const admission = createAdmission({ max: 4 });
    releaseAll(await take(admission, 1), "congested");
    expect(admission.state().limit).toBe(2);
    releaseAll(await take(admission, 1), "clear");
    releaseAll(await take(admission, 1), "congested");
    expect(admission.state().limit).toBe(1);
    releaseAll(await take(admission, 1), "clear");
    expect(admission.state().limit).toBe(2);
  });

  test("with backOffOn overloaded, throttled requests that succeeded do not reset the growing pause", async () => {
    const { now, sleep } = fakeClock();
    const admission = createAdmission({
      max: 4,
      backOffOn: "overloaded",
      pauseMs: 10_000,
      maxPauseMs: 40_000,
      now,
      sleep,
      random: () => 0,
    });
    const pauses: number[] = [];
    const releases: Congestion[] = ["overloaded", "congested", "overloaded", "clear", "overloaded"];
    for (const congestion of releases) {
      releaseAll(await take(admission, 1), congestion);
      if (congestion === "overloaded") pauses.push(admission.state().pausedForMs);
    }
    expect(pauses).toEqual([5_000, 10_000, 5_000]);
  });

  test("never drops below min", async () => {
    const admission = createAdmission({ max: 8, min: 2 });
    for (let i = 0; i < 5; i++) releaseAll(await take(admission, 1), "congested");
    expect(admission.state().limit).toBe(2);
  });

  test("recovers by one only after a full limit of clear requests, up to max", async () => {
    const admission = createAdmission({ max: 4 });
    releaseAll(await take(admission, 4), "congested");
    releaseAll(await take(admission, 1), "congested");
    expect(admission.state().limit).toBe(1);
    const limits: number[] = [];
    for (let i = 0; i < 12; i++) {
      releaseAll(await take(admission, 1), "clear");
      limits.push(admission.state().limit);
    }
    expect(limits).toEqual([2, 2, 3, 3, 3, 4, 4, 4, 4, 4, 4, 4]);
  });

  test("after an overload, pauses every new request with a growing jittered pause", async () => {
    const { clock, now, sleep } = fakeClock();
    const admission = createAdmission({
      max: 4,
      pauseMs: 10_000,
      maxPauseMs: 40_000,
      now,
      sleep,
      random: () => 0,
    });
    const pauses: number[] = [];
    for (let i = 0; i < 5; i++) {
      releaseAll(await take(admission, 1), "overloaded");
      pauses.push(admission.state().pausedForMs);
    }
    expect(pauses).toEqual([5_000, 10_000, 20_000, 20_000, 20_000]);
    const before = clock.now;
    releaseAll(await take(admission, 1), "clear");
    expect(clock.now - before).toBe(20_000);
    releaseAll(await take(admission, 1), "overloaded");
    expect(admission.state().pausedForMs).toBe(5_000);
  });

  test("pauses once for a burst of overloaded requests that started together", async () => {
    const { now, sleep } = fakeClock();
    const admission = createAdmission({
      max: 8,
      pauseMs: 10_000,
      maxPauseMs: 80_000,
      now,
      sleep,
      random: () => 1,
    });
    releaseAll(await take(admission, 8), "overloaded");
    expect(admission.state()).toMatchObject({ limit: 4, pausedForMs: 10_000 });
  });

  test("a release without a signal frees the slot and changes nothing else", async () => {
    const admission = createAdmission({ max: 2, pauseMs: 10_000 });
    releaseAll(await take(admission, 2), "congested");
    for (let i = 0; i < 5; i++) (await take(admission, 1))[0]?.release();
    expect(admission.state()).toMatchObject({ limit: 1, inFlight: 0, pausedForMs: 0 });
  });

  test("close wakes waiters, which get no ticket, even during a pause", async () => {
    const admission = createAdmission({ max: 1, pauseMs: 60_000 });
    const [ticket] = await take(admission, 1);
    const blocked = admission.acquire();
    ticket?.release("overloaded");
    const paused = admission.acquire();
    admission.close();
    expect(await blocked).toBeUndefined();
    expect(await paused).toBeUndefined();
    expect(await admission.acquire()).toBeUndefined();
  });

  test("close cancels a real pause, so the process can exit without waiting for it", async () => {
    const script = `
      const { createAdmission } = await import(${JSON.stringify(`${import.meta.dir}/admission.ts`)});
      const admission = createAdmission({ max: 1, pauseMs: 60_000 });
      (await admission.acquire()).release("overloaded");
      const paused = admission.acquire();
      admission.close();
      await paused;
    `;
    const child = Bun.spawn([process.execPath, "-e", script], { timeout: 10_000 });
    await child.exited;
    expect({ exitCode: child.exitCode, signalCode: child.signalCode }).toEqual({
      exitCode: 0,
      signalCode: null,
    });
  }, 20_000);

  test("rejects a limit it cannot honour", () => {
    expect(() => createAdmission({ max: 0 })).toThrow(RangeError);
    expect(() => createAdmission({ max: 2, min: 3 })).toThrow(RangeError);
  });
});

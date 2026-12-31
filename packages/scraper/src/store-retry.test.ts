import { createR2Storage } from "@docx-corpus/shared";
import { describe, expect, test } from "bun:test";
import { createServer } from "node:net";
import { BREAKER_MAX_PAUSE_MS, BREAKER_PAUSE_MS, BREAKER_THRESHOLD, RETRY_ATTEMPTS } from "./retry";
import { createStoreGuard, isTransientStagingFailure, isTransientStoreError } from "./store-retry";

const s3Error = (name: string, status: number, message = name) =>
  Object.assign(new Error(message), { name, $metadata: { httpStatusCode: status } });

const R2_INTERNAL = s3Error(
  "InternalError",
  500,
  "We encountered an internal error. Please try again.",
);

describe("a transient store error", () => {
  test("is a 5xx but 501 or 505, SlowDown or a dropped connection, never auth or unknown", () => {
    const cases: [string, unknown][] = [
      ["internal", R2_INTERNAL],
      ["slow down", s3Error("SlowDown", 503)],
      ["bad gateway", s3Error("Unknown", 502, "UnknownError")],
      ["cloudflare origin", s3Error("Unknown", 520, "UnknownError")],
      ["not implemented", s3Error("NotImplemented", 501)],
      ["reset", Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" })],
      ["hang up", new Error("socket hang up")],
      ["timeout", Object.assign(new Error("aborted"), { name: "TimeoutError" })],
      ["forbidden", s3Error("Unknown", 403, "UnknownError")],
      ["bad key", s3Error("InvalidAccessKeyId", 403)],
      ["not found", s3Error("NoSuchBucket", 404)],
      ["clock skew", Object.assign(new Error("skewed"), { name: "RequestTimeTooSkewed" })],
      ["plain", new Error("write unavailable")],
      ["string", "InternalError"],
    ];
    expect(
      Object.fromEntries(cases.map(([name, err]) => [name, isTransientStoreError(err)])),
    ).toEqual({
      internal: true,
      "slow down": true,
      "bad gateway": true,
      "cloudflare origin": true,
      "not implemented": false,
      reset: true,
      "hang up": true,
      timeout: true,
      forbidden: false,
      "bad key": false,
      "not found": false,
      "clock skew": false,
      plain: false,
      string: false,
    });
  });

  test("is a connection that drops during the TLS handshake", async () => {
    const server = createServer((socket) => {
      socket.on("error", () => {});
      socket.once("data", () => socket.destroy());
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("no port");
    const storage = createR2Storage({
      accountId: "acct",
      accessKeyId: "key",
      secretAccessKey: "secret",
      bucket: "b",
      endpoint: `https://127.0.0.1:${address.port}`,
    });
    try {
      const err: unknown = await storage.read("a").catch((err: unknown) => err);
      expect(err).toMatchObject({ code: "ERR_SOCKET_CLOSED" });
      expect(isTransientStoreError(err)).toBe(true);
    } finally {
      server.close();
    }
  });
});

describe("a transient R2 failure the cc-fetch Lambda reports", () => {
  test("is read from its error text and HTTP status, never auth or a missing bucket", () => {
    const cases: [string, string, number | undefined][] = [
      ["internal", "R2 upload failed: InternalError: We encountered an internal error.", 500],
      ["bad gateway", "R2 upload failed: Unknown: UnknownError", 502],
      ["hang up", "R2 upload failed: socket hang up", undefined],
      ["reset", "R2 upload failed: read ECONNRESET", undefined],
      ["dns", "R2 upload failed: getaddrinfo EAI_AGAIN bucket.example", undefined],
      ["permission", "R2 upload failed: EACCES: permission denied", undefined],
      ["timeout", "R2 upload failed: TimeoutError: The operation timed out.", undefined],
      ["forbidden", "R2 upload failed: Forbidden: UnknownError", 403],
      ["bad key", "R2 upload failed: InvalidAccessKeyId: The key does not exist", undefined],
      ["no bucket", "R2 upload failed: NoSuchBucket: The bucket does not exist.", 404],
    ];
    expect(
      Object.fromEntries(
        cases.map(([name, error, status]) => [name, isTransientStagingFailure(error, status)]),
      ),
    ).toEqual({
      internal: true,
      "bad gateway": true,
      "hang up": true,
      reset: true,
      dns: true,
      permission: false,
      timeout: true,
      forbidden: false,
      "bad key": false,
      "no bucket": false,
    });
  });
});

function recorder() {
  const slept: number[] = [];
  return { slept, sleep: async (ms: number) => void slept.push(ms) };
}

function heldSleeps() {
  const held: { ms: number; wake: () => void }[] = [];
  const sleep = (ms: number) =>
    new Promise<void>((resolve) => void held.push({ ms, wake: resolve }));
  const wake = (match: (ms: number) => boolean) => {
    const index = held.findIndex(({ ms }) => match(ms));
    const [sleeping] = held.splice(index, 1);
    sleeping?.wake();
  };
  return { held, sleep, wake };
}

const turn = () => Bun.sleep(1);

describe("the store guard", () => {
  test("defaults to what 'corpus scrape --help' says", () => {
    expect({
      retries: RETRY_ATTEMPTS - 1,
      threshold: BREAKER_THRESHOLD,
      pauseMs: BREAKER_PAUSE_MS,
      maxPauseMs: BREAKER_MAX_PAUSE_MS,
    }).toEqual({ retries: 3, threshold: 5, pauseMs: 30_000, maxPauseMs: 300_000 });
  });

  test("retries a transient failure with backoff and returns the save's result", async () => {
    const { slept, sleep } = recorder();
    const guard = createStoreGuard({ sleep, baseMs: 100, maxMs: 1000 });
    let calls = 0;
    const saved = await guard.run(async () => {
      if (++calls < 3) throw R2_INTERNAL;
      return true;
    });
    expect(saved).toBe(true);
    expect(calls).toBe(3);
    expect(slept).toHaveLength(2);
    expect(guard.consecutiveFailures()).toBe(0);
  });

  test("gives up after its attempts, and throws anything not transient at once", async () => {
    const { sleep } = recorder();
    const guard = createStoreGuard({ sleep, attempts: 3 });
    let calls = 0;
    await expect(
      guard.run(async () => {
        calls++;
        throw R2_INTERNAL;
      }),
    ).rejects.toBe(R2_INTERNAL);
    expect(calls).toBe(3);
    expect(guard.consecutiveFailures()).toBe(1);
    const denied = s3Error("AccessDenied", 403);
    calls = 0;
    await expect(
      guard.run(async () => {
        calls++;
        throw denied;
      }),
    ).rejects.toBe(denied);
    expect(calls).toBe(1);
  });

  test("pauses stores once after too many failures in a row, then lets them through again", async () => {
    const pauses: number[] = [];
    const { sleep } = recorder();
    const guard = createStoreGuard({
      sleep,
      attempts: 1,
      breakerThreshold: 2,
      breakerPauseMs: 30_000,
      onPause: (ms) => pauses.push(ms),
    });
    const failing = () =>
      guard
        .run(async () => {
          throw R2_INTERNAL;
        })
        .catch(() => "failed");
    expect(await failing()).toBe("failed");
    expect(await failing()).toBe("failed");
    expect(pauses).toHaveLength(0);
    const waiting = await Promise.all([
      guard.run(async () => "a"),
      guard.run(async () => "b"),
      guard.run(async () => "c"),
    ]);
    expect(waiting).toEqual(["a", "b", "c"]);
    expect(pauses).toHaveLength(1);
    expect(pauses[0]).toBeGreaterThanOrEqual(15_000);
    expect(guard.consecutiveFailures()).toBe(0);
    expect(await failing()).toBe("failed");
    expect(await failing()).toBe("failed");
    await guard.run(async () => true);
    expect(pauses).toHaveLength(2);
  });

  test("holds a retry that comes due while another store's pause is open", async () => {
    const { held, sleep, wake } = heldSleeps();
    const guard = createStoreGuard({
      sleep,
      attempts: 2,
      baseMs: 10,
      maxMs: 10,
      breakerThreshold: 1,
      breakerPauseMs: 1000,
    });
    const exhausted = guard
      .run(async () => {
        throw R2_INTERNAL;
      })
      .catch(() => "failed");
    let retried = 0;
    const retrying = guard.run(async () => {
      if (++retried === 1) throw R2_INTERNAL;
      return "retried";
    });
    await turn();
    wake((ms) => ms <= 10);
    expect(await exhausted).toBe("failed");
    const waiting = guard.run(async () => "waited");
    await turn();
    wake((ms) => ms <= 10);
    await turn();
    expect(retried).toBe(1);
    expect(held.map(({ ms }) => ms >= 500)).toEqual([true]);
    wake((ms) => ms >= 500);
    expect(await Promise.all([retrying, waiting])).toEqual(["retried", "waited"]);
    expect(retried).toBe(2);
  });

  test("keeps a success that lands during a pause when the pause ends", async () => {
    const { sleep, wake } = heldSleeps();
    const pauses: number[] = [];
    const guard = createStoreGuard({
      sleep,
      attempts: 1,
      breakerThreshold: 2,
      breakerPauseMs: 1000,
      onPause: (ms) => pauses.push(ms),
    });
    const failing = () =>
      guard
        .run(async () => {
          throw R2_INTERNAL;
        })
        .catch(() => "failed");
    expect(await failing()).toBe("failed");
    const { promise: landed, resolve: land } = Promise.withResolvers<string>();
    const inFlight = guard.run(() => landed);
    expect(await failing()).toBe("failed");
    const waiting = failing();
    await turn();
    expect(pauses).toHaveLength(1);
    land("landed");
    expect(await inFlight).toBe("landed");
    wake(() => true);
    expect(await waiting).toBe("failed");
    expect(guard.consecutiveFailures()).toBe(1);
  });
});

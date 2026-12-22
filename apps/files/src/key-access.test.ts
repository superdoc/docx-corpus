import { describe, expect, test } from "bun:test";
import { generateKey, hashKey } from "@docx-corpus/shared/download-keys";
import type { ActiveKey, KeyDirectory } from "./accounts";
import {
  createKeyAccess,
  KEY_CACHE_STALE_MS,
  KEY_CACHE_TTL_MS,
  LookupCache,
  MAX_ENTRIES,
} from "./key-access";

function clock() {
  let now = 0;
  return { now: () => now, advance: (ms: number) => (now += ms) };
}

describe("LookupCache", () => {
  test("looks a key up once per TTL", async () => {
    const time = clock();
    const loads: string[] = [];
    const cache = new LookupCache(async (key) => {
      loads.push(key);
      return loads.length;
    }, time.now);
    expect(await cache.get("a")).toBe(1);
    time.advance(KEY_CACHE_TTL_MS - 1);
    expect(await cache.get("a")).toBe(1);
    time.advance(1);
    expect(await cache.get("a")).toBe(2);
    expect(loads).toEqual(["a", "a"]);
  });

  test("shares one lookup between concurrent requests", async () => {
    let loads = 0;
    const cache = new LookupCache(async () => ++loads, clock().now);
    expect(await Promise.all([cache.get("a"), cache.get("a"), cache.get("a")])).toEqual([1, 1, 1]);
    expect(loads).toBe(1);
  });

  test("serves the last value while lookups fail, up to the stale limit", async () => {
    const time = clock();
    let fail = false;
    const cache = new LookupCache(async () => {
      if (fail) throw new Error("database unavailable");
      return "prefix";
    }, time.now);
    expect(await cache.get("a")).toBe("prefix");
    fail = true;
    time.advance(KEY_CACHE_TTL_MS);
    expect(await cache.get("a")).toBe("prefix");
    time.advance(KEY_CACHE_STALE_MS);
    await expect(cache.get("a")).rejects.toThrow("database unavailable");
    await expect(cache.get("b")).rejects.toThrow("database unavailable");
  });

  test("a flood of unknown keys evicts the least recently loaded entries, not every entry", async () => {
    const loads: string[] = [];
    const cache = new LookupCache(async (key) => {
      loads.push(key);
      return key;
    }, clock().now);
    await cache.get("first");
    await cache.get("real");
    for (let i = 0; i < MAX_ENTRIES - 1; i++) await cache.get(`unknown-${i}`);
    loads.length = 0;
    await cache.get("real");
    await cache.get("first");
    expect(loads).toEqual(["first"]);
  });

  test("delete forgets a value at once", async () => {
    let loads = 0;
    const cache = new LookupCache(async () => ++loads, clock().now);
    await cache.get("a");
    cache.delete("a");
    expect(await cache.get("a")).toBe(2);
  });

  test("a lookup under way when delete runs is neither shared nor cached", async () => {
    const answers: ((value: string) => void)[] = [];
    const cache = new LookupCache(
      () => new Promise<string>((resolve) => answers.push(resolve)),
      clock().now,
    );
    const before = cache.get("a");
    cache.delete("a");
    const after = cache.get("a");
    expect(answers).toHaveLength(2);
    answers[0]?.("active");
    expect(await before).toBe("active");
    answers[1]?.("revoked");
    expect(await after).toBe("revoked");
    expect(await cache.get("a")).toBe("revoked");

    const late = cache.get("b");
    cache.delete("b");
    answers[2]?.("active");
    expect(await late).toBe("active");
    void cache.get("b");
    expect(answers).toHaveLength(4);
  });

  test("a lookup that fails after delete doesn't serve the forgotten value", async () => {
    const time = clock();
    let fail: ((error: Error) => void) | undefined;
    let calls = 0;
    const cache = new LookupCache(
      () =>
        ++calls === 1
          ? Promise.resolve("active")
          : new Promise<string>((_, reject) => {
              fail = reject;
            }),
      time.now,
    );
    expect(await cache.get("a")).toBe("active");
    time.advance(KEY_CACHE_TTL_MS);
    const refreshing = cache.get("a");
    cache.delete("a");
    fail?.(new Error("database unavailable"));
    await expect(refreshing).rejects.toThrow("database unavailable");
  });
});

describe("createKeyAccess", () => {
  const found = (prefix: string): ActiveKey => ({
    prefix,
    accountDownloads: 0,
    downloadLimit: null,
  });

  function directory(active: Map<string, string>) {
    const calls: string[] = [];
    const lookup: KeyDirectory = {
      async findByHash(hash) {
        calls.push(`hash:${hash}`);
        const prefix = active.get(hash);
        return prefix === undefined ? null : found(prefix);
      },
      async findByPrefix(prefix) {
        calls.push(`prefix:${prefix}`);
        return [...active.values()].includes(prefix) ? found(prefix) : null;
      },
    };
    return { lookup, calls };
  }

  test("looks keys up by hash, never by the key itself", async () => {
    const { key, prefix } = generateKey();
    const hash = await hashKey(key);
    const { lookup, calls } = directory(new Map([[hash, prefix]]));
    const access = createKeyAccess(lookup, clock().now);
    expect(await access.findByKey(key)).toEqual(found(prefix));
    expect(await access.findByKey(key)).toEqual(found(prefix));
    expect(calls).toEqual([`hash:${hash}`]);
    expect(calls.join()).not.toContain(key);
  });

  test("a revoked key stops working within the TTL", async () => {
    const time = clock();
    const { key, prefix } = generateKey();
    const hash = await hashKey(key);
    const active = new Map([[hash, prefix]]);
    const access = createKeyAccess(directory(active).lookup, time.now);
    expect(await access.findByKey(key)).toEqual(found(prefix));
    expect(await access.findByPrefix(prefix)).toEqual(found(prefix));
    active.clear();
    time.advance(KEY_CACHE_TTL_MS);
    expect(await access.findByKey(key)).toBeNull();
    expect(await access.findByPrefix(prefix)).toBeNull();
  });

  test("forget drops a revoked key from this isolate at once", async () => {
    const { key, prefix } = generateKey();
    const hash = await hashKey(key);
    const active = new Map([[hash, prefix]]);
    const access = createKeyAccess(directory(active).lookup, clock().now);
    await access.findByKey(key);
    await access.findByPrefix(prefix);
    active.clear();
    access.forget(prefix, hash);
    expect(await access.findByKey(key)).toBeNull();
    expect(await access.findByPrefix(prefix)).toBeNull();
  });
});

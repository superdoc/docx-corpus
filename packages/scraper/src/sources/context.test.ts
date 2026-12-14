import { createMemoryStorage } from "@docx-corpus/shared";
import { expect, test } from "bun:test";
import { contextFor, createSourceContext } from "./context";
import { fakeSource } from "./fake-source";
import { DEFAULT_LIMITS, USER_AGENT } from "./types";

const storage = createMemoryStorage();

test("a source's context takes the adapter's limits and host rates unless the caller sets them", () => {
  const { adapter } = fakeSource({ collections: {} });
  const ctx = contextFor(
    {
      ...adapter,
      limits: { timeoutMs: 5_000, maxDownloadBytes: 10 },
      pacing: { "a.example": { rps: 7 } },
    },
    { storage, env: {}, limits: { maxDownloadBytes: 20 } },
  );
  expect(ctx.limits).toEqual({ ...DEFAULT_LIMITS, timeoutMs: 5_000, maxDownloadBytes: 20 });
  expect(ctx.pacer.limiter("https://a.example/x").currentRps()).toBe(7);
  expect(ctx.pacer.limiter("https://b.example/x").currentRps()).toBe(1);
  const overridden = contextFor(
    { ...adapter, pacing: { "a.example": { rps: 7 } } },
    { storage, pacer: { rates: { "a.example": { rps: 3 } } } },
  );
  expect(overridden.pacer.limiter("https://a.example/x").currentRps()).toBe(3);
});

test("a context fetches with the global fetch, sends no R2 config by default and stops its pacer with its signal", async () => {
  using server = Bun.serve({ port: 0, fetch: () => new Response("ok") });
  const controller = new AbortController();
  const ctx = createSourceContext({ storage, signal: controller.signal });
  expect(ctx.r2).toBeNull();
  expect(ctx.userAgent).toBe(USER_AGENT);
  expect(ctx.env).toBe(process.env);
  expect(await (await ctx.http(server.url.href, {})).text()).toBe("ok");
  const held = ctx.pacer.limiter(server.url.href);
  held.retryAfter(60_000);
  const waiting = held.acquire();
  controller.abort();
  await waiting;
  expect(ctx.signal.aborted).toBe(true);
});

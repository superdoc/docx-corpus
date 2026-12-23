import { describe, expect, test } from "bun:test";
import { readResponseCapped } from "./read-capped";

function chunked(bytes: Uint8Array, chunk: number) {
  let cancelled = false;
  let at = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (at >= bytes.length) {
        controller.close();
        return;
      }
      controller.enqueue(bytes.subarray(at, at + chunk));
      at += chunk;
    },
    cancel() {
      cancelled = true;
    },
  });
  return { stream, cancelled: () => cancelled };
}

describe("readResponseCapped", () => {
  test("keeps a body of exactly the cap and refuses one byte more", async () => {
    const exact = chunked(new Uint8Array(1000).fill(7), 300);
    const read = await readResponseCapped(new Response(exact.stream), 1000);
    expect(read).toEqual({ bytes: new Uint8Array(1000).fill(7) });

    const over = chunked(new Uint8Array(1001), 1001);
    expect(await readResponseCapped(new Response(over.stream), 1000)).toEqual({
      tooLarge: 1001,
      declared: false,
    });
    expect(over.cancelled()).toBe(true);
  });

  test("stops at the first chunk past the cap and cancels the rest of the body", async () => {
    const body = chunked(new Uint8Array(10_000), 300);
    expect(await readResponseCapped(new Response(body.stream), 1000)).toEqual({
      tooLarge: 1200,
      declared: false,
    });
    expect(body.cancelled()).toBe(true);
  });

  test("refuses a declared Content-Length over the cap without reading the body", async () => {
    const body = chunked(new Uint8Array(10), 10);
    const response = new Response(body.stream, { headers: { "Content-Length": "2000" } });
    expect(await readResponseCapped(response, 1000)).toEqual({ tooLarge: 2000, declared: true });
    expect(body.cancelled()).toBe(true);
  });

  test("reads an empty body", async () => {
    expect(await readResponseCapped(new Response(null), 1000)).toEqual({
      bytes: new Uint8Array(),
    });
  });
});

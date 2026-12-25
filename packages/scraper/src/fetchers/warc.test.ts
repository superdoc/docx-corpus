import { createMemoryStorage } from "@docx-corpus/shared";
import { describe, expect, test } from "bun:test";
import { type ContextOptions, createSourceContext } from "../sources/context";
import { type Http, SourceHalt } from "../sources/types";
import { docxBytes } from "../test-zip";
import { warcRecord } from "../warc/test-record";
import { fetchDocxFromWarc } from "./warc";

const location = { url: "https://archive.example/a.warc.gz", offset: 10, length: 500 };
const fast = { maxBackoffMs: 1, sleep: async () => {} };
const PARTIAL = { status: 206, headers: { "Content-Range": "bytes 10-509/100000" } };

function context(
  reply: (init: RequestInit) => Response | Promise<Response>,
  options: Omit<ContextOptions, "http" | "env" | "storage"> = {},
) {
  const seen: Headers[] = [];
  const http: Http = async (_url, init) => {
    seen.push(new Headers(init.headers));
    return reply(init);
  };
  return {
    ctx: createSourceContext({
      http,
      env: {},
      storage: createMemoryStorage(),
      ...options,
    }),
    seen,
  };
}

const archived = (body: Uint8Array, header = "HTTP/1.1 200 OK\r\n\r\n") =>
  new Response(new Uint8Array(Bun.gzipSync(new Uint8Array(warcRecord(header, body)))), PARTIAL);

describe("fetching a docx from a WARC range", () => {
  test("reads the record through the context's HTTP client with the corpus User-Agent", async () => {
    const { ctx, seen } = context(() => archived(docxBytes()));
    const outcome = await fetchDocxFromWarc(location, {}, ctx, fast);
    expect(outcome.kind).toBe("docx");
    expect(seen[0]?.get("range")).toBe("bytes=10-509");
    expect(seen[0]?.get("user-agent")).toBe(
      "docx-corpus (https://github.com/superdoc/docx-corpus)",
    );
  });

  const marked = (body: Uint8Array) =>
    new Response(
      new Uint8Array(
        warcRecord("HTTP/1.1 200 OK\r\n\r\n", body, false, "WARC-Truncated: length\r\n"),
      ),
      PARTIAL,
    );

  test("keeps a whole docx from a record marked truncated", async () => {
    const { ctx } = context(() => marked(docxBytes()));
    expect(await fetchDocxFromWarc(location, {}, ctx, fast)).toMatchObject({
      kind: "docx",
      sizeBytes: docxBytes().length,
    });
  });

  test("names no archive when the record was cut short", async () => {
    const { ctx } = context(() => marked(docxBytes().subarray(0, -30)));
    expect(await fetchDocxFromWarc(location, {}, ctx, fast)).toMatchObject({
      kind: "invalid",
      reason: "invalid_warc_truncated",
      detail: "File is truncated: the archive cut the record short (WARC-Truncated: length)",
    });
  });

  test("turns a missing file into a failure and an archive that keeps refusing into a halt", async () => {
    const missing = context(() => new Response(null, { status: 404 }));
    expect(await fetchDocxFromWarc(location, {}, missing.ctx, fast)).toMatchObject({
      kind: "failed",
      reason: "warc_not_found",
    });
    const refusing = context(() => new Response(null, { status: 503 }));
    const err = await fetchDocxFromWarc(location, {}, refusing.ctx, {
      ...fast,
      slowDownBudgetMs: 0,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SourceHalt);
    expect(String(err)).toContain("The archive kept refusing WARC requests (last HTTP 503)");
  });

  test("refuses a record over the download cap, or one that inflates past the inflate cap, without retrying", async () => {
    let requests = 0;
    const oversized = context(
      () => {
        requests++;
        return new Response(new Uint8Array(5000), PARTIAL);
      },
      { limits: { maxDownloadBytes: 1000 } },
    );
    expect(await fetchDocxFromWarc(location, {}, oversized.ctx, fast)).toMatchObject({
      kind: "invalid",
      reason: "invalid_too_large",
      sizeBytes: 5000,
      detail: `WARC record from ${location.url} is over the 1000 byte download limit`,
    });
    expect(requests).toBe(1);

    const bomb = new Uint8Array(Bun.gzipSync(new Uint8Array(200_000)));
    const inflating = context(() => new Response(bomb, PARTIAL), {
      limits: { maxInflatedBytes: 50_000 },
    });
    expect(await fetchDocxFromWarc(location, {}, inflating.ctx, fast)).toMatchObject({
      kind: "invalid",
      reason: "invalid_too_large",
      sizeBytes: bomb.length,
      detail: `WARC record from ${location.url} inflates past the 50000 byte limit`,
    });
    expect(inflating.seen).toHaveLength(1);
  });

  test("stops retrying and cancels the request in flight when the caller aborts", async () => {
    const controller = new AbortController();
    const { ctx, seen } = context(
      (init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
          controller.abort(new Error("run stopped"));
        }),
      { signal: controller.signal },
    );
    const err = await fetchDocxFromWarc(location, {}, ctx, fast).catch((e: unknown) => e);
    expect(String(err)).toBe("Error: run stopped");
    expect(seen).toHaveLength(1);
  });

  test("keeps the archived response's Content-Disposition", async () => {
    const { ctx } = context(() =>
      archived(
        docxBytes(),
        'HTTP/1.1 200 OK\r\nContent-Disposition: attachment; filename="r.docx"\r\n\r\n',
      ),
    );
    expect(await fetchDocxFromWarc(location, {}, ctx, fast)).toMatchObject({
      kind: "docx",
      contentDisposition: 'attachment; filename="r.docx"',
    });
  });

  test("reads a record the archive serves without gzip", async () => {
    const { ctx } = context(
      () =>
        new Response(new Uint8Array(warcRecord("HTTP/1.1 200 OK\r\n\r\n", docxBytes())), PARTIAL),
    );
    expect(await fetchDocxFromWarc(location, {}, ctx, fast)).toMatchObject({ kind: "docx" });
  });

  test("refuses a record whose payload inflates past the download cap", async () => {
    const { ctx } = context(() => archived(new Uint8Array(20_000)), {
      limits: { maxDownloadBytes: 2000 },
    });
    expect(await fetchDocxFromWarc(location, {}, ctx, fast)).toMatchObject({
      kind: "invalid",
      reason: "invalid_too_large",
      sizeBytes: 20_000,
      detail: "the archived file is 20000 bytes, over the 2000 byte limit",
    });
  });

  test("retries a record that does not parse, and reports one that never does as unparseable", async () => {
    const garbage = () => new Response(new Uint8Array(Bun.gzipSync(new Uint8Array(64))), PARTIAL);
    let replies = 0;
    const recovers = context(() => (replies++ === 0 ? garbage() : archived(docxBytes())));
    expect(await fetchDocxFromWarc(location, {}, recovers.ctx, fast)).toMatchObject({
      kind: "docx",
    });
    expect(recovers.seen).toHaveLength(2);
    const never = context(garbage);
    expect(
      await fetchDocxFromWarc(location, {}, never.ctx, { ...fast, maxRetries: 1 }),
    ).toMatchObject({
      kind: "failed",
      reason: "warc_unparseable",
      detail: "Invalid WARC record: no WARC header separator found",
    });
    expect(never.seen).toHaveLength(2);
  });

  test("reports a connection that keeps dropping as a network failure", async () => {
    const { ctx, seen } = context(() => {
      throw new TypeError("fetch failed");
    });
    expect(await fetchDocxFromWarc(location, {}, ctx, { ...fast, maxRetries: 2 })).toEqual({
      kind: "failed",
      reason: "warc_network",
      detail: "fetch failed",
    });
    expect(seen).toHaveLength(3);
  });

  test("paces requests through the context's per-host limiter", async () => {
    const { ctx } = context(() => archived(docxBytes()));
    await fetchDocxFromWarc(location, {}, ctx, fast);
    expect(ctx.pacer.hosts()).toEqual(["archive.example"]);
  });

  test("fails a response that is not the requested byte range, without retrying", async () => {
    const whole = (status: number, headers: Record<string, string> = {}) =>
      context(() => {
        const body = Bun.gzipSync(
          new Uint8Array(warcRecord("HTTP/1.1 200 OK\r\n\r\n", docxBytes())),
        );
        return new Response(new Uint8Array(body), { status, headers });
      });
    for (const { ctx, seen } of [
      whole(200),
      whole(206, { "Content-Range": "bytes 0-499/100000" }),
      whole(206),
    ]) {
      expect(await fetchDocxFromWarc(location, {}, ctx, fast)).toMatchObject({
        kind: "failed",
        reason: "warc_http_error",
      });
      expect(seen).toHaveLength(1);
    }
  });
});

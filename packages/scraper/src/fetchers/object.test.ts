import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { createSourceContext } from "../sources/context";
import { DEFAULT_LIMITS, type DownloadLimits, type Http } from "../sources/types";
import { buildZip, CONTENT_TYPES, docxBytes, docxEntries } from "../test-zip";
import { COMMON_CRAWL_TRUNCATION_BYTES } from "../validation";
import { fetchDocxObject, fetchObject } from "./object";
import { recordingStorage } from "../test-storage";
import { createMemoryStorage } from "@docx-corpus/shared";

const URL_A = "https://files.example/a.docx";

function server(replies: (() => Response | Promise<Response>)[]) {
  const requests: { url: string; headers: Headers }[] = [];
  const http: Http = async (url, init) => {
    requests.push({ url, headers: new Headers(init.headers) });
    const reply = replies[Math.min(requests.length - 1, replies.length - 1)];
    if (!reply) throw new Error("no reply");
    return reply();
  };
  return { http, requests };
}

function context(http: Http, limits: Partial<DownloadLimits> = {}) {
  const written: string[] = [];
  let clock = 0;
  const ctx = createSourceContext({
    http,
    env: {},
    storage: recordingStorage(written),
    limits: {
      maxDownloadBytes: 1_000_000,
      maxInflatedBytes: 1_000_000,
      timeoutMs: 5000,
      ...limits,
    },
    pacer: {
      fallback: { rps: 1000 },
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    },
  });
  return { ctx, written };
}

const noSleep = { sleep: async () => {} };

const respond = (bytes: Uint8Array, init?: ResponseInit) =>
  new Response(new Uint8Array(bytes), init);

function streamOf(bytes: Uint8Array, chunk = 64) {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (let at = 0; at < bytes.length; at += chunk)
        controller.enqueue(bytes.subarray(at, at + chunk));
      controller.close();
    },
  });
}

describe("fetching an object", () => {
  test("sends the corpus User-Agent and returns the bytes and Content-Disposition", async () => {
    const body = docxBytes();
    const { http, requests } = server([
      () => respond(body, { headers: { "Content-Disposition": 'attachment; filename="r.docx"' } }),
    ]);
    const result = await fetchObject(URL_A, context(http).ctx, noSleep);
    expect(result).toEqual({
      kind: "bytes",
      bytes: body,
      contentDisposition: 'attachment; filename="r.docx"',
    });
    expect(requests[0]?.headers.get("user-agent")).toBe(
      "docx-corpus (https://github.com/superdoc/docx-corpus)",
    );
  });

  test("refuses a body over the download cap, whether declared or streamed", async () => {
    const big = new Uint8Array(2000);
    const declared = server([() => respond(big, { headers: { "Content-Length": "2000" } })]);
    expect(
      await fetchObject(URL_A, context(declared.http, { maxDownloadBytes: 1000 }).ctx, noSleep),
    ).toEqual({
      kind: "too_large",
      sizeBytes: 2000,
      declared: true,
    });
    const streamed = server([() => new Response(streamOf(big, 300))]);
    expect(
      await fetchObject(URL_A, context(streamed.http, { maxDownloadBytes: 1000 }).ctx, noSleep),
    ).toEqual({
      kind: "too_large",
      sizeBytes: 1200,
      declared: false,
    });
  });

  test("retries throttling and server errors, honouring Retry-After, but not a missing file", async () => {
    const ok = docxBytes();
    const retried = server([
      () => new Response(null, { status: 429, headers: { "Retry-After": "0" } }),
      () => new Response(null, { status: 502 }),
      () => respond(ok),
    ]);
    expect((await fetchObject(URL_A, context(retried.http).ctx, noSleep)).kind).toBe("bytes");
    expect(retried.requests).toHaveLength(3);

    const missing = server([() => new Response(null, { status: 404 })]);
    expect(await fetchObject(URL_A, context(missing.http).ctx, noSleep)).toEqual({
      kind: "failed",
      reason: "warc_not_found",
      detail: `HTTP 404 for ${URL_A}`,
    });
    expect(missing.requests).toHaveLength(1);

    const throttled = server([
      () => new Response(null, { status: 503, headers: { "Retry-After": "0" } }),
    ]);
    expect(
      await fetchObject(URL_A, context(throttled.http).ctx, { ...noSleep, attempts: 2 }),
    ).toEqual({
      kind: "failed",
      reason: "warc_throttled",
      detail: `HTTP 503 for ${URL_A}`,
      retryAfterMs: 0,
    });
    expect(throttled.requests).toHaveLength(2);
  });

  test("reports a dropped connection after its retries", async () => {
    const dropped = server([
      () => {
        throw new TypeError("fetch failed");
      },
    ]);
    expect(await fetchObject(URL_A, context(dropped.http).ctx, noSleep)).toEqual({
      kind: "failed",
      reason: "warc_network",
      detail: `${URL_A}: fetch failed`,
    });
    expect(dropped.requests).toHaveLength(3);
  });

  test("reports a request that outlives the timeout as a deadline, and rethrows a caller abort", async () => {
    const hanging: Http = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      });
    expect(
      await fetchObject(URL_A, context(hanging, { timeoutMs: 5 }).ctx, {
        ...noSleep,
        attempts: 1,
      }),
    ).toEqual({
      kind: "failed",
      reason: "deadline_exceeded",
      detail: `${URL_A} took over 5 ms`,
    });

    const controller = new AbortController();
    let requests = 0;
    const aborting: Http = (url, init) => {
      requests++;
      const pending = hanging(url, init);
      controller.abort(new Error("run stopped"));
      return pending;
    };
    const { ctx } = context(aborting);
    const err = await fetchObject(URL_A, { ...ctx, signal: controller.signal }, noSleep).catch(
      (e: unknown) => e,
    );
    expect(String(err)).toBe("Error: run stopped");
    expect(requests).toBe(1);
  });

  test("keeps the status and Retry-After when cancelling the error body fails", async () => {
    const broken = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new Error("socket closed"));
      },
    });
    const { http } = server([
      () => new Response(broken, { status: 429, headers: { "Retry-After": "7" } }),
    ]);
    expect(await fetchObject(URL_A, context(http).ctx, { ...noSleep, attempts: 1 })).toEqual({
      kind: "failed",
      reason: "warc_throttled",
      detail: `HTTP 429 for ${URL_A}`,
      retryAfterMs: 7000,
    });
  });
});

describe("fetching a docx object", () => {
  test("validates, digests and saves under its SHA-256", async () => {
    const body = docxBytes();
    const { ctx, written } = context(server([() => respond(body)]).http);
    const outcome = await fetchDocxObject(URL_A, {}, ctx, noSleep);
    if (outcome.kind !== "docx") throw new Error(`expected a docx, got ${outcome.kind}`);
    const sha256 = createHash("sha256").update(body).digest("hex");
    expect(outcome).toMatchObject({
      sha256,
      sizeBytes: body.length,
      digests: {
        md5: createHash("md5").update(body).digest("hex"),
        sha1: createHash("sha1").update(body).digest("hex"),
      },
    });
    expect(await outcome.save(`private/documents/${sha256}.docx`)).toBe(true);
    expect(written).toEqual([`private/documents/${sha256}.docx`]);
  });

  test("checks the published checksum on the bytes served, then stores and digests them trimmed", async () => {
    const clean = docxBytes();
    const served = new Uint8Array([...clean, ...new TextEncoder().encode("\n<!-- footer -->")]);
    const hash = (algorithm: string, bytes: Uint8Array) =>
      createHash(algorithm).update(bytes).digest("hex");
    const written: string[] = [];
    const files = createMemoryStorage();
    const ctx = createSourceContext({
      http: server([() => respond(served)]).http,
      env: {},
      storage: recordingStorage(written, files),
    });
    const outcome = await fetchDocxObject(
      URL_A,
      {
        expected: {
          sizeBytes: served.length,
          checksum: { algorithm: "md5", hex: hash("md5", served) },
        },
      },
      ctx,
      noSleep,
    );
    if (outcome.kind !== "docx") throw new Error(`expected a docx, got ${outcome.kind}`);
    const sha256 = hash("sha256", clean);
    expect(outcome).toMatchObject({
      sha256,
      sizeBytes: clean.length,
      digests: { md5: hash("md5", clean), sha1: hash("sha1", clean) },
      repair: {
        kind: "trimmed_appended_bytes",
        bytes: served.length - clean.length,
        fetchedSha256: hash("sha256", served),
      },
    });
    await outcome.save(`private/documents/${sha256}.docx`);
    expect(await files.read(`private/documents/${sha256}.docx`)).toEqual(clean);
  });

  test("fails a download whose size or checksum differs from the published one", async () => {
    const body = docxBytes();
    const { ctx } = context(server([() => respond(body)]).http);
    expect(await fetchDocxObject(URL_A, { expected: { sizeBytes: 1 } }, ctx, noSleep)).toEqual({
      kind: "failed",
      reason: "checksum_mismatch",
      detail: `expected 1 bytes, got ${body.length}`,
    });
    const md5 = createHash("md5").update(body).digest("hex");
    expect(
      (
        await fetchDocxObject(
          URL_A,
          { expected: { checksum: { algorithm: "md5", hex: md5.toUpperCase() } } },
          ctx,
          noSleep,
        )
      ).kind,
    ).toBe("docx");
    expect(
      await fetchDocxObject(
        URL_A,
        { expected: { checksum: { algorithm: "sha256", hex: "0".repeat(64) } } },
        ctx,
        noSleep,
      ),
    ).toEqual({
      kind: "failed",
      reason: "checksum_mismatch",
      detail: "the sha256 checksum does not match the published one",
    });
  });

  test("passes on the failure of a file it could not download, and the Content-Disposition of one it could", async () => {
    const missing = context(server([() => new Response(null, { status: 404 })]).http);
    expect(await fetchDocxObject(URL_A, {}, missing.ctx, noSleep)).toEqual({
      kind: "failed",
      reason: "warc_not_found",
      detail: `HTTP 404 for ${URL_A}`,
    });
    const named = context(
      server([
        () =>
          respond(docxBytes(), {
            headers: { "Content-Disposition": 'attachment; filename="r.docx"' },
          }),
      ]).http,
    );
    expect(await fetchDocxObject(URL_A, {}, named.ctx, noSleep)).toMatchObject({
      kind: "docx",
      contentDisposition: 'attachment; filename="r.docx"',
    });
  });

  test("rejects a file over the download cap and a zip that would inflate past the inflate cap", async () => {
    const tooBig = context(server([() => new Response(new Uint8Array(50))]).http, {
      maxDownloadBytes: 10,
    });
    expect(await fetchDocxObject(URL_A, {}, tooBig.ctx, noSleep)).toMatchObject({
      kind: "invalid",
      reason: "invalid_too_large",
      sizeBytes: 50,
    });
    const bomb = buildZip([
      { name: "[Content_Types].xml", data: CONTENT_TYPES },
      { name: "word/document.xml", data: "x".repeat(100_000) },
    ]);
    const inflating = context(server([() => respond(bomb)]).http, {
      maxInflatedBytes: 50_000,
    });
    expect(await fetchDocxObject(URL_A, {}, inflating.ctx, noSleep)).toMatchObject({
      kind: "invalid",
      reason: "invalid_inflate_limit",
      sizeBytes: bomb.length,
    });
    const short = context(server([() => respond(bomb.subarray(0, -1))]).http, {
      maxInflatedBytes: 50_000,
    });
    expect(await fetchDocxObject(URL_A, {}, short.ctx, noSleep)).toMatchObject({
      kind: "invalid",
      reason: "invalid_inflate_limit",
    });
    const tail = new TextEncoder().encode(`PK\x05\x06${"x".repeat(70_000)}`);
    const appended = new Uint8Array([...bomb, ...tail]);
    const trailing = context(server([() => respond(appended)]).http, {
      maxInflatedBytes: 50_000,
    });
    expect(await fetchDocxObject(URL_A, {}, trailing.ctx, noSleep)).toMatchObject({
      kind: "invalid",
      reason: "invalid_inflate_limit",
      sizeBytes: appended.length,
    });
  });

  test("rejects a file that is not a docx with its failure_reasons code and generic wording", async () => {
    const { ctx } = context(server([() => new Response(new Uint8Array(300))]).http);
    expect(await fetchDocxObject(URL_A, {}, ctx, noSleep)).toMatchObject({
      kind: "invalid",
      reason: "invalid_not_zip",
    });
  });

  test("accepts a valid docx larger than Common Crawl's 5 MiB cap under the default caps", async () => {
    const media = new Uint8Array(COMMON_CRAWL_TRUNCATION_BYTES + 1024 * 1024);
    for (let at = 0; at < media.length; at += 65_536) {
      crypto.getRandomValues(media.subarray(at, at + 65_536));
    }
    const body = buildZip([
      ...docxEntries(),
      { name: "word/media/image1.bin", data: media, method: 0 },
    ]);
    expect(body.length).toBeGreaterThan(COMMON_CRAWL_TRUNCATION_BYTES);
    const { ctx } = context(server([() => respond(body)]).http, {
      maxDownloadBytes: DEFAULT_LIMITS.maxDownloadBytes,
      maxInflatedBytes: DEFAULT_LIMITS.maxInflatedBytes,
    });
    expect(await fetchDocxObject(URL_A, {}, ctx, noSleep)).toMatchObject({
      kind: "docx",
      sizeBytes: body.length,
    });
  });
});

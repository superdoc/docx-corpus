import { describe, expect, test } from "bun:test";
import { createSourceContext } from "../sources/context";
import { type Http, SourceHalt } from "../sources/types";
import { docxBytes } from "../test-zip";
import { warcRecord } from "../warc/test-record";
import { fetchDocxFromWarc } from "./warc";

const location = { url: "https://archive.example/a.warc.gz", offset: 10, length: 500 };
const fast = { maxBackoffMs: 1, sleep: async () => {} };

function context(reply: () => Response) {
  const seen: Headers[] = [];
  const http: Http = async (_url, init) => {
    seen.push(new Headers(init.headers));
    return reply();
  };
  return {
    ctx: createSourceContext({ http, env: {}, storage: { writeIfNotExists: async () => true } }),
    seen,
  };
}

const archived = (body: Uint8Array, header = "HTTP/1.1 200 OK\r\n\r\n") =>
  new Response(new Uint8Array(Bun.gzipSync(new Uint8Array(warcRecord(header, body)))), {
    status: 206,
  });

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

  test("names no archive when the record was cut short", async () => {
    const { ctx } = context(() => {
      const body = new Uint8Array(warcRecord("HTTP/1.1 200 OK\r\n\r\n", docxBytes()));
      const withFlag = new TextDecoder()
        .decode(body)
        .replace("WARC-Type: response\r\n", "WARC-Type: response\r\nWARC-Truncated: length\r\n");
      return new Response(new Uint8Array(Bun.gzipSync(new TextEncoder().encode(withFlag))), {
        status: 206,
      });
    });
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
});

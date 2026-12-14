import { describe, expect, test } from "bun:test";
import {
  downloadPreview,
  type Fetch,
  limitCopy,
  limitFromMessage,
  type PreviewAccess,
  type PreviewAccessDeps,
  previewAccess,
} from "./preview-link.ts";

const ID = "5078747afec134839ca5009f296730a89e0c877e9d00085186a7c6c307ce784c";
const PLAIN = `https://docxcorp.us/documents/${ID}.docx`;
const SIGNED = `${PLAIN}?exp=1797120000&kid=0123456789ab&sig=AAAAAAAAAAAAAAAAAAAAAA`;
const LIMIT_TEXT =
  "Downloads without a key are limited to 250 a day per IP address, counting every GET request.";

function fakeFetch(responses: Record<string, () => Response>) {
  const calls: { url: string; authorization: string | null }[] = [];
  const fetch: Fetch = async (url, init) => {
    calls.push({ url, authorization: new Headers(init?.headers).get("Authorization") });
    const respond = responses[url];
    if (!respond) throw new TypeError("Failed to fetch");
    return respond();
  };
  return { fetch, calls };
}

function signedIn(responses: Record<string, () => Response>, token: string | null = "jwt") {
  const { fetch, calls } = fakeFetch(responses);
  let tokens = 0;
  const deps: PreviewAccessDeps = {
    signedIn: true,
    sessionToken: async () => {
      tokens++;
      return token;
    },
    fetch,
  };
  return { deps, calls, tokens: () => tokens };
}

const PREVIEW_API = `/keys/api/preview/${ID}`;

describe("previewAccess", () => {
  test("a signed-out visitor doesn't ask for a session or a link", async () => {
    const { deps, calls, tokens } = signedIn({});
    expect(await previewAccess(ID, { ...deps, signedIn: false })).toEqual({ kind: "anonymous" });
    expect(tokens()).toBe(0);
    expect(calls).toEqual([]);
  });

  test("a signed-in visitor with a key gets the signed link", async () => {
    const { deps, calls } = signedIn({ [PREVIEW_API]: () => Response.json({ url: SIGNED }) });
    expect(await previewAccess(ID, deps)).toEqual({ kind: "key", url: SIGNED });
    expect(calls).toEqual([{ url: PREVIEW_API, authorization: "Bearer jwt" }]);
  });

  test("a signed-in visitor without a key is told apart", async () => {
    const { deps } = signedIn({
      [PREVIEW_API]: () => Response.json({ error: "no key" }, { status: 409 }),
    });
    expect(await previewAccess(ID, deps)).toEqual({ kind: "no-key" });
  });

  const failures: [string, Record<string, () => Response>, string | null][] = [
    ["no session token", {}, null],
    ["a network error", {}, "jwt"],
    ["a 401", { [PREVIEW_API]: () => Response.json({}, { status: 401 }) }, "jwt"],
    ["a 503", { [PREVIEW_API]: () => Response.json({}, { status: 503 }) }, "jwt"],
    ["a body that isn't JSON", { [PREVIEW_API]: () => new Response("<html>") }, "jwt"],
    ["a body without a URL", { [PREVIEW_API]: () => Response.json({ link: SIGNED }) }, "jwt"],
    [
      "a URL for another document",
      { [PREVIEW_API]: () => Response.json({ url: SIGNED.replace(ID, "b".repeat(64)) }) },
      "jwt",
    ],
    [
      "a URL on another host",
      { [PREVIEW_API]: () => Response.json({ url: `https://example.com/?${PLAIN}` }) },
      "jwt",
    ],
  ];
  for (const [name, responses, token] of failures) {
    test(`falls back to an anonymous preview on ${name}`, async () => {
      const { deps } = signedIn(responses, token);
      expect(await previewAccess(ID, deps)).toEqual({ kind: "anonymous" });
    });
  }

  test("falls back when the session can't load", async () => {
    const { deps } = signedIn({});
    const failing = { ...deps, sessionToken: () => Promise.reject(new Error("Clerk failed")) };
    expect(await previewAccess(ID, failing)).toEqual({ kind: "anonymous" });
  });

  test("falls back when the session or the link takes too long", async () => {
    const { deps } = signedIn({ [PREVIEW_API]: () => Response.json({ url: SIGNED }) });
    const never = () => new Promise<never>(() => {});
    const stalled = [
      { ...deps, sessionToken: never, timeoutMs: 10 },
      { ...deps, fetch: never, timeoutMs: 10 },
    ];
    for (const slow of stalled) {
      expect(await previewAccess(ID, slow)).toEqual({ kind: "anonymous" });
    }
  });
});

describe("downloadPreview", () => {
  const KEY: PreviewAccess = { kind: "key", url: SIGNED };
  const docx = () => new Response("docx bytes");

  test("downloads the signed link with a key", async () => {
    const { fetch, calls } = fakeFetch({ [SIGNED]: docx, [PLAIN]: docx });
    const download = await downloadPreview(ID, KEY, fetch);
    expect(download).toMatchObject({ kind: "file", url: SIGNED });
    expect(calls.map((call) => call.url)).toEqual([SIGNED]);
  });

  test("falls back to the plain URL when the signed link is refused or unreachable", async () => {
    const cases: Record<string, () => Response>[] = [
      { [SIGNED]: () => new Response("revoked", { status: 401 }), [PLAIN]: docx },
      { [PLAIN]: docx },
    ];
    for (const responses of cases) {
      const { fetch, calls } = fakeFetch(responses);
      const download = await downloadPreview(ID, KEY, fetch);
      expect(download).toMatchObject({ kind: "file", url: PLAIN });
      expect(calls.map((call) => call.url)).toEqual([SIGNED, PLAIN]);
    }
  });

  test("a missing document isn't fetched twice", async () => {
    const { fetch, calls } = fakeFetch({ [SIGNED]: () => new Response("", { status: 404 }) });
    await expect(downloadPreview(ID, KEY, fetch)).rejects.toThrow("HTTP 404");
    expect(calls).toHaveLength(1);
  });

  test("downloads the plain URL without a key", async () => {
    const { fetch } = fakeFetch({ [PLAIN]: docx });
    const download = await downloadPreview(ID, { kind: "anonymous" }, fetch);
    if (download.kind !== "file") throw new Error("Expected a file");
    expect(download.url).toBe(PLAIN);
    expect(await download.blob.text()).toBe("docx bytes");
  });

  test("reports the limit from the 429 body and whether the visitor lacks a key", async () => {
    const { fetch } = fakeFetch({ [PLAIN]: () => new Response(LIMIT_TEXT, { status: 429 }) });
    expect(await downloadPreview(ID, { kind: "anonymous" }, fetch)).toEqual({
      kind: "limit",
      limit: 250,
      noKey: false,
    });
    expect(await downloadPreview(ID, { kind: "no-key" }, fetch)).toEqual({
      kind: "limit",
      limit: 250,
      noKey: true,
    });
  });

  test("reports the limit when the signed link is served without its key", async () => {
    const { fetch, calls } = fakeFetch({
      [SIGNED]: () => new Response(LIMIT_TEXT, { status: 429 }),
      [PLAIN]: docx,
    });
    expect(await downloadPreview(ID, KEY, fetch)).toEqual({
      kind: "limit",
      limit: 250,
      noKey: true,
    });
    expect(calls).toHaveLength(1);
  });

  test("tells a visitor whose key was refused to create one when the plain URL hits the limit", async () => {
    const { fetch } = fakeFetch({
      [SIGNED]: () => new Response("revoked", { status: 401 }),
      [PLAIN]: () => new Response(LIMIT_TEXT, { status: 429 }),
    });
    expect(await downloadPreview(ID, KEY, fetch)).toEqual({
      kind: "limit",
      limit: 250,
      noKey: true,
    });
  });

  test("other failures throw", async () => {
    const { fetch } = fakeFetch({ [PLAIN]: () => new Response("", { status: 500 }) });
    await expect(downloadPreview(ID, { kind: "anonymous" }, fetch)).rejects.toThrow("HTTP 500");
  });
});

describe("limit copy", () => {
  test("reads the limit from the download server's message", () => {
    expect(limitFromMessage(LIMIT_TEXT)).toBe(250);
    expect(limitFromMessage("Too many requests")).toBeNull();
  });

  const text = (copy: { before: string; link: string; after: string }) =>
    `${copy.before}[${copy.link}]${copy.after}`;

  test("a signed-out visitor is sent to sign in and get a key", () => {
    expect(text(limitCopy(100, false))).toBe(
      "Your IP address has reached today's limit of 100 downloads without a key. Previews count as downloads, so they work again after 00:00 UTC. To preview and download more now, sign in and get a [free key].",
    );
  });

  test("a signed-in visitor without a key is told to create one", () => {
    expect(text(limitCopy(100, true))).toBe(
      "Your IP address has reached today's limit of 100 downloads without a key. Previews count as downloads until you have a key. Create a [free key] and your previews count against it instead, or try again after 00:00 UTC.",
    );
  });

  test("leaves the number out when it's unknown", () => {
    expect(limitCopy(null, false).before).toStartWith(
      "Your IP address has reached today's download limit without a key.",
    );
  });
});

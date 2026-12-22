import { describe, expect, test } from "bun:test";
import {
  ACCOUNT_LIMIT_COPY,
  ACCOUNT_PAUSED_COPY,
  downloadHref,
  downloadPreview,
  type Fetch,
  limitCopy,
  limitFromMessage,
  type PreviewAccess,
  type PreviewAccessDeps,
  type PreviewDownload,
  previewAccess,
  type PreviewSteps,
  type PreviewView,
  showPreview,
} from "./preview-link.ts";

const ID = "5078747afec134839ca5009f296730a89e0c877e9d00085186a7c6c307ce784c";
const PLAIN = `https://docxcorp.us/documents/${ID}.docx`;
const SIGNED = `${PLAIN}?exp=1797120000&kid=0123456789ab&sig=AAAAAAAAAAAAAAAAAAAAAA`;
const LIMIT_TEXT =
  "Downloads without a key are limited to 250 a day per IP address, counting every GET request.";

const ACCOUNT_LIMIT_TEXT =
  "This account is limited to 100,000 files over 30 days, counted across all its keys, and has reached the limit.";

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
const ANON: PreviewAccess = { kind: "anonymous" };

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

describe("downloadHref", () => {
  const KEY: PreviewAccess = { kind: "key", url: SIGNED };
  const file = (url: string): PreviewDownload => ({ kind: "file", blob: new Blob([]), url });

  test("follows the URL the preview was downloaded from", () => {
    expect(downloadHref(ID, KEY, file(SIGNED))).toBe(SIGNED);
    expect(downloadHref(ID, KEY, file(PLAIN))).toBe(PLAIN);
  });

  test("stays off when the visitor has reached the limit", () => {
    expect(downloadHref(ID, KEY, { kind: "limit", limit: 250, noKey: true })).toBeNull();
    expect(downloadHref(ID, ANON, { kind: "limit", limit: 250, noKey: false })).toBeNull();
  });

  test("offers the best known URL when the preview failed", () => {
    expect(downloadHref(ID, KEY, null)).toBe(SIGNED);
    expect(downloadHref(ID, ANON, null)).toBe(PLAIN);
    expect(downloadHref(ID, { kind: "no-key" }, null)).toBe(PLAIN);
  });
});

function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  let reject: (error: Error) => void = () => {};
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function recordingView(current: () => boolean = () => true) {
  const events: string[] = [];
  let href: string | null | undefined;
  const view: PreviewView = {
    current,
    download: (url) => {
      href = url;
      events.push(`download ${url ?? "off"}`);
    },
    limit: (limit, noKey) => events.push(`limit ${limit} ${noKey}`),
    render: () => events.push("render"),
    failed: (message) => events.push(`failed ${message}`),
  };
  return { view, events, href: () => href };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("showPreview", () => {
  const docx = () => new Response("docx bytes");
  const signedSteps = (viewer: () => Promise<void>): PreviewSteps => ({
    access: async () => ({ kind: "key", url: SIGNED }),
    fetch: fakeFetch({ [SIGNED]: docx }).fetch,
    viewer,
  });

  test("keeps Download off while the document loads", async () => {
    const access = deferred<PreviewAccess>();
    const { view, href } = recordingView();
    const done = showPreview(
      ID,
      {
        access: () => access.promise,
        fetch: fakeFetch({ [SIGNED]: docx }).fetch,
        viewer: async () => {},
      },
      view,
    );
    expect(href()).toBeNull();
    await tick();
    expect(href()).toBeNull();
    access.resolve({ kind: "key", url: SIGNED });
    await done;
    expect(href()).toBe(SIGNED);
  });

  test("uses the signed URL for Download before the viewer finishes loading", async () => {
    const viewer = deferred<void>();
    const { view, events, href } = recordingView();
    const done = showPreview(
      ID,
      signedSteps(() => viewer.promise),
      view,
    );
    await tick();
    expect(href()).toBe(SIGNED);
    expect(events).toEqual(["download off", `download ${SIGNED}`]);
    viewer.resolve();
    await done;
    expect(events).toEqual(["download off", `download ${SIGNED}`, "render"]);
  });

  test("keeps the signed Download when the viewer fails to load", async () => {
    const { view, events, href } = recordingView();
    await showPreview(
      ID,
      signedSteps(() => Promise.reject(new Error("blocked"))),
      view,
    );
    expect(href()).toBe(SIGNED);
    expect(events).toEqual([
      "download off",
      `download ${SIGNED}`,
      "failed Could not load SuperDoc viewer",
    ]);
  });

  test("a stale preview doesn't overwrite a newer one's Download", async () => {
    const access = deferred<PreviewAccess>();
    let token = 1;
    const { view, events } = recordingView(() => token === 1);
    const done = showPreview(
      ID,
      {
        access: () => access.promise,
        fetch: fakeFetch({ [SIGNED]: docx }).fetch,
        viewer: async () => {},
      },
      view,
    );
    token = 2;
    access.resolve({ kind: "key", url: SIGNED });
    await done;
    expect(events).toEqual(["download off"]);
  });

  test("a preview replaced while its viewer loads doesn't render", async () => {
    const viewer = deferred<void>();
    let token = 1;
    const { view, events } = recordingView(() => token === 1);
    const done = showPreview(
      ID,
      signedSteps(() => viewer.promise),
      view,
    );
    await tick();
    token = 2;
    viewer.resolve();
    await done;
    expect(events).toEqual(["download off", `download ${SIGNED}`]);
  });

  test("keeps Download off and shows the limit when the preview hits it", async () => {
    const { view, events, href } = recordingView();
    await showPreview(
      ID,
      {
        access: async () => ANON,
        fetch: fakeFetch({ [PLAIN]: () => new Response(LIMIT_TEXT, { status: 429 }) }).fetch,
        viewer: async () => {},
      },
      view,
    );
    expect(href()).toBeNull();
    expect(events).toEqual(["download off", "download off", "limit 250 false"]);
  });

  test("tells a visitor whose account hit its limit so, and doesn't fall back to the plain URL", async () => {
    const { view, events, href } = recordingView();
    const { fetch, calls } = fakeFetch({
      [SIGNED]: () => new Response(ACCOUNT_LIMIT_TEXT, { status: 429 }),
      [PLAIN]: docx,
    });
    await showPreview(
      ID,
      {
        access: async () => ({ kind: "key", url: SIGNED }),
        fetch,
        viewer: async () => {},
      },
      view,
    );
    expect(calls.map((call) => call.url)).toEqual([SIGNED]);
    expect(href()).toBeNull();
    expect(events).toEqual(["download off", "download off", `failed ${ACCOUNT_LIMIT_COPY}`]);
  });

  test("tells a visitor whose account is paused so, and doesn't fall back to the plain URL", async () => {
    const { view, events, href } = recordingView();
    const { fetch, calls } = fakeFetch({
      [SIGNED]: () => new Response("This account's downloads are paused.", { status: 429 }),
      [PLAIN]: docx,
    });
    await showPreview(
      ID,
      {
        access: async () => ({ kind: "key", url: SIGNED }),
        fetch,
        viewer: async () => {},
      },
      view,
    );
    expect(calls.map((call) => call.url)).toEqual([SIGNED]);
    expect(href()).toBeNull();
    expect(events).toEqual(["download off", "download off", `failed ${ACCOUNT_PAUSED_COPY}`]);
  });

  test("leaves Download on the best URL when the document fails to load", async () => {
    const { view, events, href } = recordingView();
    await showPreview(
      ID,
      {
        access: async () => ({ kind: "key", url: SIGNED }),
        fetch: fakeFetch({ [SIGNED]: () => new Response("", { status: 500 }) }).fetch,
        viewer: async () => {},
      },
      view,
    );
    expect(href()).toBe(SIGNED);
    expect(events).toEqual([
      "download off",
      `download ${SIGNED}`,
      "failed Could not load this document",
    ]);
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

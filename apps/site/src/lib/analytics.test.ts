import { expect, mock, test } from "bun:test";
import type { CaptureResult } from "posthog-js/dist/module.slim.no-external";
import {
  type AnalyticsClick,
  type AnalyticsDocument,
  type AnalyticsElement,
  type AnalyticsWindow,
  type EventProperties,
  analyticsAllowed,
  createAnalytics,
  linkEvent,
  loadPostHog,
  placementOf,
  POSTHOG_API_HOST,
  POSTHOG_TOKEN,
  sanitizeUrl,
  withoutPrivateUrlParts,
} from "./analytics.ts";

const ORIGIN = "https://docxcorp.us";

function site(hostname = "docxcorp.us"): AnalyticsWindow {
  return { location: { hostname, origin: `https://${hostname}` }, navigator: {} };
}

function page(visibilityState = "visible") {
  const clicks: ((event: AnalyticsClick) => void)[] = [];
  const shown: (() => void)[] = [];
  const doc: AnalyticsDocument & { visibilityState: string } = {
    visibilityState,
    addEventListener(type, listener) {
      if (type === "click") clicks.push(listener);
      else shown.push(() => listener({ button: 0, target: null }));
    },
    removeEventListener() {},
  };
  return {
    doc,
    click: (event: AnalyticsClick) => {
      for (const listener of clicks) listener(event);
    },
    show() {
      doc.visibilityState = "visible";
      for (const listener of shown) listener();
    },
  };
}

function recorder() {
  const sent: [string, EventProperties | undefined][] = [];
  let loads = 0;
  return {
    sent,
    loads: () => loads,
    load: async () => {
      loads++;
      return {
        capture(event: string, properties?: EventProperties) {
          sent.push([event, properties]);
        },
      };
    },
  };
}

function anchor(href: string, inside: string[] = []): AnalyticsElement {
  const node: AnalyticsElement = {
    closest: (selector) =>
      selector === "a[href]" || inside.some((tag) => selector.includes(tag)) ? node : null,
    getAttribute: (name) => (name === "href" ? href : null),
  };
  return node;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

test("only the production site counts, and GPC or Do Not Track turn it off", () => {
  expect(analyticsAllowed(site())).toBe(true);
  expect(analyticsAllowed(site("www.docxcorp.us"))).toBe(true);
  expect(analyticsAllowed(site("localhost"))).toBe(false);
  expect(analyticsAllowed(site("docx-corpus.pages.dev"))).toBe(false);
  expect(analyticsAllowed({ ...site(), navigator: { globalPrivacyControl: true } })).toBe(false);
  expect(analyticsAllowed({ ...site(), navigator: { doNotTrack: "1" } })).toBe(false);
  expect(analyticsAllowed({ ...site(), doNotTrack: "yes" })).toBe(false);
  expect(analyticsAllowed({ ...site(), navigator: { doNotTrack: "0" } })).toBe(true);
});

test("URLs keep the path, filters and campaign tags, and drop everything else", () => {
  expect(
    sanitizeUrl(
      "https://docxcorp.us/browse?type=contract&email=a@b.c&source=dataverse&utm_source=hn&__clerk_handshake=x#explore",
    ),
  ).toBe("https://docxcorp.us/browse?type=contract&source=dataverse&utm_source=hn");
  expect(sanitizeUrl("https://docxcorp.us/keys?__clerk_status=callback")).toBe(
    "https://docxcorp.us/keys",
  );
  expect(sanitizeUrl("https://www.google.com/search?q=private")).toBe(
    "https://www.google.com/search",
  );
  expect(sanitizeUrl("not a url")).toBe("not a url");
});

test("every URL property of an event is cleaned, and click IDs and search terms are dropped", () => {
  const event: CaptureResult = {
    uuid: "1",
    event: "$pageview",
    properties: {
      $current_url: "https://docxcorp.us/keys?__clerk_ticket=secret",
      $referrer: "https://news.example/item?id=1&token=secret",
      $pathname: "/keys",
      utm_source: "hn",
      gclid: "secret-click",
      fbclid: "secret-click",
      ph_keyword: "secret search",
      count: 3,
    },
  };
  const sent = withoutPrivateUrlParts(event);
  expect(JSON.stringify(sent)).not.toContain("secret");
  expect(Object.keys(sent.properties)).toEqual([
    "$current_url",
    "$referrer",
    "$pathname",
    "utm_source",
    "count",
  ]);
  expect(sent.properties.$pathname).toBe("/keys");
  expect(sent.properties.count).toBe(3);
});

test("links become SuperDoc, download or outbound events", () => {
  expect(linkEvent("https://superdoc.dev/", ORIGIN, "footer")).toEqual({
    event: "superdoc_cta_clicked",
    properties: {
      destination: "superdoc_home",
      placement: "footer",
      source_project: "docx_corpus",
    },
  });
  expect(
    linkEvent("https://docs.superdoc.dev/editor/quickstart", ORIGIN, "content")?.properties
      .destination,
  ).toBe("quickstart");
  expect(
    linkEvent("https://docxcorp.us/documents/abc.docx", "http://localhost:4321", "content"),
  ).toEqual({
    event: "file_download_clicked",
    properties: { kind: "docx", placement: "content" },
  });
  expect(linkEvent("/extracted/abc.txt", ORIGIN, "content")?.properties.kind).toBe("text");
  expect(linkEvent("/examples/contract.csv", ORIGIN, "hero")?.properties.kind).toBe("csv");
  expect(linkEvent("https://huggingface.co/datasets/x", ORIGIN, "header")).toEqual({
    event: "outbound_link_clicked",
    properties: { destination: "huggingface", host: "huggingface.co", placement: "header" },
  });
  expect(linkEvent("https://example.org/page", ORIGIN, "content")?.properties.destination).toBe(
    "other",
  );
  expect(
    linkEvent("https://docs.superdoc.dev/guides/", ORIGIN, "content")?.properties.destination,
  ).toBe("docs");
  expect(linkEvent("https://superdoc.dev/blog", ORIGIN, "content")).toEqual({
    event: "outbound_link_clicked",
    properties: { destination: "other", host: "superdoc.dev", placement: "content" },
  });
  expect(linkEvent("/browse", ORIGIN, "header")).toBeNull();
  expect(linkEvent("mailto:hi@example.org", ORIGIN, "footer")).toBeNull();
  expect(linkEvent("https://[broken", ORIGIN, "content")).toBeNull();
});

test("PostHog loads once the page is visible, and the page view goes out before other events", async () => {
  const { doc, show } = page("hidden");
  const posthog = recorder();
  const analytics = createAnalytics({ win: site(), doc, load: posthog.load });
  analytics.track("key_copied");
  analytics.start();
  await settle();
  expect(posthog.loads()).toBe(0);
  show();
  await settle();
  expect(posthog.loads()).toBe(1);
  expect(posthog.sent.map(([event]) => event)).toEqual(["$pageview", "key_copied"]);
});

test("clicks on tracked links are captured with where they sit on the page", async () => {
  const { doc, click } = page();
  const posthog = recorder();
  createAnalytics({ win: site(), doc, load: posthog.load }).start();
  click({
    button: 0,
    target: { closest: () => anchor("https://github.com/superdoc", ["footer"]) },
  });
  click({ button: 2, target: { closest: () => anchor("https://github.com/superdoc") } });
  click({ button: 0, target: { closest: () => anchor("/browse") } });
  await settle();
  expect(posthog.sent).toEqual([
    ["$pageview", undefined],
    ["outbound_link_clicked", { destination: "github", host: "github.com", placement: "footer" }],
  ]);
});

test("a click that cannot be read is ignored", async () => {
  const { doc, click } = page();
  const posthog = recorder();
  createAnalytics({ win: site(), doc, load: posthog.load }).start();
  expect(() =>
    click({
      button: 0,
      target: {
        closest: () => {
          throw new Error("detached");
        },
      },
    }),
  ).not.toThrow();
  await settle();
  expect(posthog.sent).toEqual([["$pageview", undefined]]);
});

test("nothing loads or sends off the production site or under an opt-out", async () => {
  for (const win of [site("localhost"), { ...site(), navigator: { globalPrivacyControl: true } }]) {
    const { doc, click } = page();
    const posthog = recorder();
    const analytics = createAnalytics({ win, doc, load: posthog.load });
    analytics.start();
    analytics.track("citation_copied");
    click({ button: 0, target: { closest: () => anchor("https://superdoc.dev/") } });
    await settle();
    expect(posthog.loads()).toBe(0);
    expect(posthog.sent).toEqual([]);
  }
});

test("a failed load never breaks the page", async () => {
  const { doc } = page();
  const analytics = createAnalytics({
    win: site(),
    doc,
    load: () => Promise.reject(new Error("blocked")),
  });
  analytics.start();
  expect(() => analytics.track("key_created")).not.toThrow();
  await settle();
});

test("PostHog starts cookieless, without person profiles, autocapture or recordings", async () => {
  const inits: [string, Record<string, unknown>][] = [];
  const posthog = {
    init(token: string, config: Record<string, unknown>) {
      inits.push([token, config]);
    },
    capture() {},
  };
  void mock.module("posthog-js/dist/module.slim.no-external", () => ({ default: posthog }));
  const client = await loadPostHog({ token: POSTHOG_TOKEN, beforeSend: withoutPrivateUrlParts });
  expect(client).toBe(posthog);
  expect(inits).toEqual([
    [
      POSTHOG_TOKEN,
      {
        api_host: POSTHOG_API_HOST,
        ui_host: "https://eu.posthog.com",
        cookieless_mode: "always",
        person_profiles: "never",
        autocapture: false,
        mask_personal_data_properties: true,
        capture_pageview: false,
        capture_pageleave: true,
        disable_session_recording: true,
        disable_surveys: true,
        advanced_disable_flags: true,
        disable_external_dependency_loading: true,
        before_send: withoutPrivateUrlParts,
      },
    ],
  ]);
});

test("an explicit placement counts only when it is a known one", () => {
  const anchor = (placement: string): AnalyticsElement => ({
    closest: (selectors) =>
      selectors === "[data-growth-placement]"
        ? { closest: () => null, getAttribute: () => placement }
        : null,
    getAttribute: () => null,
  });
  expect(placementOf(anchor("hero-demo"))).toBe("hero-demo");
  expect(placementOf(anchor("sidebar"))).toBe("content");
});

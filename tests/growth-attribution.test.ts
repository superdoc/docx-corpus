import test from "node:test";
import assert from "node:assert/strict";
import {
  analyticsAllowed,
  classifyDestination,
  ctaPayload,
  installGrowthAttribution,
  type GrowthClickListener,
  type GrowthDocument,
  type GrowthWindow,
} from "../apps/site/src/lib/growth-attribution.ts";

interface FakeWindow extends GrowthWindow {
  location: GrowthWindow["location"] & { href: string; assign(): void; replace(): void };
}

function surface() {
  const calls: unknown[][] = [];
  const listeners = new Map<string, Set<GrowthClickListener>>();
  const navigation = { prevented: 0, stopped: 0, assigned: 0, replaced: 0 };
  const win: FakeWindow = {
    location: {
      hostname: "ooxml.dev",
      origin: "https://ooxml.dev",
      pathname: "/",
      href: "https://ooxml.dev/",
      assign() {
        navigation.assigned++;
      },
      replace() {
        navigation.replaced++;
      },
    },
    navigator: {},
    gtag: (...args: unknown[]) => calls.push(args),
  };
  const doc: GrowthDocument & { title: string; referrer: string } = {
    title: "",
    referrer: "",
    addEventListener(name, fn) {
      const callbacks = listeners.get(name) ?? new Set();
      callbacks.add(fn);
      listeners.set(name, callbacks);
    },
    removeEventListener(name, fn) {
      const callbacks = listeners.get(name);
      callbacks?.delete(fn);
      if (!callbacks?.size) listeners.delete(name);
    },
  };
  const anchor = {
    getAttribute: () => "https://superdoc.dev/?utm_source=ooxml.dev&email=private@example.com",
    closest: () => null,
  };
  const click = {
    target: { closest: () => anchor },
    button: 0,
    defaultPrevented: false,
    preventDefault() {
      navigation.prevented++;
      this.defaultPrevented = true;
    },
    stopPropagation() {
      navigation.stopped++;
    },
  };
  const dispatch = () => {
    for (const callback of Array.from(listeners.get("click") ?? [])) callback(click);
  };
  const listenerCount = () =>
    [...listeners.values()].reduce((count, callbacks) => count + callbacks.size, 0);
  return { calls, listeners, win, doc, click, anchor, navigation, dispatch, listenerCount };
}
await test("classifies exact destinations and excludes malformed/credentialed/unrelated URLs", () => {
  assert.equal(
    classifyDestination(
      "https://docs.superdoc.dev/getting-started/quickstart?secret=x",
      "https://ooxml.dev",
    ),
    "quickstart",
  );
  for (const href of [
    "javascript:alert(1)",
    "https://superdoc.dev.evil.test/",
    "https://private@superdoc.dev/",
    "https://superdoc.dev/account?email=x",
    "https://superdoc.dev:8443/",
  ])
    assert.equal(classifyDestination(href, "https://ooxml.dev"), null);
});
await test("payload excludes arbitrary keys and only accepts bounded enums", () => {
  const input = {
    sourceProject: "ooxml_dev",
    measurementId: "G-SYNTHETIC",
    destination: "superdoc_home",
    placement: "footer",
    email: "private@example.com",
    url: "secret",
  };
  const value = ctaPayload(input);
  assert.ok(value);
  assert.deepEqual(
    Object.keys(value).sort(),
    [
      "send_to",
      "event_version",
      "source_project",
      "destination",
      "placement",
      "page_location",
      "page_title",
      "page_referrer",
    ].sort(),
  );
  assert.equal(value.page_location, "https://ooxml.dev/");
  assert.equal(value.page_referrer, "");
  assert.equal(
    ctaPayload({
      sourceProject: "user@example.com",
      measurementId: "G-SYNTHETIC",
      destination: "superdoc_home",
      placement: "footer",
    }),
    null,
  );
});
await test("respects opt-out, DNT, GPC and private/non-production surfaces", () => {
  let { win } = surface();
  for (const mutate of [
    () => {
      win.superdocAnalyticsOptOut = true;
    },
    () => {
      win.navigator.doNotTrack = "1";
    },
    () => {
      win.navigator.globalPrivacyControl = true;
    },
    () => {
      win.location.hostname = "localhost";
    },
    () => {
      win.location.pathname = "/account";
    },
    () => {
      win.gtag = undefined;
    },
  ]) {
    ({ win } = surface());
    mutate();
    assert.equal(analyticsAllowed(win, "ooxml_dev"), false);
  }
});
await test("single listener preserves navigation and never emits raw link/query data", () => {
  const s = surface();
  const stop = installGrowthAttribution({
    ...s,
    sourceProject: "ooxml_dev",
    measurementId: "G-SYNTHETIC",
  });
  installGrowthAttribution({ ...s, sourceProject: "ooxml_dev", measurementId: "G-SYNTHETIC" });
  assert.equal(s.listenerCount(), 1);
  s.dispatch();
  assert.equal(s.calls.length, 1);
  assert.equal(s.calls[0]?.[1], "superdoc_cta_clicked");
  assert.doesNotMatch(JSON.stringify(s.calls), /private|email=|utm_/);
  assert.equal(s.click.defaultPrevented, false);
  assert.deepEqual(s.navigation, { prevented: 0, stopped: 0, assigned: 0, replaced: 0 });
  assert.equal(s.win.location.href, "https://ooxml.dev/");
  let otherClicks = 0;
  const otherListener = () => {
    otherClicks++;
  };
  s.doc.addEventListener("click", otherListener);
  assert.equal(s.listenerCount(), 2);
  stop();
  assert.equal(s.listenerCount(), 1);
  s.dispatch();
  assert.equal(otherClicks, 1);
  assert.equal(s.calls.length, 1);
  s.doc.removeEventListener("click", otherListener);
  assert.equal(s.listenerCount(), 0);
});
await test("event context replaces inherited page URL, title and referrer with constants", () => {
  const s = surface();
  s.win.location.href = "https://ooxml.dev/private-file?email=private@example.com#secret";
  const inherited = {
    page_location: s.win.location.href,
    page_title: "Private document title",
    page_referrer: "https://customer.example/private-case",
  };
  s.doc.title = inherited.page_title;
  s.doc.referrer = inherited.page_referrer;
  const events: Record<string, string>[] = [];
  const gtag: NonNullable<GrowthWindow["gtag"]> = (_command, _name, payload) => {
    events.push({ ...inherited, ...payload });
  };
  s.win.gtag = gtag;
  installGrowthAttribution({ ...s, sourceProject: "ooxml_dev", measurementId: "G-SYNTHETIC" });
  s.dispatch();
  assert.equal(events[0]?.page_location, "https://ooxml.dev/");
  assert.equal(events[0]?.page_title, "SuperDoc / ooxml_dev");
  assert.equal(events[0]?.page_referrer, "");
  assert.doesNotMatch(JSON.stringify(events), /private|Private|secret|customer\.example/);
});
await test("client-side router prevention does not hide CTA intent", () => {
  const s = surface();
  installGrowthAttribution({ ...s, sourceProject: "ooxml_dev", measurementId: "G-SYNTHETIC" });
  s.click.defaultPrevented = true;
  s.dispatch();
  assert.equal(s.calls.length, 1);
});
await test("provider errors and privacy changes after installation never break a click", () => {
  const s = surface();
  installGrowthAttribution({ ...s, sourceProject: "ooxml_dev", measurementId: "G-SYNTHETIC" });
  s.win.gtag = () => {
    throw new Error("blocked");
  };
  assert.doesNotThrow(() => s.dispatch());
  s.win.superdocAnalyticsOptOut = true;
  s.win.gtag = (...args) => s.calls.push(args);
  s.dispatch();
  assert.equal(s.calls.length, 0);
});

await test("either modern or legacy DNT opt-out suppresses the added event", () => {
  for (const [modern, legacy] of [
    ["", "1"],
    ["0", "yes"],
    ["unspecified", "YES"],
    ["1", "0"],
  ]) {
    const s = surface();
    s.win.navigator.doNotTrack = modern;
    s.win.doNotTrack = legacy;
    installGrowthAttribution({ ...s, sourceProject: "ooxml_dev", measurementId: "G-SYNTHETIC" });
    s.dispatch();
    assert.equal(s.calls.length, 0);
  }
});
await test("inherited project names are rejected at each analytics boundary", () => {
  for (const sourceProject of ["constructor", "__proto__", "toString"]) {
    const s = surface();
    assert.equal(analyticsAllowed(s.win, sourceProject), false);
    assert.equal(
      ctaPayload({
        sourceProject,
        measurementId: "G-SYNTHETIC",
        destination: "pricing",
        placement: "footer",
      }),
      null,
    );
    assert.doesNotThrow(() =>
      installGrowthAttribution({ ...s, sourceProject, measurementId: "G-SYNTHETIC" }),
    );
    assert.equal(s.listenerCount(), 0);
  }
});
await test("only explicit quickstart paths count as quickstart, including the current editor route", () => {
  for (const path of ["/editor/quickstart", "/editor/quickstart/", "/getting-started/quickstart"])
    assert.equal(
      classifyDestination("https://docs.superdoc.dev" + path + "?private=x", "https://ooxml.dev"),
      "quickstart",
    );
  for (const path of [
    "/resources/quickstart-notes",
    "/editor/quickstart-other",
    "/resources/getting-started-security",
  ])
    assert.equal(
      classifyDestination("https://docs.superdoc.dev" + path, "https://ooxml.dev"),
      "docs",
    );
});
await test("a docs install does not turn ordinary in-docs navigation into referral traffic", () => {
  for (const href of [
    "https://docs.superdoc.dev/editor/comments",
    "https://docs.superdoc.dev/editor/quickstart",
  ]) {
    const s = surface();
    s.win.location.hostname = "docs.superdoc.dev";
    s.win.location.origin = "https://docs.superdoc.dev";
    s.anchor.getAttribute = () => href;
    installGrowthAttribution({ ...s, sourceProject: "docs", measurementId: "G-SYNTHETIC" });
    s.dispatch();
    assert.equal(s.calls.length, 0);
  }
});

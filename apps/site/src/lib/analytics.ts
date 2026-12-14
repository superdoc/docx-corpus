import type { CaptureResult, PostHog } from "posthog-js/dist/module.slim.no-external";

export const POSTHOG_TOKEN = "phc_vUBu5kzW58k3k9b6UGN83nSEqvgM6A2VAwaZpnJQp6ap";
export const POSTHOG_API_HOST = "https://e.superdoc.dev";
const POSTHOG_UI_HOST = "https://eu.posthog.com";
const SITE_HOSTS = new Set(["docxcorp.us", "www.docxcorp.us"]);
const KEPT_PARAMS = new Set([
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_term",
  "utm_content",
  "type",
  "topic",
  "lang",
  "min_confidence",
]);
const DROPPED_PROPERTIES = new Set([
  "ph_keyword",
  "gclid",
  "gclsrc",
  "dclid",
  "gbraid",
  "wbraid",
  "fbclid",
  "msclkid",
  "twclid",
  "li_fat_id",
  "igshid",
  "ttclid",
  "rdt_cid",
  "epik",
  "qclid",
  "sccid",
  "oppref",
  "bfcid",
  "irclid",
  "_kx",
]);
const PLACEMENTS = new Set(["header", "footer", "hero", "content"]);

export type AnalyticsEvent =
  | "superdoc_cta_clicked"
  | "outbound_link_clicked"
  | "file_download_clicked"
  | "citation_copied"
  | "browse_filter_changed"
  | "document_preview_opened"
  | "manifest_downloaded"
  | "sign_in_started"
  | "sign_in_completed"
  | "sign_in_failed"
  | "account_answers_saved"
  | "key_created"
  | "key_copied"
  | "key_revoked";
export type EventProperties = Readonly<Record<string, string | number | boolean>>;

export interface AnalyticsWindow {
  location: { hostname: string; origin: string };
  navigator: { globalPrivacyControl?: boolean; doNotTrack?: string | null };
  doNotTrack?: string | null;
}

export interface AnalyticsElement {
  closest(selectors: string): AnalyticsElement | null;
  getAttribute(name: string): string | null;
}

export interface AnalyticsClick {
  button: number;
  target: { closest?(selectors: string): AnalyticsElement | null } | null;
}

export interface AnalyticsDocument {
  visibilityState: string;
  addEventListener(
    type: "click" | "visibilitychange",
    listener: (event: AnalyticsClick) => void,
    options?: { passive?: boolean; capture?: boolean },
  ): void;
  removeEventListener(type: "visibilitychange", listener: () => void): void;
}

export interface AnalyticsClient {
  capture(event: string, properties?: EventProperties): unknown;
}

export type LoadClient = (config: {
  token: string;
  beforeSend: (event: CaptureResult) => CaptureResult;
}) => Promise<AnalyticsClient>;

export interface TrackedEvent {
  event: AnalyticsEvent;
  properties: EventProperties;
}

export function analyticsAllowed(win: AnalyticsWindow): boolean {
  return (
    SITE_HOSTS.has(win.location.hostname) &&
    win.navigator.globalPrivacyControl !== true &&
    ![win.navigator.doNotTrack, win.doNotTrack].some((value) =>
      ["1", "yes"].includes(String(value).trim().toLowerCase()),
    )
  );
}

export function sanitizeUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return value;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return value;
  const kept = new URLSearchParams();
  if (SITE_HOSTS.has(url.hostname)) {
    for (const [name, param] of url.searchParams)
      if (KEPT_PARAMS.has(name)) kept.append(name, param);
  }
  const search = kept.toString();
  return `${url.origin}${url.pathname}${search ? `?${search}` : ""}`;
}

export function withoutPrivateUrlParts(event: CaptureResult): CaptureResult {
  const properties: CaptureResult["properties"] = Object.fromEntries(
    Object.entries(event.properties).filter(([name]) => !DROPPED_PROPERTIES.has(name)),
  );
  for (const [name, value] of Object.entries(properties)) {
    if (typeof value === "string" && /^https?:\/\//i.test(value)) {
      properties[name] = sanitizeUrl(value);
    }
  }
  return { ...event, properties };
}

export function classifySuperDocLink(href: string, origin: string): string | null {
  let url: URL;
  try {
    url = new URL(href, origin);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port) return null;
  if (url.hostname === "docs.superdoc.dev") {
    const path = url.pathname.replace(/\/+$/, "") || "/";
    return [
      "/quickstart",
      "/getting-started",
      "/getting-started/quickstart",
      "/editor/quickstart",
    ].includes(path)
      ? "quickstart"
      : "docs";
  }
  if (!["superdoc.dev", "www.superdoc.dev"].includes(url.hostname)) return null;
  if (url.hash === "#pricing" || url.pathname === "/pricing") return "pricing";
  if (url.pathname === "/business-signup") return "signup";
  if (url.pathname === "/" && !url.hash) return "superdoc_home";
  return null;
}

export function placementOf(anchor: AnalyticsElement): string {
  const explicit = anchor.closest("[data-growth-placement]")?.getAttribute("data-growth-placement");
  if (explicit && PLACEMENTS.has(explicit)) return explicit;
  if (anchor.closest("footer")) return "footer";
  if (anchor.closest("header, nav")) return "header";
  return "content";
}

const OUTBOUND = new Map([
  ["api.docxcorp.us", "api"],
  ["huggingface.co", "huggingface"],
  ["github.com", "github"],
  ["arxiv.org", "arxiv"],
]);

export function linkEvent(href: string, origin: string, placement: string): TrackedEvent | null {
  let url: URL;
  try {
    url = new URL(href, origin);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const superdoc = classifySuperDocLink(href, origin);
  if (superdoc) {
    return {
      event: "superdoc_cta_clicked",
      properties: { destination: superdoc, placement, source_project: "docx_corpus" },
    };
  }
  const local = url.origin === origin || SITE_HOSTS.has(url.hostname);
  const kind = !local
    ? null
    : url.pathname.startsWith("/documents/")
      ? "docx"
      : url.pathname.startsWith("/extracted/")
        ? "text"
        : url.pathname.endsWith(".csv")
          ? "csv"
          : null;
  if (kind) return { event: "file_download_clicked", properties: { kind, placement } };
  if (local) return null;
  return {
    event: "outbound_link_clicked",
    properties: {
      destination: OUTBOUND.get(url.hostname) ?? "other",
      host: url.hostname,
      placement,
    },
  };
}

export function clickEvent(click: AnalyticsClick, origin: string): TrackedEvent | null {
  if (click.button > 0) return null;
  const anchor = click.target?.closest?.("a[href]");
  const href = anchor?.getAttribute("href");
  if (!anchor || href === null || href === undefined) return null;
  return linkEvent(href, origin, placementOf(anchor));
}

function visible(doc: AnalyticsDocument): Promise<void> {
  return new Promise((resolve) => {
    const check = (): void => {
      if (doc.visibilityState !== "visible") return;
      doc.removeEventListener("visibilitychange", check);
      resolve();
    };
    doc.addEventListener("visibilitychange", check);
    check();
  });
}

export const loadPostHog: LoadClient = async ({ token, beforeSend }) => {
  const { default: posthog }: { default: PostHog } =
    await import("posthog-js/dist/module.slim.no-external");
  posthog.init(token, {
    api_host: POSTHOG_API_HOST,
    ui_host: POSTHOG_UI_HOST,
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
    before_send: beforeSend,
  });
  return posthog;
};

export interface Analytics {
  start(): void;
  track(event: AnalyticsEvent, properties?: EventProperties): void;
}

export function createAnalytics(
  deps: { win?: AnalyticsWindow; doc?: AnalyticsDocument; load?: LoadClient } = {},
): Analytics {
  let client: Promise<AnalyticsClient | null> | null = null;
  let started = false;
  const track = (event: AnalyticsEvent, properties?: EventProperties): void => {
    start();
    void client?.then((loaded) => loaded?.capture(event, properties));
  };
  function start(): void {
    const win: AnalyticsWindow | undefined = deps.win ?? globalThis.window;
    const doc: AnalyticsDocument | undefined = deps.doc ?? globalThis.document;
    const load = deps.load ?? loadPostHog;
    if (started) return;
    started = true;
    if (!win || !doc || !analyticsAllowed(win)) return;
    client = visible(doc)
      .then(() => load({ token: POSTHOG_TOKEN, beforeSend: withoutPrivateUrlParts }))
      .then((loaded) => {
        loaded.capture("$pageview");
        return loaded;
      })
      .catch(() => null);
    doc.addEventListener(
      "click",
      (click) => {
        try {
          const tracked = clickEvent(click, win.location.origin);
          if (tracked) track(tracked.event, tracked.properties);
        } catch {}
      },
      { passive: true, capture: true },
    );
  }
  return { start, track };
}

const site = createAnalytics();
export const startAnalytics = (): void => site.start();
export const track = (event: AnalyticsEvent, properties?: EventProperties): void =>
  site.track(event, properties);

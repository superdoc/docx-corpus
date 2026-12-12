export interface GrowthLocation {
  hostname: string;
  origin: string;
  pathname: string;
}

export interface GrowthNavigator {
  globalPrivacyControl?: boolean;
  doNotTrack?: string | null;
}

export type CtaPayload = Readonly<Record<string, string>>;

export interface GrowthWindow {
  location: GrowthLocation;
  navigator: GrowthNavigator;
  doNotTrack?: string | null;
  superdocAnalyticsOptOut?: boolean;
  gtag?: (command: "event", eventName: string, params: CtaPayload) => void;
}

export interface GrowthElement {
  closest(selectors: string): GrowthElement | null;
  getAttribute(qualifiedName: string): string | null;
}

export interface GrowthClick {
  button: number;
  target: { closest?(selectors: string): GrowthElement | null } | null;
}

export type GrowthClickListener = (event: GrowthClick) => void;

export interface GrowthDocument {
  addEventListener(
    type: "click",
    listener: GrowthClickListener,
    options?: { passive?: boolean; capture?: boolean },
  ): void;
  removeEventListener(type: "click", listener: GrowthClickListener, capture?: boolean): void;
}

export interface CtaInput {
  sourceProject: string;
  measurementId: string;
  destination: string;
  placement: string;
}

export interface InstallInput {
  sourceProject: string;
  measurementId: string;
  win?: GrowthWindow;
  doc?: GrowthDocument;
}

const PROJECTS = new Map([
  ["homepage", ["superdoc.dev", "www.superdoc.dev"]],
  ["ooxml_dev", ["ooxml.dev", "www.ooxml.dev"]],
  ["docx_tools", ["docx.tools", "www.docx.tools"]],
  ["docx_corpus", ["docxcorp.us", "www.docxcorp.us"]],
  ["docs", ["docs.superdoc.dev"]],
]);
const PLACEMENTS = new Set(["header", "footer", "hero", "content", "pricing"]);
const INSTALLED = new WeakMap<GrowthDocument, GrowthClickListener>();

export function analyticsAllowed(win: GrowthWindow | undefined, sourceProject: string): boolean {
  return Boolean(
    PROJECTS.get(sourceProject)?.includes(win?.location?.hostname ?? "") &&
    typeof win?.gtag === "function" &&
    win?.navigator?.globalPrivacyControl !== true &&
    ![win?.navigator?.doNotTrack, win?.doNotTrack].some((value) =>
      ["1", "yes"].includes(String(value).trim().toLowerCase()),
    ) &&
    win?.superdocAnalyticsOptOut !== true &&
    !/^\/(account|checkout|trial|sign-in|sign-up)(?:\/|$)/.test(win?.location?.pathname ?? ""),
  );
}

export function classifyDestination(href: string, origin: string): string | null {
  let url: URL;
  try {
    url = new URL(href, origin);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port) return null;
  if (url.hostname === "docs.superdoc.dev")
    return [
      "/quickstart",
      "/getting-started",
      "/getting-started/quickstart",
      "/editor/quickstart",
    ].includes(url.pathname.replace(/\/+$/, "") || "/")
      ? "quickstart"
      : "docs";
  if (!["superdoc.dev", "www.superdoc.dev"].includes(url.hostname)) return null;
  if (url.hash === "#pricing" || url.pathname === "/pricing") return "pricing";
  if (url.pathname === "/business-signup") return "signup";
  if (url.pathname === "/" && !url.hash) return "superdoc_home";
  return null;
}

export function ctaPayload({
  sourceProject,
  measurementId,
  destination,
  placement,
}: CtaInput): CtaPayload | null {
  const hosts = PROJECTS.get(sourceProject);
  if (
    !hosts ||
    !/^G-[A-Z0-9]+$/.test(measurementId ?? "") ||
    !["superdoc_home", "docs", "quickstart", "pricing", "signup"].includes(destination) ||
    !PLACEMENTS.has(placement)
  )
    return null;
  const [canonicalHost] = hosts;
  if (!canonicalHost) throw new Error(`No canonical host for ${sourceProject}`);
  return Object.freeze({
    send_to: measurementId,
    event_version: "growth-v1",
    source_project: sourceProject,
    destination,
    placement,
    page_location: `https://${canonicalHost}/`,
    page_title: `SuperDoc / ${sourceProject}`,
    page_referrer: "",
  });
}

export function installGrowthAttribution({
  sourceProject,
  measurementId,
  win = globalThis.window,
  doc = globalThis.document,
}: Partial<InstallInput> = {}): () => void {
  if (
    !win ||
    !doc ||
    sourceProject === undefined ||
    !PROJECTS.has(sourceProject) ||
    measurementId === undefined ||
    !/^G-[A-Z0-9]+$/.test(measurementId)
  )
    return () => {};
  if (INSTALLED.has(doc)) return () => {};
  const click: GrowthClickListener = (event) => {
    try {
      if (!analyticsAllowed(win, sourceProject) || event.button > 0) return;
      const anchor = event.target?.closest?.("a[href]");
      if (!anchor) return;
      const href = anchor.getAttribute("href");
      if (href === null) return;
      const destination = classifyDestination(href, win.location.origin);
      if (!destination) return;
      if (sourceProject === "homepage" && destination === "superdoc_home") return;
      if (sourceProject === "docs" && ["docs", "quickstart"].includes(destination)) return;
      const explicit = anchor
        .closest("[data-growth-placement]")
        ?.getAttribute("data-growth-placement");
      const placement =
        explicit && PLACEMENTS.has(explicit)
          ? explicit
          : anchor.closest("footer")
            ? "footer"
            : anchor.closest("header, nav")
              ? "header"
              : "content";
      const payload = ctaPayload({ sourceProject, measurementId, destination, placement });
      if (payload) win.gtag?.("event", "superdoc_cta_clicked", payload);
    } catch {}
  };
  doc.addEventListener("click", click, { passive: true, capture: true });
  INSTALLED.set(doc, click);
  return () => {
    if (INSTALLED.get(doc) === click) {
      doc.removeEventListener("click", click, true);
      INSTALLED.delete(doc);
    }
  };
}

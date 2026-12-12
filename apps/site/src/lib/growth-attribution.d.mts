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

export function analyticsAllowed(win: GrowthWindow | undefined, sourceProject: string): boolean;
export function classifyDestination(href: string, origin: string): string | null;
export function ctaPayload(input: CtaInput): CtaPayload | null;
export function installGrowthAttribution(input: InstallInput): () => void;

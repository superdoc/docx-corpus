export const ACCOUNT_STORAGE_KEY = "docxcorpus:account";
export const ACCOUNT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const ACCOUNT_CHANGE_EVENT = "docxcorpus:account-change";

export interface AccountBadge {
  initials: string;
  imageUrl: string | null;
  expiresAt: number;
}

export interface BadgeSource {
  firstName: string | null;
  lastName: string | null;
  hasImage: boolean;
  imageUrl: string;
  primaryEmailAddress: { emailAddress: string } | null;
}

function firstLetter(value: string | null | undefined): string {
  const [letter] = Array.from(value?.trim() ?? "");
  return letter?.toLocaleUpperCase() ?? "";
}

export function initialsOf(user: BadgeSource): string {
  const fromName = firstLetter(user.firstName) + firstLetter(user.lastName);
  return fromName || firstLetter(user.primaryEmailAddress?.emailAddress) || "?";
}

function avatarUrl(user: BadgeSource): string | null {
  if (!user.hasImage) return null;
  try {
    const url = new URL(user.imageUrl);
    if (url.protocol !== "https:") return null;
    url.searchParams.set("width", "60");
    url.searchParams.set("height", "60");
    url.searchParams.set("fit", "crop");
    return url.href;
  } catch {
    return null;
  }
}

export async function clerkCookieSuffix(publishableKey: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(publishableKey));
  return btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .slice(0, 8);
}

export interface HeaderAccountConfig {
  storageKey: string;
  changeEvent: string;
  maxAge: number;
  suffixedCookie: string | null;
}

export function runHeaderAccount(config: HeaderAccountConfig): void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let unsaved: unknown = null;
  function hasSession(): boolean {
    const cookies = new Map<string, string>();
    for (const part of document.cookie.split(";")) {
      const separator = part.indexOf("=");
      const name = part.slice(0, separator).trim();
      if (separator > 0 && !cookies.has(name)) cookies.set(name, part.slice(separator + 1).trim());
    }
    const clientUat =
      (config.suffixedCookie && cookies.get(config.suffixedCookie)) || cookies.get("__client_uat");
    return Number.parseInt(clientUat || "0", 10) > 0;
  }
  function isBadge(value: unknown, now: number): value is AccountBadge {
    return (
      typeof value === "object" &&
      value !== null &&
      "initials" in value &&
      typeof value.initials === "string" &&
      value.initials.length > 0 &&
      value.initials.length <= 4 &&
      "imageUrl" in value &&
      (value.imageUrl === null ||
        (typeof value.imageUrl === "string" && value.imageUrl.startsWith("https://"))) &&
      "expiresAt" in value &&
      typeof value.expiresAt === "number" &&
      value.expiresAt > now &&
      value.expiresAt - now <= config.maxAge
    );
  }
  function readStoredBadge(): AccountBadge | null {
    let stored: string | null = null;
    try {
      stored = localStorage.getItem(config.storageKey);
    } catch {
      return null;
    }
    if (stored === null) return null;
    let value: unknown = null;
    try {
      value = JSON.parse(stored);
    } catch {
      value = null;
    }
    if (isBadge(value, Date.now()) && hasSession()) return value;
    try {
      localStorage.removeItem(config.storageKey);
    } catch {
      return null;
    }
    return null;
  }
  function readBadge(): AccountBadge | null {
    const stored = readStoredBadge();
    if (stored !== null) return stored;
    return isBadge(unsaved, Date.now()) && hasSession() ? unsaved : null;
  }
  function render(): void {
    clearTimeout(timer);
    const badge = readBadge();
    document.documentElement.classList.toggle("signed-in", badge !== null);
    if (badge === null) return;
    for (const link of document.querySelectorAll(".account-button")) {
      const initials = link.querySelector(".account-initials");
      if (initials) initials.textContent = badge.initials;
      const image = link.querySelector("img");
      if (!image) continue;
      image.onerror = () => image.removeAttribute("src");
      if (badge.imageUrl) image.src = badge.imageUrl;
      else image.removeAttribute("src");
    }
    timer = setTimeout(render, badge.expiresAt - Date.now());
  }
  render();
  if (document.readyState === "loading") {
    const header = new MutationObserver(() => {
      if (!document.querySelector(".account-button img")) return;
      header.disconnect();
      render();
    });
    header.observe(document, { childList: true, subtree: true });
    document.addEventListener(
      "readystatechange",
      () => {
        header.disconnect();
        render();
      },
      { once: true },
    );
  }
  window.addEventListener(config.changeEvent, (event) => {
    unsaved = event instanceof CustomEvent ? event.detail : null;
    render();
  });
  window.addEventListener("storage", (event) => {
    if (event.key === config.storageKey || event.key === null) render();
  });
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) render();
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") render();
  });
}

function changeStorage(action: (storage: Storage) => void, unsaved: AccountBadge | null): void {
  let detail: AccountBadge | null = null;
  try {
    action(localStorage);
  } catch {
    detail = unsaved;
  }
  window.dispatchEvent(new CustomEvent(ACCOUNT_CHANGE_EVENT, { detail }));
}

export function badgeExpiry(now: number, sessionExpiresAt: Date | undefined): number {
  const limit = now + ACCOUNT_MAX_AGE_MS;
  const session = sessionExpiresAt?.getTime();
  return session !== undefined && Number.isFinite(session) ? Math.min(session, limit) : limit;
}

export function saveAccount(user: BadgeSource, sessionExpiresAt?: Date): void {
  const badge = {
    initials: initialsOf(user),
    imageUrl: avatarUrl(user),
    expiresAt: badgeExpiry(Date.now(), sessionExpiresAt),
  };
  changeStorage((storage) => storage.setItem(ACCOUNT_STORAGE_KEY, JSON.stringify(badge)), badge);
}

export function clearAccount(): void {
  changeStorage((storage) => storage.removeItem(ACCOUNT_STORAGE_KEY), null);
}

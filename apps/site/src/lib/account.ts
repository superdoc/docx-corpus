export const ACCOUNT_STORAGE_KEY = "docxcorpus:account";
export const ACCOUNT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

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

function withStorage(action: (storage: Storage) => void): void {
  try {
    action(localStorage);
  } catch {
    return;
  }
}

export function badgeExpiry(now: number, sessionExpiresAt: Date | undefined): number {
  const limit = now + ACCOUNT_MAX_AGE_MS;
  const session = sessionExpiresAt?.getTime();
  return session !== undefined && Number.isFinite(session) ? Math.min(session, limit) : limit;
}

export function saveAccount(user: BadgeSource, sessionExpiresAt?: Date): AccountBadge {
  const badge = {
    initials: initialsOf(user),
    imageUrl: avatarUrl(user),
    expiresAt: badgeExpiry(Date.now(), sessionExpiresAt),
  };
  withStorage((storage) => storage.setItem(ACCOUNT_STORAGE_KEY, JSON.stringify(badge)));
  return badge;
}

export function clearAccount(): void {
  withStorage((storage) => storage.removeItem(ACCOUNT_STORAGE_KEY));
}

export function showAccount(badge: AccountBadge | null): void {
  document.documentElement.classList.toggle("signed-in", badge !== null);
  if (!badge) return;
  for (const link of document.querySelectorAll(".account-button")) {
    const initials = link.querySelector(".account-initials");
    if (initials) initials.textContent = badge.initials;
    const image = link.querySelector("img");
    if (!image) continue;
    image.onerror = () => image.removeAttribute("src");
    if (badge.imageUrl) image.src = badge.imageUrl;
    else image.removeAttribute("src");
  }
}

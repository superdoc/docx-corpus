import { ACCOUNT_CHANGE_EVENT, clearAccount } from "./account";

export const SIGN_OUT_FAILED = "Couldn't sign out. Check your connection and try again.";

export interface MenuButton extends EventTarget {
  setAttribute(name: string, value: string): void;
  focus(): void;
}

export interface MenuPanel extends EventTarget {
  hidden: boolean | string;
}

export interface SignOutButton extends EventTarget {
  textContent: string | null;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
}

export interface AccountMenuParts {
  root: EventTarget & { contains(other: Node | null): boolean };
  button: MenuButton;
  panel: MenuPanel;
  links: Iterable<EventTarget>;
  signOut: SignOutButton;
  status: { textContent: string | null };
  signedIn: () => boolean;
  afterSignOut: () => void;
}

export interface SignOutClient {
  signOut(afterSignOut: () => void): Promise<void>;
}

export async function signOutEverywhere(
  publishableKey: string | undefined,
  load: (publishableKey: string) => Promise<SignOutClient>,
): Promise<void> {
  if (publishableKey) {
    const clerk = await load(publishableKey);
    await clerk.signOut(() => undefined);
  }
  clearAccount();
}

function isInside(parts: AccountMenuParts, target: unknown): boolean {
  return target instanceof Node && parts.root.contains(target);
}

export function setupAccountMenu(parts: AccountMenuParts, signOut: () => Promise<void>): void {
  const { button, panel, status } = parts;
  const label = parts.signOut.textContent;
  let busy = false;
  let open = false;

  function setOpen(next: boolean): void {
    open = next;
    panel.hidden = !next;
    button.setAttribute("aria-expanded", String(next));
  }

  function close(returnFocus: boolean): void {
    if (!open) return;
    setOpen(false);
    if (returnFocus) button.focus();
  }

  button.addEventListener("click", () => setOpen(!open));

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && open) close(true);
  });

  document.addEventListener("click", (event) => {
    if (!isInside(parts, event.target)) close(false);
  });

  parts.root.addEventListener("focusout", (event) => {
    const next = "relatedTarget" in event ? event.relatedTarget : null;
    if (next !== null && !isInside(parts, next)) close(false);
  });

  for (const link of parts.links) link.addEventListener("click", () => close(false));

  const syncWithAccount = (): void => {
    if (!parts.signedIn()) close(false);
  };
  window.addEventListener(ACCOUNT_CHANGE_EVENT, syncWithAccount);
  window.addEventListener("storage", syncWithAccount);
  document.addEventListener("visibilitychange", syncWithAccount);
  window.addEventListener("pageshow", () => close(false));

  parts.signOut.addEventListener("click", async () => {
    if (busy) return;
    busy = true;
    status.textContent = "";
    parts.signOut.textContent = "Signing out…";
    parts.signOut.setAttribute("aria-disabled", "true");
    try {
      await signOut();
      close(false);
      parts.afterSignOut();
    } catch {
      setOpen(true);
      status.textContent = SIGN_OUT_FAILED;
    } finally {
      busy = false;
      parts.signOut.textContent = label;
      parts.signOut.removeAttribute("aria-disabled");
    }
  });
}

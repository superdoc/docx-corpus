import { beforeEach, expect, test } from "bun:test";
import { ACCOUNT_CHANGE_EVENT, ACCOUNT_STORAGE_KEY } from "../apps/site/src/lib/account.ts";
import {
  SIGN_OUT_FAILED,
  type SignOutClient,
  setupAccountMenu,
  signOutEverywhere,
} from "../apps/site/src/lib/account-menu.ts";

class FakeNode extends EventTarget {
  children: FakeNode[] = [];
  hidden = false;
  textContent: string | null = "";
  focused = 0;
  attributes = new Map<string, string>();
  constructor(...children: FakeNode[]) {
    super();
    this.children = children;
  }
  contains(other: unknown): boolean {
    return other === this || this.children.some((child) => child.contains(other));
  }
  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }
  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }
  focus(): void {
    this.focused += 1;
  }
}

class FakeStorage {
  items = new Map<string, string>();
  getItem(key: string): string | null {
    return this.items.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.items.set(key, value);
  }
  removeItem(key: string): void {
    this.items.delete(key);
  }
}

function install(name: string, value: unknown): void {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}

function deferred(): { promise: Promise<void>; resolve: () => void; reject: () => void } {
  let resolve = (): void => undefined;
  let reject = (): void => undefined;
  const promise = new Promise<void>((done, fail) => {
    resolve = () => done();
    reject = () => fail(new Error("network"));
  });
  return { promise, resolve, reject };
}

let page = new EventTarget();
let win = new EventTarget();
let storage = new FakeStorage();

beforeEach(() => {
  page = new EventTarget();
  win = new EventTarget();
  storage = new FakeStorage();
  install("Node", FakeNode);
  install("document", page);
  install("window", win);
  install("localStorage", storage);
});

function menu(signOut: () => Promise<void> = async () => undefined) {
  const button = new FakeNode();
  const yourKeys = new FakeNode();
  const answers = new FakeNode();
  const signOutButton = new FakeNode();
  signOutButton.textContent = "Sign out";
  const status = new FakeNode();
  const panel = new FakeNode(yourKeys, answers, signOutButton, status);
  panel.hidden = true;
  const root = new FakeNode(button, panel);
  const outside = new FakeNode();
  const signInLink = new FakeNode();
  const state = { signedIn: true };
  setupAccountMenu(
    {
      root,
      button,
      panel,
      links: [yourKeys, answers],
      signOut: signOutButton,
      status,
      signedIn: () => state.signedIn,
      afterSignOut: () => signInLink.focus(),
    },
    signOut,
  );
  return {
    button,
    panel,
    yourKeys,
    answers,
    signOutButton,
    status,
    root,
    outside,
    signInLink,
    state,
    expanded: () => button.attributes.get("aria-expanded"),
  };
}

function clickOn(target: FakeNode): void {
  target.dispatchEvent(new Event("click"));
  const event = new Event("click");
  Object.defineProperty(event, "target", { value: target });
  page.dispatchEvent(event);
}

function key(name: string): void {
  page.dispatchEvent(Object.assign(new Event("keydown"), { key: name }));
}

function focusOut(root: FakeNode, relatedTarget: unknown): void {
  root.dispatchEvent(Object.assign(new Event("focusout"), { relatedTarget }));
}

test("the button opens and closes the menu and reports its state", () => {
  const m = menu();
  expect(m.panel.hidden).toBe(true);
  clickOn(m.button);
  expect(m.panel.hidden).toBe(false);
  expect(m.expanded()).toBe("true");
  clickOn(m.button);
  expect(m.panel.hidden).toBe(true);
  expect(m.expanded()).toBe("false");
});

test("Escape closes an open menu and returns focus to the button", () => {
  const m = menu();
  key("Escape");
  expect(m.button.focused).toBe(0);
  clickOn(m.button);
  key("Enter");
  expect(m.panel.hidden).toBe(false);
  key("Escape");
  expect(m.panel.hidden).toBe(true);
  expect(m.expanded()).toBe("false");
  expect(m.button.focused).toBe(1);
});

test("a click outside closes the menu, a click inside keeps it open", () => {
  const m = menu();
  clickOn(m.button);
  clickOn(m.status);
  expect(m.panel.hidden).toBe(false);
  clickOn(m.outside);
  expect(m.panel.hidden).toBe(true);
  expect(m.button.focused).toBe(0);
  clickOn(m.button);
  page.dispatchEvent(new Event("click"));
  expect(m.panel.hidden).toBe(true);
});

test("tabbing out of the menu closes it, moving within it does not", () => {
  const m = menu();
  clickOn(m.button);
  focusOut(m.root, m.yourKeys);
  focusOut(m.root, null);
  expect(m.panel.hidden).toBe(false);
  focusOut(m.root, m.outside);
  expect(m.panel.hidden).toBe(true);
  expect(m.button.focused).toBe(0);
});

test("choosing a link closes the menu", () => {
  const m = menu();
  for (const link of [m.yourKeys, m.answers]) {
    clickOn(m.button);
    clickOn(link);
    expect(m.panel.hidden).toBe(true);
  }
});

test("the menu closes when the account goes away and on back/forward restores", () => {
  const m = menu();
  clickOn(m.button);
  win.dispatchEvent(new Event(ACCOUNT_CHANGE_EVENT));
  expect(m.panel.hidden).toBe(false);
  m.state.signedIn = false;
  win.dispatchEvent(new Event("storage"));
  expect(m.panel.hidden).toBe(true);
  m.state.signedIn = true;
  clickOn(m.button);
  win.dispatchEvent(new Event("pageshow"));
  expect(m.panel.hidden).toBe(true);
  clickOn(m.button);
  page.dispatchEvent(new Event("visibilitychange"));
  expect(m.panel.hidden).toBe(false);
  m.state.signedIn = false;
  page.dispatchEvent(new Event("visibilitychange"));
  expect(m.panel.hidden).toBe(true);
});

test("signing out shows progress, closes the menu and hands focus on", async () => {
  const pending = deferred();
  const m = menu(() => pending.promise);
  clickOn(m.button);
  clickOn(m.signOutButton);
  expect(m.signOutButton.textContent).toBe("Signing out…");
  expect(m.signOutButton.attributes.get("aria-disabled")).toBe("true");
  clickOn(m.signOutButton);
  pending.resolve();
  await pending.promise;
  await Bun.sleep(0);
  expect(m.panel.hidden).toBe(true);
  expect(m.signInLink.focused).toBe(1);
  expect(m.signOutButton.textContent).toBe("Sign out");
  expect(m.signOutButton.attributes.has("aria-disabled")).toBe(false);
  expect(m.status.textContent).toBe("");
});

test("a failed sign-out keeps the menu open with a message, and can be retried", async () => {
  let attempts = 0;
  const m = menu(async () => {
    attempts += 1;
    if (attempts === 1) throw new Error("network");
  });
  clickOn(m.button);
  clickOn(m.signOutButton);
  await Bun.sleep(0);
  expect(m.panel.hidden).toBe(false);
  expect(m.status.textContent).toBe(SIGN_OUT_FAILED);
  expect(m.signOutButton.textContent).toBe("Sign out");
  expect(m.signInLink.focused).toBe(0);
  clickOn(m.signOutButton);
  expect(m.status.textContent).toBe("");
  await Bun.sleep(0);
  expect(attempts).toBe(2);
  expect(m.panel.hidden).toBe(true);
});

test("a sign-out that fails after the menu was closed reopens it to say why", async () => {
  const pending = deferred();
  const m = menu(() => pending.promise);
  clickOn(m.button);
  clickOn(m.signOutButton);
  key("Escape");
  expect(m.panel.hidden).toBe(true);
  pending.reject();
  await pending.promise.catch(() => undefined);
  await Bun.sleep(0);
  expect(m.panel.hidden).toBe(false);
  expect(m.expanded()).toBe("true");
  expect(m.status.textContent).toBe(SIGN_OUT_FAILED);
});

function client(fail = false): SignOutClient & { calls: number; navigated: boolean } {
  return {
    calls: 0,
    navigated: false,
    async signOut(afterSignOut) {
      this.calls += 1;
      if (fail) throw new Error("network");
      if (typeof afterSignOut === "function") afterSignOut();
      else this.navigated = true;
    },
  };
}

test("signing out ends the Clerk session without leaving the page, then forgets the badge", async () => {
  storage.setItem(ACCOUNT_STORAGE_KEY, "{}");
  const clerk = client();
  const keys: string[] = [];
  let changes = 0;
  win.addEventListener(ACCOUNT_CHANGE_EVENT, () => (changes += 1));
  await signOutEverywhere("pk_test_abc", async (key) => {
    keys.push(key);
    return clerk;
  });
  expect(keys).toEqual(["pk_test_abc"]);
  expect(clerk.calls).toBe(1);
  expect(clerk.navigated).toBe(false);
  expect(storage.getItem(ACCOUNT_STORAGE_KEY)).toBeNull();
  expect(changes).toBe(1);
});

test("a sign-out that fails to load Clerk or end the session keeps the badge", async () => {
  storage.setItem(ACCOUNT_STORAGE_KEY, "{}");
  const failing = client(true);
  await expect(signOutEverywhere("pk_test_abc", async () => failing)).rejects.toThrow("network");
  await expect(
    signOutEverywhere("pk_test_abc", () => Promise.reject(new Error("Clerk failed to load"))),
  ).rejects.toThrow("Clerk failed to load");
  expect(storage.getItem(ACCOUNT_STORAGE_KEY)).toBe("{}");
});

test("a build without Clerk only forgets the header badge", async () => {
  storage.setItem(ACCOUNT_STORAGE_KEY, "{}");
  let loads = 0;
  await signOutEverywhere(undefined, async () => {
    loads += 1;
    return client();
  });
  expect(loads).toBe(0);
  expect(storage.getItem(ACCOUNT_STORAGE_KEY)).toBeNull();
});

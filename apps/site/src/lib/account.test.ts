import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  ACCOUNT_CHANGE_EVENT,
  ACCOUNT_MAX_AGE_MS,
  ACCOUNT_STORAGE_KEY,
  type BadgeSource,
  badgeExpiry,
  clearAccount,
  clerkCookieSuffix,
  initialsOf,
  runHeaderAccount,
  saveAccount,
} from "./account.ts";

const OWN_COOKIE = "__client_uat_abcd1234";
const HOUR = 60 * 60 * 1000;

class FakeImage {
  src: string | undefined;
  onerror: (() => void) | null = null;
  removeAttribute(name: string): void {
    if (name === "src") this.src = undefined;
  }
}

class FakeLink {
  initials: { textContent: string } | null = { textContent: "" };
  image: FakeImage | null = new FakeImage();
  querySelector(selector: string): unknown {
    if (selector === ".account-initials") return this.initials;
    if (selector === "img") return this.image;
    return null;
  }
}

class FakeDocument extends EventTarget {
  cookie = "";
  readyState = "complete";
  visibilityState = "visible";
  classes = new Set<string>();
  links = [new FakeLink()];
  documentElement = {
    classList: {
      toggle: (name: string, force: boolean) => {
        if (force) this.classes.add(name);
        else this.classes.delete(name);
        return force;
      },
    },
  };
  querySelectorAll(selector: string): FakeLink[] {
    return selector === ".account-button" ? this.links : [];
  }
  querySelector(selector: string): FakeImage | null {
    return selector === ".account-button img" ? (this.links[0]?.image ?? null) : null;
  }
  get signedIn(): boolean {
    return this.classes.has("signed-in");
  }
}

class FakeStorage {
  items = new Map<string, string>();
  blocked = false;
  readOnly = false;
  getItem(key: string): string | null {
    if (this.blocked) throw new Error("SecurityError");
    return this.items.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    if (this.blocked) throw new Error("SecurityError");
    this.items.set(key, value);
  }
  removeItem(key: string): void {
    if (this.blocked || this.readOnly) throw new Error("SecurityError");
    this.items.delete(key);
  }
}

class FakeMutationObserver {
  static watching = new Set<FakeMutationObserver>();
  constructor(private readonly callback: () => void) {}
  observe(): void {
    FakeMutationObserver.watching.add(this);
  }
  disconnect(): void {
    FakeMutationObserver.watching.delete(this);
  }
  static parse(): void {
    for (const observer of FakeMutationObserver.watching) observer.callback();
  }
}

let page = new FakeDocument();
let storage = new FakeStorage();
let win = new EventTarget();

function install(name: string, value: unknown): void {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}

beforeEach(() => {
  page = new FakeDocument();
  storage = new FakeStorage();
  win = new EventTarget();
  install("window", win);
  install("document", page);
  install("localStorage", storage);
  install("MutationObserver", FakeMutationObserver);
  FakeMutationObserver.watching.clear();
});

afterEach(() => {
  storage.blocked = false;
  storage.items.clear();
  win.dispatchEvent(new Event(ACCOUNT_CHANGE_EVENT));
});

function start(suffixedCookie: string | null = OWN_COOKIE): void {
  runHeaderAccount({
    storageKey: ACCOUNT_STORAGE_KEY,
    changeEvent: ACCOUNT_CHANGE_EVENT,
    maxAge: ACCOUNT_MAX_AGE_MS,
    suffixedCookie,
  });
}

function store(badge: Record<string, unknown>): void {
  storage.items.set(
    ACCOUNT_STORAGE_KEY,
    JSON.stringify({ initials: "AL", imageUrl: null, expiresAt: Date.now() + HOUR, ...badge }),
  );
}

const live = () => String(Math.floor(Date.now() / 1000));
const stored = () => storage.items.get(ACCOUNT_STORAGE_KEY);
const link = () => page.links[0] ?? new FakeLink();

const ada: BadgeSource = {
  firstName: "ada",
  lastName: "Lovelace",
  hasImage: true,
  imageUrl: "https://img.clerk.com/abc",
  primaryEmailAddress: { emailAddress: "ada@example.com" },
};

test("the cookie suffix matches the one Clerk derives from the publishable key", async () => {
  expect(await clerkCookieSuffix("pk_live_ZmFrZS1jbGVyay10ZXN0LmNsZXJrLmFjY291bnRzLmRldiQ=")).toBe(
    "qReyu04C",
  );
  expect(await clerkCookieSuffix("pk_test_Y2xlcmsuY2xlcmsuZGV2JA")).toBe("QvfNY2dr");
  expect(
    await clerkCookieSuffix("pk_test_ZW5vdWdoLWFscGFjYS04Mi5jbGVyay5hY2NvdW50cy5sY2xjbGVyay5jb20k"),
  ).toBe("jtYvyt_H");
  expect(
    await clerkCookieSuffix("pk_test_eHh4eHh4LXhhYWFhYS1hYS5jbGVyay5hY2NvdW50cy5sY2xjbGVyay5jb20k"),
  ).toBe("tZJdb-5s");
});

test("the header badge expires with the Clerk session, and within 7 days at most", () => {
  const now = Date.UTC(2026, 0, 1);
  const day = 24 * HOUR;
  expect(badgeExpiry(now, new Date(now + 2 * day))).toBe(now + 2 * day);
  expect(badgeExpiry(now, new Date(now + 30 * day))).toBe(now + ACCOUNT_MAX_AGE_MS);
  expect(badgeExpiry(now, undefined)).toBe(now + ACCOUNT_MAX_AGE_MS);
  expect(badgeExpiry(now, new Date(Number.NaN))).toBe(now + ACCOUNT_MAX_AGE_MS);
});

test("initials come from the name, then the email, then a placeholder", () => {
  expect(initialsOf(ada)).toBe("AL");
  expect(initialsOf({ ...ada, firstName: " ", lastName: null })).toBe("A");
  expect(initialsOf({ ...ada, firstName: null, lastName: "émile" })).toBe("É");
  expect(initialsOf({ ...ada, firstName: "😀x", lastName: null })).toBe("😀");
  expect(initialsOf({ ...ada, firstName: null, lastName: null, primaryEmailAddress: null })).toBe(
    "?",
  );
});

test("saving stores only initials, a resized https avatar and the expiry", () => {
  const expires = new Date(Date.now() + HOUR);
  saveAccount(ada, expires);
  expect(JSON.parse(stored() ?? "null")).toEqual({
    initials: "AL",
    imageUrl: "https://img.clerk.com/abc?width=60&height=60&fit=crop",
    expiresAt: expires.getTime(),
  });
  for (const user of [
    { ...ada, hasImage: false },
    { ...ada, imageUrl: "http://img.clerk.com/abc" },
    { ...ada, imageUrl: "not a url" },
  ]) {
    saveAccount(user, expires);
    expect(JSON.parse(stored() ?? "null")).toMatchObject({ imageUrl: null });
  }
});

test("saving and clearing update a header that is already on the page", () => {
  page.cookie = `${OWN_COOKIE}=${live()}`;
  start();
  expect(page.signedIn).toBe(false);
  saveAccount(ada, new Date(Date.now() + HOUR));
  expect(page.signedIn).toBe(true);
  expect(link().initials?.textContent).toBe("AL");
  expect(link().image?.src).toBe("https://img.clerk.com/abc?width=60&height=60&fit=crop");
  clearAccount();
  expect(page.signedIn).toBe(false);
  expect(stored()).toBeUndefined();
});

test("blocked storage leaves the default header and doesn't throw", () => {
  page.cookie = `${OWN_COOKIE}=${live()}`;
  storage.blocked = true;
  expect(() => start()).not.toThrow();
  expect(() => saveAccount(ada)).not.toThrow();
  expect(() => clearAccount()).not.toThrow();
  expect(page.signedIn).toBe(false);
  storage.blocked = false;
  store({});
  storage.blocked = true;
  expect(() => win.dispatchEvent(new Event(ACCOUNT_CHANGE_EVENT))).not.toThrow();
  expect(page.signedIn).toBe(false);
});

test("a signed-in account still shows when its badge can't be stored", () => {
  page.cookie = `${OWN_COOKIE}=${live()}`;
  start();
  storage.blocked = true;
  saveAccount(ada, new Date(Date.now() + HOUR));
  expect(page.signedIn).toBe(true);
  expect(link().initials?.textContent).toBe("AL");
  page.dispatchEvent(new Event("visibilitychange"));
  expect(page.signedIn).toBe(true);
  page.cookie = `${OWN_COOKIE}=0`;
  page.dispatchEvent(new Event("visibilitychange"));
  expect(page.signedIn).toBe(false);
  page.cookie = `${OWN_COOKIE}=${live()}`;
  saveAccount(ada, new Date(Date.now() + HOUR));
  expect(page.signedIn).toBe(true);
  clearAccount();
  expect(page.signedIn).toBe(false);
});

test("a stored badge takes over from one that couldn't be stored", () => {
  page.cookie = `${OWN_COOKIE}=${live()}`;
  start();
  storage.blocked = true;
  saveAccount(ada);
  storage.blocked = false;
  saveAccount({ ...ada, firstName: "Grace", lastName: "Hopper" });
  expect(link().initials?.textContent).toBe("GH");
  storage.items.clear();
  win.dispatchEvent(Object.assign(new Event("storage"), { key: ACCOUNT_STORAGE_KEY }));
  expect(page.signedIn).toBe(false);
});

test("a stale badge that can't be removed still hides the account", () => {
  store({ expiresAt: Date.now() - 1 });
  storage.readOnly = true;
  expect(() => start()).not.toThrow();
  expect(page.signedIn).toBe(false);
  storage.readOnly = false;
});

test.each([
  ["only the plain cookie, signed in", `__client_uat=${live()}`, OWN_COOKIE, true],
  [
    "this instance's cookie wins when it says signed out",
    `${OWN_COOKIE}=0; __client_uat=${live()}`,
    OWN_COOKIE,
    false,
  ],
  [
    "this instance's cookie wins when it says signed in",
    `__client_uat=0; ${OWN_COOKIE}=${live()}`,
    OWN_COOKIE,
    true,
  ],
  [
    "another instance's cookie is ignored",
    `__client_uat_zzzzzzzz=${live()}; __client_uat=0`,
    OWN_COOKIE,
    false,
  ],
  [
    "the first cookie with a name wins",
    `${OWN_COOKIE}=0; ${OWN_COOKIE}=${live()}`,
    OWN_COOKIE,
    false,
  ],
  [
    "a build without a Clerk key reads the plain cookie",
    `${OWN_COOKIE}=0; __client_uat=${live()}`,
    null,
    true,
  ],
  ["no cookie", "", OWN_COOKIE, false],
  ["a malformed cookie", "__client_uat; =5; other=1", OWN_COOKIE, false],
])("session cookie: %s", (_name, cookie, suffixedCookie, signedIn) => {
  page.cookie = cookie;
  store({});
  start(suffixedCookie);
  expect(page.signedIn).toBe(signedIn);
  expect(stored() !== undefined).toBe(signedIn);
});

test.each([
  ["expired", { expiresAt: Date.now() - 1 }],
  ["further away than 7 days", { expiresAt: Date.now() + ACCOUNT_MAX_AGE_MS + HOUR }],
  ["missing the expiry", { expiresAt: undefined, savedAt: Date.now() }],
  ["empty initials", { initials: "" }],
  ["initials too long to be initials", { initials: "<img src=x>" }],
  ["an http avatar", { imageUrl: "http://img.clerk.com/a" }],
  ["a javascript avatar", { imageUrl: "javascript:alert(1)" }],
])("a badge that is %s is dropped", (_name, badge) => {
  page.cookie = `${OWN_COOKIE}=${live()}`;
  store(badge);
  start();
  expect(page.signedIn).toBe(false);
  expect(stored()).toBeUndefined();
});

test.each([["{not json"], ["[1,2]"], ["42"], ["null"]])("stored value %s is dropped", (value) => {
  page.cookie = `${OWN_COOKIE}=${live()}`;
  storage.items.set(ACCOUNT_STORAGE_KEY, value);
  start();
  expect(page.signedIn).toBe(false);
  expect(stored()).toBeUndefined();
});

test("initials are set as text, the avatar falls back to initials when it fails", () => {
  page.cookie = `${OWN_COOKIE}=${live()}`;
  store({ initials: "<b>", imageUrl: "https://img.clerk.com/a" });
  start();
  expect(link().initials?.textContent).toBe("<b>");
  expect(link().image?.src).toBe("https://img.clerk.com/a");
  link().image?.onerror?.();
  expect(link().image?.src).toBeUndefined();
  store({ imageUrl: null });
  win.dispatchEvent(new Event(ACCOUNT_CHANGE_EVENT));
  expect(link().image?.src).toBeUndefined();
});

test("run from the page head, the account shows before the header exists and fills in as it is parsed", () => {
  page.cookie = `${OWN_COOKIE}=${live()}`;
  page.readyState = "loading";
  const header = page.links;
  page.links = [];
  store({ initials: "AL", imageUrl: "https://img.clerk.com/a" });
  start();
  expect(page.signedIn).toBe(true);
  FakeMutationObserver.parse();
  expect(FakeMutationObserver.watching.size).toBe(1);
  page.links = header;
  FakeMutationObserver.parse();
  expect(link().initials?.textContent).toBe("AL");
  expect(link().image?.src).toBe("https://img.clerk.com/a");
  expect(FakeMutationObserver.watching.size).toBe(0);
});

test("a header that never gets its avatar fills in once the page is parsed", () => {
  page.cookie = `${OWN_COOKIE}=${live()}`;
  page.readyState = "loading";
  link().image = null;
  const header = page.links;
  page.links = [];
  store({ initials: "AL" });
  start();
  page.links = header;
  FakeMutationObserver.parse();
  expect(link().initials?.textContent).toBe("");
  page.readyState = "interactive";
  page.dispatchEvent(new Event("readystatechange"));
  expect(link().initials?.textContent).toBe("AL");
  expect(FakeMutationObserver.watching.size).toBe(0);
  page.readyState = "complete";
  link().initials = { textContent: "" };
  page.dispatchEvent(new Event("readystatechange"));
  expect(link().initials?.textContent).toBe("");
});

test("a page that is already parsed doesn't wait for the header", () => {
  page.cookie = `${OWN_COOKIE}=${live()}`;
  store({});
  start();
  expect(FakeMutationObserver.watching.size).toBe(0);
  expect(link().initials?.textContent).toBe("AL");
});

test("a header without the avatar parts still shows the account", () => {
  page.cookie = `${OWN_COOKIE}=${live()}`;
  link().initials = null;
  link().image = null;
  store({});
  expect(() => start()).not.toThrow();
  expect(page.signedIn).toBe(true);
});

test("the account disappears when the badge expires in an open tab", async () => {
  page.cookie = `${OWN_COOKIE}=${live()}`;
  store({ expiresAt: Date.now() + 30 });
  start();
  expect(page.signedIn).toBe(true);
  await Bun.sleep(80);
  expect(page.signedIn).toBe(false);
  expect(stored()).toBeUndefined();
});

test("a tab that becomes visible again catches up", () => {
  page.cookie = `${OWN_COOKIE}=${live()}`;
  store({});
  start();
  page.cookie = `${OWN_COOKIE}=0`;
  page.visibilityState = "hidden";
  page.dispatchEvent(new Event("visibilitychange"));
  expect(page.signedIn).toBe(true);
  page.visibilityState = "visible";
  page.dispatchEvent(new Event("visibilitychange"));
  expect(page.signedIn).toBe(false);
});

test("other tabs and back/forward restores update the header", () => {
  page.cookie = `${OWN_COOKIE}=${live()}`;
  start();
  store({});
  win.dispatchEvent(Object.assign(new Event("storage"), { key: "something-else" }));
  expect(page.signedIn).toBe(false);
  win.dispatchEvent(Object.assign(new Event("storage"), { key: ACCOUNT_STORAGE_KEY }));
  expect(page.signedIn).toBe(true);
  storage.items.clear();
  win.dispatchEvent(Object.assign(new Event("storage"), { key: null }));
  expect(page.signedIn).toBe(false);
  store({});
  win.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: false }));
  expect(page.signedIn).toBe(false);
  win.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
  expect(page.signedIn).toBe(true);
});

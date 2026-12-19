import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  type Clerk,
  clerkErrors,
  completeOAuth,
  enabledOAuthStrategies,
  loadClerk,
  oauthReturnUrl,
  sendEmailCode,
  startOAuth,
} from "./clerk.ts";

class FakeScript extends EventTarget {
  async = false;
  crossOrigin = "";
  src = "";
  dataset: Record<string, string> = {};
  attached = true;
  remove(): void {
    this.attached = false;
  }
}

class FakeDocument {
  scripts: FakeScript[] = [];
  head = {
    appendChild: (script: FakeScript): void => {
      this.scripts.push(script);
    },
  };
  createElement(): FakeScript {
    return new FakeScript();
  }
  get attached(): FakeScript[] {
    return this.scripts.filter((script) => script.attached);
  }
}

interface Redirect {
  strategy: string;
  redirectUrl: string;
  redirectUrlComplete: string;
}

interface FakeClerk extends Clerk {
  loads: number;
  redirects: Redirect[];
  callbackParams: Record<string, string> | null;
  calls: string[];
  sessions: string[];
}

async function unexpectedCheck(): Promise<never> {
  throw new Error("Unexpected security check");
}

interface FakeOptions {
  failLoad?: boolean;
  stopAt?: keyof Parameters<Clerk["handleRedirectCallback"]>[0];
  account?: "existing" | "new" | "no-email-code" | "broken";
  finished?: boolean;
  challenges?: string[];
  challengeBeforeEmail?: boolean;
}

function fakeClerk(options: FakeOptions = {}): FakeClerk {
  const unused = (): Promise<never> => Promise.reject(new Error("not used"));
  const verification = { status: null, error: null };
  const signIn = {
    status: null,
    createdSessionId: null,
    supportedFirstFactors:
      options.account === "no-email-code"
        ? [{ strategy: "password" }]
        : [{ strategy: "email_code", emailAddressId: "idn_1" }],
    firstFactorVerification: verification,
    authenticateWithRedirect: async (params: Redirect): Promise<void> => {
      clerk.redirects.push(params);
    },
    create: async ({ identifier }: { identifier: string }) => {
      clerk.calls.push(`signIn.create ${identifier}`);
      if (options.account === "broken") throw new Error("offline");
      if (options.account === "new") {
        throw { errors: [{ code: "form_identifier_not_found", message: "Not found" }] };
      }
      return signIn;
    },
    prepareFirstFactor: async ({ emailAddressId }: { emailAddressId: string }) => {
      clerk.calls.push(`signIn.prepare ${emailAddressId}`);
      return signIn;
    },
    attemptFirstFactor: async ({ code }: { code: string }) => {
      clerk.calls.push(`signIn.attempt ${code}`);
      return {
        ...signIn,
        status: options.finished === false ? "needs_second_factor" : "complete",
        createdSessionId: options.finished === false ? null : "sess_in",
      };
    },
  };
  const challenges = [...(options.challenges ?? [])];
  let needsEmail = options.challengeBeforeEmail;
  const signUp: NonNullable<Clerk["client"]>["signUp"] = {
    status: null,
    createdSessionId: null,
    protectCheck: null,
    missingFields: [],
    reload: async () => {
      clerk.calls.push("signUp.reload");
      challenges.shift();
      return nextSignUp();
    },
    submitProtectCheck: async ({ proofToken }) => {
      clerk.calls.push(`signUp.proof ${proofToken}`);
      challenges.shift();
      return nextSignUp();
    },
    verifications: { externalAccount: verification },
    create: async ({ emailAddress }: { emailAddress: string }) => {
      clerk.calls.push(`signUp.create ${emailAddress}`);
      return needsEmail ? nextSignUp() : signUp;
    },
    prepareEmailAddressVerification: async () => {
      clerk.calls.push("signUp.prepare");
      return signUp;
    },
    attemptEmailAddressVerification: async ({ code }: { code: string }) => {
      clerk.calls.push(`signUp.attempt ${code}`);
      needsEmail = false;
      return nextSignUp();
    },
  };
  function nextSignUp() {
    const [token] = challenges;
    const complete = !token && !needsEmail && options.finished !== false;
    signUp.status = complete ? "complete" : "missing_requirements";
    signUp.createdSessionId = complete ? "sess_up" : null;
    signUp.missingFields = options.finished === false ? ["first_name"] : [];
    if (token) signUp.missingFields.push("protect_check");
    signUp.protectCheck = token
      ? { status: "pending", token, sdkUrl: "https://example.com/check.js" }
      : null;
    return signUp;
  }
  const clerk: FakeClerk = {
    loads: 0,
    redirects: [],
    callbackParams: null,
    calls: [],
    sessions: [],
    client: { signIn, signUp },
    async load() {
      clerk.loads += 1;
      if (options.failLoad) throw new Error("load failed");
    },
    async handleRedirectCallback(params, customNavigate) {
      clerk.callbackParams = { ...params };
      const stop = options.stopAt;
      if (stop === "signUpProtectCheckUrl" && challenges.length) nextSignUp();
      if (stop) await customNavigate(params[stop]);
    },
    async setActive({ session }) {
      clerk.sessions.push(session);
    },
    signOut: unused,
  };
  return clerk;
}

let page = new FakeDocument();
let win: { Clerk?: Clerk } = {};
let keyCount = 0;

function install(name: string, value: unknown): void {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}

function freshKey(): string {
  keyCount += 1;
  return `pk_test_${btoa(`clerk${keyCount}.example.com$`)}`;
}

const realFetch = globalThis.fetch;

afterEach(() => {
  install("fetch", realFetch);
});

beforeEach(() => {
  page = new FakeDocument();
  win = {};
  install("document", page);
  install("window", win);
});

function fire(script: FakeScript | undefined, type: "load" | "error"): void {
  if (!script) throw new Error("No script was added");
  script.dispatchEvent(new Event(type));
}

test("concurrent loads add one script and share one loaded Clerk", async () => {
  const key = freshKey();
  const first = loadClerk(key);
  const second = loadClerk(key);
  expect(page.scripts.length).toBe(1);
  const [script] = page.scripts;
  expect(script?.src).toBe(
    `https://clerk${keyCount}.example.com/npm/@clerk/clerk-js@6/dist/clerk.browser.js`,
  );
  expect(script?.dataset.clerkPublishableKey).toBe(key);
  const clerk = fakeClerk();
  win.Clerk = clerk;
  fire(script, "load");
  expect(await first).toBe(clerk);
  expect(await second).toBe(clerk);
  expect(await loadClerk(key)).toBe(clerk);
  expect(clerk.loads).toBe(1);
  expect(page.scripts.length).toBe(1);
});

test("a script that fails to load is removed and the next call tries again", async () => {
  const key = freshKey();
  const failed = loadClerk(key);
  fire(page.scripts[0], "error");
  await expect(failed).rejects.toThrow("Clerk failed to load");
  expect(page.attached.length).toBe(0);
  const retry = loadClerk(key);
  expect(page.scripts.length).toBe(2);
  const clerk = fakeClerk();
  win.Clerk = clerk;
  fire(page.scripts[1], "load");
  expect(await retry).toBe(clerk);
  expect(page.attached.length).toBe(1);
});

test("a script that loads without Clerk is removed and the next call tries again", async () => {
  const key = freshKey();
  const failed = loadClerk(key);
  fire(page.scripts[0], "load");
  await expect(failed).rejects.toThrow("Clerk failed to load");
  expect(page.attached.length).toBe(0);
  void loadClerk(key);
  expect(page.scripts.length).toBe(2);
});

test("a Clerk already on the page is loaded without another script, and a failed load is retried", async () => {
  const key = freshKey();
  const clerk = fakeClerk({ failLoad: true });
  win.Clerk = clerk;
  await expect(loadClerk(key)).rejects.toThrow("load failed");
  await expect(loadClerk(key)).rejects.toThrow("load failed");
  expect(clerk.loads).toBe(2);
  expect(page.scripts.length).toBe(0);
});

test("the OAuth return address keeps the page's own query and drops the callback marker", () => {
  const back = oauthReturnUrl(
    new URL(
      "https://docxcorp.us/keys?answers=1&oauth=callback&__clerk_status=verified#oauth-email",
    ),
  );
  expect(back.href).toBe("https://docxcorp.us/keys?answers=1");
  expect(oauthReturnUrl(new URL("https://docxcorp.us/keys")).href).toBe("https://docxcorp.us/keys");
});

test("OAuth sign-in comes back to the same request, through the callback first", async () => {
  const clerk = fakeClerk();
  await startOAuth(clerk, "oauth_github", new URL("https://docxcorp.us/keys?answers=1"));
  expect(clerk.redirects).toEqual([
    {
      strategy: "oauth_github",
      redirectUrl: "https://docxcorp.us/keys?answers=1&oauth=callback",
      redirectUrlComplete: "https://docxcorp.us/keys?answers=1",
    },
  ]);
  await startOAuth(clerk, "oauth_google", new URL("https://docxcorp.us/keys"));
  expect(clerk.redirects[1]?.redirectUrl).toBe("https://docxcorp.us/keys?oauth=callback");
  expect(clerk.redirects[1]?.redirectUrlComplete).toBe("https://docxcorp.us/keys");
});

test("finishing OAuth sends a signed-in user back with the request, and reads stopped steps", async () => {
  const callback = new URL("https://docxcorp.us/keys?answers=1&oauth=callback");
  const done = fakeClerk();
  expect(await completeOAuth(done, callback, unexpectedCheck)).toEqual({ kind: "navigating" });
  expect(done.callbackParams?.signInForceRedirectUrl).toBe(
    "https://docxcorp.us/keys?answers=1&oauth=signed-in",
  );
  expect(done.callbackParams?.signUpForceRedirectUrl).toBe(
    "https://docxcorp.us/keys?answers=1&oauth=signed-in",
  );
  expect(oauthReturnUrl(new URL("https://docxcorp.us/keys?answers=1&oauth=signed-in")).href).toBe(
    "https://docxcorp.us/keys?answers=1",
  );
  expect(
    await completeOAuth(fakeClerk({ stopAt: "firstFactorUrl" }), callback, unexpectedCheck),
  ).toEqual({
    kind: "email",
  });
  expect(
    await completeOAuth(fakeClerk({ stopAt: "signInUrl" }), callback, unexpectedCheck),
  ).toEqual({
    kind: "sign-in",
    error: null,
  });
});

test("an email code signs in an existing account and signs up a new one", async () => {
  const existing = fakeClerk({ account: "existing" });
  await (
    await sendEmailCode(existing, "ada@example.com", unexpectedCheck)
  )("123456");
  expect(existing.calls).toEqual([
    "signIn.create ada@example.com",
    "signIn.prepare idn_1",
    "signIn.attempt 123456",
  ]);
  expect(existing.sessions).toEqual(["sess_in"]);
  const fresh = fakeClerk({ account: "new" });
  await (
    await sendEmailCode(fresh, "new@example.com", unexpectedCheck)
  )("654321");
  expect(fresh.calls).toEqual([
    "signIn.create new@example.com",
    "signUp.create new@example.com",
    "signUp.prepare",
    "signUp.attempt 654321",
  ]);
  expect(fresh.sessions).toEqual(["sess_up"]);
});

test("a Protect check on creation runs before requesting the email code", async () => {
  const clerk = fakeClerk({ account: "new", challenges: ["early"], challengeBeforeEmail: true });
  const verify = await sendEmailCode(
    clerk,
    "new@example.com",
    async ({ token }) => `proof-${token}`,
  );
  expect(clerk.calls.slice(2)).toEqual(["signUp.proof proof-early", "signUp.prepare"]);
  expect(clerk.sessions).toEqual([]);
  await verify("654321");
  expect(clerk.sessions).toEqual(["sess_up"]);
});

test("a verified email can finish chained Protect checks without reusing the code", async () => {
  const clerk = fakeClerk({ account: "new", challenges: ["first", "second"] });
  const verify = await sendEmailCode(clerk, "new@example.com", async ({ token }) => {
    expect(clerk.sessions).toEqual([]);
    return `proof-${token}`;
  });
  await verify("654321");
  expect(clerk.calls.slice(3)).toEqual([
    "signUp.attempt 654321",
    "signUp.proof proof-first",
    "signUp.proof proof-second",
  ]);
  expect(clerk.sessions).toEqual(["sess_up"]);
});

test("OAuth finishes a protected sign-up without restarting the redirect", async () => {
  const clerk = fakeClerk({ stopAt: "signUpProtectCheckUrl", challenges: ["oauth"] });
  const callback = new URL("https://docxcorp.us/keys?answers=1&oauth=callback");
  const outcome = await completeOAuth(clerk, callback, async ({ token }) => `proof-${token}`);
  expect(outcome).toEqual({ kind: "signed-in" });
  expect(clerk.calls).toEqual(["signUp.proof proof-oauth"]);
  expect(clerk.sessions).toEqual(["sess_up"]);
  expect(clerk.redirects).toEqual([]);
});

test("OAuth never runs a sign-up challenge for sign-in or without a challenge payload", async () => {
  const callback = new URL("https://docxcorp.us/keys?oauth=callback");
  for (const stopAt of ["signInProtectCheckUrl", "signUpProtectCheckUrl"] as const) {
    const clerk = fakeClerk({ stopAt });
    expect(await completeOAuth(clerk, callback, unexpectedCheck)).toEqual({ kind: "check" });
    expect(clerk.sessions).toEqual([]);
  }
});

test("a failed challenge can be retried without submitting the verified code again", async () => {
  const clerk = fakeClerk({ account: "new", challenges: ["email"] });
  let failed = false;
  const verify = await sendEmailCode(clerk, "new@example.com", async () => {
    if (failed) return "proof";
    failed = true;
    throw new Error("Challenge unavailable");
  });
  await expect(verify("654321")).rejects.toThrow("Challenge unavailable");
  expect(clerk.sessions).toEqual([]);
  await verify("654321");
  expect(clerk.calls.slice(3)).toEqual(["signUp.attempt 654321", "signUp.proof proof"]);
  expect(clerk.sessions).toEqual(["sess_up"]);
});

test("retrying a lost proof response reloads the completed sign-up without reusing the code", async () => {
  const clerk = fakeClerk({ account: "new", challenges: ["email"] });
  if (!clerk.client) throw new Error("Missing Clerk client");
  let accepted = false;
  clerk.client.signUp.submitProtectCheck = async ({ proofToken }) => {
    clerk.calls.push(`signUp.proof ${proofToken}`);
    if (accepted) {
      throw { errors: [{ code: "protect_check_already_resolved", message: "Already resolved" }] };
    }
    accepted = true;
    throw new Error("Response lost");
  };
  const verify = await sendEmailCode(clerk, "new@example.com", async () => "proof");
  await expect(verify("654321")).rejects.toThrow("Response lost");
  expect(clerk.sessions).toEqual([]);
  await verify("654321");
  expect(clerk.calls.slice(3)).toEqual([
    "signUp.attempt 654321",
    "signUp.proof proof",
    "signUp.proof proof",
    "signUp.reload",
  ]);
  expect(clerk.sessions).toEqual(["sess_up"]);
});

test("retrying after a challenge expires refreshes it without reusing the email code", async () => {
  const clerk = fakeClerk({ account: "new", challenges: ["old", "fresh"] });
  const verify = await sendEmailCode(clerk, "new@example.com", async (check) => {
    if (check.token === "old") {
      check.expiresAt = Date.now() - 1;
      throw new Error("Challenge timed out");
    }
    return `proof-${check.token}`;
  });
  await expect(verify("654321")).rejects.toThrow("Challenge timed out");
  await verify("654321");
  expect(clerk.calls.slice(3)).toEqual([
    "signUp.attempt 654321",
    "signUp.reload",
    "signUp.proof proof-fresh",
  ]);
  expect(clerk.sessions).toEqual(["sess_up"]);
});

test("a repeated challenge stops without activating a session", async () => {
  const clerk = fakeClerk({ account: "new", challenges: ["same", "same"] });
  const verify = await sendEmailCode(clerk, "new@example.com", async () => "proof");
  await expect(verify("654321")).rejects.toThrow("security check");
  expect(clerk.sessions).toEqual([]);
  expect(clerk.calls.slice(3)).toEqual(["signUp.attempt 654321", "signUp.proof proof"]);
});

test("OAuth cannot activate a session when another requirement remains after Protect", async () => {
  const clerk = fakeClerk({
    stopAt: "signUpProtectCheckUrl",
    challenges: ["oauth"],
    finished: false,
  });
  const callback = new URL("https://docxcorp.us/keys?oauth=callback");
  await expect(completeOAuth(clerk, callback, async () => "proof")).rejects.toThrow(
    "more information",
  );
  expect(clerk.sessions).toEqual([]);
});

test("email codes stop at steps this page can't finish", async () => {
  await expect(
    sendEmailCode(fakeClerk({ account: "no-email-code" }), "a@b.c", unexpectedCheck),
  ).rejects.toThrow("Email codes are not enabled for this account");
  await expect(
    sendEmailCode(fakeClerk({ account: "broken" }), "a@b.c", unexpectedCheck),
  ).rejects.toThrow("offline");
  const signIn = await sendEmailCode(fakeClerk({ finished: false }), "a@b.c", unexpectedCheck);
  await expect(signIn("1")).rejects.toThrow("another sign-in step");
  const signUp = await sendEmailCode(
    fakeClerk({ account: "new", finished: false }),
    "a@b.c",
    unexpectedCheck,
  );
  await expect(signUp("1")).rejects.toThrow("Sign-up needs more information");
  const unloaded = { ...fakeClerk(), client: undefined };
  await expect(sendEmailCode(unloaded, "a@b.c", unexpectedCheck)).rejects.toThrow(
    "Clerk is not loaded",
  );
  await expect(
    startOAuth(unloaded, "oauth_github", new URL("https://docxcorp.us/keys")),
  ).rejects.toThrow("Clerk is not loaded");
});

test("Clerk errors are read only when they have a code and a message", () => {
  expect(
    clerkErrors({
      errors: [
        { code: "a", message: "A", longMessage: "Long A" },
        { code: "b", message: "B", longMessage: undefined },
        { code: "c" },
        { code: "d", message: "D", longMessage: 4 },
        null,
      ],
    }),
  ).toEqual([
    { code: "a", message: "A", longMessage: "Long A" },
    { code: "b", message: "B", longMessage: undefined },
  ]);
  expect(clerkErrors(new Error("plain"))).toEqual([]);
  expect(clerkErrors({ errors: "nope" })).toEqual([]);
  expect(clerkErrors(null)).toEqual([]);
});

test("only OAuth providers that are enabled and can sign in are offered", async () => {
  const requests: string[] = [];
  const respond = (body: unknown, ok = true) =>
    install("fetch", async (url: string) => {
      requests.push(url);
      return { ok, json: async () => body };
    });
  respond({
    user_settings: {
      social: {
        oauth_github: { enabled: true, authenticatable: true },
        oauth_google: { enabled: true, authenticatable: false },
      },
    },
  });
  const key = freshKey();
  expect(await enabledOAuthStrategies(key)).toEqual(["oauth_github"]);
  expect(requests).toEqual([`https://clerk${keyCount}.example.com/v1/environment`]);
  respond({ user_settings: {} });
  expect(await enabledOAuthStrategies(key)).toEqual([]);
  respond({}, false);
  expect(await enabledOAuthStrategies(key)).toEqual([]);
  install("fetch", async () => {
    throw new Error("offline");
  });
  expect(await enabledOAuthStrategies(key)).toEqual([]);
  expect(await enabledOAuthStrategies("pk_test_not-base64!")).toEqual([]);
});

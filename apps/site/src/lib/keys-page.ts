import { executeProtectCheck } from "@clerk/shared/internal/clerk-js/protectCheck";
import type { ProtectCheckResource } from "@clerk/shared/types";
import { ACCOUNT_CHANGE_EVENT, clearAccount, saveAccount } from "./account";
import {
  type Clerk,
  clerkErrors,
  completeOAuth,
  enabledOAuthStrategies,
  loadClerk,
  OAUTH_CALLBACK_PARAM,
  OAUTH_PROVIDERS,
  OAUTH_SIGNED_IN,
  type OAuthStrategy,
  oauthReturnUrl,
  sendEmailCode,
  startOAuth,
} from "./clerk";
import {
  type Account,
  type AccountResponse,
  isAccountResponse,
  isCreatedKey,
  isErrorResponse,
} from "./keys-api";
import { KEY_ANSWERS_HASH, KEY_ANSWERS_PARAM } from "./routes";
import { track } from "./analytics";

const STATES = ["loading", "unavailable", "signin", "answers", "keys"] as const;
type State = (typeof STATES)[number];

type AnswersPurpose = "first-key" | "edit" | "agree";

type Kind<T> = abstract new (...args: never[]) => T;

function instance<T>(value: unknown, kind: Kind<T>, what: string): T {
  if (!(value instanceof kind)) throw new Error(`Expected ${what} to be a ${kind.name}`);
  return value;
}

function element(id: string): HTMLElement {
  const found = document.getElementById(id);
  if (!found) throw new Error(`Missing #${id}`);
  return found;
}

function elementOf<T>(id: string, kind: Kind<T>): T {
  return instance(element(id), kind, `#${id}`);
}

function formField<T>(form: HTMLFormElement, name: string, kind: Kind<T>): T {
  return instance(form.elements.namedItem(name), kind, `field "${name}"`);
}

function submitButton(form: HTMLFormElement): HTMLButtonElement | null {
  const found = form.querySelector('button[type="submit"]');
  return found instanceof HTMLButtonElement ? found : null;
}

function show(state: State): void {
  for (const name of STATES) element(`keys-${name}`).hidden = name !== state;
}

function focusShownState(): void {
  const shown = STATES.map((name) => element(`keys-${name}`)).find((node) => !node.hidden);
  shown
    ?.querySelector<HTMLElement>('input:not([type="hidden"]), textarea, button:not([disabled])')
    ?.focus();
}

function message(id: string, text: string): void {
  element(id).textContent = text;
}

function describe(error: unknown): string {
  const [first] = clerkErrors(error);
  if (first) return first.longMessage ?? first.message;
  return error instanceof Error ? error.message : "Something went wrong. Try again.";
}

async function request(
  clerk: Clerk,
  method: string,
  path: string,
  body?: unknown,
): Promise<unknown> {
  const token = await clerk.session?.getToken();
  if (!token) throw new Error("Your session ended. Reload the page and sign in again.");
  const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(`/keys/api/${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data: unknown = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = isErrorResponse(data) ? data.error : undefined;
    throw new Error(error ?? `Request failed (${response.status})`);
  }
  return data;
}

async function api<T>(
  clerk: Clerk,
  method: string,
  path: string,
  is: (value: unknown) => value is T,
): Promise<T> {
  const data = await request(clerk, method, path);
  if (!is(data)) throw new Error("The server sent a response this page does not understand.");
  return data;
}

function companyGuess(clerk: Clerk): string {
  const fromMetadata = clerk.user?.unsafeMetadata?.company;
  if (typeof fromMetadata === "string") return fromMetadata;
  return clerk.user?.organizationMemberships?.[0]?.organization.name ?? "";
}

function showTermsError(terms: HTMLInputElement, text: string): void {
  message("terms-error", text);
  terms.setAttribute("aria-invalid", String(text !== ""));
}

function askForTerms(asking: boolean): void {
  const terms = elementOf("accept_terms", HTMLInputElement);
  terms.checked = false;
  terms.disabled = !asking;
  element("terms").hidden = !asking;
  showTermsError(terms, "");
}

function fillAnswers(clerk: Clerk, account: Account | null): void {
  const form = elementOf("answers-form", HTMLFormElement);
  formField(form, "name", HTMLInputElement).value = account
    ? (account.name ?? "")
    : (clerk.user?.fullName ?? "");
  formField(form, "company", HTMLInputElement).value = account
    ? (account.company ?? "")
    : companyGuess(clerk);
  formField(form, "building_note", HTMLTextAreaElement).value = account?.building_note ?? "";
  formField(form, "contact_opt_in", HTMLInputElement).checked = account?.contact_opt_in ?? false;
  const choice = form.querySelector<HTMLInputElement>(
    `input[name="building"][value="${account?.building ?? ""}"]`,
  );
  if (choice) choice.checked = true;
  const email = account?.email ?? clerk.user?.primaryEmailAddress?.emailAddress ?? "";
  element("answers-email").textContent = email;
  element("answers-account").hidden = email === "";
}

function renderKeys(
  clerk: Clerk,
  data: AccountResponse,
  refresh: () => Promise<void>,
  onRevoked: (prefix: string) => void,
): void {
  const body = elementOf("keys-rows", HTMLTableSectionElement);
  body.replaceChildren();
  for (const key of data.keys) {
    const row = body.insertRow();
    const prefix = row.insertCell();
    prefix.className = "key-cell";
    prefix.textContent = `${key.prefix}_…`;
    row.insertCell().textContent = key.created_at.slice(0, 10);
    row.insertCell().textContent = key.last_used_on ?? "—";
    const status = row.insertCell();
    if (key.revoked_at) {
      row.className = "revoked";
      status.textContent = `Revoked ${key.revoked_at.slice(0, 10)}`;
      continue;
    }
    const revoke = document.createElement("button");
    revoke.type = "button";
    revoke.className = "revoke-button";
    revoke.textContent = "Revoke";
    revoke.setAttribute("aria-label", `Revoke ${key.prefix}`);
    revoke.addEventListener("click", async () => {
      if (!confirm(`Revoke ${key.prefix}? Downloads with it stop working within a few minutes.`)) {
        return;
      }
      revoke.disabled = true;
      try {
        await request(clerk, "DELETE", `keys/${key.prefix}`);
        track("key_revoked");
        onRevoked(key.prefix);
        await refresh();
        element("create-key").focus();
      } catch (error) {
        revoke.disabled = false;
        message("keys-error", describe(error));
      }
    });
    status.append(revoke);
  }
  element("keys-empty").hidden = data.keys.length > 0;
  const active = data.keys.filter((key) => !key.revoked_at).length;
  const full = active >= data.max_active_keys;
  elementOf("create-key", HTMLButtonElement).disabled = full;
  element("keys-meter").replaceChildren(
    ...Array.from({ length: data.max_active_keys }, (_, index) => {
      const segment = document.createElement("span");
      if (index < active) segment.className = "on";
      return segment;
    }),
  );
  element("keys-count").textContent =
    `${active} of ${data.max_active_keys} active keys` +
    (full ? ". Revoke one to create another." : "");
  element("signed-in-as").textContent = data.account?.email ?? "";
}

function showNewKey(key: string): void {
  element("new-key").hidden = false;
  element("new-key-value").textContent = key;
  for (const node of document.querySelectorAll<HTMLElement>("[data-key-example]")) {
    node.textContent = key;
  }
  message("copy-status", "");
  element("copy-key").focus();
}

function providerButtons(): HTMLButtonElement[] {
  return Array.from(document.querySelectorAll<HTMLButtonElement>("button[data-strategy]"));
}

async function runCheck(check: ProtectCheckResource): Promise<string> {
  const container = document.createElement("div");
  element("keys-signin").before(container);
  try {
    return await executeProtectCheck(check, container);
  } catch {
    throw new Error("The security check couldn't finish. Please try again.");
  } finally {
    container.remove();
  }
}

type OAuthFinish = { leaving: true } | { leaving: false; problem: string | null };

async function finishOAuth(clerk: Clerk, page: URL): Promise<OAuthFinish> {
  message("loading-text", "Finishing sign-in…");
  const captcha = element("clerk-captcha");
  const home = captcha.parentElement;
  const next = captcha.nextSibling;
  element("keys-loading").append(captcha);
  let problem: string | null;
  try {
    const outcome = await completeOAuth(clerk, page, runCheck);
    switch (outcome.kind) {
      case "navigating":
        return { leaving: true };
      case "sign-in":
        problem = outcome.error ? (outcome.error.longMessage ?? outcome.error.message) : null;
        break;
      case "email":
        problem =
          "This account needs another sign-in step that this page does not support. Sign in with your email instead.";
        break;
      case "unsupported":
        problem = "This account needs another sign-in step that this page does not support.";
        break;
      case "more-info":
        problem = "Sign-up needs more information than this page asks for. Try your email instead.";
        break;
      case "check":
        problem =
          "Sign-up needs a security check that this page can't show. Try your email instead.";
        break;
      case "signed-in":
        track("sign_in_completed", { method: "oauth" });
        problem = null;
        break;
    }
  } catch (error) {
    problem = describe(error);
  } finally {
    home?.insertBefore(captcha, next);
  }
  const back = oauthReturnUrl(page);
  window.history.replaceState(null, "", back.pathname + back.search);
  return { leaving: false, problem };
}

function signIn(
  clerk: Clerk,
  discovery: Promise<OAuthStrategy[]>,
  onSignedIn: () => Promise<void>,
): void {
  const emailForm = elementOf("email-form", HTMLFormElement);
  const codeForm = elementOf("code-form", HTMLFormElement);
  const emailButton = submitButton(emailForm);
  const changeEmail = elementOf("change-email", HTMLButtonElement);
  let verify: ((code: string) => Promise<void>) | undefined;
  let providers: OAuthStrategy[] = [];
  let starting = false;

  const setStarting = (value: boolean): void => {
    starting = value;
    for (const button of providerButtons()) button.disabled = value;
    if (emailButton) emailButton.disabled = value;
  };

  const syncProviders = (): void => {
    const offered = providers.length > 0 && codeForm.hidden;
    element("oauth").hidden = !offered;
    element("oauth-note").hidden = !offered;
    element("email-intro").hidden = offered;
  };

  void discovery.then((found) => {
    providers = found;
    element("oauth-names").textContent = found
      .map((strategy) => OAUTH_PROVIDERS[strategy])
      .join(" or ");
    for (const strategy of found) {
      const button = providerButtons().find((candidate) => candidate.dataset.strategy === strategy);
      if (!button) continue;
      button.hidden = false;
      button.disabled = starting;
      button.addEventListener("click", async () => {
        if (starting) return;
        message("signin-error", "");
        setStarting(true);
        const provider = strategy.replace(/^oauth_/, "");
        track("sign_in_started", { method: "oauth", provider });
        try {
          await startOAuth(clerk, strategy, new URL(window.location.href));
        } catch (error) {
          track("sign_in_failed", { method: "oauth", provider, step: "start" });
          message("signin-error", describe(error));
          setStarting(false);
        }
      });
    }
    syncProviders();
  });

  window.addEventListener("pageshow", (event) => {
    if (event.persisted) setStarting(false);
  });

  emailForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (starting) return;
    message("signin-error", "");
    const email = formField(emailForm, "email", HTMLInputElement).value.trim();
    setStarting(true);
    track("sign_in_started", { method: "email" });
    try {
      verify = await sendEmailCode(clerk, email, runCheck);
      element("code-email").textContent = email;
      emailForm.hidden = true;
      codeForm.hidden = false;
      syncProviders();
      formField(codeForm, "code", HTMLInputElement).focus();
    } catch (error) {
      track("sign_in_failed", { method: "email", step: "send_code" });
      message("signin-error", describe(error));
    } finally {
      setStarting(false);
    }
  });

  codeForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    message("signin-error", "");
    const code = formField(codeForm, "code", HTMLInputElement).value.trim();
    const button = submitButton(codeForm);
    if (!verify || button?.disabled) return;
    changeEmail.disabled = true;
    if (button) button.disabled = true;
    try {
      await verify(code);
      track("sign_in_completed", { method: "email" });
      await onSignedIn();
      focusShownState();
    } catch (error) {
      track("sign_in_failed", { method: "email", step: "verify_code" });
      message("signin-error", describe(error));
    } finally {
      changeEmail.disabled = false;
      if (button) button.disabled = false;
    }
  });

  changeEmail.addEventListener("click", () => {
    codeForm.hidden = true;
    emailForm.hidden = false;
    syncProviders();
    message("signin-error", "");
  });
}

function answersRequested(): boolean {
  return new URL(window.location.href).searchParams.has(KEY_ANSWERS_PARAM);
}

function setAnswersRequested(requested: boolean): void {
  const url = new URL(window.location.href);
  url.hash = "";
  if (requested) url.searchParams.set(KEY_ANSWERS_PARAM, "1");
  else url.searchParams.delete(KEY_ANSWERS_PARAM);
  window.history.replaceState(window.history.state, "", url.pathname + url.search);
}

function isAnswersLinkOnThisPage(event: MouseEvent): boolean {
  const link = event.target instanceof Element ? event.target.closest("a") : null;
  return (
    link !== null &&
    event.button === 0 &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.shiftKey &&
    !event.altKey &&
    link.origin === window.location.origin &&
    link.pathname === window.location.pathname &&
    link.hash === KEY_ANSWERS_HASH
  );
}

async function start(): Promise<void> {
  if (window.location.hash === KEY_ANSWERS_HASH) setAnswersRequested(true);
  const publishableKey = import.meta.env.PUBLIC_CLERK_PUBLISHABLE_KEY;
  if (!publishableKey) {
    message("unavailable-reason", "Sign-in is not set up on this build of the site.");
    return show("unavailable");
  }
  const providers = enabledOAuthStrategies(publishableKey);
  let clerk: Clerk;
  try {
    clerk = await loadClerk(publishableKey);
  } catch {
    message("unavailable-reason", "Sign-in couldn't load. Reload the page to try again.");
    return show("unavailable");
  }

  let account: Account | null = null;
  let accountLoaded = false;
  let shownKeyPrefix: string | null = null;
  let signedInShown = false;
  let purpose: AnswersPurpose = "first-key";

  function editAnswers(next: AnswersPurpose): void {
    purpose = next;
    if (element("keys-answers").hidden) fillAnswers(clerk, account);
    askForTerms(purpose !== "edit");
    element("answers-intro").hidden = purpose !== "first-key";
    element("answers-agree").hidden = purpose !== "agree";
    element("answers-submit").textContent = purpose === "edit" ? "Save answers" : "Get my key";
    element("answers-cancel").hidden = purpose === "first-key";
    message("answers-error", "");
    show("answers");
  }

  async function refresh(): Promise<void> {
    const data = await api(clerk, "GET", "account", isAccountResponse);
    account = data.account;
    accountLoaded = true;
    const wantsAnswers = answersRequested();
    if (wantsAnswers) setAnswersRequested(false);
    if (!account) return editAnswers("first-key");
    renderKeys(clerk, data, refresh, (prefix) => {
      if (prefix !== shownKeyPrefix) return;
      element("new-key").hidden = true;
      shownKeyPrefix = null;
    });
    if (wantsAnswers) return openAnswers();
    show("keys");
  }

  async function createKey(): Promise<void> {
    const created = await api(clerk, "POST", "keys", isCreatedKey);
    track("key_created", { first_key: account === null });
    shownKeyPrefix = created.prefix;
    try {
      await refresh();
    } catch (error) {
      show("keys");
      message("keys-error", describe(error));
      elementOf("create-key", HTMLButtonElement).disabled = false;
    }
    showNewKey(created.key);
  }

  function openAnswers(): void {
    if (!account) return;
    if (element("keys-answers").hidden || purpose === "agree") editAnswers("edit");
    element("name").focus();
  }

  function openRequestedAnswers(): void {
    if (window.location.hash !== KEY_ANSWERS_HASH) return;
    setAnswersRequested(!accountLoaded);
    openAnswers();
  }

  async function signedIn(): Promise<void> {
    signedInShown = true;
    if (clerk.user) saveAccount(clerk.user, clerk.session?.expireAt);
    try {
      await refresh();
    } catch (error) {
      message("unavailable-reason", describe(error));
      show("unavailable");
    }
  }

  const answers = elementOf("answers-form", HTMLFormElement);
  const terms = formField(answers, "accept_terms", HTMLInputElement);
  terms.addEventListener("invalid", (event) => {
    event.preventDefault();
    showTermsError(terms, "Check the box to agree to the download terms.");
    if (answers.querySelector("input:invalid") === terms) terms.focus();
  });
  terms.addEventListener("change", () => showTermsError(terms, ""));
  answers.addEventListener("submit", async (event) => {
    event.preventDefault();
    message("answers-error", "");
    const data = new FormData(answers);
    const button = submitButton(answers);
    if (button) button.disabled = true;
    const firstTime = account === null;
    const createsKey = purpose !== "edit";
    try {
      await request(clerk, "PUT", "account", {
        name: data.get("name"),
        company: data.get("company"),
        building: data.get("building"),
        building_note: data.get("building_note"),
        contact_opt_in: data.get("contact_opt_in") === "on",
        accept_terms: data.get("accept_terms") === "on",
      });
      track("account_answers_saved", { first_time: firstTime });
      if (createsKey) await createKey();
      else {
        await refresh();
        element("keys-title").focus();
      }
    } catch (error) {
      message("answers-error", describe(error));
    } finally {
      if (button) button.disabled = false;
    }
  });

  element("answers-cancel").addEventListener("click", () => {
    show("keys");
    element("keys-title").focus();
  });

  const createButton = elementOf("create-key", HTMLButtonElement);
  createButton.addEventListener("click", async () => {
    message("keys-error", "");
    if (account?.terms_accepted === false) {
      editAnswers("agree");
      element("answers-title").focus();
      return;
    }
    createButton.disabled = true;
    try {
      await createKey();
    } catch (error) {
      message("keys-error", describe(error));
      createButton.disabled = false;
    }
  });

  element("copy-key").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(element("new-key-value").textContent ?? "");
      track("key_copied");
      message("copy-status", "Copied.");
    } catch {
      message("copy-status", "Couldn't copy. Select the key and copy it yourself.");
    }
  });

  window.addEventListener(ACCOUNT_CHANGE_EVENT, () => {
    if (signedInShown && !clerk.user) window.location.reload();
  });

  signIn(clerk, providers, signedIn);
  const page = new URL(window.location.href);
  const oauth = page.searchParams.get(OAUTH_CALLBACK_PARAM);
  if (oauth === "callback") {
    const finished = await finishOAuth(clerk, page);
    if (finished.leaving) return;
    if (finished.problem) {
      track("sign_in_failed", { method: "oauth", step: "finish" });
      message("signin-error", finished.problem);
    }
  } else if (oauth === OAUTH_SIGNED_IN) {
    const back = oauthReturnUrl(page);
    window.history.replaceState(window.history.state, "", back.pathname + back.search);
    if (clerk.user) track("sign_in_completed", { method: "oauth" });
  }
  if (clerk.user) await signedIn();
  else {
    clearAccount();
    show("signin");
  }
  window.addEventListener("hashchange", openRequestedAnswers);
  openRequestedAnswers();
  document.addEventListener("click", (event) => {
    if (!account || !isAnswersLinkOnThisPage(event)) return;
    event.preventDefault();
    openAnswers();
  });
}

void start();

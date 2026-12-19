import type { ProtectCheckResource } from "@clerk/shared/types";
import { isRecord } from "@docx-corpus/shared/is-record";

export interface ClerkErrorItem {
  code: string;
  message: string;
  longMessage?: string;
}

interface Factor {
  strategy: string;
  emailAddressId?: string;
}

export const OAUTH_PROVIDERS = { oauth_github: "GitHub", oauth_google: "Google" } as const;
export type OAuthStrategy = keyof typeof OAUTH_PROVIDERS;
const OAUTH_STRATEGIES: OAuthStrategy[] = ["oauth_github", "oauth_google"];
const ENVIRONMENT_TIMEOUT_MS = 4000;

interface Verification {
  status: string | null;
  error: ClerkErrorItem | null;
}

interface SignIn {
  status: string | null;
  createdSessionId: string | null;
  supportedFirstFactors: Factor[] | null;
  firstFactorVerification: Verification;
  authenticateWithRedirect(params: {
    strategy: OAuthStrategy;
    redirectUrl: string;
    redirectUrlComplete: string;
  }): Promise<void>;
  create(params: { identifier: string }): Promise<SignIn>;
  prepareFirstFactor(params: { strategy: "email_code"; emailAddressId: string }): Promise<SignIn>;
  attemptFirstFactor(params: { strategy: "email_code"; code: string }): Promise<SignIn>;
}

type RunCheck = (challenge: ProtectCheckResource) => Promise<string>;

interface SignUp {
  missingFields: string[];
  protectCheck: ProtectCheckResource | null;
  reload(): Promise<SignUp>;
  submitProtectCheck(params: { proofToken: string }): Promise<SignUp>;
  status: string | null;
  createdSessionId: string | null;
  verifications: { externalAccount: Verification };
  create(params: { emailAddress: string }): Promise<SignUp>;
  prepareEmailAddressVerification(params: { strategy: "email_code" }): Promise<SignUp>;
  attemptEmailAddressVerification(params: { code: string }): Promise<SignUp>;
}

export interface ClerkUser {
  firstName: string | null;
  lastName: string | null;
  fullName: string | null;
  hasImage: boolean;
  imageUrl: string;
  primaryEmailAddress: { emailAddress: string } | null;
  organizationMemberships?: { organization: { name: string } }[];
  unsafeMetadata?: Record<string, unknown>;
}

interface HandleOAuthCallbackParams {
  signInUrl: string;
  signUpUrl: string;
  firstFactorUrl: string;
  secondFactorUrl: string;
  resetPasswordUrl: string;
  continueSignUpUrl: string;
  verifyEmailAddressUrl: string;
  verifyPhoneNumberUrl: string;
  enterpriseConnectionsUrl: string;
  signInProtectCheckUrl: string;
  signUpProtectCheckUrl: string;
  signInForceRedirectUrl: string;
  signUpForceRedirectUrl: string;
}

export interface Clerk {
  load(): Promise<void>;
  handleRedirectCallback(
    params: HandleOAuthCallbackParams,
    customNavigate: (to: string) => Promise<unknown>,
  ): Promise<unknown>;
  client?: { signIn: SignIn; signUp: SignUp };
  user?: ClerkUser | null;
  session?: { expireAt: Date; getToken(): Promise<string | null> } | null;
  setActive(params: { session: string }): Promise<void>;
  signOut(afterSignOut?: () => void): Promise<void>;
}

declare global {
  interface Window {
    Clerk?: Clerk;
  }
}

function frontendApi(publishableKey: string): string {
  const encoded = publishableKey.split("_")[2] ?? "";
  const host = atob(encoded).replace(/\$$/, "");
  if (!/^[a-z0-9.-]+$/i.test(host)) throw new Error("Invalid Clerk publishable key");
  return host;
}

const loading = new Map<string, Promise<Clerk>>();

function startClerk(publishableKey: string): Promise<Clerk> {
  return new Promise((resolve, reject) => {
    const ready = (clerk: Clerk): void => {
      clerk.load().then(() => resolve(clerk), reject);
    };
    if (window.Clerk) return ready(window.Clerk);
    const script = document.createElement("script");
    script.async = true;
    script.crossOrigin = "anonymous";
    script.dataset.clerkPublishableKey = publishableKey;
    script.src = `https://${frontendApi(publishableKey)}/npm/@clerk/clerk-js@6/dist/clerk.browser.js`;
    const fail = (): void => {
      script.remove();
      reject(new Error("Clerk failed to load"));
    };
    script.addEventListener("error", fail);
    script.addEventListener("load", () => {
      const clerk = window.Clerk;
      if (clerk) ready(clerk);
      else fail();
    });
    document.head.appendChild(script);
  });
}

export function loadClerk(publishableKey: string): Promise<Clerk> {
  const pending = loading.get(publishableKey);
  if (pending) return pending;
  const started = startClerk(publishableKey);
  loading.set(publishableKey, started);
  started.catch(() => loading.delete(publishableKey));
  return started;
}

export async function enabledOAuthStrategies(publishableKey: string): Promise<OAuthStrategy[]> {
  try {
    const response = await fetch(`https://${frontendApi(publishableKey)}/v1/environment`, {
      signal: AbortSignal.timeout(ENVIRONMENT_TIMEOUT_MS),
    });
    if (!response.ok) return [];
    const environment: unknown = await response.json();
    const settings = isRecord(environment) ? environment.user_settings : undefined;
    const social = isRecord(settings) ? settings.social : undefined;
    if (!isRecord(social)) return [];
    return OAUTH_STRATEGIES.filter((strategy) => {
      const provider = social[strategy];
      return isRecord(provider) && provider.enabled === true && provider.authenticatable === true;
    });
  } catch {
    return [];
  }
}

function isClerkErrorItem(value: unknown): value is ClerkErrorItem {
  return (
    typeof value === "object" &&
    value !== null &&
    "code" in value &&
    typeof value.code === "string" &&
    "message" in value &&
    typeof value.message === "string" &&
    (!("longMessage" in value) ||
      value.longMessage === undefined ||
      typeof value.longMessage === "string")
  );
}

export function clerkErrors(error: unknown): ClerkErrorItem[] {
  if (typeof error !== "object" || error === null || !("errors" in error)) return [];
  const { errors } = error;
  return Array.isArray(errors) ? errors.filter(isClerkErrorItem) : [];
}

async function resolveProtectChecks(signUp: SignUp, runCheck: RunCheck): Promise<SignUp> {
  const seen = new Set<string>();
  let refreshed = false;
  while (
    signUp.status === "missing_requirements" &&
    (signUp.protectCheck || signUp.missingFields.includes("protect_check"))
  ) {
    const check = signUp.protectCheck;
    if (check?.expiresAt !== undefined && check.expiresAt <= Date.now()) {
      if (refreshed) throw new Error("The security check expired. Please try again.");
      refreshed = true;
      signUp = await signUp.reload();
      continue;
    }
    if (check?.status !== "pending" || !check.token || seen.has(check.token)) {
      throw new Error("The security check couldn't finish. Please try again.");
    }
    seen.add(check.token);
    const proofToken = await runCheck(check);
    try {
      signUp = await signUp.submitProtectCheck({ proofToken });
    } catch (error) {
      if (!clerkErrors(error).some((e) => e.code === "protect_check_already_resolved")) throw error;
      signUp = await signUp.reload();
    }
  }
  return signUp;
}

async function finishSignUp(clerk: Clerk, verified: SignUp, runCheck: RunCheck): Promise<void> {
  const signUp = await resolveProtectChecks(verified, runCheck);
  if (signUp.status !== "complete" || !signUp.createdSessionId) {
    throw new Error("Sign-up needs more information than this page asks for.");
  }
  await clerk.setActive({ session: signUp.createdSessionId });
}

export async function sendEmailCode(
  clerk: Clerk,
  email: string,
  runCheck: RunCheck,
): Promise<(code: string) => Promise<void>> {
  const client = clerk.client;
  if (!client) throw new Error("Clerk is not loaded");
  try {
    const signIn = await client.signIn.create({ identifier: email });
    const factor = signIn.supportedFirstFactors?.find((f) => f.strategy === "email_code");
    if (!factor?.emailAddressId) throw new Error("Email codes are not enabled for this account");
    await signIn.prepareFirstFactor({
      strategy: "email_code",
      emailAddressId: factor.emailAddressId,
    });
    return async (code) => {
      const result = await signIn.attemptFirstFactor({ strategy: "email_code", code });
      if (result.status !== "complete" || !result.createdSessionId) {
        throw new Error("This account needs another sign-in step that this page does not support.");
      }
      await clerk.setActive({ session: result.createdSessionId });
    };
  } catch (error) {
    if (!clerkErrors(error).some((e) => e.code === "form_identifier_not_found")) throw error;
  }
  const created = await client.signUp.create({ emailAddress: email });
  const signUp = await resolveProtectChecks(created, runCheck);
  await signUp.prepareEmailAddressVerification({ strategy: "email_code" });
  let verified: SignUp | undefined;
  return async (code) => {
    verified ??= await signUp.attemptEmailAddressVerification({ code });
    await finishSignUp(clerk, verified, runCheck);
  };
}

export const OAUTH_CALLBACK_PARAM = "oauth";
export const OAUTH_SIGNED_IN = "signed-in";

export function oauthReturnUrl(page: URL): URL {
  const back = new URL(page.pathname, page.origin);
  for (const [name, value] of page.searchParams) {
    if (name !== OAUTH_CALLBACK_PARAM && !name.startsWith("__clerk")) {
      back.searchParams.append(name, value);
    }
  }
  return back;
}

export async function startOAuth(clerk: Clerk, strategy: OAuthStrategy, page: URL): Promise<void> {
  const client = clerk.client;
  if (!client) throw new Error("Clerk is not loaded");
  const back = oauthReturnUrl(page);
  const callback = new URL(back);
  callback.searchParams.set(OAUTH_CALLBACK_PARAM, "callback");
  await client.signIn.authenticateWithRedirect({
    strategy,
    redirectUrl: callback.href,
    redirectUrlComplete: back.href,
  });
}

export type OAuthOutcome =
  | { kind: "navigating" | "signed-in" }
  | { kind: "sign-in"; error: ClerkErrorItem | null }
  | { kind: "email" | "unsupported" | "more-info" | "check" };

const OAUTH_STEPS = [
  "sign-in",
  "email",
  "unsupported",
  "more-info",
  "check",
  "sign-up-check",
] as const;
type OAuthStep = (typeof OAUTH_STEPS)[number];

function isOAuthStep(value: string): value is OAuthStep {
  return OAUTH_STEPS.some((step) => step === value);
}

export async function completeOAuth(
  clerk: Clerk,
  page: URL,
  runCheck: RunCheck,
): Promise<OAuthOutcome> {
  const done = oauthReturnUrl(page).href;
  const step = (name: OAuthStep): string => `${done}#oauth-${name}`;
  const signedIn = new URL(done);
  signedIn.searchParams.set(OAUTH_CALLBACK_PARAM, OAUTH_SIGNED_IN);
  const stopped: { at: OAuthStep | null } = { at: null };
  await clerk.handleRedirectCallback(
    {
      signInUrl: step("sign-in"),
      signUpUrl: step("sign-in"),
      firstFactorUrl: step("email"),
      secondFactorUrl: step("unsupported"),
      resetPasswordUrl: step("unsupported"),
      enterpriseConnectionsUrl: step("unsupported"),
      continueSignUpUrl: step("more-info"),
      verifyEmailAddressUrl: step("more-info"),
      verifyPhoneNumberUrl: step("more-info"),
      signInProtectCheckUrl: step("check"),
      signUpProtectCheckUrl: step("sign-up-check"),
      signInForceRedirectUrl: signedIn.href,
      signUpForceRedirectUrl: signedIn.href,
    },
    async (to) => {
      const name = new URL(to, page.origin).hash.replace("#oauth-", "");
      stopped.at = isOAuthStep(name) ? name : "unsupported";
    },
  );
  const client = clerk.client;
  switch (stopped.at) {
    case null:
      return { kind: "navigating" };
    case "sign-in":
      return {
        kind: "sign-in",
        error:
          client?.signIn.firstFactorVerification.error ??
          client?.signUp.verifications.externalAccount.error ??
          null,
      };
    case "sign-up-check":
      if (!client?.signUp.protectCheck) return { kind: "check" };
      await finishSignUp(clerk, client.signUp, runCheck);
      return { kind: "signed-in" };
    case "check":
    case "email":
    case "unsupported":
    case "more-info":
      return { kind: stopped.at };
  }
}

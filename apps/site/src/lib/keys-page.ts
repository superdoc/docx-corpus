import { type Clerk, clerkErrors, loadClerk, sendEmailCode } from './clerk';

interface Account {
  email: string;
  name: string | null;
  company: string | null;
  building: string;
  building_note: string | null;
  contact_opt_in: boolean;
}

interface KeySummary {
  prefix: string;
  created_at: string;
  last_used_on: string | null;
  revoked_at: string | null;
}

interface AccountResponse {
  account: Account | null;
  keys: KeySummary[];
  max_active_keys: number;
}

const STATES = ['loading', 'unavailable', 'signin', 'answers', 'keys'] as const;
type State = (typeof STATES)[number];

function element<T extends HTMLElement>(id: string): T {
  const found = document.getElementById(id);
  if (!found) throw new Error(`Missing #${id}`);
  return found as T;
}

function show(state: State): void {
  for (const name of STATES) element(`keys-${name}`).hidden = name !== state;
}

/** Moves focus into whichever state is showing, so keyboard users don't start over at the top. */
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
  return error instanceof Error ? error.message : 'Something went wrong. Try again.';
}

async function api<T>(clerk: Clerk, method: string, path: string, body?: unknown): Promise<T> {
  const token = await clerk.session?.getToken();
  if (!token) throw new Error('Your session ended. Reload the page and sign in again.');
  const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(`/keys/api/${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = (await response.json().catch(() => ({}))) as T & { error?: string };
  if (!response.ok) throw new Error(data.error ?? `Request failed (${response.status})`);
  return data;
}

function companyGuess(clerk: Clerk): string {
  const fromMetadata = clerk.user?.unsafeMetadata?.company;
  if (typeof fromMetadata === 'string') return fromMetadata;
  return clerk.user?.organizationMemberships?.[0]?.organization.name ?? '';
}

function fillAnswers(clerk: Clerk, account: Account | null): void {
  const form = element<HTMLFormElement>('answers-form');
  const field = (name: string) => form.elements.namedItem(name) as HTMLInputElement;
  field('name').value = account ? (account.name ?? '') : (clerk.user?.fullName ?? '');
  field('company').value = account ? (account.company ?? '') : companyGuess(clerk);
  field('building_note').value = account?.building_note ?? '';
  field('contact_opt_in').checked = account?.contact_opt_in ?? false;
  const choice = form.querySelector<HTMLInputElement>(
    `input[name="building"][value="${account?.building ?? ''}"]`,
  );
  if (choice) choice.checked = true;
}

function renderKeys(
  clerk: Clerk,
  data: AccountResponse,
  refresh: () => Promise<void>,
  onRevoked: (prefix: string) => void,
): void {
  const body = element<HTMLTableSectionElement>('keys-rows');
  body.replaceChildren();
  for (const key of data.keys) {
    const row = body.insertRow();
    const prefix = row.insertCell();
    prefix.className = 'mono';
    prefix.textContent = `${key.prefix}_…`;
    row.insertCell().textContent = key.created_at.slice(0, 10);
    row.insertCell().textContent = key.last_used_on ?? '—';
    const status = row.insertCell();
    if (key.revoked_at) {
      status.textContent = `Revoked ${key.revoked_at.slice(0, 10)}`;
      continue;
    }
    const revoke = document.createElement('button');
    revoke.type = 'button';
    revoke.className = 'link-button';
    revoke.textContent = 'Revoke';
    revoke.setAttribute('aria-label', `Revoke ${key.prefix}`);
    revoke.addEventListener('click', async () => {
      if (!confirm(`Revoke ${key.prefix}? Downloads with it stop working within a few minutes.`)) {
        return;
      }
      revoke.disabled = true;
      try {
        await api(clerk, 'DELETE', `keys/${key.prefix}`);
        onRevoked(key.prefix);
        await refresh();
        element('create-key').focus();
      } catch (error) {
        revoke.disabled = false;
        message('keys-error', describe(error));
      }
    });
    status.append(revoke);
  }
  element('keys-empty').hidden = data.keys.length > 0;
  const active = data.keys.filter((key) => !key.revoked_at).length;
  element<HTMLButtonElement>('create-key').disabled = active >= data.max_active_keys;
  element('signed-in-as').textContent = data.account?.email ?? '';
}

function showNewKey(key: string): void {
  element('new-key').hidden = false;
  element('new-key-value').textContent = key;
  for (const node of document.querySelectorAll<HTMLElement>('[data-key-example]')) {
    node.textContent = key;
  }
  message('copy-status', '');
  element('copy-key').focus();
}

async function signIn(clerk: Clerk, onSignedIn: () => Promise<void>): Promise<void> {
  const emailForm = element<HTMLFormElement>('email-form');
  const codeForm = element<HTMLFormElement>('code-form');
  let verify: ((code: string) => Promise<void>) | undefined;

  emailForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    message('signin-error', '');
    const email = (emailForm.elements.namedItem('email') as HTMLInputElement).value.trim();
    const button = emailForm.querySelector('button');
    if (button) button.disabled = true;
    try {
      verify = await sendEmailCode(clerk, email);
      element('code-email').textContent = email;
      emailForm.hidden = true;
      codeForm.hidden = false;
      (codeForm.elements.namedItem('code') as HTMLInputElement).focus();
    } catch (error) {
      message('signin-error', describe(error));
    } finally {
      if (button) button.disabled = false;
    }
  });

  codeForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    message('signin-error', '');
    const code = (codeForm.elements.namedItem('code') as HTMLInputElement).value.trim();
    const button = codeForm.querySelector('button[type="submit"]') as HTMLButtonElement | null;
    if (!verify) return;
    if (button) button.disabled = true;
    try {
      await verify(code);
      await onSignedIn();
      focusShownState();
    } catch (error) {
      message('signin-error', describe(error));
    } finally {
      if (button) button.disabled = false;
    }
  });

  element('change-email').addEventListener('click', () => {
    codeForm.hidden = true;
    emailForm.hidden = false;
    message('signin-error', '');
  });
}

async function start(): Promise<void> {
  const publishableKey = import.meta.env.PUBLIC_CLERK_PUBLISHABLE_KEY;
  if (!publishableKey) {
    message('unavailable-reason', 'Sign-in is not set up on this build of the site.');
    return show('unavailable');
  }
  let clerk: Clerk;
  try {
    clerk = await loadClerk(publishableKey);
  } catch {
    message('unavailable-reason', "Sign-in couldn't load. Reload the page to try again.");
    return show('unavailable');
  }

  let account: Account | null = null;
  let shownKeyPrefix: string | null = null;

  function editAnswers(editing: boolean): void {
    fillAnswers(clerk, account);
    element('answers-intro').hidden = editing;
    element('answers-submit').textContent = editing ? 'Save answers' : 'Get my key';
    element('answers-cancel').hidden = !editing;
    message('answers-error', '');
    show('answers');
  }

  async function refresh(): Promise<void> {
    const data = await api<AccountResponse>(clerk, 'GET', 'account');
    account = data.account;
    if (!account) return editAnswers(false);
    renderKeys(clerk, data, refresh, (prefix) => {
      if (prefix !== shownKeyPrefix) return;
      element('new-key').hidden = true;
      shownKeyPrefix = null;
    });
    show('keys');
  }

  async function createKey(): Promise<void> {
    const created = await api<{ key: string; prefix: string }>(clerk, 'POST', 'keys');
    shownKeyPrefix = created.prefix;
    try {
      await refresh();
    } catch (error) {
      show('keys');
      message('keys-error', describe(error));
      element<HTMLButtonElement>('create-key').disabled = false;
    }
    showNewKey(created.key);
  }

  async function signedIn(): Promise<void> {
    try {
      await refresh();
    } catch (error) {
      message('unavailable-reason', describe(error));
      show('unavailable');
    }
  }

  const answers = element<HTMLFormElement>('answers-form');
  answers.addEventListener('submit', async (event) => {
    event.preventDefault();
    message('answers-error', '');
    const data = new FormData(answers);
    const button = answers.querySelector('button[type="submit"]') as HTMLButtonElement | null;
    if (button) button.disabled = true;
    const firstTime = account === null;
    try {
      await api(clerk, 'PUT', 'account', {
        name: data.get('name'),
        company: data.get('company'),
        building: data.get('building'),
        building_note: data.get('building_note'),
        contact_opt_in: data.get('contact_opt_in') === 'on',
      });
      if (firstTime) await createKey();
      else {
        await refresh();
        element('edit-answers').focus();
      }
    } catch (error) {
      message('answers-error', describe(error));
    } finally {
      if (button) button.disabled = false;
    }
  });

  element('answers-cancel').addEventListener('click', () => {
    show('keys');
    element('edit-answers').focus();
  });

  element('edit-answers').addEventListener('click', () => {
    editAnswers(true);
    element<HTMLInputElement>('name').focus();
  });

  const createButton = element<HTMLButtonElement>('create-key');
  createButton.addEventListener('click', async () => {
    message('keys-error', '');
    createButton.disabled = true;
    try {
      await createKey();
    } catch (error) {
      message('keys-error', describe(error));
      createButton.disabled = false;
    }
  });

  element('copy-key').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(element('new-key-value').textContent ?? '');
      message('copy-status', 'Copied.');
    } catch {
      message('copy-status', "Couldn't copy. Select the key and copy it yourself.");
    }
  });

  element('sign-out').addEventListener('click', async () => {
    await clerk.signOut();
    window.location.reload();
  });

  await signIn(clerk, signedIn);
  if (clerk.user) await signedIn();
  else show('signin');
}

void start();

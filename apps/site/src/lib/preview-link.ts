import { isRecord } from "@docx-corpus/shared/is-record";
import { documentUrl } from "@docx-corpus/shared/storage/keys";

export type PreviewAccess =
  | { kind: "key"; url: string }
  | { kind: "no-key" }
  | { kind: "anonymous" };

export type PreviewDownload =
  | { kind: "file"; blob: Blob; url: string }
  | { kind: "limit"; limit: number | null; noKey: boolean }
  | { kind: "account-limit"; copy: string };

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

export interface PreviewAccessDeps {
  signedIn: boolean;
  sessionToken: () => Promise<string | null>;
  fetch: Fetch;
  timeoutMs?: number;
}

const ANONYMOUS: PreviewAccess = { kind: "anonymous" };
const ACCESS_TIMEOUT_MS = 5000;

export async function previewAccess(id: string, deps: PreviewAccessDeps): Promise<PreviewAccess> {
  if (!deps.signedIn) return ANONYMOUS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<PreviewAccess>((resolve) => {
    timer = setTimeout(resolve, deps.timeoutMs ?? ACCESS_TIMEOUT_MS, ANONYMOUS);
  });
  try {
    return await Promise.race([signedAccess(id, deps), timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

async function signedAccess(id: string, deps: PreviewAccessDeps): Promise<PreviewAccess> {
  try {
    const token = await deps.sessionToken();
    if (!token) return ANONYMOUS;
    const response = await deps.fetch(`/keys/api/preview/${id}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (response.status === 409) return { kind: "no-key" };
    if (!response.ok) return ANONYMOUS;
    const body: unknown = await response.json();
    if (!isRecord(body) || typeof body.url !== "string") return ANONYMOUS;
    return body.url.startsWith(`${documentUrl(id)}?`) ? { kind: "key", url: body.url } : ANONYMOUS;
  } catch {
    return ANONYMOUS;
  }
}

export function limitFromMessage(text: string): number | null {
  const match = /limited to (\d+) a day/.exec(text);
  return match ? Number(match[1]) : null;
}

export const ACCOUNT_PAUSED_COPY =
  "Your account's downloads are paused. If you think this is a mistake, email help@docxcorp.us.";
export const ACCOUNT_LIMIT_COPY =
  "Your account has reached its download limit for the last 30 days, and previews count as downloads. The limit frees up as older days drop out. For more, email help@docxcorp.us and tell us what you are building.";

export async function downloadPreview(
  id: string,
  access: PreviewAccess,
  fetch: Fetch,
): Promise<PreviewDownload> {
  const noKey = access.kind !== "anonymous";
  if (access.kind === "key") {
    const response = await fetch(access.url).catch(() => null);
    if (response && response.status !== 401) return received(response, access.url, noKey);
  }
  const url = documentUrl(id);
  return received(await fetch(url), url, noKey);
}

async function received(response: Response, url: string, noKey: boolean): Promise<PreviewDownload> {
  if (response.status === 429) {
    const text = await response.text().catch(() => "");
    if (text.startsWith("This account is limited to")) {
      return { kind: "account-limit", copy: ACCOUNT_LIMIT_COPY };
    }
    if (text.startsWith("This account's downloads are paused")) {
      return { kind: "account-limit", copy: ACCOUNT_PAUSED_COPY };
    }
    return { kind: "limit", limit: limitFromMessage(text), noKey };
  }
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return { kind: "file", blob: await response.blob(), url };
}

export interface LimitCopy {
  before: string;
  link: string;
  after: string;
}

export function limitCopy(limit: number | null, noKey: boolean): LimitCopy {
  const reached =
    limit === null
      ? "Your IP address has reached today's download limit without a key."
      : `Your IP address has reached today's limit of ${limit} downloads without a key.`;
  if (noKey) {
    return {
      before: `${reached} Previews count as downloads until you have a key. Create a `,
      link: "free key",
      after: " and your previews count against it instead, or try again after 00:00 UTC.",
    };
  }
  return {
    before: `${reached} Previews count as downloads, so they work again after 00:00 UTC. To preview and download more now, sign in and get a `,
    link: "free key",
    after: ".",
  };
}

export function downloadHref(
  id: string,
  access: PreviewAccess,
  download: PreviewDownload | null,
): string | null {
  if (download) return download.kind === "file" ? download.url : null;
  return access.kind === "key" ? access.url : documentUrl(id);
}

export interface PreviewSteps {
  access: () => Promise<PreviewAccess>;
  fetch: Fetch;
  viewer: () => Promise<void>;
}

export interface PreviewView {
  current: () => boolean;
  download: (url: string | null) => void;
  limit: (limit: number | null, noKey: boolean) => void;
  render: (blob: Blob) => void;
  failed: (message: string) => void;
}

export async function showPreview(
  id: string,
  steps: PreviewSteps,
  view: PreviewView,
): Promise<void> {
  view.download(null);
  const viewerReady = steps.viewer().then(
    () => true,
    () => false,
  );
  let access: PreviewAccess = ANONYMOUS;
  let download: PreviewDownload;
  try {
    access = await steps.access();
    download = await downloadPreview(id, access, steps.fetch);
  } catch {
    if (!view.current()) return;
    view.download(downloadHref(id, access, null));
    view.failed("Could not load this document");
    return;
  }
  if (!view.current()) return;
  view.download(downloadHref(id, access, download));
  if (download.kind === "limit") {
    view.limit(download.limit, download.noKey);
    return;
  }
  if (download.kind === "account-limit") {
    view.failed(download.copy);
    return;
  }
  const ready = await viewerReady;
  if (!view.current()) return;
  if (ready) view.render(download.blob);
  else view.failed("Could not load SuperDoc viewer");
}

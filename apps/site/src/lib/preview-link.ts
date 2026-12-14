import { isRecord } from "@docx-corpus/shared/is-record";
import { documentUrl } from "@docx-corpus/shared/storage/keys";

export type PreviewAccess =
  | { kind: "key"; url: string }
  | { kind: "no-key" }
  | { kind: "anonymous" };

export type PreviewDownload =
  | { kind: "file"; blob: Blob; url: string }
  | { kind: "limit"; limit: number | null; noKey: boolean };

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

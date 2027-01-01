import {
  documentKeys,
  type ExtractionHashes,
  keptExtractionKeys,
  type KeyCopy,
  PRIVATE_PREFIX,
} from "./storage/keys";
import type { KeyAges, Storage } from "./storage/types";

export interface PublicationCheck {
  isPublic(id: string): Promise<boolean>;
  committedPublication?(id: string): Promise<CommittedPublication>;
}

export interface CommittedPublication {
  isPublic: boolean;
  extraction: ExtractionHashes | null;
}

export interface ExtractionCheck extends PublicationCheck {
  committedPublication(id: string): Promise<CommittedPublication>;
}

export interface PublicationRetry {
  giveUpMs: number;
  firstDelayMs: number;
  maxDelayMs: number;
  sleep?: (ms: number) => Promise<void>;
}

export const DEFAULT_PUBLICATION_RETRY: PublicationRetry = {
  giveUpMs: 180_000,
  firstDelayMs: 1_000,
  maxDelayMs: 30_000,
};

export interface Publisher {
  db: PublicationCheck;
  storage: Pick<Storage, "copy" | "delete">;
  retry?: Partial<PublicationRetry>;
  onCheckError?: (err: unknown) => void;
}

export type PublicationState = "published" | "hidden" | "unconfirmed";

export interface Publication {
  state: PublicationState;
  written: string[];
}

export class ExtractionChanged extends Error {
  override name = "ExtractionChanged";

  constructor(
    readonly id: string,
    readonly rounds: number,
  ) {
    super(
      `the recorded extraction of ${id} changed ${rounds} times while its text and JSON were published; run \`corpus publish --repair --apply\` to publish the one recorded last`,
    );
  }
}

export class ExtractionMissing extends Error {
  override name = "ExtractionMissing";

  constructor(
    readonly id: string,
    readonly keys: readonly string[],
  ) {
    super(
      `${keys.join(" and ")} of the extraction recorded for ${id} ${keys.length === 1 ? "is" : "are"} missing, so its public text and JSON may not be that extraction; run \`corpus extract --ids ${id}\` to extract it again and publish both, or \`corpus publish --repair\` to list every such document`,
    );
  }
}

export class PublicationLeak extends Error {
  override name = "PublicationLeak";

  constructor(
    readonly keys: readonly string[],
    cause: unknown,
  ) {
    super(
      `could not delete ${keys.join(", ")} of a document that is not public: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    );
  }
}

async function within<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms);
  });
  try {
    return await Promise.race([promise, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

async function ask<T>(
  question: () => Promise<T>,
  { retry, onCheckError }: Pick<Publisher, "retry" | "onCheckError">,
): Promise<T | undefined> {
  const { giveUpMs, firstDelayMs, maxDelayMs, sleep } = { ...DEFAULT_PUBLICATION_RETRY, ...retry };
  const wait = sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const giveUp = Date.now() + giveUpMs;
  for (let delay = firstDelayMs; ; delay = Math.min(delay * 2, maxDelayMs)) {
    const answer = await within(
      question().catch((err: unknown) => {
        onCheckError?.(err);
        return undefined;
      }),
      Math.max(giveUp - Date.now(), 0),
    );
    if (answer !== undefined) return answer;
    if (Date.now() + delay >= giveUp) return undefined;
    await wait(delay);
  }
}

export const askPublic = (
  id: string,
  publisher: Pick<Publisher, "db" | "retry" | "onCheckError">,
): Promise<boolean | undefined> => ask(() => publisher.db.isPublic(id), publisher);

async function deleteAll(storage: Pick<Storage, "delete">, keys: readonly string[]) {
  const deleted = await Promise.allSettled(keys.map((key) => storage.delete(key)));
  const failed = keys.filter((_, i) => deleted[i]?.status === "rejected");
  const first = deleted.find((outcome) => outcome.status === "rejected");
  if (first) throw new PublicationLeak(failed, first.reason);
}

const isPublicKey = (key: string) => !key.startsWith(PRIVATE_PREFIX);

const MAX_EXTRACTION_ROUNDS = 5;

const samePair = (a: ExtractionHashes, b: ExtractionHashes) =>
  a.text === b.text && a.json === b.json;

function extractionCopies(id: string, extraction: ExtractionHashes): KeyCopy[] {
  const kept = keptExtractionKeys(id, extraction);
  const to = documentKeys(id, "public");
  return [
    { from: kept.text, to: to.text },
    { from: kept.json, to: to.json },
  ];
}

export function publish(
  id: string,
  copies: readonly KeyCopy[],
  publisher: Publisher,
): Promise<Publication>;
export function publish(
  id: string,
  copies: readonly KeyCopy[],
  publisher: Publisher & { db: ExtractionCheck },
  extraction: ExtractionHashes | null,
): Promise<Publication>;
export async function publish(
  id: string,
  copies: readonly KeyCopy[],
  publisher: Publisher,
  extraction?: ExtractionHashes | null,
): Promise<Publication> {
  for (const { to } of copies) {
    if (!isPublicKey(to)) throw new Error(`${to} is not a public key`);
  }
  const authorized = await askPublic(id, publisher);
  if (authorized !== true) {
    return { state: authorized === false ? "hidden" : "unconfirmed", written: [] };
  }
  const committedPublication = extraction
    ? publisher.db.committedPublication?.bind(publisher.db)
    : undefined;
  const confirm = async (): Promise<CommittedPublication | undefined> => {
    if (committedPublication) return ask(() => committedPublication(id), publisher);
    const isPublic = await askPublic(id, publisher);
    return isPublic === undefined ? undefined : { isPublic, extraction: null };
  };
  const written: string[] = [];
  let copied = extraction;
  let pending = copies;
  for (let round = 1; ; round++) {
    let failure: { err: unknown } | undefined;
    const kept = copied && keptExtractionKeys(id, copied);
    const missing: string[] = [];
    for (const { from, to } of pending) {
      try {
        if (await publisher.storage.copy(from, to)) {
          if (!written.includes(to)) written.push(to);
        } else if (kept && (from === kept.text || from === kept.json)) {
          missing.push(from);
        }
      } catch (err) {
        if (!written.includes(to)) written.push(to);
        failure = { err };
        break;
      }
    }
    if (written.length === 0 && missing.length === 0) return { state: "published", written };
    const confirmed = await confirm();
    if (confirmed?.isPublic !== true) {
      await deleteAll(publisher.storage, written);
      return { state: confirmed === undefined ? "unconfirmed" : "hidden", written };
    }
    if (failure) throw failure.err;
    const committed = confirmed.extraction;
    if (!copied || !committed || samePair(committed, copied)) {
      if (missing.length > 0) throw new ExtractionMissing(id, missing);
      return { state: "published", written };
    }
    if (round >= MAX_EXTRACTION_ROUNDS) throw new ExtractionChanged(id, round);
    copied = committed;
    pending = extractionCopies(id, committed);
  }
}

export const supersedes = (published: number | null, kept: number | null): boolean =>
  published !== null && (kept === null || published > kept);

export async function withdraw(
  id: string,
  storage: Pick<Storage, "copy" | "delete"> & KeyAges,
  {
    keepPrivately,
    attempt = (_key, work) => work(),
  }: {
    keepPrivately: boolean;
    attempt?: (key: string, work: () => Promise<void>) => Promise<void>;
  },
): Promise<void> {
  const keptKeys = documentKeys(id, "private");
  const publishedKeys = documentKeys(id, "public");
  for (const name of ["document", "text", "json"] as const) {
    const kept = keptKeys[name];
    const published = publishedKeys[name];
    await attempt(published, async () => {
      if (keepPrivately) {
        const [publishedAt, keptAt] = await Promise.all([
          storage.modified(published),
          storage.modified(kept),
        ]);
        if (supersedes(publishedAt, keptAt)) await storage.copy(published, kept);
      }
      await storage.delete(published);
    });
  }
}

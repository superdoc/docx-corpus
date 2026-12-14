import { FAILURE_REASONS, isFailureReason } from "@docx-corpus/shared/failure-reasons";
import type { CaptureFailure, Candidate, License, Locator, SourceId } from "./types";

export type CaptureOutcome =
  | "skipped"
  | "failed"
  | "interrupted"
  | "stored"
  | "duplicate"
  | "removed";

export const CAPTURE_RANK: Readonly<Record<CaptureOutcome, number>> = {
  skipped: 0,
  failed: 1,
  interrupted: 2,
  stored: 3,
  duplicate: 3,
  removed: 3,
};

export const SETTLED_RANK = 3;

export const isSettled = (outcome: CaptureOutcome): boolean =>
  CAPTURE_RANK[outcome] === SETTLED_RANK;

export function isRetryableFailure(code: CaptureFailure): boolean {
  if (isFailureReason(code)) return FAILURE_REASONS[code].retryable;
  return code === "checksum_mismatch";
}

export function replaces(next: CaptureOutcome, current: CaptureOutcome): boolean {
  if (isSettled(current)) return false;
  return next !== "skipped" || current === "skipped";
}

export interface CaptureWrite {
  source: SourceId;
  collection: string;
  itemKey: string;
  outcome: CaptureOutcome;
  failureReason?: CaptureFailure;
  detail?: string;
  documentId?: string;
  sha256?: string;
  sourceUrl?: string;
  provenanceUrl?: string;
  filename?: string;
  sizeBytes?: number;
  expected?: Candidate<Locator>["expected"];
  license?: License;
  publishable: boolean;
  locator: Locator;
  capturedAt?: string;
}

export interface PriorCapture {
  outcome: CaptureOutcome;
  retryable: boolean;
}

export interface PriorCaptures {
  here: ReadonlyMap<string, PriorCapture>;
  elsewhere: ReadonlyMap<string, PriorCapture>;
}

export interface CollectionState {
  version: number;
  cursor: string | null;
  completedAt: string | null;
}

export interface Removal {
  match: "content" | "url" | "item";
  reason: string;
}

export interface RemovalProbe {
  itemKey: string;
  urls: readonly string[];
}

export interface NewDocument {
  id: string;
  sourceUrl?: string;
  filename?: string;
  sizeBytes: number;
  md5?: string;
  sha1?: string;
}

export interface CaptureStore {
  collectionState(source: SourceId, collection: string): Promise<CollectionState | null>;
  saveCursor(
    source: SourceId,
    collection: string,
    version: number,
    cursor: string | null,
  ): Promise<void>;
  completeCollection(source: SourceId, collection: string, version: number): Promise<void>;
  priorCaptures(
    source: SourceId,
    collection: string,
    itemKeys: readonly string[],
  ): Promise<PriorCaptures>;
  removedItems(source: SourceId, probes: readonly RemovalProbe[]): Promise<Map<string, Removal>>;
  removedContent(sha256: string): Promise<Removal | null>;
  findDocument(sha256: string): Promise<{ id: string } | null>;
  insertDocument(document: NewDocument): Promise<boolean>;
  recordCaptures(writes: readonly CaptureWrite[]): Promise<void>;
  interruptedCount(source: SourceId, collection: string): Promise<number>;
}

export interface StoredCapture extends CaptureWrite {
  attempts: number;
}

export interface MemoryCaptureStore extends CaptureStore {
  readonly captures: ReadonlyMap<string, StoredCapture>;
  readonly documents: ReadonlyMap<string, NewDocument>;
  readonly collections: ReadonlyMap<string, CollectionState>;
  remove(removal: { kind: "content" | "url"; value: string; reason: string }): void;
  removeItem(source: SourceId, itemKey: string, reason: string): void;
}

const captureKey = (source: string, collection: string, itemKey: string) =>
  JSON.stringify([source, collection, itemKey]);

const collectionKey = (source: string, collection: string) => JSON.stringify([source, collection]);

function prior(capture: StoredCapture): PriorCapture {
  return {
    outcome: capture.outcome,
    retryable:
      capture.failureReason === undefined ? false : isRetryableFailure(capture.failureReason),
  };
}

function better(a: PriorCapture | undefined, b: PriorCapture): PriorCapture {
  if (a === undefined) return b;
  if (CAPTURE_RANK[b.outcome] !== CAPTURE_RANK[a.outcome]) {
    return CAPTURE_RANK[b.outcome] > CAPTURE_RANK[a.outcome] ? b : a;
  }
  return a.retryable && !b.retryable ? b : a;
}

export function memoryCaptureStore(): MemoryCaptureStore {
  const captures = new Map<string, StoredCapture>();
  const documents = new Map<string, NewDocument>();
  const collections = new Map<string, CollectionState>();
  const removals = new Map<string, Removal>();
  const removalKey = (kind: Removal["match"], value: string, source = "") =>
    JSON.stringify([kind, source, value]);

  return {
    captures,
    documents,
    collections,
    remove({ kind, value, reason }) {
      removals.set(removalKey(kind, value), { match: kind, reason });
    },
    removeItem(source, itemKey, reason) {
      removals.set(removalKey("item", itemKey, source), { match: "item", reason });
    },
    async collectionState(source, collection) {
      return collections.get(collectionKey(source, collection)) ?? null;
    },
    async saveCursor(source, collection, version, cursor) {
      const key = collectionKey(source, collection);
      const current = collections.get(key);
      collections.set(key, {
        version,
        cursor,
        completedAt: current?.version === version ? current.completedAt : null,
      });
    },
    async completeCollection(source, collection, version) {
      collections.set(collectionKey(source, collection), {
        version,
        cursor: null,
        completedAt: new Date().toISOString(),
      });
    },
    async priorCaptures(source, collection, itemKeys) {
      const wanted = new Set(itemKeys);
      const here = new Map<string, PriorCapture>();
      const elsewhere = new Map<string, PriorCapture>();
      for (const capture of captures.values()) {
        if (capture.source !== source || !wanted.has(capture.itemKey)) continue;
        if (capture.collection === collection) here.set(capture.itemKey, prior(capture));
        else elsewhere.set(capture.itemKey, better(elsewhere.get(capture.itemKey), prior(capture)));
      }
      return { here, elsewhere };
    },
    async removedItems(source, probes) {
      const found = new Map<string, Removal>();
      for (const { itemKey, urls } of probes) {
        const removal =
          removals.get(removalKey("item", itemKey, source)) ??
          urls.map((url) => removals.get(removalKey("url", url))).find((r) => r !== undefined);
        if (removal) found.set(itemKey, removal);
      }
      return found;
    },
    async removedContent(sha256) {
      return removals.get(removalKey("content", sha256)) ?? null;
    },
    async findDocument(sha256) {
      return documents.has(sha256) ? { id: sha256 } : null;
    },
    async insertDocument(document) {
      if (documents.has(document.id)) return false;
      documents.set(document.id, document);
      return true;
    },
    async interruptedCount(source, collection) {
      return [...captures.values()].filter(
        (c) => c.source === source && c.collection === collection && c.outcome === "interrupted",
      ).length;
    },
    async recordCaptures(writes) {
      for (const write of writes) {
        const key = captureKey(write.source, write.collection, write.itemKey);
        const current = captures.get(key);
        const attempts = (current?.attempts ?? 0) + (write.outcome === "skipped" ? 0 : 1);
        if (current && !replaces(write.outcome, current.outcome)) {
          captures.set(key, { ...current, attempts });
          continue;
        }
        captures.set(key, { ...write, attempts });
      }
    },
  };
}

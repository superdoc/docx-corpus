import type { CommittedPublication } from "@docx-corpus/shared";
import { FAILURE_REASONS } from "@docx-corpus/shared/failure-reasons";
import type { ExtractionHashes, Visibility } from "@docx-corpus/shared/storage/keys";
import type { DocxRepair } from "../validation";
import type { CaptureFailure, Candidate, License, Locator, SourceId } from "./types";

export const CAPTURE_OUTCOMES = [
  "skipped",
  "failed",
  "interrupted",
  "stored",
  "duplicate",
  "removed",
] as const;

export type CaptureOutcome = (typeof CAPTURE_OUTCOMES)[number];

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
  return FAILURE_REASONS[code].retryable;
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
  repair?: DocxRepair;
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
  source: SourceId;
  collection: string;
  sourceUrl?: string;
  filename?: string;
  sizeBytes: number;
  md5?: string;
  sha1?: string;
}

export type PromotionResult = "promoted" | "public" | "unpublishable" | "gone";

export const storedPublicly = (writes: readonly CaptureWrite[]): string[] => [
  ...new Set(
    writes.flatMap((w) =>
      w.outcome === "stored" && w.publishable && w.documentId !== undefined ? [w.documentId] : [],
    ),
  ),
];

export const publishableDuplicates = (writes: readonly CaptureWrite[]): string[] => [
  ...new Set(
    writes.flatMap((w) =>
      w.outcome === "duplicate" && w.publishable && w.documentId !== undefined
        ? [w.documentId]
        : [],
    ),
  ),
];

export interface DeletionCheck {
  itemKey: string;
  reason: string | null;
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
  startListing(source: SourceId, collection: string): Promise<void>;
  interruptedCount(source: SourceId, collection: string): Promise<number>;
  unlistedCount(source: SourceId, collection: string): Promise<number>;
  heldItems(source: SourceId, collection: string, limit: number, after?: string): Promise<string[]>;
  recordDeletionChecks(source: SourceId, checks: readonly DeletionCheck[]): Promise<void>;
}

export interface DocumentPromotions {
  pendingPromotions(limit: number, after?: string): Promise<string[]>;
  pendingAmong(ids: readonly string[]): Promise<string[]>;
  promoteDocument(id: string): Promise<PromotionResult>;
  owedPublications(limit: number): Promise<string[]>;
  owedAmong(ids: readonly string[]): Promise<string[]>;
  settlePublications(ids: readonly string[]): Promise<void>;
  isPublic(id: string): Promise<boolean>;
  committedExtraction(id: string): Promise<ExtractionHashes | null>;
  committedPublication(id: string): Promise<CommittedPublication>;
}

export interface StoredCapture extends CaptureWrite {
  attempts: number;
}

export interface MemoryCaptureStore extends CaptureStore, DocumentPromotions {
  readonly captures: ReadonlyMap<string, StoredCapture>;
  readonly documents: ReadonlyMap<string, NewDocument>;
  readonly visibility: ReadonlyMap<string, Visibility>;
  readonly collections: ReadonlyMap<string, CollectionState>;
  readonly upstreamDeletions: ReadonlyMap<string, string>;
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

export function better(a: PriorCapture | undefined, b: PriorCapture): PriorCapture {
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
  const visibility = new Map<string, Visibility>();
  const unlisted = new Set<string>();
  const upstreamDeletions = new Map<string, string>();
  const owed = new Set<string>();
  const makePublic = (id: string) => {
    visibility.set(id, "public");
    owed.add(id);
  };
  const removalKey = (kind: Removal["match"], value: string, source = "") =>
    JSON.stringify([kind, source, value]);
  const publishable = (id: string) =>
    !removals.has(removalKey("content", id)) &&
    [...captures.values()].some(
      (c) =>
        c.documentId === id &&
        c.publishable &&
        (c.outcome === "stored" || c.outcome === "duplicate") &&
        !removals.has(removalKey("item", c.itemKey, c.source)) &&
        (c.sourceUrl === undefined || !removals.has(removalKey("url", c.sourceUrl))),
    );
  const interruptedIn = (source: string, collection: string) =>
    [...captures]
      .filter(
        ([, c]) =>
          c.source === source && c.collection === collection && c.outcome === "interrupted",
      )
      .map(([key]) => key);
  const unpublishRemoved = () => {
    for (const [id, seen] of visibility) {
      if (seen === "public" && !publishable(id)) visibility.set(id, "private");
    }
  };

  return {
    captures,
    documents,
    visibility,
    collections,
    upstreamDeletions,
    remove({ kind, value, reason }) {
      removals.set(removalKey(kind, value), { match: kind, reason });
      unpublishRemoved();
    },
    removeItem(source, itemKey, reason) {
      removals.set(removalKey("item", itemKey, source), { match: "item", reason });
      unpublishRemoved();
    },
    async collectionState(source, collection) {
      return collections.get(collectionKey(source, collection)) ?? null;
    },
    async saveCursor(source, collection, version, cursor) {
      collections.set(collectionKey(source, collection), { version, cursor, completedAt: null });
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
      visibility.set(document.id, "private");
      return true;
    },
    async pendingPromotions(limit, after = "") {
      return [...visibility]
        .filter(([id, seen]) => id > after && seen === "private" && publishable(id))
        .map(([id]) => id)
        .sort()
        .slice(0, limit);
    },
    async pendingAmong(ids) {
      return [...new Set(ids)]
        .filter((id) => visibility.get(id) === "private" && publishable(id))
        .sort();
    },
    async isPublic(id) {
      return visibility.get(id) === "public";
    },
    async committedExtraction() {
      return null;
    },
    async committedPublication(id) {
      return { isPublic: visibility.get(id) === "public", extraction: null };
    },
    async promoteDocument(id) {
      const seen = visibility.get(id);
      if (seen === undefined) return "gone";
      if (seen === "public") return "public";
      if (!publishable(id)) return "unpublishable";
      makePublic(id);
      return "promoted";
    },
    async owedPublications(limit) {
      return [...owed].sort().slice(0, limit);
    },
    async owedAmong(ids) {
      return [...new Set(ids)].filter((id) => owed.has(id)).sort();
    },
    async settlePublications(ids) {
      for (const id of ids) owed.delete(id);
    },
    async startListing(source, collection) {
      for (const key of interruptedIn(source, collection)) unlisted.add(key);
    },
    async interruptedCount(source, collection) {
      return interruptedIn(source, collection).filter((key) => !unlisted.has(key)).length;
    },
    async unlistedCount(source, collection) {
      return interruptedIn(source, collection).filter((key) => unlisted.has(key)).length;
    },
    async heldItems(source, collection, limit, after = "") {
      const held = [...captures.values()].filter(
        (c) =>
          c.source === source &&
          c.collection === collection &&
          c.itemKey > after &&
          (c.outcome === "stored" || c.outcome === "duplicate") &&
          c.documentId !== undefined &&
          documents.has(c.documentId) &&
          !removals.has(removalKey("item", c.itemKey, source)) &&
          !removals.has(removalKey("content", c.documentId)),
      );
      return [...new Set(held.map((c) => c.itemKey))].sort().slice(0, limit);
    },
    async recordDeletionChecks(source, checks) {
      for (const { itemKey, reason } of checks) {
        const key = `${source}:${itemKey}`;
        if (reason === null) upstreamDeletions.delete(key);
        else upstreamDeletions.set(key, reason);
      }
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
        unlisted.delete(key);
      }
      for (const id of storedPublicly(writes)) {
        if (visibility.get(id) === "private" && publishable(id)) makePublic(id);
      }
    },
  };
}

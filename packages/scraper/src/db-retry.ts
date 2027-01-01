import { type DbClient, isTransientDbError } from "@docx-corpus/shared";
import { createRetryGuard, type RetryGuard, type RetryOptions } from "./retry";
import type { CaptureStore, DocumentPromotions } from "./sources/capture-store";

export type ScrapeDb = Pick<
  DbClient,
  | "recordOutcome"
  | "getDocument"
  | "findRemoved"
  | "getProcessedUrlHashes"
  | "getPermanentlyFailedUrlHashes"
  | "getUrlsForCrawl"
  | "getFetchFailures"
  | "upsertDuplicateBatch"
>;

export const createDbGuard = (options: RetryOptions = {}): RetryGuard =>
  createRetryGuard(isTransientDbError, options);

export function guardDb(db: ScrapeDb, guard: RetryGuard): ScrapeDb {
  return {
    recordOutcome: (doc) => guard.run(() => db.recordOutcome(doc)),
    getDocument: (sha256) => guard.run(() => db.getDocument(sha256)),
    findRemoved: (sha256, url) => guard.run(() => db.findRemoved(sha256, url)),
    getProcessedUrlHashes: (opts) => guard.run(() => db.getProcessedUrlHashes(opts)),
    getPermanentlyFailedUrlHashes: () => guard.run(() => db.getPermanentlyFailedUrlHashes()),
    getUrlsForCrawl: (crawlId) => guard.run(() => db.getUrlsForCrawl(crawlId)),
    getFetchFailures: (crawlId) => guard.run(() => db.getFetchFailures(crawlId)),
    upsertDuplicateBatch: (records) => guard.run(() => db.upsertDuplicateBatch(records)),
  };
}

export function guardCaptureStore(store: CaptureStore, guard: RetryGuard): CaptureStore {
  return {
    collectionState: (source, collection) =>
      guard.run(() => store.collectionState(source, collection)),
    saveCursor: (source, collection, version, cursor) =>
      guard.run(() => store.saveCursor(source, collection, version, cursor)),
    completeCollection: (source, collection, version) =>
      guard.run(() => store.completeCollection(source, collection, version)),
    priorCaptures: (source, collection, itemKeys) =>
      guard.run(() => store.priorCaptures(source, collection, itemKeys)),
    removedItems: (source, probes) => guard.run(() => store.removedItems(source, probes)),
    removedContent: (sha256) => guard.run(() => store.removedContent(sha256)),
    findDocument: (sha256) => guard.run(() => store.findDocument(sha256)),
    insertDocument: (document) => guard.run(() => store.insertDocument(document)),
    recordCaptures: (writes) => guard.run(() => store.recordCaptures(writes)),
    startListing: (source, collection) => guard.run(() => store.startListing(source, collection)),
    interruptedCount: (source, collection) =>
      guard.run(() => store.interruptedCount(source, collection)),
    unlistedCount: (source, collection) => guard.run(() => store.unlistedCount(source, collection)),
    heldItems: (source, collection, limit, after) =>
      guard.run(() => store.heldItems(source, collection, limit, after)),
    recordDeletionChecks: (source, checks) =>
      guard.run(() => store.recordDeletionChecks(source, checks)),
  };
}

export function guardPromotions(
  promotions: DocumentPromotions,
  guard: RetryGuard,
): DocumentPromotions {
  return {
    pendingPromotions: (limit, after) =>
      guard.run(() => promotions.pendingPromotions(limit, after)),
    pendingAmong: (ids) => guard.run(() => promotions.pendingAmong(ids)),
    promoteDocument: (id) => guard.run(() => promotions.promoteDocument(id)),
    owedPublications: (limit) => guard.run(() => promotions.owedPublications(limit)),
    owedAmong: (ids) => guard.run(() => promotions.owedAmong(ids)),
    settlePublications: (ids) => guard.run(() => promotions.settlePublications(ids)),
    isPublic: (id) => promotions.isPublic(id),
    committedPublication: (id) => promotions.committedPublication(id),
    committedExtraction: (id) => guard.run(() => promotions.committedExtraction(id)),
  };
}

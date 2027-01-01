import type { CaptureStore, Removal } from "../capture-store";
import { decodeRemoved, headDate, type PmcIndex, removedName, snapshotOf } from "./snapshot";

export type Removals = ReadonlyMap<string, string>;

export async function loadRemovals(index: PmcIndex): Promise<Map<string, string>> {
  const removals = new Map<string, string>();
  const seen = new Set<string>();
  for (let date = await headDate(index); date !== null && !seen.has(date);) {
    seen.add(date);
    const snapshot = await snapshotOf(index, date);
    if (snapshot === null) throw new Error(`PMC inventory ${date} has no readable manifest`);
    const bytes = await index.read(removedName(date));
    const versions = bytes === null ? [] : decodeRemoved(bytes);
    if (versions.length !== snapshot.removed) {
      const found = bytes === null ? "is missing" : `lists ${versions.length}`;
      throw new Error(
        `${removedName(date)} ${found}, but its manifest counts ${snapshot.removed} removed article versions`,
      );
    }
    for (const version of versions) {
      if (!removals.has(version)) removals.set(version, date);
    }
    date = snapshot.previous;
  }
  return removals;
}

export const versionOfKey = (itemKey: string): string => itemKey.slice(0, itemKey.indexOf("/"));

export function removalOf(date: string): Removal {
  return {
    match: "item",
    reason: `removed from the PMC bucket: its article version is not in the ${date} inventory`,
  };
}

export function withRemovals(store: CaptureStore, removals: Removals): CaptureStore {
  return {
    collectionState: (source, collection) => store.collectionState(source, collection),
    saveCursor: (source, collection, version, cursor) =>
      store.saveCursor(source, collection, version, cursor),
    completeCollection: (source, collection, version) =>
      store.completeCollection(source, collection, version),
    priorCaptures: (source, collection, itemKeys) =>
      store.priorCaptures(source, collection, itemKeys),
    removedContent: (sha256) => store.removedContent(sha256),
    findDocument: (sha256) => store.findDocument(sha256),
    insertDocument: (document) => store.insertDocument(document),
    recordCaptures: (writes) => store.recordCaptures(writes),
    startListing: (source, collection) => store.startListing(source, collection),
    interruptedCount: (source, collection) => store.interruptedCount(source, collection),
    unlistedCount: (source, collection) => store.unlistedCount(source, collection),
    async removedItems(source, probes) {
      const found = await store.removedItems(source, probes);
      if (source !== "pmc") return found;
      for (const { itemKey } of probes) {
        const date = removals.get(versionOfKey(itemKey));
        if (date !== undefined && !found.has(itemKey)) found.set(itemKey, removalOf(date));
      }
      return found;
    },
  };
}

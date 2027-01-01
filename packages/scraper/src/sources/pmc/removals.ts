import { decodeRemoved, headDate, type PmcIndex, removedName, snapshotOf } from "./snapshot";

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

export const reasonOf = (date: string): string =>
  `removed from the PMC bucket: its article version is not in the ${date} inventory`;

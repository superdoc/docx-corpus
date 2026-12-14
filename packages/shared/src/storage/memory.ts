import type { KeyListing, Storage } from "./types";

export interface MemoryStorage extends Storage, KeyListing {
  readonly objects: ReadonlyMap<string, Uint8Array>;
}

const bytesOf = (content: Uint8Array | string): Uint8Array =>
  typeof content === "string" ? new TextEncoder().encode(content) : content;

export function createMemoryStorage(): MemoryStorage {
  const objects = new Map<string, Uint8Array>();
  return {
    objects,
    read: async (key) => objects.get(key) ?? null,
    exists: async (key) => objects.has(key),
    async write(key, content) {
      objects.set(key, bytesOf(content));
    },
    async writeIfNotExists(key, content) {
      if (objects.has(key)) return false;
      objects.set(key, content);
      return true;
    },
    async copy(from, to) {
      const content = objects.get(from);
      if (content === undefined) return false;
      objects.set(to, content);
      return true;
    },
    async delete(key) {
      objects.delete(key);
    },
    async *list(prefix) {
      yield* [...objects.keys()].filter((key) => key.startsWith(prefix)).sort();
    },
  };
}

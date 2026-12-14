import type { KeyAges, KeyListing, Storage } from "./types";

export interface MemoryStorage extends Storage, KeyListing, KeyAges {
  readonly objects: ReadonlyMap<string, Uint8Array>;
}

const bytesOf = (content: Uint8Array | string): Uint8Array =>
  typeof content === "string" ? new TextEncoder().encode(content) : content;

export function createMemoryStorage(): MemoryStorage {
  const objects = new Map<string, Uint8Array>();
  const modified = new Map<string, number>();
  const etags = new Map<string, string>();
  let clock = 0;
  const put = (key: string, content: Uint8Array) => {
    clock = Math.max(Date.now(), clock + 1);
    objects.set(key, content);
    modified.set(key, clock);
    etags.set(key, `"${new Bun.CryptoHasher("md5").update(content).digest("hex")}"`);
  };
  return {
    objects,
    read: async (key) => objects.get(key) ?? null,
    exists: async (key) => objects.has(key),
    async write(key, content) {
      put(key, bytesOf(content));
    },
    async writeIfNotExists(key, content) {
      if (objects.has(key)) return false;
      put(key, content);
      return true;
    },
    async copy(from, to) {
      const content = objects.get(from);
      if (content === undefined) return false;
      put(to, content);
      return true;
    },
    async delete(key) {
      objects.delete(key);
      modified.delete(key);
      etags.delete(key);
    },
    modified: async (key) => modified.get(key) ?? null,
    async *list(prefix) {
      for (const key of [...objects.keys()].filter((k) => k.startsWith(prefix)).sort()) {
        const at = modified.get(key);
        const etag = etags.get(key);
        if (at !== undefined && etag !== undefined) yield { key, modified: at, etag };
      }
    },
  };
}

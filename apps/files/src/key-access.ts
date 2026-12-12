import { hashKey } from "@docx-corpus/shared/download-keys";
import type { KeyDirectory } from "./accounts";

export const KEY_CACHE_TTL_MS = 60_000;
export const KEY_CACHE_STALE_MS = 60 * 60_000;
export const MAX_ENTRIES = 10_000;

interface Entry<V> {
  value: V;
  loadedAt: number;
}

/**
 * Remembers lookups for `ttlMs`. When a lookup fails, it serves the last value it had,
 * for up to `staleMs`, and rethrows if it had none.
 */
export class LookupCache<V> {
  private readonly entries = new Map<string, Entry<V>>();
  private readonly pending = new Map<string, Promise<V>>();

  constructor(
    private readonly load: (key: string) => Promise<V>,
    private readonly now: () => number,
    private readonly ttlMs = KEY_CACHE_TTL_MS,
    private readonly staleMs = KEY_CACHE_STALE_MS,
  ) {}

  get(key: string): Promise<V> {
    const entry = this.entries.get(key);
    if (entry && this.now() - entry.loadedAt < this.ttlMs) return Promise.resolve(entry.value);
    const inFlight = this.pending.get(key);
    if (inFlight) return inFlight;
    const loading: Promise<V> = this.load(key)
      .then((value) => {
        if (this.pending.get(key) !== loading) return value;
        this.entries.delete(key);
        if (this.entries.size >= MAX_ENTRIES) {
          const oldest = this.entries.keys().next().value;
          if (oldest !== undefined) this.entries.delete(oldest);
        }
        this.entries.set(key, { value, loadedAt: this.now() });
        return value;
      })
      .catch((error: unknown) => {
        const current = this.pending.get(key) === loading;
        if (current && entry && this.now() - entry.loadedAt < this.staleMs) return entry.value;
        throw error;
      })
      .finally(() => {
        if (this.pending.get(key) === loading) this.pending.delete(key);
      });
    this.pending.set(key, loading);
    return loading;
  }

  /** Forgets the value, and keeps a lookup already under way from caching or serving it. */
  delete(key: string): void {
    this.entries.delete(key);
    this.pending.delete(key);
  }
}

export interface KeyAccess {
  prefixForKey(key: string): Promise<string | null>;
  isActive(prefix: string): Promise<boolean>;
  forget(prefix: string, keyHash: string): void;
}

export function createKeyAccess(directory: KeyDirectory, now: () => number): KeyAccess {
  const byHash = new LookupCache((hash) => directory.prefixForHash(hash), now);
  const byPrefix = new LookupCache((prefix) => directory.isActive(prefix), now);
  return {
    async prefixForKey(key) {
      return byHash.get(await hashKey(key));
    },
    isActive: (prefix) => byPrefix.get(prefix),
    forget(prefix, keyHash) {
      byHash.delete(keyHash);
      byPrefix.delete(prefix);
    },
  };
}

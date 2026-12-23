import { createLocalStorage } from "./storage/local";
import { createR2Storage } from "./storage/r2";
import type { R2Config, Storage } from "./storage/types";

export class ConfigError extends Error {}

export function positiveInt(
  value: string | undefined,
  name: string,
  max = Number.POSITIVE_INFINITY,
): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) {
    throw new ConfigError(`${name} must be a positive integer, got "${value}"`);
  }
  if (n > max) throw new ConfigError(`${name} must be at most ${max}, got "${value}"`);
  return n;
}

export function loadDatabaseUrl(): string {
  const url = process.env.DATABASE_URL;
  if (!url) throw new ConfigError("DATABASE_URL is not set (see .env.example)");
  return url;
}

export function loadR2Config(): R2Config | null {
  const {
    CLOUDFLARE_ACCOUNT_ID,
    R2_ACCESS_KEY_ID,
    R2_SECRET_ACCESS_KEY,
    R2_BUCKET_NAME,
    R2_ENDPOINT,
  } = process.env;
  if (!R2_ACCESS_KEY_ID || !R2_SECRET_ACCESS_KEY) return null;
  if (!CLOUDFLARE_ACCOUNT_ID && !R2_ENDPOINT) return null;
  return {
    accountId: CLOUDFLARE_ACCOUNT_ID ?? "",
    accessKeyId: R2_ACCESS_KEY_ID,
    secretAccessKey: R2_SECRET_ACCESS_KEY,
    bucket: R2_BUCKET_NAME || "docx-corpus",
    ...(R2_ENDPOINT ? { endpoint: R2_ENDPOINT } : {}),
  };
}

export function describeR2(r2: R2Config): string {
  return `R2 (${r2.endpoint ? `${r2.bucket} at ${r2.endpoint}` : r2.bucket})`;
}

export function localStoragePath(): string {
  return process.env.STORAGE_PATH || "./corpus";
}

export function loadStorage(): { storage: Storage; location: string } {
  const r2 = loadR2Config();
  if (r2) return { storage: createR2Storage(r2), location: describeR2(r2) };
  const localPath = localStoragePath();
  return { storage: createLocalStorage(localPath), location: `local (${localPath})` };
}

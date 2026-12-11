import { createLocalStorage } from "./storage/local";
import { createR2Storage } from "./storage/r2";
import type { R2Config, Storage } from "./storage/types";

/** A missing or invalid setting; the CLI prints its message without a stack trace. */
export class ConfigError extends Error {}

export function loadDatabaseUrl(): string {
  const url = process.env.DATABASE_URL;
  if (!url) throw new ConfigError("DATABASE_URL is not set (see .env.example)");
  return url;
}

/**
 * R2 credentials from the environment, or null unless both keys and either the account ID or
 * R2_ENDPOINT are set. R2_ENDPOINT points at another S3-compatible store, such as a local one.
 */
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

/** The bucket, and the endpoint when R2_ENDPOINT replaces R2, for the command's Storage line. */
export function describeR2(r2: R2Config): string {
  return `R2 (${r2.endpoint ? `${r2.bucket} at ${r2.endpoint}` : r2.bucket})`;
}

/** R2 when its credentials are set, otherwise files under STORAGE_PATH. */
export function loadStorage(): { storage: Storage; location: string } {
  const r2 = loadR2Config();
  if (r2) return { storage: createR2Storage(r2), location: describeR2(r2) };
  const localPath = process.env.STORAGE_PATH || "./corpus";
  return { storage: createLocalStorage(localPath), location: `local (${localPath})` };
}

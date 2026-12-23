import {
  ConfigError,
  generateManifest,
  keyValue,
  loadDatabaseUrl,
  loadR2Config,
  type R2Config,
  writeLine,
} from "@docx-corpus/shared";
import { parseFlags } from "../flags";

const HELP = `
corpus manifest - Regenerate manifest.txt

Usage
  corpus manifest

Writes the ID of every published document to manifest.txt under
STORAGE_PATH and uploads it to R2. 'corpus scrape' does this at the end of a
run unless --no-manifest is passed.

Environment Variables
  DATABASE_URL            PostgreSQL connection string (required)
  STORAGE_PATH            Local directory for manifest.txt (default: ./corpus)
  CLOUDFLARE_ACCOUNT_ID   Cloudflare account ID
  R2_ACCESS_KEY_ID        R2 access key
  R2_SECRET_ACCESS_KEY    R2 secret key
  R2_BUCKET_NAME          R2 bucket (default: docx-corpus)
`;

export interface ManifestDeps {
  generate?: typeof generateManifest;
  r2?: () => R2Config | null;
  databaseUrl?: () => string;
  storagePath?: string;
}

export async function runManifest(
  args: string[],
  {
    generate = generateManifest,
    r2: loadR2 = loadR2Config,
    databaseUrl = loadDatabaseUrl,
    storagePath = process.env.STORAGE_PATH || "./corpus",
  }: ManifestDeps = {},
) {
  parseFlags(args, HELP, {});
  const r2 = loadR2();
  if (!r2) throw new ConfigError("corpus manifest needs R2 credentials to upload manifest.txt.");
  const manifest = await generate(databaseUrl(), storagePath, r2);
  if (!manifest) {
    writeLine("No published documents, so the manifest was not written.");
    return;
  }
  keyValue("Documents", manifest.count);
  keyValue("File", manifest.path);
}

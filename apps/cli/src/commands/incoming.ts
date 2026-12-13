import {
  deleteStagedObjects,
  findOrphanedStagedObjects,
  type IncomingBucket,
  MIN_ORPHAN_AGE_HOURS,
  r2IncomingBucketFor,
} from "@docx-corpus/scraper";
import {
  blank,
  ConfigError,
  describeR2,
  header,
  keyValue,
  loadR2Config,
  section,
  writeLine,
} from "@docx-corpus/shared";
import { parseFlags } from "../flags";
import { version } from "../../../../package.json";

const HELP = `
corpus incoming - Find and delete staged files a stopped scrape left in incoming/

Usage
  corpus incoming [options]

The cc-fetch Lambda stages each new document under incoming/ until the
scrape copies it to documents/ and deletes the staged copy. A scrape
that is killed, or that times out while stopping, can leave staged files
behind. They are never served. This lists the ones older than
--older-than hours, and deletes them with --delete. A running scrape
moves a staged file to documents/ minutes after the Lambda writes it,
unless a database or R2 call stalls. If --delete removes a file that a
stalled scrape still needs, that record fails as interrupted and the
scrape stops with an error; rerunning it fetches the record again.

Options
  --older-than <hours>  Minimum age of a staged file, at least ${MIN_ORPHAN_AGE_HOURS} (default: 24)
  --delete              Delete the files it finds (default: only list them)
  --help, -h            Show this help

Environment Variables
  CLOUDFLARE_ACCOUNT_ID   Cloudflare account ID (required)
  R2_ACCESS_KEY_ID        R2 access key (required)
  R2_SECRET_ACCESS_KEY    R2 secret key (required)
  R2_BUCKET_NAME          R2 bucket (default: docx-corpus)

Examples
  corpus incoming
  corpus incoming --older-than 48 --delete
`;

export function parseOlderThan(value: string | undefined): number {
  if (value === undefined) return 24;
  const hours = Number(value);
  if (!Number.isFinite(hours) || hours < MIN_ORPHAN_AGE_HOURS) {
    throw new ConfigError(
      `--older-than must be a number of hours of at least ${MIN_ORPHAN_AGE_HOURS}, got "${value}"`,
    );
  }
  return hours;
}

export async function cleanIncoming(
  bucket: IncomingBucket,
  { olderThanHours, remove }: { olderThanHours: number; remove: boolean },
  now = new Date(),
) {
  const orphans = await findOrphanedStagedObjects(bucket, olderThanHours, now);
  const bytes = orphans.reduce((sum, object) => sum + object.size, 0);
  section("Staged files");
  keyValue("Older than", `${olderThanHours} hours`);
  keyValue("Found", `${orphans.length} (${(bytes / (1024 * 1024)).toFixed(1)} MB)`);
  const oldest = orphans.reduce<Date | undefined>(
    (min, object) => (min && min <= object.lastModified ? min : object.lastModified),
    undefined,
  );
  if (oldest) keyValue("Oldest", oldest.toISOString());
  blank();
  if (!remove) {
    if (orphans.length > 0) writeLine("Dry run. Pass --delete to delete them.");
    return { found: orphans.length, deleted: 0 };
  }
  const { deleted, errors } = await deleteStagedObjects(bucket, orphans);
  keyValue("Deleted", deleted);
  if (errors.length > 0) {
    throw new Error(`Could not delete ${errors.length} staged files:\n  ${errors.join("\n  ")}`);
  }
  return { found: orphans.length, deleted };
}

export async function runIncoming(args: string[]) {
  const flags = parseFlags(args, HELP, {
    "older-than": { type: "string" },
    delete: { type: "boolean" },
  });
  const olderThanHours = parseOlderThan(flags["older-than"]);
  const r2 = loadR2Config();
  if (!r2) {
    throw new ConfigError(
      "R2 credentials are required. Set CLOUDFLARE_ACCOUNT_ID, R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY",
    );
  }
  header("docx-corpus", version);
  keyValue("Storage", describeR2(r2));
  blank();
  await cleanIncoming(r2IncomingBucketFor(r2), {
    olderThanHours,
    remove: flags.delete ?? false,
  });
}

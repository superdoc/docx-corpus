import { DeleteObjectCommand, ListObjectsV2Command } from "@aws-sdk/client-s3";
import { createR2Client, type R2Config } from "@docx-corpus/shared";
import pLimit from "p-limit";

export const INCOMING_PREFIX = "incoming/";
export const MIN_ORPHAN_AGE_HOURS = 1;

const STAGED_KEY = /^incoming\/[0-9a-f]{64}\/[0-9a-z-]+\.docx$/;
const PARALLEL_DELETES = 16;

export interface StagedObject {
  key: string;
  lastModified: Date;
  size: number;
}

export interface IncomingBucket {
  list(continuationToken?: string): Promise<{ objects: StagedObject[]; next?: string }>;
  delete(key: string): Promise<void>;
}

export type SendIncoming = (
  command: ListObjectsV2Command | DeleteObjectCommand,
) => Promise<unknown>;

function field(value: unknown, name: string): unknown {
  return typeof value === "object" && value !== null
    ? new Map(Object.entries(value)).get(name)
    : undefined;
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? Array.from<unknown>(value) : [];
}

export function r2IncomingBucket(send: SendIncoming, bucket: string): IncomingBucket {
  return {
    async list(continuationToken) {
      const response = await send(
        new ListObjectsV2Command({
          Bucket: bucket,
          Prefix: INCOMING_PREFIX,
          ContinuationToken: continuationToken,
        }),
      );
      const objects: StagedObject[] = [];
      for (const item of list(field(response, "Contents"))) {
        const key = field(item, "Key");
        const lastModified = field(item, "LastModified");
        const size = field(item, "Size");
        if (typeof key === "string" && lastModified instanceof Date) {
          objects.push({ key, lastModified, size: typeof size === "number" ? size : 0 });
        }
      }
      const next = field(response, "NextContinuationToken");
      return typeof next === "string" ? { objects, next } : { objects };
    },
    async delete(key) {
      await send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
    },
  };
}

export function r2IncomingBucketFor(r2: R2Config): IncomingBucket {
  const client = createR2Client(r2);
  return r2IncomingBucket(
    (command) =>
      command instanceof ListObjectsV2Command ? client.send(command) : client.send(command),
    r2.bucket,
  );
}

export async function findOrphanedStagedObjects(
  bucket: IncomingBucket,
  olderThanHours: number,
  now: Date = new Date(),
): Promise<StagedObject[]> {
  if (!(olderThanHours >= MIN_ORPHAN_AGE_HOURS)) {
    throw new RangeError(
      `olderThanHours must be at least ${MIN_ORPHAN_AGE_HOURS}, so a running scrape keeps its staged files`,
    );
  }
  const cutoff = now.getTime() - olderThanHours * 3_600_000;
  const orphans: StagedObject[] = [];
  let token: string | undefined;
  do {
    const page = await bucket.list(token);
    for (const object of page.objects) {
      if (STAGED_KEY.test(object.key) && object.lastModified.getTime() < cutoff) {
        orphans.push(object);
      }
    }
    token = page.next;
  } while (token);
  return orphans;
}

export async function deleteStagedObjects(
  bucket: IncomingBucket,
  objects: StagedObject[],
): Promise<{ deleted: number; errors: string[] }> {
  if (objects.some((object) => !STAGED_KEY.test(object.key))) {
    throw new Error("Refusing to delete a key outside incoming/{sha256}/{id}.docx");
  }
  const limit = pLimit(PARALLEL_DELETES);
  const errors: string[] = [];
  let deleted = 0;
  await Promise.all(
    objects.map((object) =>
      limit(async () => {
        try {
          await bucket.delete(object.key);
          deleted++;
        } catch (err) {
          errors.push(`${object.key}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }),
    ),
  );
  return { deleted, errors };
}

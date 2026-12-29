import {
  CopyObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { giveUpWhenQuiet, type QuietLimits } from "./quiet";
import type { KeyAges, KeyListing, R2Config, Storage } from "./types";

export function isMissingObjectError(err: unknown, name: string): boolean {
  if (typeof err !== "object" || err === null) return false;
  if ("name" in err && err.name === name) return true;
  if (!("$metadata" in err)) return false;
  const metadata = err.$metadata;
  return (
    typeof metadata === "object" &&
    metadata !== null &&
    "httpStatusCode" in metadata &&
    metadata.httpStatusCode === 404
  );
}

const R2_CONNECT_MS = 10_000;
const R2_QUIET: QuietLimits = { idleMs: 60_000, uploadIdleMs: 300_000 };

export function createR2Client(config: R2Config, quiet: QuietLimits = R2_QUIET): S3Client {
  const client = new S3Client({
    region: "auto",
    endpoint: config.endpoint ?? `https://${config.accountId}.r2.cloudflarestorage.com`,
    forcePathStyle: config.endpoint !== undefined,
    credentials: {
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
    },
    requestHandler: { connectionTimeout: R2_CONNECT_MS },
  });
  giveUpWhenQuiet(client.config.requestHandler, quiet);
  return client;
}

function bytesWithKnownLengthForS3(content: Uint8Array | string): Uint8Array {
  return typeof content === "string" ? new TextEncoder().encode(content) : content;
}

type R2Storage = Storage & KeyListing & KeyAges;

function modifiedAt(key: string, at: Date | undefined): number {
  if (at === undefined) throw new Error(`R2 reported no last-modified time for ${key}`);
  return at.getTime();
}

export function createR2Storage(
  config: R2Config,
  client: S3Client = createR2Client(config),
): R2Storage {
  const bucket = config.bucket;

  async function exists(key: string): Promise<boolean> {
    try {
      await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
      return true;
    } catch (err) {
      if (isMissingObjectError(err, "NotFound")) {
        return false;
      }
      throw err;
    }
  }

  const storage: R2Storage = {
    async read(key: string): Promise<Uint8Array | null> {
      try {
        const response = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
        if (!response.Body) return null;
        return new Uint8Array(await response.Body.transformToByteArray());
      } catch (err) {
        if (isMissingObjectError(err, "NoSuchKey")) {
          return null;
        }
        throw err;
      }
    },

    exists,

    async write(key: string, content: Uint8Array | string): Promise<void> {
      const body = bytesWithKnownLengthForS3(content);

      await client.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: key,
          Body: body,
          ContentLength: body.length,
        }),
      );
    },

    async writeIfNotExists(key: string, content: Uint8Array): Promise<boolean> {
      if (await exists(key)) return false;
      await storage.write(key, content);
      return true;
    },

    async copy(from: string, to: string): Promise<boolean> {
      try {
        await client.send(
          new CopyObjectCommand({
            Bucket: bucket,
            Key: to,
            CopySource: `${bucket}/${from.split("/").map(encodeURIComponent).join("/")}`,
          }),
        );
        return true;
      } catch (err) {
        if (isMissingObjectError(err, "NoSuchKey")) return false;
        throw err;
      }
    },

    async delete(key: string): Promise<void> {
      await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
    },

    async modified(key: string): Promise<number | null> {
      try {
        const head = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
        return modifiedAt(key, head.LastModified);
      } catch (err) {
        if (isMissingObjectError(err, "NotFound")) return null;
        throw err;
      }
    },

    async *list(prefix: string) {
      let token: string | undefined;
      do {
        const page = await client.send(
          new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, ContinuationToken: token }),
        );
        for (const object of page.Contents ?? []) {
          if (object.Key !== undefined) {
            const modified = modifiedAt(object.Key, object.LastModified);
            if (object.ETag === undefined) throw new Error(`R2 reported no ETag for ${object.Key}`);
            yield { key: object.Key, modified, etag: object.ETag };
          }
        }
        token = page.IsTruncated ? page.NextContinuationToken : undefined;
      } while (token !== undefined);
    },
  };

  return storage;
}

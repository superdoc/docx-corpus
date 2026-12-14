import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  PutObjectCommand,
  type S3Client,
  UploadPartCommand,
} from "@aws-sdk/client-s3";
import {
  ConfigError,
  createLocalStorage,
  createR2Client,
  createR2Storage,
  type R2Config,
  type Storage,
} from "@docx-corpus/shared";
import { mkdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isRecord } from "@docx-corpus/shared/is-record";
import type { FileSink } from "bun";
import type { SourceContext } from "../types";
import { VERSION } from "./dump";
import type { Skip } from "./records";

export const INDEX_PREFIX = "zenodo-index/v1/";
export const HEAD = "head.json";

export interface TextWriter {
  write(text: string): Promise<void>;
  end(): Promise<void>;
  abort(): Promise<void>;
}

export interface ZenodoIndex {
  read(name: string): Promise<string | null>;
  write(name: string, text: string): Promise<void>;
  writer(name: string): TextWriter;
}

function bufferedWriter(write: (text: string) => Promise<void>): TextWriter {
  let parts: string[] = [];
  return {
    write: async (text) => {
      parts.push(text);
    },
    end: () => write(parts.join("")),
    abort: async () => {
      parts = [];
    },
  };
}

export interface Manifest {
  version_id: string;
  created: string;
  md5: string;
  shards: number;
  candidates: number;
  records: number;
  skipped: Partial<Record<Skip, number>>;
  deletions: { version_id: string; created: string; records: number } | null;
  prepared_at: string;
}

export interface Cursor {
  version: string;
  shard: number;
}

export function storageIndex(storage: Pick<Storage, "read" | "write">): ZenodoIndex {
  return {
    async read(name) {
      const bytes = await storage.read(`${INDEX_PREFIX}${name}`);
      return bytes === null ? null : new TextDecoder().decode(bytes);
    },
    write: (name, text) => storage.write(`${INDEX_PREFIX}${name}`, text),
    writer: (name) => bufferedWriter((text) => storage.write(`${INDEX_PREFIX}${name}`, text)),
  };
}

const FLUSH_BYTES = 1 << 20;

export function localIndex(dir: string): ZenodoIndex {
  return {
    ...storageIndex(createLocalStorage(dir)),
    writer(name) {
      const path = join(dir, `${INDEX_PREFIX}${name}`);
      let sink: FileSink | null = null;
      let parts: string[] = [];
      let size = 0;
      const flush = async () => {
        if (sink === null) {
          await mkdir(dirname(path), { recursive: true });
          await Bun.write(path, "");
          sink = Bun.file(path).writer();
        }
        await sink.write(parts.join(""));
        await sink.flush();
        parts = [];
        size = 0;
      };
      return {
        async write(text) {
          parts.push(text);
          size += text.length;
          if (size >= FLUSH_BYTES) await flush();
        },
        async end() {
          try {
            await flush();
          } finally {
            await sink?.end();
          }
        },
        async abort() {
          parts = [];
          try {
            await sink?.end();
          } finally {
            await rm(path, { force: true });
          }
        },
      };
    },
  };
}

export const PART_BYTES = 8 * 1024 * 1024;

export function r2Index(
  r2: R2Config,
  client: S3Client = createR2Client(r2),
  partBytes = PART_BYTES,
): ZenodoIndex {
  const Bucket = r2.bucket;
  return {
    ...storageIndex(createR2Storage(r2, client)),
    writer(name) {
      const Key = `${INDEX_PREFIX}${name}`;
      const encoder = new TextEncoder();
      let text: string[] = [];
      let textLength = 0;
      let bytes: Uint8Array[] = [];
      let size = 0;
      let uploadId: string | null = null;
      const parts: { ETag: string | undefined; PartNumber: number }[] = [];
      const encode = () => {
        const encoded = encoder.encode(text.join(""));
        bytes.push(encoded);
        size += encoded.length;
        text = [];
        textLength = 0;
      };
      const upload = async (length: number) => {
        const all = Buffer.concat(bytes);
        const body = all.subarray(0, length);
        const rest = all.subarray(length);
        bytes = rest.length === 0 ? [] : [rest];
        size = rest.length;
        if (uploadId === null) {
          const created = await client.send(new CreateMultipartUploadCommand({ Bucket, Key }));
          if (created.UploadId === undefined) throw new Error(`R2 gave no upload id for ${Key}`);
          uploadId = created.UploadId;
        }
        const PartNumber = parts.length + 1;
        const { ETag } = await client.send(
          new UploadPartCommand({
            Bucket,
            Key,
            UploadId: uploadId,
            PartNumber,
            Body: body,
            ContentLength: body.length,
          }),
        );
        parts.push({ ETag, PartNumber });
      };
      return {
        async write(part) {
          text.push(part);
          textLength += part.length;
          if (textLength >= FLUSH_BYTES) encode();
          while (size >= partBytes) await upload(partBytes);
        },
        async end() {
          encode();
          while (size >= partBytes) await upload(partBytes);
          if (uploadId === null) {
            const Body = Buffer.concat(bytes);
            await client.send(
              new PutObjectCommand({ Bucket, Key, Body, ContentLength: Body.length }),
            );
            return;
          }
          if (size > 0) await upload(size);
          await client.send(
            new CompleteMultipartUploadCommand({
              Bucket,
              Key,
              UploadId: uploadId,
              MultipartUpload: { Parts: parts },
            }),
          );
        },
        async abort() {
          text = [];
          bytes = [];
          if (uploadId !== null) {
            await client.send(new AbortMultipartUploadCommand({ Bucket, Key, UploadId: uploadId }));
          }
        },
      };
    },
  };
}

export function memoryIndex(): ZenodoIndex & { files: Map<string, string> } {
  const files = new Map<string, string>();
  return {
    files,
    read: async (name) => files.get(name) ?? null,
    write: async (name, text) => {
      files.set(name, text);
    },
    writer: (name) =>
      bufferedWriter(async (text) => {
        files.set(name, text);
      }),
  };
}

export const INDEX_HELP =
  "Zenodo's candidate shards need a home: set ZENODO_INDEX_DIR to a local directory, " +
  "or ZENODO_INDEX=r2 with R2 credentials";

export function defaultIndex(ctx: SourceContext): ZenodoIndex | null {
  const dir = ctx.env["ZENODO_INDEX_DIR"];
  if (dir !== undefined && dir !== "") return localIndex(dir);
  if (ctx.env["ZENODO_INDEX"] === "r2" && ctx.r2) return r2Index(ctx.r2);
  return null;
}

export function requireIndex(index: ZenodoIndex | null): ZenodoIndex {
  if (index === null) throw new ConfigError(INDEX_HELP);
  return index;
}

export const shardName = (version: string, shard: number): string =>
  `${version}/shard-${String(shard).padStart(5, "0")}.jsonl`;

export const manifestName = (version: string): string => `${version}/manifest.json`;

export const deletionsName = (version: string): string => `${version}/deletions.jsonl`;

const SKIPS: readonly Skip[] = [
  "unreadable",
  "unpublished",
  "deleted",
  "restricted",
  "embargoed",
  "old-version",
  "no-docx",
];

const isSkip = (value: string): value is Skip => SKIPS.some((skip) => skip === value);

const count = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

export function parseManifest(text: string | null): Manifest | null {
  if (text === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(value)) return null;
  const { version_id, created, md5, shards, candidates, records, skipped, deletions } = value;
  const preparedAt = value["prepared_at"];
  if (typeof version_id !== "string" || !VERSION.test(version_id)) return null;
  if (typeof created !== "string" || typeof md5 !== "string" || typeof preparedAt !== "string") {
    return null;
  }
  if (!count(shards) || !count(candidates) || !count(records) || !isRecord(skipped)) return null;
  const skips: Partial<Record<Skip, number>> = {};
  for (const [name, n] of Object.entries(skipped)) {
    if (!count(n) || !isSkip(name)) return null;
    skips[name] = n;
  }
  let deletionInfo: Manifest["deletions"] = null;
  if (deletions !== null) {
    if (!isRecord(deletions)) return null;
    const { version_id: dv, created: dc, records: dr } = deletions;
    if (typeof dv !== "string" || typeof dc !== "string" || !count(dr)) return null;
    deletionInfo = { version_id: dv, created: dc, records: dr };
  }
  return {
    version_id,
    created,
    md5,
    shards,
    candidates,
    records,
    skipped: skips,
    deletions: deletionInfo,
    prepared_at: preparedAt,
  };
}

export async function headVersion(index: ZenodoIndex): Promise<string | null> {
  const text = await index.read(HEAD);
  if (text === null) return null;
  try {
    const value: unknown = JSON.parse(text);
    const version = isRecord(value) ? value["version_id"] : undefined;
    return typeof version === "string" && VERSION.test(version) ? version : null;
  } catch {
    return null;
  }
}

export const formatCursor = (cursor: Cursor): string => JSON.stringify(cursor);

export function parseCursor(value: string): Cursor | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const { version, shard } = parsed;
  if (typeof version !== "string" || !VERSION.test(version)) return null;
  if (typeof shard !== "number" || !Number.isSafeInteger(shard) || shard < 0) return null;
  return { version, shard };
}

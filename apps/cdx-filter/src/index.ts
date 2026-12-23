import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { Upload } from "@aws-sdk/lib-storage";
import {
  CDX_FILTER_VERSION,
  type CdxFilterRequest,
  type CdxFilterResponse,
  cdxShardName,
  filterCdxLine,
  filteredShardKey,
} from "@docx-corpus/scraper/core";
import { Readable, Transform, type TransformCallback } from "node:stream";
import { pipeline } from "node:stream/promises";
import { StringDecoder } from "node:string_decoder";
import { createGunzip } from "node:zlib";
import { logLambda } from "./lambda-log";

const COMMONCRAWL_BUCKET = "commoncrawl";
export const CC_MAX_ATTEMPTS = 30;
const UPLOAD_PART_BYTES = 8 * 1024 * 1024;

export class CdxLineFilter extends Transform {
  private buffer = "";
  private readonly decoder = new StringDecoder("utf8");
  readonly counts = { docx: 0, ooxml: 0, invalid: 0 };

  private accept(line: string) {
    const result = filterCdxLine(line);
    if (result === null) return;
    this.counts[result.kind]++;
    if (result.kind !== "invalid") this.push(`${result.record}\n`);
  }

  override _transform(chunk: Buffer, _: BufferEncoding, cb: TransformCallback) {
    this.buffer += this.decoder.write(chunk);
    const lines = this.buffer.split("\n");
    this.buffer = lines.pop() ?? "";
    for (const line of lines) this.accept(line);
    cb();
  }

  override _flush(cb: TransformCallback) {
    this.accept(this.buffer + this.decoder.end());
    this.buffer = "";
    cb();
  }
}

export interface Deps {
  open: (key: string) => Promise<Readable>;
  upload: (key: string, body: Readable) => Promise<void>;
}

function parseRequest(event: unknown): CdxFilterRequest {
  if (typeof event === "object" && event !== null) {
    const fields = new Map<string, unknown>(Object.entries(event));
    const cdxPath = fields.get("cdxPath");
    const crawlId = fields.get("crawlId");
    if (typeof cdxPath === "string" && cdxShardName(cdxPath) && typeof crawlId === "string") {
      return { cdxPath, crawlId };
    }
  }
  throw new Error("Expected an event with a CDX shard cdxPath and a crawlId");
}

export function createHandler(deps: Deps) {
  return async (event: unknown): Promise<CdxFilterResponse> => {
    const { cdxPath, crawlId } = parseRequest(event);
    const outputKey = filteredShardKey(crawlId, cdxPath);
    logLambda(`Processing: ${cdxPath}`);

    const source = await deps.open(cdxPath);
    const filter = new CdxLineFilter();
    const failures: unknown[] = [];
    await Promise.all([
      pipeline(source, createGunzip(), filter).catch((err: unknown) => {
        failures.push(err);
      }),
      deps.upload(outputKey, filter).catch((err: unknown) => {
        failures.push(err);
        source.destroy();
        filter.destroy();
      }),
    ]);
    if (failures.length > 0) throw failures[0];

    const { docx, ooxml, invalid } = filter.counts;
    const response: CdxFilterResponse = {
      filterVersion: CDX_FILTER_VERSION,
      cdxPath,
      outputKey,
      records: docx + ooxml,
      docx,
      ooxml,
      invalid,
    };
    logLambda(JSON.stringify(response));
    return response;
  };
}

export function awsDeps(commoncrawl: S3Client, r2: S3Client, bucket: string): Deps {
  return {
    async open(key) {
      const { Body } = await commoncrawl.send(
        new GetObjectCommand({ Bucket: COMMONCRAWL_BUCKET, Key: key }),
      );
      if (!(Body instanceof Readable)) throw new Error("S3 returned no readable body");
      return Body;
    },
    async upload(key, body) {
      await new Upload({
        client: r2,
        params: { Bucket: bucket, Key: key, Body: body, ContentType: "application/x-ndjson" },
        partSize: UPLOAD_PART_BYTES,
        queueSize: 2,
      }).done();
    },
  };
}

export const commonCrawlClient = () =>
  new S3Client({ region: "us-east-1", retryMode: "adaptive", maxAttempts: CC_MAX_ATTEMPTS });

export function envDeps(env: Record<string, string | undefined>): Deps {
  const required = (name: string): string => {
    const value = env[name];
    if (!value) throw new Error(`${name} is not set`);
    return value;
  };
  return awsDeps(
    commonCrawlClient(),
    new S3Client({
      region: "auto",
      endpoint: `https://${required("R2_ACCOUNT_ID")}.r2.cloudflarestorage.com`,
      credentials: {
        accessKeyId: required("R2_ACCESS_KEY_ID"),
        secretAccessKey: required("R2_SECRET_ACCESS_KEY"),
      },
    }),
    required("R2_BUCKET_NAME"),
  );
}

let handle: ReturnType<typeof createHandler> | undefined;

export async function handler(event: unknown): Promise<CdxFilterResponse> {
  handle ??= createHandler(envDeps(process.env));
  return handle(event);
}

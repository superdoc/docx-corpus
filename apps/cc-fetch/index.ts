import {
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import {
  backoffDelay,
  CC_FETCH_MAX_RECORDS,
  type CcFetchRecord,
  type CcFetchRequest,
  type CcFetchResponse,
  type CcFetchResult,
  decodeWarcBytes,
  documentKey,
  inspectDocx,
  parseWarcRecord,
  sleep,
  stagingKey,
  warcRange,
} from "@docx-corpus/scraper/core";
import pLimit from "p-limit";
import { logLambda } from "./lambda-log";

const COMMONCRAWL_BUCKET = "commoncrawl";
const MAX_RETRIES = 5;
const MAX_BACKOFF_MS = 16_000;
const PARALLEL_RECORDS = 8;
/** Time kept back from the Lambda timeout to finish reads in flight, upload, and return results. */
const RESERVE_MS = 30_000;

export interface Deps {
  /** Reads a byte range of an object in the commoncrawl bucket. */
  getRange: (key: string, range: string) => Promise<Uint8Array>;
  /** Whether R2 already has the key. */
  exists: (key: string) => Promise<boolean>;
  put: (key: string, body: Uint8Array) => Promise<void>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}

/** The part of the Lambda context the handler uses. */
export interface LambdaContext {
  getRemainingTimeInMillis(): number;
}

/** The commoncrawl bucket client calls awsDeps makes; an S3Client satisfies it. */
export interface CommonCrawlClient {
  send(
    command: GetObjectCommand,
  ): Promise<{ Body?: { transformToByteArray(): Promise<Uint8Array> } }>;
}

/** The R2 client calls awsDeps makes; an S3Client satisfies it. */
export interface R2Client {
  send(command: HeadObjectCommand): Promise<unknown>;
  send(command: PutObjectCommand): Promise<unknown>;
}

type AwsError = { name?: string; message?: string; httpStatusCode?: number };

function awsError(err: unknown): AwsError {
  if (typeof err !== "object" || err === null) return {};
  const metadata = "$metadata" in err ? err.$metadata : undefined;
  return {
    name: "name" in err && typeof err.name === "string" ? err.name : undefined,
    message: "message" in err && typeof err.message === "string" ? err.message : undefined,
    httpStatusCode:
      typeof metadata === "object" &&
      metadata !== null &&
      "httpStatusCode" in metadata &&
      typeof metadata.httpStatusCode === "number"
        ? metadata.httpStatusCode
        : undefined,
  };
}

function errorText(err: unknown): string {
  const { name, message } = awsError(err);
  return name && name !== "Error" ? `${name}: ${message}` : String(message ?? err);
}

/** SlowDown, 429, 5xx, and errors without an HTTP response (network failures) are worth retrying. */
function isRetryable(err: unknown): boolean {
  const { name, httpStatusCode: status } = awsError(err);
  return name === "SlowDown" || status === undefined || status === 429 || status >= 500;
}

/** Gives up early rather than back off past `deadline`, so the invocation still returns its results. */
async function getWithRetry(
  key: string,
  range: string,
  deps: Deps,
  deadline: number,
): Promise<Uint8Array> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await deps.getRange(key, range);
    } catch (err) {
      const failed = `S3 GetObject failed after ${attempt + 1} attempts`;
      if (attempt === MAX_RETRIES || !isRetryable(err)) {
        throw new Error(`${failed}: ${errorText(err)}`);
      }
      const delay = backoffDelay(attempt, MAX_BACKOFF_MS);
      if (deps.now() + delay >= deadline) {
        throw new Error(`${failed}, with no time left to retry: ${errorText(err)}`);
      }
      await deps.sleep(delay);
    }
  }
}

async function fetchRecord(
  record: CcFetchRecord,
  deps: Deps,
  deadline: number,
): Promise<CcFetchResult> {
  const { url } = record;
  let content: Uint8Array;
  let contentDisposition: string | undefined;
  try {
    if (deps.now() >= deadline)
      throw new Error("The invocation ran out of time before this record");
    if (typeof record.warcFilename !== "string" || !record.warcFilename) {
      throw new Error("Record has no warcFilename");
    }
    const range = warcRange(record.offset, record.length);
    const body = await getWithRetry(record.warcFilename, range, deps, deadline);
    ({ content, contentDisposition } = parseWarcRecord(decodeWarcBytes(body)));
  } catch (err) {
    return { url, status: "fetch_failed", error: errorText(err) };
  }

  const check = await inspectDocx(content);
  if (!check.valid) {
    return {
      url,
      status: "invalid",
      sizeBytes: check.sizeBytes,
      error: check.error,
      contentDisposition,
    };
  }
  const { sha256, sizeBytes } = check;
  const staged = stagingKey(sha256, crypto.randomUUID());
  try {
    if (await deps.exists(documentKey(sha256))) {
      return { url, status: "exists", sha256, sizeBytes, contentDisposition };
    }
    await deps.put(staged, content);
  } catch (err) {
    return { url, status: "storage_failed", error: `R2 upload failed: ${errorText(err)}` };
  }
  return { url, status: "staged", sha256, sizeBytes, stagingKey: staged, contentDisposition };
}

export function createHandler(deps: Deps) {
  return async (event: CcFetchRequest, context?: LambdaContext): Promise<CcFetchResponse> => {
    const records = event?.records;
    if (!Array.isArray(records) || records.length > CC_FETCH_MAX_RECORDS) {
      throw new Error(`records must be an array of at most ${CC_FETCH_MAX_RECORDS} records`);
    }
    const deadline = context
      ? deps.now() + context.getRemainingTimeInMillis() - RESERVE_MS
      : Number.POSITIVE_INFINITY;
    const limit = pLimit(PARALLEL_RECORDS);
    const results = await Promise.all(
      records.map((r) => limit(() => fetchRecord(r, deps, deadline))),
    );

    const counts: Record<string, number> = {};
    for (const { status } of results) counts[status] = (counts[status] ?? 0) + 1;
    logLambda(JSON.stringify({ crawlId: event.crawlId, records: records.length, ...counts }));
    return { results };
  };
}

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

export function awsDeps(commoncrawl: CommonCrawlClient, r2: R2Client, bucket: string): Deps {
  return {
    async getRange(key, range) {
      const { Body } = await commoncrawl.send(
        new GetObjectCommand({ Bucket: COMMONCRAWL_BUCKET, Key: key, Range: range }),
      );
      if (!Body) throw new Error("S3 returned no body");
      return Body.transformToByteArray();
    },
    async exists(key) {
      try {
        await r2.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
        return true;
      } catch (err) {
        const { name, httpStatusCode } = awsError(err);
        if (name === "NotFound" || httpStatusCode === 404) return false;
        throw err;
      }
    },
    async put(key, body) {
      await r2.send(
        new PutObjectCommand({ Bucket: bucket, Key: key, Body: body, ContentLength: body.length }),
      );
    },
    sleep,
    now: Date.now,
  };
}

let handle: ReturnType<typeof createHandler> | undefined;

export async function handler(
  event: CcFetchRequest,
  context: LambdaContext,
): Promise<CcFetchResponse> {
  handle ??= createHandler(
    awsDeps(
      // getWithRetry is the only retry policy, so SlowDown is not retried twice over.
      new S3Client({ region: "us-east-1", maxAttempts: 1 }),
      new S3Client({
        region: "auto",
        endpoint: `https://${requiredEnv("R2_ACCOUNT_ID")}.r2.cloudflarestorage.com`,
        credentials: {
          accessKeyId: requiredEnv("R2_ACCESS_KEY_ID"),
          secretAccessKey: requiredEnv("R2_SECRET_ACCESS_KEY"),
        },
      }),
      requiredEnv("R2_BUCKET_NAME"),
    ),
  );
  return handle(event, context);
}

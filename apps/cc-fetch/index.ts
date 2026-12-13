import {
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import {
  type Admission,
  CC_FETCH_MAX_RECORDS,
  type CcFetchRecord,
  type CcFetchRequest,
  type CcFetchResponse,
  type CcFetchResult,
  type Congestion,
  createAdmission,
  decodeWarcBytes,
  documentKey,
  inspectDocx,
  isThrottleError,
  jitteredBackoff,
  parseWarcRecord,
  sleep,
  stagingKey,
  THROTTLE_ERROR_NAMES,
  warcRange,
} from "@docx-corpus/scraper/core";
import { logLambda } from "./lambda-log";

const COMMONCRAWL_BUCKET = "commoncrawl";
const MAX_ATTEMPTS = 20;
const BACKOFF = { baseMs: 2_000, maxMs: 60_000 };
const REQUEST_TIMEOUT_MS = 60_000;
const R2_TIMEOUTS = {
  connectionTimeout: 10_000,
  requestTimeout: 20_000,
  throwOnRequestTimeout: true,
};
const STORAGE_TIMEOUT_MS = 60_000;
const PARALLEL_RECORDS = 8;
const RESERVE_MS = 30_000;
const FINISH_MS = 5_000;
const OUT_OF_TIME = "The invocation ran out of time before this record";

export interface Deps {
  getRange: (key: string, range: string, timeoutMs: number) => Promise<Uint8Array>;
  exists: (key: string, timeoutMs: number) => Promise<boolean>;
  put: (key: string, body: Uint8Array, timeoutMs: number) => Promise<void>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  random: () => number;
}

export interface LambdaContext {
  getRemainingTimeInMillis(): number;
}

export interface CommonCrawlClient {
  send(
    command: GetObjectCommand,
    options?: { abortSignal?: AbortSignal },
  ): Promise<{ Body?: { transformToByteArray(): Promise<Uint8Array> } }>;
}

export interface R2Client {
  send(command: HeadObjectCommand, options?: { abortSignal?: AbortSignal }): Promise<unknown>;
  send(command: PutObjectCommand, options?: { abortSignal?: AbortSignal }): Promise<unknown>;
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
  const { name, message, httpStatusCode } = awsError(err);
  const label = name === "Unknown" && httpStatusCode === 403 ? "Forbidden" : name;
  return label && label !== "Error" ? `${label}: ${message}` : String(message ?? err);
}

function isThrottle(err: unknown): boolean {
  const { name, httpStatusCode: status } = awsError(err);
  return (name !== undefined && THROTTLE_ERROR_NAMES.has(name)) || status === 503 || status === 429;
}

function readFailureText(err: unknown): string {
  const text = errorText(err);
  const { httpStatusCode } = awsError(err);
  return isThrottle(err) && !isThrottleError(text) ? `${text} (HTTP ${httpStatusCode})` : text;
}

function isRetryable(err: unknown): boolean {
  const { httpStatusCode: status } = awsError(err);
  return isThrottle(err) || status === undefined || status >= 500;
}

interface Tally {
  throttles: number;
}

async function getWithRetry(
  key: string,
  range: string,
  deps: Deps,
  deadline: number,
  tally: Tally,
): Promise<Uint8Array> {
  for (let attempt = 0; ; attempt++) {
    try {
      const timeoutMs = Math.max(1, Math.min(REQUEST_TIMEOUT_MS, deadline - deps.now()));
      return await deps.getRange(key, range, timeoutMs);
    } catch (err) {
      if (isThrottle(err)) tally.throttles++;
      const failed = `S3 GetObject failed after ${attempt + 1} attempts`;
      if (attempt + 1 >= MAX_ATTEMPTS || !isRetryable(err)) {
        throw new Error(`${failed}: ${readFailureText(err)}`);
      }
      const delay = jitteredBackoff(attempt, BACKOFF, deps.random);
      if (deps.now() + delay >= deadline) {
        throw new Error(`${failed}, with no time left to retry: ${readFailureText(err)}`);
      }
      await deps.sleep(delay);
    }
  }
}

async function fetchRecord(
  record: CcFetchRecord,
  deps: Deps,
  deadline: number,
  admission: Admission,
  invocation: Tally,
): Promise<CcFetchResult> {
  const ticket = await admission.acquire();
  const tally: Tally = { throttles: 0 };
  let congestion: Congestion | undefined;
  try {
    const result = await stageRecord(record, deps, deadline, tally);
    if (tally.throttles > 0) {
      congestion = result.status === "fetch_failed" ? "overloaded" : "congested";
    } else if (result.error !== OUT_OF_TIME) congestion = "clear";
    return result;
  } finally {
    invocation.throttles += tally.throttles;
    ticket?.release(congestion);
  }
}

async function stageRecord(
  record: CcFetchRecord,
  deps: Deps,
  deadline: number,
  tally: Tally,
): Promise<CcFetchResult> {
  const { url } = record;
  let content: Uint8Array;
  let contentDisposition: string | undefined;
  let truncated: string | undefined;
  try {
    if (deps.now() >= deadline) throw new Error(OUT_OF_TIME);
    if (typeof record.warcFilename !== "string" || !record.warcFilename) {
      throw new Error("Record has no warcFilename");
    }
    const range = warcRange(record.offset, record.length);
    const body = await getWithRetry(record.warcFilename, range, deps, deadline, tally);
    ({ content, contentDisposition, truncated } = parseWarcRecord(decodeWarcBytes(body)));
  } catch (err) {
    return { url, status: "fetch_failed", error: errorText(err) };
  }

  const check = await inspectDocx(content, { warcTruncated: truncated });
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
  const storageMs = () =>
    Math.max(1, Math.min(STORAGE_TIMEOUT_MS, deadline + RESERVE_MS - FINISH_MS - deps.now()));
  try {
    if (await deps.exists(documentKey(sha256), storageMs())) {
      return { url, status: "exists", sha256, sizeBytes, contentDisposition };
    }
    await deps.put(staged, content, storageMs());
  } catch (err) {
    return { url, status: "storage_failed", error: `R2 upload failed: ${errorText(err)}` };
  }
  return { url, status: "staged", sha256, sizeBytes, stagingKey: staged, contentDisposition };
}

export function createHandler(deps: Deps) {
  const admission = createAdmission({
    max: PARALLEL_RECORDS,
    now: deps.now,
    sleep: deps.sleep,
    random: deps.random,
  });
  return async (event: CcFetchRequest, context?: LambdaContext): Promise<CcFetchResponse> => {
    const records = event?.records;
    if (!Array.isArray(records) || records.length > CC_FETCH_MAX_RECORDS) {
      throw new Error(`records must be an array of at most ${CC_FETCH_MAX_RECORDS} records`);
    }
    const deadline = context
      ? deps.now() + context.getRemainingTimeInMillis() - RESERVE_MS
      : Number.POSITIVE_INFINITY;
    const invocation: Tally = { throttles: 0 };
    const results = await Promise.all(
      records.map((r) => fetchRecord(r, deps, deadline, admission, invocation)),
    );

    const counts: Record<string, number> = {};
    for (const { status } of results) counts[status] = (counts[status] ?? 0) + 1;
    const { throttles } = invocation;
    const { limit } = admission.state();
    logLambda(
      JSON.stringify({
        crawlId: event.crawlId,
        records: records.length,
        ...counts,
        throttles,
        limit,
      }),
    );
    return { results, throttles };
  };
}

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

export function awsDeps(commoncrawl: CommonCrawlClient, r2: R2Client, bucket: string): Deps {
  return {
    async getRange(key, range, timeoutMs) {
      const { Body } = await commoncrawl.send(
        new GetObjectCommand({ Bucket: COMMONCRAWL_BUCKET, Key: key, Range: range }),
        { abortSignal: AbortSignal.timeout(timeoutMs) },
      );
      if (!Body) throw new Error("S3 returned no body");
      return Body.transformToByteArray();
    },
    async exists(key, timeoutMs) {
      try {
        await r2.send(new HeadObjectCommand({ Bucket: bucket, Key: key }), {
          abortSignal: AbortSignal.timeout(timeoutMs),
        });
        return true;
      } catch (err) {
        const { name, httpStatusCode } = awsError(err);
        if (name === "NotFound" || httpStatusCode === 404) return false;
        throw err;
      }
    },
    async put(key, body, timeoutMs) {
      await r2.send(
        new PutObjectCommand({ Bucket: bucket, Key: key, Body: body, ContentLength: body.length }),
        { abortSignal: AbortSignal.timeout(timeoutMs) },
      );
    },
    sleep,
    now: Date.now,
    random: Math.random,
  };
}

let handle: ReturnType<typeof createHandler> | undefined;

export async function handler(
  event: CcFetchRequest,
  context: LambdaContext,
): Promise<CcFetchResponse> {
  handle ??= createHandler(
    awsDeps(
      new S3Client({ region: "us-east-1", maxAttempts: 1 }),
      new S3Client({
        region: "auto",
        requestHandler: R2_TIMEOUTS,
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

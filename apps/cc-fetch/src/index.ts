import {
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import {
  type Admission,
  type CcFetchRecord,
  type CcFetchResponse,
  type CcFetchResult,
  type Congestion,
  createAdmission,
  decodeWarcBytes,
  COMMON_CRAWL,
  inspectDocx,
  isThrottleError,
  jitteredBackoff,
  parseCcFetchRequest,
  parseWarcRecord,
  sleep,
  stagingKey,
  THROTTLE_ERROR_NAMES,
  warcRange,
} from "@docx-corpus/scraper/core";
import { type FailureReason, reasonForHttpStatus } from "@docx-corpus/shared/failure-reasons";
import { documentKey } from "@docx-corpus/shared/storage/keys";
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

function readReason(err: unknown): FailureReason {
  const { name, httpStatusCode } = awsError(err);
  if (isThrottle(err)) return "warc_throttled";
  if (name === "NoSuchKey" || name === "InvalidRange") return "warc_not_found";
  return httpStatusCode === undefined ? "warc_network" : reasonForHttpStatus(httpStatusCode);
}

class FetchFailed extends Error {
  readonly httpStatus: number | undefined;

  constructor(
    message: string,
    readonly reason: FailureReason,
    err?: unknown,
  ) {
    super(message);
    this.httpStatus = awsError(err).httpStatusCode;
  }
}

const withStatus = (httpStatus: number | undefined) =>
  httpStatus === undefined ? {} : { httpStatus };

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
        throw new FetchFailed(`${failed}: ${readFailureText(err)}`, readReason(err), err);
      }
      const delay = jitteredBackoff(attempt, BACKOFF, deps.random);
      if (deps.now() + delay >= deadline) {
        throw new FetchFailed(
          `${failed}, with no time left to retry: ${readFailureText(err)}`,
          "deadline_exceeded",
          err,
        );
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
    } else if (!(result.status === "fetch_failed" && result.error === OUT_OF_TIME)) {
      congestion = "clear";
    }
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
    if (deps.now() >= deadline) throw new FetchFailed(OUT_OF_TIME, "deadline_exceeded");
    const range = warcRange(record.offset, record.length);
    const body = await getWithRetry(record.warcFilename, range, deps, deadline, tally);
    ({ content, contentDisposition, truncated } = parseWarcRecord(decodeWarcBytes(body)));
  } catch (err) {
    const error = errorText(err);
    if (!(err instanceof FetchFailed)) {
      return { url, status: "fetch_failed", error, reason: "warc_unparseable" };
    }
    return {
      url,
      status: "fetch_failed",
      error,
      reason: err.reason,
      ...withStatus(err.httpStatus),
    };
  }

  const check = await inspectDocx(content, { warcTruncated: truncated, archive: COMMON_CRAWL });
  if (!check.valid) {
    return {
      url,
      status: "invalid",
      sizeBytes: check.sizeBytes,
      error: check.error,
      reason: check.code,
      contentDisposition,
    };
  }
  const { sha256, sizeBytes } = check;
  const repaired = check.repair === undefined ? {} : { repair: check.repair };
  const staged = stagingKey(sha256, crypto.randomUUID());
  const storageMs = () =>
    Math.max(1, Math.min(STORAGE_TIMEOUT_MS, deadline + RESERVE_MS - FINISH_MS - deps.now()));
  try {
    if (await deps.exists(documentKey(sha256), storageMs())) {
      return { url, status: "exists", sha256, sizeBytes, ...repaired, contentDisposition };
    }
    await deps.put(staged, check.content, storageMs());
  } catch (err) {
    return {
      url,
      status: "storage_failed",
      error: `R2 upload failed: ${errorText(err)}`,
      reason: "stage_upload_failed",
      ...withStatus(awsError(err).httpStatusCode),
    };
  }
  return {
    url,
    status: "staged",
    sha256,
    sizeBytes,
    ...repaired,
    stagingKey: staged,
    contentDisposition,
  };
}

export function createHandler(deps: Deps) {
  const admission = createAdmission({
    max: PARALLEL_RECORDS,
    now: deps.now,
    sleep: deps.sleep,
    random: deps.random,
  });
  return async (event: unknown, context?: LambdaContext): Promise<CcFetchResponse> => {
    const { crawlId, records } = parseCcFetchRequest(event);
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
        crawlId,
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

export async function handler(event: unknown, context: LambdaContext): Promise<CcFetchResponse> {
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

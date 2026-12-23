import { InvocationType, InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda";
import { CopyObjectCommand, DeleteObjectCommand, HeadObjectCommand } from "@aws-sdk/client-s3";
import {
  ConfigError,
  createR2Client,
  isMissingObjectError,
  type R2Config,
} from "@docx-corpus/shared";
import { type Admission, type Congestion, createAdmission } from "../admission";
import { reasonForHttpStatus } from "@docx-corpus/shared/failure-reasons";
import { documentKey } from "@docx-corpus/shared/storage/keys";
import { isAuthError, lambdaAuthError, lambdaConfigError, r2AuthError } from "../fatal-errors";
import {
  FetchFailed,
  type FetchedRecord,
  SourceError,
  StoreInterrupted,
  type WarcSource,
} from "../source";
import { isTransientStagingFailure } from "../store-retry";
import {
  CC_FETCH_FUNCTION,
  CC_FETCH_MAX_RECORDS,
  type CcFetchPayload,
  type CcFetchRequest,
  type CcFetchResult,
  isCcFetchPayload,
  isThrottleError,
  MalformedCcFetchResult,
  parseCcFetchResult,
  throttleCount,
} from "./cc-fetch-protocol";
import type { CdxRecord } from "./cdx-filter-protocol";

export type InvokeCcFetch = (request: CcFetchRequest) => Promise<CcFetchPayload>;

function lambdaErrorMessage(payload: string): string {
  try {
    const parsed: unknown = JSON.parse(payload);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "errorMessage" in parsed &&
      typeof parsed.errorMessage === "string" &&
      parsed.errorMessage
    ) {
      return parsed.errorMessage;
    }
  } catch {}
  return payload || "no error message";
}

export type SendInvoke = (
  command: InvokeCommand,
) => Promise<{ StatusCode?: number; FunctionError?: string; Payload?: Uint8Array }>;

export function lambdaSender(region: string): SendInvoke {
  const lambda = new LambdaClient({ region, maxAttempts: 5 });
  return (command) => lambda.send(command);
}

export function ccFetchInvoker(send: SendInvoke, functionName = CC_FETCH_FUNCTION): InvokeCcFetch {
  return async (request) => {
    let response: Awaited<ReturnType<SendInvoke>>;
    try {
      response = await send(
        new InvokeCommand({
          FunctionName: functionName,
          InvocationType: InvocationType.RequestResponse,
          Payload: JSON.stringify(request),
        }),
      );
    } catch (err) {
      if (isAuthError(err)) throw lambdaAuthError(err, functionName);
      throw err;
    }
    const { StatusCode, FunctionError, Payload } = response;
    const payload = Payload ? new TextDecoder().decode(Payload) : "";
    if (FunctionError) {
      const message = lambdaErrorMessage(payload);
      if (/^[A-Z0-9_]+ is not set$/.test(message)) throw lambdaConfigError(message, functionName);
      throw new Error(`${functionName} Lambda failed: ${message}`);
    }
    if (StatusCode !== 200) throw new Error(`${functionName} Lambda returned status ${StatusCode}`);
    const parsed: unknown = JSON.parse(payload);
    if (!isCcFetchPayload(parsed)) {
      throw new Error(
        `${functionName} Lambda returned an unexpected payload: ${payload.slice(0, 200)}`,
      );
    }
    return parsed;
  };
}

export interface Staging {
  promote(stagingKey: string, key: string): Promise<boolean>;
  drop(stagingKey: string): Promise<void>;
}

export type SendR2 = (
  command: CopyObjectCommand | DeleteObjectCommand | HeadObjectCommand,
) => Promise<unknown>;

export function r2Staging(send: SendR2, bucket: string): Staging {
  const exists = async (key: string) => {
    try {
      await send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
      return true;
    } catch (err) {
      if (isMissingObjectError(err, "NotFound")) return false;
      throw err;
    }
  };
  const drop = async (stagingKey: string) => {
    await send(new DeleteObjectCommand({ Bucket: bucket, Key: stagingKey }));
  };
  return {
    async promote(stagingKey, key) {
      const copied = !(await exists(key));
      if (copied) {
        await send(
          new CopyObjectCommand({
            Bucket: bucket,
            Key: key,
            CopySource: `${bucket}/${stagingKey}`,
          }),
        );
      }
      await drop(stagingKey);
      return copied;
    },
    drop,
  };
}

export function r2StagingFor(r2: R2Config): Staging {
  const client = createR2Client(r2);
  return r2Staging(
    (command) =>
      command instanceof CopyObjectCommand
        ? client.send(command)
        : command instanceof HeadObjectCommand
          ? client.send(command)
          : client.send(command),
    r2.bucket,
  );
}

type FailedResult = Extract<CcFetchResult, { status: "fetch_failed" | "storage_failed" }>;

const isStagingFailure = (result: FailedResult) =>
  result.status === "storage_failed" || result.error.startsWith("R2 upload failed:");

const isTransientStaging = (result: CcFetchResult | MalformedCcFetchResult) =>
  !(result instanceof MalformedCcFetchResult) &&
  (result.status === "storage_failed" || result.status === "fetch_failed") &&
  isStagingFailure(result) &&
  isTransientStagingFailure(result.error, result.httpStatus);

function storageFailure({ error, httpStatus }: FailedResult): Error {
  if (isAuthError(error)) {
    return r2AuthError(error, `the ${CC_FETCH_FUNCTION} Lambda's upload to incoming/`);
  }
  if (isTransientStagingFailure(error, httpStatus)) return new StoreInterrupted(error);
  return new SourceError(error);
}

export function toFetchedRecord(result: CcFetchResult, staging: Staging): FetchedRecord {
  switch (result.status) {
    case "storage_failed":
      throw storageFailure(result);
    case "fetch_failed":
      if (isStagingFailure(result)) throw storageFailure(result);
      throw new FetchFailed(
        `WARC fetch via Lambda failed: ${result.error}`,
        result.reason ??
          (result.httpStatus === undefined ? undefined : reasonForHttpStatus(result.httpStatus)),
      );
    case "invalid": {
      const { sizeBytes, error, contentDisposition } = result;
      return { kind: "invalid", sizeBytes, error, contentDisposition };
    }
    case "exists": {
      const { sha256, sizeBytes, repair, contentDisposition } = result;
      return {
        kind: "docx",
        sha256,
        sizeBytes,
        ...(repair === undefined ? {} : { repair }),
        contentDisposition,
        save: async () => false,
        discard: async () => {},
      };
    }
    case "staged": {
      const { sha256, sizeBytes, repair, stagingKey, contentDisposition } = result;
      return {
        kind: "docx",
        sha256,
        sizeBytes,
        ...(repair === undefined ? {} : { repair }),
        contentDisposition,
        save: (key = documentKey(sha256)) => staging.promote(stagingKey, key),
        discard: () => staging.drop(stagingKey),
      };
    }
  }
}

export const INVOCATION_PAUSE_MS = 15_000;
export const MAX_INVOCATION_PAUSE_MS = 300_000;
export const FAILED_INVOCATIONS_BEFORE_STOPPING = 5;

export function congestionOf(
  results: readonly (CcFetchResult | MalformedCcFetchResult)[],
  throttles: number,
): Congestion {
  const throttledFailure = results.some(
    (result) =>
      !(result instanceof MalformedCcFetchResult) &&
      result.status === "fetch_failed" &&
      isThrottleError(result.error),
  );
  if (throttledFailure || results.some(isTransientStaging)) return "overloaded";
  return throttles > 0 ? "congested" : "clear";
}

interface Pending {
  record: CdxRecord;
  resolve: (fetched: FetchedRecord) => void;
  reject: (err: unknown) => void;
}

export interface LambdaSourceOptions {
  invoke: InvokeCcFetch;
  staging: Staging;
  invocations: number;
  batchSize?: number;
  lingerMs?: number;
  admission?: Admission;
}

const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));

export function lambdaSource({
  invoke,
  staging,
  invocations,
  batchSize = CC_FETCH_MAX_RECORDS,
  lingerMs = 200,
  admission = createAdmission({
    max: invocations,
    backOffOn: "overloaded",
    pauseMs: INVOCATION_PAUSE_MS,
    maxPauseMs: MAX_INVOCATION_PAUSE_MS,
  }),
}: LambdaSourceOptions): WarcSource {
  let batch: Pending[] = [];
  let batchCrawlId = "";
  let timer: ReturnType<typeof setTimeout> | undefined;
  let fatal: ConfigError | undefined;
  let stopped: SourceError | undefined;
  let failedInARow = 0;

  function halt(): SourceError {
    stopped ??= new SourceError("The scrape stopped before this record's cc-fetch invocation", {
      deferred: true,
    });
    admission.close();
    return stopped;
  }

  const stopOn = (err: unknown) => {
    if (err instanceof ConfigError) fatal ??= err;
    if (err instanceof ConfigError || (err instanceof SourceError && !err.deferred)) halt();
  };

  const refusal = () => fatal ?? stopped;

  function settle(items: Pending[], results: readonly (CcFetchResult | MalformedCcFetchResult)[]) {
    if (results.length !== items.length) {
      const failure = new SourceError(
        `cc-fetch returned ${results.length} results for ${items.length} records`,
      );
      stopOn(failure);
      for (const item of items) item.reject(failure);
      return;
    }
    items.forEach((item, i) => {
      try {
        const result = results[i];
        if (result === undefined) throw new SourceError(`cc-fetch returned no result ${i}`);
        if (result.url !== undefined && result.url !== item.record.url) {
          throw new SourceError(
            `cc-fetch result ${i} is for ${result.url}, not ${item.record.url}`,
          );
        }
        if (result instanceof MalformedCcFetchResult) throw result;
        item.resolve(toFetchedRecord(result, staging));
      } catch (err) {
        stopOn(err);
        item.reject(err);
      }
    });
  }

  function invocationFailed(err: unknown): ConfigError | SourceError {
    if (err instanceof ConfigError) {
      stopOn(err);
      return err;
    }
    failedInARow++;
    if (stopped || failedInARow < FAILED_INVOCATIONS_BEFORE_STOPPING) {
      return new SourceError(errorMessage(err), { cause: err, deferred: true });
    }
    halt();
    return new SourceError(
      `${failedInARow} cc-fetch invocations in a row failed, the last with: ${errorMessage(err)}`,
      { cause: err },
    );
  }

  async function run(crawlId: string, items: Pending[]) {
    const ticket = refusal() ? undefined : await admission.acquire();
    const refused = refusal();
    if (!ticket || refused) {
      ticket?.release();
      const failure = refused ?? halt();
      for (const item of items) item.reject(failure);
      return;
    }
    let congestion: Congestion | undefined = "overloaded";
    try {
      const response = await invoke({
        crawlId,
        records: items.map(({ record }) => ({
          url: record.url,
          warcFilename: record.filename,
          offset: record.offset,
          length: record.length,
        })),
      });
      failedInARow = 0;
      const results = response.results.map(parseCcFetchResult);
      congestion = congestionOf(results, throttleCount(response));
      settle(items, results);
    } catch (err) {
      if (err instanceof ConfigError) congestion = undefined;
      const failure = invocationFailed(err);
      for (const item of items) item.reject(failure);
    } finally {
      ticket.release(congestion);
    }
  }

  function flush() {
    clearTimeout(timer);
    timer = undefined;
    const items = batch;
    const crawlId = batchCrawlId;
    batch = [];
    if (items.length > 0) void run(crawlId, items);
  }

  return {
    concurrency: invocations * batchSize,
    async preflight() {
      try {
        await invoke({ crawlId: "preflight", records: [] });
      } catch (err) {
        stopOn(err);
        throw err;
      }
    },
    stop() {
      halt();
      flush();
    },
    fetch(record, { crawlId }) {
      return new Promise((resolve, reject) => {
        const refused = refusal();
        if (refused) {
          reject(refused);
          return;
        }
        if (batch.length > 0 && crawlId !== batchCrawlId) flush();
        batchCrawlId = crawlId;
        batch.push({ record, resolve, reject });
        if (batch.length >= batchSize) flush();
        else timer ??= setTimeout(flush, lingerMs);
      });
    },
  };
}

import { InvocationType, InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda";
import { CopyObjectCommand, DeleteObjectCommand, HeadObjectCommand } from "@aws-sdk/client-s3";
import {
  ConfigError,
  createR2Client,
  isMissingObjectError,
  type R2Config,
} from "@docx-corpus/shared";
import pLimit from "p-limit";
import { documentKey, isStagingKeyFor } from "../core";
import { isAuthError, lambdaAuthError, lambdaConfigError, r2AuthError } from "../fatal-errors";
import { type FetchedRecord, SourceError, type WarcSource } from "../source";
import {
  CC_FETCH_FUNCTION,
  CC_FETCH_MAX_RECORDS,
  type CcFetchPayload,
  type CcFetchRequest,
  type CcFetchResult,
  isCcFetchPayload,
  isCcFetchResult,
} from "./cc-fetch-protocol";
import type { CdxRecord } from "./cdx-r2";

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

const FILE_SIZE_BYTES_INTEGER_COLUMN_MAX = 2_147_483_647;

export function toFetchedRecord(result: CcFetchResult, staging: Staging): FetchedRecord {
  const { status, sha256, sizeBytes, stagingKey, contentDisposition, error } = result;
  const malformed = () => new Error(`Unexpected cc-fetch result: ${JSON.stringify(result)}`);
  if (
    sizeBytes !== undefined &&
    (!Number.isInteger(sizeBytes) ||
      sizeBytes < 0 ||
      sizeBytes > FILE_SIZE_BYTES_INTEGER_COLUMN_MAX)
  ) {
    throw malformed();
  }
  if (status === "storage_failed" && error !== undefined && isAuthError(error)) {
    throw r2AuthError(error, `the ${CC_FETCH_FUNCTION} Lambda's upload to incoming/`);
  }
  if (
    status === "storage_failed" ||
    (status === "fetch_failed" && error?.startsWith("R2 upload failed:"))
  ) {
    throw new SourceError(error ?? "R2 upload failed");
  }
  if (status === "fetch_failed") throw new Error(`WARC fetch via Lambda failed: ${error}`);
  if (status === "invalid") {
    return {
      kind: "invalid",
      sizeBytes: sizeBytes ?? 0,
      error: error ?? "Not a docx",
      contentDisposition,
    };
  }
  if (!sizeBytes || sha256 === undefined || !/^[0-9a-f]{64}$/.test(sha256)) throw malformed();
  const docx = { kind: "docx" as const, sha256, sizeBytes, contentDisposition };
  if (status === "exists") return { ...docx, save: async () => false, discard: async () => {} };
  if (stagingKey === undefined || !isStagingKeyFor(stagingKey, sha256)) throw malformed();
  return {
    ...docx,
    save: () => staging.promote(stagingKey, documentKey(sha256)),
    discard: () => staging.drop(stagingKey),
  };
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
}

export function lambdaSource({
  invoke,
  staging,
  invocations,
  batchSize = CC_FETCH_MAX_RECORDS,
  lingerMs = 200,
}: LambdaSourceOptions): WarcSource {
  const limit = pLimit(invocations);
  let batch: Pending[] = [];
  let batchCrawlId = "";
  let timer: ReturnType<typeof setTimeout> | undefined;
  let fatal: ConfigError | undefined;

  const stopOn = (err: unknown) => {
    if (err instanceof ConfigError) fatal ??= err;
  };

  async function run(crawlId: string, items: Pending[]) {
    if (fatal) {
      for (const item of items) item.reject(fatal);
      return;
    }
    try {
      const { results } = await invoke({
        crawlId,
        records: items.map(({ record }) => ({
          url: record.url,
          warcFilename: record.filename,
          offset: Number(record.offset),
          length: Number(record.length),
        })),
      });
      if (results.length !== items.length) {
        throw new Error(`cc-fetch returned ${results.length} results for ${items.length} records`);
      }
      items.forEach((item, i) => {
        try {
          const result: unknown = results[i];
          if (!isCcFetchResult(result)) {
            throw new Error(`Unexpected cc-fetch result: ${JSON.stringify(result)}`);
          }
          if (result.url !== item.record.url) {
            throw new SourceError(
              `cc-fetch result ${i} is for ${result.url}, not ${item.record.url}`,
            );
          }
          item.resolve(toFetchedRecord(result, staging));
        } catch (err) {
          stopOn(err);
          item.reject(err);
        }
      });
    } catch (err) {
      stopOn(err);
      const failure =
        err instanceof ConfigError
          ? err
          : new SourceError(err instanceof Error ? err.message : String(err), { cause: err });
      for (const item of items) item.reject(failure);
    }
  }

  function flush() {
    clearTimeout(timer);
    timer = undefined;
    const items = batch;
    const crawlId = batchCrawlId;
    batch = [];
    if (items.length > 0) void limit(() => run(crawlId, items));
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
    fetch(record, { crawlId }) {
      return new Promise((resolve, reject) => {
        if (fatal) {
          reject(fatal);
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

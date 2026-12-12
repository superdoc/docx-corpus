import { InvocationType, InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda";
import { CopyObjectCommand, DeleteObjectCommand, HeadObjectCommand } from "@aws-sdk/client-s3";
import { createR2Client, isMissingObjectError, type R2Config } from "@docx-corpus/shared";
import pLimit from "p-limit";
import { documentKey, isStagingKeyFor } from "../core";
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

/** Invokes the cc-fetch Lambda synchronously; throws when the invocation or the function fails. */
export function ccFetchInvoker(send: SendInvoke, functionName = CC_FETCH_FUNCTION): InvokeCcFetch {
  return async (request) => {
    const { StatusCode, FunctionError, Payload } = await send(
      new InvokeCommand({
        FunctionName: functionName,
        InvocationType: InvocationType.RequestResponse,
        Payload: JSON.stringify(request),
      }),
    );
    const payload = Payload ? new TextDecoder().decode(Payload) : "";
    if (FunctionError) {
      throw new Error(`${functionName} Lambda failed: ${lambdaErrorMessage(payload)}`);
    }
    if (StatusCode !== 200) throw new Error(`${functionName} Lambda returned status ${StatusCode}`);
    const response: unknown = JSON.parse(payload);
    if (!isCcFetchPayload(response)) {
      throw new Error(
        `${functionName} Lambda returned an unexpected payload: ${payload.slice(0, 200)}`,
      );
    }
    return response;
  };
}

/** Moves documents the Lambda staged under incoming/. Nothing here deletes from documents/. */
export interface Staging {
  /**
   * Copies a staged object to its final key unless the key already exists, then deletes the staged
   * object. Resolves true if this call copied it.
   */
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

/** Maps one Lambda result to what processRecord expects; throws for a record that was not fetched. */
export function toFetchedRecord(result: CcFetchResult, staging: Staging): FetchedRecord {
  const { status, sha256, sizeBytes, stagingKey, contentDisposition, error } = result;
  if (
    (error !== undefined && typeof error !== "string") ||
    (contentDisposition !== undefined && typeof contentDisposition !== "string") ||
    (sizeBytes !== undefined && (!Number.isSafeInteger(sizeBytes) || sizeBytes < 0))
  ) {
    throw new SourceError(`Unexpected cc-fetch result: ${JSON.stringify(result)}`);
  }
  // Older cc-fetch versions report staging failures as fetch_failed.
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
  const valid =
    sizeBytes !== undefined &&
    sizeBytes > 0 &&
    typeof sha256 === "string" &&
    /^[0-9a-f]{64}$/.test(sha256) &&
    (status === "exists" ||
      (status === "staged" &&
        typeof stagingKey === "string" &&
        isStagingKeyFor(stagingKey, sha256)));
  if (!valid) throw new SourceError(`Unexpected cc-fetch result: ${JSON.stringify(result)}`);
  const docx = { kind: "docx" as const, sha256, sizeBytes, contentDisposition };
  if (status === "exists" || stagingKey === undefined) {
    return { ...docx, save: async () => false, discard: async () => {} };
  }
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
  /** Lambda invocations in flight at once. */
  invocations: number;
  batchSize?: number;
  /** How long a partial batch waits for more records before it is sent. */
  lingerMs?: number;
}

/**
 * Fetches records through the cc-fetch Lambda, which reads them from Common Crawl's S3 bucket and
 * stages new documents under incoming/ in R2: `save` promotes the staged copy to documents/, and
 * `discard` deletes only the staged copy.
 */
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

  async function run(crawlId: string, items: Pending[]) {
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
          item.reject(err);
        }
      });
    } catch (err) {
      const failure = new SourceError(err instanceof Error ? err.message : String(err), {
        cause: err,
      });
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
    fetch(record, { crawlId }) {
      return new Promise((resolve, reject) => {
        if (batch.length > 0 && crawlId !== batchCrawlId) flush();
        batchCrawlId = crawlId;
        batch.push({ record, resolve, reject });
        if (batch.length >= batchSize) flush();
        else timer ??= setTimeout(flush, lingerMs);
      });
    },
  };
}

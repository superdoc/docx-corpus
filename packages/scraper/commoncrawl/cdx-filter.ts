import { InvocationType, InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda";
import { ConfigError } from "@docx-corpus/shared";
import { isAuthError } from "../fatal-errors";
import { backoffDelay, sleep } from "../retry";
import {
  CDX_FILTER_FUNCTION,
  CDX_FILTER_VERSION,
  type CdxFilterRequest,
  type CdxFilterResponse,
  filteredShardKey,
  isCdxFilterResponse,
} from "./cdx-filter-protocol";

const LAMBDA_REQUEST_TIMEOUT_MS = 16 * 60_000;

export type InvokeCdxShard = (request: CdxFilterRequest) => Promise<CdxFilterResponse>;

export type SendCdxInvoke = (
  command: InvokeCommand,
) => Promise<{ StatusCode?: number; FunctionError?: string; Payload?: Uint8Array }>;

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

const redeploy = (functionName: string, detail: string) =>
  new ConfigError(
    `The deployed ${functionName} Lambda is not filter version ${CDX_FILTER_VERSION}: ${detail}. ` +
      `Deploy it with 'bun run --cwd apps/cdx-filter deploy', then re-run.`,
  );

export function cdxFilterInvoker(
  send: SendCdxInvoke,
  functionName = CDX_FILTER_FUNCTION,
): InvokeCdxShard {
  return async (request) => {
    let response: Awaited<ReturnType<SendCdxInvoke>>;
    try {
      response = await send(
        new InvokeCommand({
          FunctionName: functionName,
          InvocationType: InvocationType.RequestResponse,
          Payload: JSON.stringify(request),
        }),
      );
    } catch (err) {
      if (isAuthError(err)) {
        throw new ConfigError(
          `AWS refused to run the ${functionName} Lambda: ${err instanceof Error ? err.message : String(err)}. ` +
            `Check that the AWS credentials in use can invoke ${functionName} in the --region you passed.`,
          { cause: err },
        );
      }
      throw err;
    }
    const { StatusCode, FunctionError, Payload } = response;
    const payload = Payload ? new TextDecoder().decode(Payload) : "";
    if (FunctionError) {
      const message = lambdaErrorMessage(payload);
      if (/^[A-Z0-9_]+ is not set$/.test(message)) {
        throw new ConfigError(`The ${functionName} Lambda is misconfigured: ${message}`);
      }
      throw new Error(`${functionName} Lambda failed: ${message}`);
    }
    if (StatusCode !== 200) throw new Error(`${functionName} Lambda returned status ${StatusCode}`);

    let parsed: unknown;
    try {
      parsed = JSON.parse(payload);
    } catch {
      parsed = undefined;
    }
    if (!isCdxFilterResponse(parsed)) {
      throw redeploy(functionName, `it returned ${payload.slice(0, 200)}`);
    }
    const expectedKey = filteredShardKey(request.crawlId, request.cdxPath);
    if (parsed.filterVersion !== CDX_FILTER_VERSION || parsed.outputKey !== expectedKey) {
      throw redeploy(
        functionName,
        `it reported version ${parsed.filterVersion} and wrote ${parsed.outputKey}`,
      );
    }
    return parsed;
  };
}

export function lambdaInvoker(region = "us-east-1"): InvokeCdxShard {
  const lambda = new LambdaClient({
    region,
    maxAttempts: 3,
    requestHandler: { requestTimeout: LAMBDA_REQUEST_TIMEOUT_MS },
  });
  return cdxFilterInvoker((command) => lambda.send(command));
}

export interface CdxFilterInvocation {
  filtered: CdxFilterResponse[];
  failed: { path: string; error: string }[];
}

export interface InvokeCdxFilterOptions {
  invoke: InvokeCdxShard;
  concurrency?: number;
  attempts?: number;
  maxBackoffMs?: number;
  sleep?: (ms: number) => Promise<void>;
  onProgress?: (done: number, total: number) => void;
}

const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));

export async function invokeCdxFilter(
  crawlId: string,
  shardPaths: string[],
  options: InvokeCdxFilterOptions,
): Promise<CdxFilterInvocation> {
  const concurrency = options.concurrency || 10;
  const attempts = options.attempts || 3;
  const wait = options.sleep ?? sleep;
  const result: CdxFilterInvocation = { filtered: [], failed: [] };
  const queue = [...shardPaths];
  let fatal: { error: unknown } | undefined;

  const filterShard = async (cdxPath: string) => {
    for (let attempt = 0; ; attempt++) {
      try {
        result.filtered.push(await options.invoke({ cdxPath, crawlId }));
        return;
      } catch (err) {
        if (err instanceof ConfigError) {
          fatal ??= { error: err };
          return;
        }
        if (attempt + 1 >= attempts) {
          result.failed.push({ path: cdxPath, error: errorMessage(err) });
          return;
        }
        await wait(backoffDelay(attempt, options.maxBackoffMs ?? 60_000));
      }
    }
  };

  const worker = async () => {
    for (let path = queue.shift(); path !== undefined && !fatal; path = queue.shift()) {
      await filterShard(path);
      options.onProgress?.(result.filtered.length + result.failed.length, shardPaths.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, shardPaths.length) }, worker));

  if (fatal) throw fatal.error;
  return result;
}

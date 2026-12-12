import { InvocationType, InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda";

export type InvokeCdxShard = (payload: { cdxPath: string; crawlId: string }) => Promise<void>;

export function lambdaInvoker(region = "us-east-1"): InvokeCdxShard {
  const lambda = new LambdaClient({ region });
  return async (payload) => {
    const { StatusCode } = await lambda.send(
      new InvokeCommand({
        FunctionName: "cdx-filter",
        InvocationType: InvocationType.Event,
        Payload: JSON.stringify(payload),
      }),
    );
    if (StatusCode !== 202) throw new Error(`Lambda returned status ${StatusCode}`);
  };
}

export interface CdxFilterInvocation {
  queued: string[];
  failed: { path: string; error: string }[];
}

/**
 * Queue one async (Event) cdx-filter Lambda invocation per CDX shard path, in parallel batches.
 * A failed invocation does not stop the rest; it is reported in `failed`.
 */
export async function invokeCdxFilter(
  crawlId: string,
  shardPaths: string[],
  options: { invoke: InvokeCdxShard; concurrency?: number },
): Promise<CdxFilterInvocation> {
  const concurrency = options.concurrency || 10;
  const result: CdxFilterInvocation = { queued: [], failed: [] };

  for (let i = 0; i < shardPaths.length; i += concurrency) {
    const batch = shardPaths.slice(i, i + concurrency);
    const settled = await Promise.allSettled(
      batch.map((cdxPath) => options.invoke({ cdxPath, crawlId })),
    );
    batch.forEach((path, j) => {
      const outcome = settled[j];
      if (!outcome) throw new Error(`No invocation outcome for ${path}`);
      if (outcome.status === "fulfilled") {
        result.queued.push(path);
      } else {
        const reason: unknown = outcome.reason;
        result.failed.push({
          path,
          error: reason instanceof Error ? reason.message : String(reason),
        });
      }
    });
    process.stdout.write(
      `\r  Invoked ${result.queued.length + result.failed.length}/${shardPaths.length} lambdas`,
    );
  }
  if (shardPaths.length > 0) process.stdout.write("\n");

  return result;
}

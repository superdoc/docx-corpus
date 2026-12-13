import { GetObjectCommand, ListObjectsV2Command } from "@aws-sdk/client-s3";
import { createR2Client, type R2Config } from "@docx-corpus/shared";
import { CDX_FILTERED_PREFIX, type CdxRecord, parseCdxLine } from "./cdx-filter-protocol";

export async function* streamCdxFromR2(
  r2: R2Config,
  crawlId: string,
  onInvalid: () => void = () => {},
): AsyncGenerator<CdxRecord> {
  const client = createR2Client(r2);

  let continuationToken: string | undefined;
  do {
    const { Contents = [], NextContinuationToken } = await client.send(
      new ListObjectsV2Command({
        Bucket: r2.bucket,
        Prefix: `${CDX_FILTERED_PREFIX}${crawlId}/`,
        ContinuationToken: continuationToken,
      }),
    );

    for (const obj of Contents) {
      if (!obj.Key?.endsWith(".jsonl")) continue;

      const response = await client.send(
        new GetObjectCommand({
          Bucket: r2.bucket,
          Key: obj.Key,
        }),
      );

      const text = await response.Body?.transformToString();
      if (!text) continue;

      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        const record = parseCdxLine(line);
        if (record) yield record;
        else onInvalid();
      }
    }

    continuationToken = NextContinuationToken;
  } while (continuationToken);
}

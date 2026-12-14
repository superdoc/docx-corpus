import { GetObjectCommand } from "@aws-sdk/client-s3";
import { createR2Client, type R2Config } from "@docx-corpus/shared";
import { type CdxRecord, cdxCandidate, parseCdxLine } from "./cdx-filter-protocol";
import { listFilteredShards, r2CrawlDeps } from "./crawls";

export async function* streamCdxFromR2(
  r2: R2Config,
  crawlId: string,
  onInvalid: () => void = () => {},
): AsyncGenerator<CdxRecord> {
  const client = createR2Client(r2);

  for (const { key } of await listFilteredShards(crawlId, r2CrawlDeps(r2))) {
    const response = await client.send(new GetObjectCommand({ Bucket: r2.bucket, Key: key }));

    const text = await response.Body?.transformToString();
    if (!text) continue;

    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      const record = parseCdxLine(line);
      if (record === null) onInvalid();
      else if (cdxCandidate(record) !== null) yield record;
    }
  }
}

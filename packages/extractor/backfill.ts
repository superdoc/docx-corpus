import type { DbClient } from "@docx-corpus/shared";

export interface BackfillConfig {
  db: Pick<DbClient, "countUnrecordedExtractions" | "backfillExtractions">;
  apply: boolean;
  batchSize: number;
  after?: string;
  log: (line: string) => void;
}

export async function backfillExtractions(config: BackfillConfig): Promise<number> {
  const { db, log } = config;
  const counts = await db.countUnrecordedExtractions(config.after ?? "");
  log(`Extracted documents to record: ${counts.extracted}`);
  log(`Failed documents to record:    ${counts.failed}`);
  if (counts.skipped > 0) {
    log(`Skipped, no word count or a negative count: ${counts.skipped}`);
  }
  if (!config.apply) {
    log("Dry run; pass --apply to record them.");
    return 0;
  }

  let recorded = 0;
  let after = config.after ?? "";
  for (;;) {
    const batch = await db.backfillExtractions(after, config.batchSize);
    if (batch.last === null) break;
    recorded += batch.recorded;
    after = batch.last;
    log(`Recorded ${recorded}, through ${after}`);
  }
  log(`Done: recorded ${recorded} extractions.`);
  return recorded;
}

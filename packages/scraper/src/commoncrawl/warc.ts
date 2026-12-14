import { type FetchOptions, fetchWarcRange, WarcRefusing } from "../warc/range";
import type { WarcResult } from "../warc/record";
import type { CdxRecord } from "./cdx-filter-protocol";

export { type Fetch, type FetchOptions, HttpError } from "../warc/range";

const WARC_BASE_URL = "https://data.commoncrawl.org";

export class CommonCrawlRefusing extends WarcRefusing {
  constructor(status: number, budgetMs: number) {
    super(status, budgetMs, "Common Crawl");
    this.name = "CommonCrawlRefusing";
  }
}

export function fetchWarcRecord(
  record: CdxRecord,
  options: FetchOptions = {},
): Promise<WarcResult> {
  return fetchWarcRange(
    {
      url: `${WARC_BASE_URL}/${record.filename}`,
      offset: record.offset,
      length: record.length,
      itemUrl: record.url,
    },
    { ...options, refusing: (status, budgetMs) => new CommonCrawlRefusing(status, budgetMs) },
  );
}

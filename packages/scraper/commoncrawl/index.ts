import { writeErrorLine } from "@docx-corpus/shared";

const COLLINFO_URL = "https://index.commoncrawl.org/collinfo.json";

function isCrawl(value: unknown): value is { id: string } {
  return (
    typeof value === "object" && value !== null && "id" in value && typeof value.id === "string"
  );
}

/**
 * Fetch all crawl IDs from Common Crawl's index API, newest first.
 */
export async function getAllCrawlIds(): Promise<string[]> {
  const res = await fetch(COLLINFO_URL);
  if (!res.ok) {
    throw new Error(`Failed to fetch crawl list: ${res.status} ${res.statusText}`);
  }
  const data: unknown = await res.json();
  if (!Array.isArray(data)) {
    throw new Error(`Unexpected crawl list from ${COLLINFO_URL}`);
  }
  const crawls = data.filter(isCrawl);
  const skipped = data.length - crawls.length;
  if (skipped > 0) writeErrorLine(`Skipped ${skipped} malformed crawl entries in ${COLLINFO_URL}`);
  return crawls.map((c) => c.id);
}

export async function getLatestCrawlId(): Promise<string> {
  const [latest] = await getAllCrawlIds();
  if (latest === undefined) {
    throw new Error("No crawls available");
  }
  return latest;
}

export async function getCrawlIds(count: number): Promise<string[]> {
  if (!Number.isFinite(count) || count < 1) {
    throw new Error(`Invalid crawl count: ${count}`);
  }
  return (await getAllCrawlIds()).slice(0, count);
}

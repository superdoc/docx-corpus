const COLLINFO_URL = "https://index.commoncrawl.org/collinfo.json";

function isCrawlList(value: unknown): value is { id: string }[] {
  return (
    Array.isArray(value) &&
    value.every(
      (crawl: unknown) =>
        typeof crawl === "object" &&
        crawl !== null &&
        "id" in crawl &&
        typeof crawl.id === "string",
    )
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
  if (!isCrawlList(data)) {
    throw new Error(`Unexpected crawl list from ${COLLINFO_URL}`);
  }
  return data.map((c) => c.id);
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

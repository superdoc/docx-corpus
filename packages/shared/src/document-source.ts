export const COMMON_CRAWL = "commoncrawl";

export const DOCUMENT_SOURCE_SQL = `CASE WHEN position('/' in crawl_id) > 0 THEN split_part(crawl_id, '/', 1) ELSE '${COMMON_CRAWL}' END`;

export function crawlIdOf(source: string, collection: string): string {
  return source === COMMON_CRAWL ? collection : `${source}/${collection}`;
}

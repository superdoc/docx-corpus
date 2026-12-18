import { isRecord } from "@docx-corpus/shared/is-record";
import { fetchObject, type ObjectFetchOptions } from "../../fetchers/object";
import type { SourceContext } from "../types";
import { isDocxKey } from "./articles";
import { BASE, BUCKET } from "./bucket";
import { type ArticleVersions, latestVersion } from "./snapshot";

const PAGE_SIZE = 1000;
const LISTING_BYTES = 4 * 1024 * 1024;
const ARTICLES_PER_REQUEST = 20;

interface XmlParser {
  parse(text: string): unknown;
}

function hasXmlParser(runtime: unknown): runtime is { XML: XmlParser } {
  return (
    isRecord(runtime) && isRecord(runtime["XML"]) && typeof runtime["XML"]["parse"] === "function"
  );
}

function listingKeys(parser: XmlParser, bytes: Uint8Array, after: string): string[] | null {
  try {
    const xml = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (xml.includes("<!")) return null;
    const parsed = parser.parse(xml);
    if (!isRecord(parsed)) return null;
    const page = parsed["ListBucketResult"];
    if (!isRecord(page)) return null;
    const { Name, Prefix, EncodingType, StartAfter, KeyCount, MaxKeys, IsTruncated, Contents } =
      page;
    if (
      Name !== BUCKET ||
      Prefix !== "PMC" ||
      EncodingType !== "url" ||
      typeof StartAfter !== "string" ||
      decodeURIComponent(StartAfter) !== after ||
      MaxKeys !== String(PAGE_SIZE) ||
      (IsTruncated !== "true" && IsTruncated !== "false") ||
      "CommonPrefixes" in page ||
      "Delimiter" in page
    )
      return null;
    const objects: unknown[] = Array.isArray(Contents) ? Contents : [Contents];
    if (KeyCount !== String(objects.length) || objects.length > PAGE_SIZE) return null;
    const keys: string[] = [];
    let previous = Buffer.from(after);
    for (const object of objects) {
      if (!isRecord(object) || typeof object["Key"] !== "string") return null;
      const key = decodeURIComponent(object["Key"]);
      const current = Buffer.from(key);
      if (!key.startsWith("PMC") || previous.compare(current) >= 0) return null;
      previous = current;
      keys.push(key);
    }
    return keys;
  } catch {
    return null;
  }
}

const prefixOf = (article: ArticleVersions) => `PMC${article.pmcid}.${latestVersion(article)}/`;

export async function possibleSupplements(
  articles: ArticleVersions[],
  ctx: SourceContext,
  options: ObjectFetchOptions,
): Promise<ArticleVersions[]> {
  const budget = Math.floor(articles.length / ARTICLES_PER_REQUEST);
  if (!budget || !hasXmlParser(Bun) || ctx.env["PMC_METADATA_ONLY"] === "1") return articles;
  const prefixes = articles.map(prefixOf).sort();
  const excluded = new Set<string>();
  const capped = { ...ctx, limits: { ...ctx.limits, maxDownloadBytes: LISTING_BYTES } };
  let next = 0;
  for (let page = 0; page < budget; page++) {
    const after = prefixes[next];
    if (after === undefined) break;
    const query = new URLSearchParams({
      "list-type": "2",
      prefix: "PMC",
      "start-after": after,
      "encoding-type": "url",
      "max-keys": String(PAGE_SIZE),
    });
    const response = await fetchObject(`${BASE}?${query}`, capped, options);
    ctx.signal.throwIfAborted();
    if (response.kind !== "bytes") break;
    const keys = listingKeys(Bun.XML, response.bytes, after);
    const last = keys?.at(-1);
    if (!keys || !last) break;
    const listed = new Set(keys);
    const withDocx = new Set(
      keys.filter(isDocxKey).map((key) => key.slice(0, key.indexOf("/") + 1)),
    );
    for (;;) {
      const prefix = prefixes[next];
      if (prefix === undefined || prefix > last) break;
      next++;
      if (last.startsWith(prefix) || withDocx.has(prefix)) continue;
      if (listed.has(`${prefix}${prefix.slice(0, -1)}.json`)) excluded.add(prefix);
    }
  }
  return articles.filter((article) => !excluded.has(prefixOf(article)));
}

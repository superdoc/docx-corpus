import { SaxesParser } from "saxes";
import { fetchObject, type ObjectFetchOptions } from "../../fetchers/object";
import type { SourceContext } from "../types";
import { isDocxKey } from "./articles";
import { BASE, BUCKET } from "./bucket";
import { type ArticleVersions, latestVersion } from "./snapshot";

const PAGE_SIZE = 1000;
const LISTING_BYTES = 4 * 1024 * 1024;
const ARTICLES_PER_REQUEST = 20;

function listingKeys(bytes: Uint8Array, after: string): string[] | null {
  const parser = new SaxesParser();
  const fields = new Map<string, string>();
  const keys: string[] = [];
  const path: string[] = [];
  let value = "";
  let previous = Buffer.from(after);
  let key: string | undefined;
  const invalid = () => {
    throw new Error("invalid PMC listing");
  };
  parser.on("doctype", invalid);
  parser.on("cdata", invalid);
  parser.on("opentag", ({ name }) => {
    if (path.length === 0 && name !== "ListBucketResult") invalid();
    if (path.length === 1 && (name === "CommonPrefixes" || name === "Delimiter")) invalid();
    if (path.length === 2 && path[1] !== "Contents") invalid();
    if (path.length > 3 || (path.length === 3 && path[2] === "Key")) invalid();
    path.push(name);
    value = "";
  });
  parser.on("text", (text) => {
    value += text;
  });
  parser.on("closetag", ({ name }) => {
    path.pop();
    if (path.length === 2 && name === "Key") {
      if (key !== undefined) invalid();
      key = decodeURIComponent(value);
    }
    if (path.length !== 1) return;
    if (name === "Contents") {
      if (!key?.startsWith("PMC")) return invalid();
      const current = Buffer.from(key);
      if (previous.compare(current) >= 0 || keys.length >= PAGE_SIZE) invalid();
      previous = current;
      keys.push(key);
      key = undefined;
    } else {
      if (fields.has(name)) invalid();
      fields.set(name, value);
    }
  });
  try {
    parser.write(new TextDecoder("utf-8", { fatal: true }).decode(bytes)).close();
    if (
      fields.get("Name") !== BUCKET ||
      fields.get("Prefix") !== "PMC" ||
      fields.get("EncodingType") !== "url" ||
      decodeURIComponent(fields.get("StartAfter") ?? "") !== after ||
      fields.get("KeyCount") !== String(keys.length) ||
      fields.get("MaxKeys") !== String(PAGE_SIZE) ||
      !["true", "false"].includes(fields.get("IsTruncated") ?? "")
    )
      return null;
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
  if (!budget || ctx.env["PMC_METADATA_ONLY"] === "1") return articles;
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
    const keys = listingKeys(response.bytes, after);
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

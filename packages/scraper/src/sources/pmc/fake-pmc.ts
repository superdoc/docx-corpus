import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { isRecord } from "@docx-corpus/shared/is-record";
import type { Http } from "../types";
import { BASE, BUCKET, checksumKey, INVENTORY_PREFIX, manifestKey } from "./bucket";

export interface FakeFile {
  name: string;
  bytes: Uint8Array;
}

export interface FakeArticle {
  pmcid: number;
  version: number;
  license?: string | null;
  licenseUrls?: readonly string[];
  manuscript?: boolean;
  retracted?: boolean;
  files?: readonly FakeFile[];
  served?: boolean;
}

export interface FakeRequest {
  url: string;
  range: string | null;
}

export type Reply = Response | undefined;

export interface FakePmcOptions {
  inventories: Readonly<Record<string, readonly string[]>>;
  articles: readonly FakeArticle[];
  chunks?: number;
  patch?: (key: string, bytes: Uint8Array) => Uint8Array;
  onRequest?: (key: string, index: number) => Reply;
}

export interface FakePmc {
  http: Http;
  requests: FakeRequest[];
  objects: Map<string, Uint8Array>;
}

const fixture = (name: string) => Bun.file(new URL(`fixtures/${name}`, import.meta.url));

export async function fixtureArticle(): Promise<Record<string, unknown>> {
  const parsed: unknown = await fixture("article.json").json();
  if (!isRecord(parsed)) throw new Error("article.json is not an object");
  return parsed;
}

export const fixtureText = (name: string): Promise<string> => fixture(name).text();

export const fixtureBytes = (name: string): Promise<Uint8Array> => fixture(name).bytes();

const md5 = (bytes: Uint8Array) => createHash("md5").update(bytes).digest("hex");
const encode = (text: string) => new TextEncoder().encode(text);

export function articleXml(licenseUrls: readonly string[]): string {
  const licenses = licenseUrls
    .map(
      (url) =>
        `<license><ali:license_ref xmlns:ali="http://www.niso.org/schemas/ali/1.0/">${url}</ali:license_ref>` +
        `<license-p>Distributed under <ext-link xlink:href="${url}">this license</ext-link>.</license-p></license>`,
    )
    .join("");
  return (
    `<?xml version="1.0" encoding="UTF-8"?><article><front><article-meta>` +
    `<permissions><copyright-statement>Copyright the authors</copyright-statement>${licenses}</permissions>` +
    `</article-meta></front><body><p>${"text ".repeat(200)}</p></body></article>`
  );
}

export async function articleJson(article: FakeArticle): Promise<Record<string, unknown>> {
  const json = await fixtureArticle();
  const name = `PMC${article.pmcid}.${article.version}`;
  const url = (file: string, bytes: Uint8Array) =>
    `s3://${BUCKET}/${name}/${file}?md5=${md5(bytes)}`;
  const xml = encode(articleXml(article.licenseUrls ?? []));
  json["pmcid"] = `PMC${article.pmcid}`;
  json["version"] = article.version;
  json["pmid"] = 30_000_000 + article.pmcid;
  json["doi"] = `10.1234/fake.${article.pmcid}`;
  json["citation"] =
    `Fake J. 2024;${article.pmcid}:e${article.version}. doi: 10.1234/fake.${article.pmcid}`;
  json["license_code"] = article.license === undefined ? "CC BY" : article.license;
  json["is_manuscript"] = article.manuscript ?? false;
  json["is_retracted"] = article.retracted ?? false;
  json["xml_url"] = url(`${name}.xml`, xml);
  json["media_urls"] = [
    url("figure.jpg", new Uint8Array(4)),
    ...(article.files ?? []).map((file) => url(file.name, file.bytes)),
  ];
  return json;
}

function inventoryObjects(date: string, versions: readonly string[], chunks: number) {
  const objects = new Map<string, Uint8Array>();
  const rows = versions.map(
    (version) =>
      `"${BUCKET}","metadata/${version}.json","2026-06-27T08:35:23.000Z","${md5(encode(version))}"\n`,
  );
  const files = [];
  for (let at = 0; at < chunks; at++) {
    const part = rows.filter((_, row) => row % chunks === at).join("");
    const bytes = gzipSync(part);
    const key = `${INVENTORY_PREFIX}data/${date}-${at}.csv.gz`;
    objects.set(key, bytes);
    files.push({ key, size: bytes.length, MD5checksum: md5(bytes) });
  }
  const manifest = encode(
    JSON.stringify(
      {
        sourceBucket: BUCKET,
        destinationBucket: `arn:aws:s3:::${BUCKET}`,
        version: "2016-11-30",
        creationTimestamp: "1797123600000",
        fileFormat: "CSV",
        fileSchema: "Bucket, Key, LastModifiedDate, ETag",
        files,
      },
      null,
      2,
    ),
  );
  objects.set(manifestKey(date), manifest);
  objects.set(checksumKey(date), encode(`${md5(manifest)}\n`));
  return objects;
}

function listing(dates: readonly string[]): string {
  const prefixes = [...dates, "data", "hive"]
    .map((name) => `<CommonPrefixes><Prefix>${INVENTORY_PREFIX}${name}/</Prefix></CommonPrefixes>`)
    .join("");
  return (
    `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>${BUCKET}</Name>` +
    `<IsTruncated>false</IsTruncated>${prefixes}</ListBucketResult>`
  );
}

export function objectListing(after: string, keys: string[], truncated = false): string {
  const contents = keys
    .map((key) => `<Contents><Key>${encodeURIComponent(key)}</Key><Size>4</Size></Contents>`)
    .join("");
  return `<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
    <Name>${BUCKET}</Name><Prefix>PMC</Prefix><StartAfter>${after}</StartAfter>
    <KeyCount>${keys.length}</KeyCount><MaxKeys>1000</MaxKeys><EncodingType>url</EncodingType>
    <IsTruncated>${truncated}</IsTruncated>${contents}</ListBucketResult>`;
}

function ranged(bytes: Uint8Array, range: string | null): Response {
  const parts = /^bytes=(\d+)-(\d*)$/.exec(range ?? "");
  const headers = { "Content-Type": "binary/octet-stream", ETag: `"${md5(bytes)}"` };
  if (parts === null) {
    return new Response(bytes.slice(), {
      headers: { ...headers, "Content-Length": String(bytes.length) },
    });
  }
  const start = Number(parts[1]);
  const end = Math.min(parts[2] === "" ? bytes.length - 1 : Number(parts[2]), bytes.length - 1);
  const body = bytes.slice(start, end + 1);
  return new Response(body, {
    status: 206,
    headers: {
      ...headers,
      "Content-Length": String(body.length),
      "Content-Range": `bytes ${start}-${end}/${bytes.length}`,
    },
  });
}

const notFound = () =>
  new Response("<Error><Code>NoSuchKey</Code></Error>", {
    status: 404,
    headers: { "Content-Type": "application/xml" },
  });

export async function fakePmc({
  inventories,
  articles,
  chunks = 2,
  patch = (_key, bytes) => bytes,
  onRequest = () => undefined,
}: FakePmcOptions): Promise<FakePmc> {
  const objects = new Map<string, Uint8Array>();
  for (const [date, versions] of Object.entries(inventories)) {
    for (const [key, bytes] of inventoryObjects(date, versions, chunks)) objects.set(key, bytes);
  }
  for (const article of articles) {
    const name = `PMC${article.pmcid}.${article.version}`;
    const json = encode(JSON.stringify(await articleJson(article)));
    objects.set(`metadata/${name}.json`, json);
    objects.set(`${name}/${name}.json`, json);
    objects.set(`${name}/${name}.xml`, encode(articleXml(article.licenseUrls ?? [])));
    for (const file of article.files ?? []) {
      if (article.served !== false) objects.set(`${name}/${file.name}`, file.bytes);
    }
  }
  for (const [key, bytes] of objects) objects.set(key, patch(key, bytes));
  const requests: FakeRequest[] = [];
  const dates = Object.keys(inventories).sort();
  const http: Http = async (url, init) => {
    const range = new Headers(init.headers).get("range");
    requests.push({ url, range });
    init.signal?.throwIfAborted();
    const parsed = new URL(url);
    if (`${parsed.origin}/` !== BASE) return new Response("wrong host", { status: 400 });
    const key = parsed.pathname.slice(1).split("/").map(decodeURIComponent).join("/");
    const reply = onRequest(key, requests.length - 1);
    if (reply !== undefined) return reply;
    if (parsed.pathname === "/" && parsed.searchParams.get("list-type") === "2") {
      const after = parsed.searchParams.get("start-after");
      if (
        after &&
        parsed.searchParams.get("prefix") === "PMC" &&
        parsed.searchParams.get("encoding-type") === "url"
      ) {
        const keys = [...objects.keys()]
          .filter((key) => key.startsWith("PMC") && key > after)
          .sort();
        return new Response(objectListing(after, keys.slice(0, 1000), keys.length > 1000));
      }
      return parsed.searchParams.get("prefix") === INVENTORY_PREFIX
        ? new Response(listing(dates), { headers: { "Content-Type": "application/xml" } })
        : new Response("unexpected listing", { status: 400 });
    }
    const bytes = objects.get(key);
    return bytes === undefined ? notFound() : ranged(bytes, range);
  };
  return { http, requests, objects };
}

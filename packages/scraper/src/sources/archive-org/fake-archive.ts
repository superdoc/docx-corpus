import { isRecord } from "@docx-corpus/shared/is-record";
import type { Http } from "../types";

export const DATA_NODE = "ia800405.us.archive.org";

export interface FixtureItem {
  scrape: Readonly<Record<string, unknown>>;
  metadata: Readonly<Record<string, unknown>>;
}

export interface ScrapeCall {
  query: string;
  fields: string;
  count: number;
  cursor: string | null;
}

export type Reply = Response | "timeout" | undefined;

export interface FakeArchive {
  http: Http;
  scrapes: ScrapeCall[];
  gets: string[];
}

export interface FakeArchiveOptions {
  items: readonly FixtureItem[];
  files?: Readonly<Record<string, Uint8Array>>;
  onScrape?: (call: ScrapeCall, index: number) => Reply;
  onMetadata?: (identifier: string, index: number) => Reply;
  onDownload?: (path: string, index: number) => Reply;
  onDataNode?: (path: string, index: number) => Reply;
}

const fixture = (name: string) => Bun.file(new URL(`fixtures/${name}`, import.meta.url));

function isFixtureItem(value: unknown): value is FixtureItem {
  return (
    isRecord(value) &&
    isRecord(value["scrape"]) &&
    typeof value["scrape"]["identifier"] === "string" &&
    isRecord(value["metadata"])
  );
}

export async function fixtureItems(): Promise<FixtureItem[]> {
  const parsed: unknown = await fixture("items.json").json();
  if (!Array.isArray(parsed) || !parsed.every(isFixtureItem)) {
    throw new Error("items.json is not a list of fixture items");
  }
  return parsed;
}

export const fixtureBytes = (name: string): Promise<Uint8Array> => fixture(name).bytes();

const identifierOf = (item: FixtureItem): string => String(item.scrape["identifier"]);

function timeout(): never {
  throw new DOMException("The operation timed out.", "TimeoutError");
}

const encodeCursor = (identifier: string) =>
  btoa(JSON.stringify([{ identifierSorter: identifier }]));

function decodeCursor(cursor: string): string {
  const parsed: unknown = JSON.parse(atob(cursor));
  const first: unknown = Array.isArray(parsed) ? parsed[0] : null;
  const sorter = isRecord(first) ? first["identifierSorter"] : null;
  if (typeof sorter !== "string") throw new Error(`the fake cannot read the cursor ${cursor}`);
  return sorter;
}

const WORD = 'format:"Word Document"';

function matches(item: FixtureItem, query: string): boolean {
  if (query === WORD) return true;
  if (query === `${WORD} AND licenseurl:*`) return item.scrape["licenseurl"] !== undefined;
  throw new Error(`the fake cannot answer the query ${query}`);
}

const decodePath = (path: string) => path.split("/").map(decodeURIComponent).join("/");

export function fakeArchive({
  items,
  files = {},
  onScrape,
  onMetadata,
  onDownload,
  onDataNode,
}: FakeArchiveOptions): FakeArchive {
  const scrapes: ScrapeCall[] = [];
  const gets: string[] = [];
  const sorted = [...items].sort((a, b) =>
    identifierOf(a) < identifierOf(b) ? -1 : identifierOf(a) > identifierOf(b) ? 1 : 0,
  );

  const scrape = (url: URL): Response => {
    const call: ScrapeCall = {
      query: url.searchParams.get("q") ?? "",
      fields: url.searchParams.get("fields") ?? "",
      count: Number(url.searchParams.get("count") ?? "5000"),
      cursor: url.searchParams.get("cursor"),
    };
    scrapes.push(call);
    const reply = onScrape?.(call, scrapes.length - 1);
    if (reply === "timeout") timeout();
    if (reply !== undefined) return reply;
    const found = sorted.filter((item) => matches(item, call.query));
    const after = call.cursor === null ? null : decodeCursor(call.cursor);
    const rest = after === null ? found : found.filter((item) => identifierOf(item) > after);
    const page = rest.slice(0, call.count);
    const fields = call.fields.split(",");
    const last = page.at(-1);
    return Response.json({
      items: page.map((item) =>
        Object.fromEntries(Object.entries(item.scrape).filter(([key]) => fields.includes(key))),
      ),
      count: page.length,
      ...(rest.length > page.length && last !== undefined
        ? { cursor: encodeCursor(identifierOf(last)) }
        : {}),
      total: found.length,
    });
  };

  const metadata = (identifier: string): Response => {
    gets.push(`metadata/${identifier}`);
    const reply = onMetadata?.(identifier, gets.length - 1);
    if (reply === "timeout") timeout();
    if (reply !== undefined) return reply;
    const item = items.find((entry) => identifierOf(entry) === identifier);
    return Response.json(item?.metadata ?? {});
  };

  const download = (path: string): Response => {
    gets.push(`download/${path}`);
    const reply = onDownload?.(path, gets.length - 1);
    if (reply === "timeout") timeout();
    if (reply !== undefined) return reply;
    const identifier = path.split("/")[0] ?? "";
    if (!items.some((entry) => identifierOf(entry) === identifier)) {
      return new Response("Item not found", { status: 404 });
    }
    return new Response(null, {
      status: 302,
      headers: { Location: `https://${DATA_NODE}/3/items/${path}` },
    });
  };

  const dataNode = (path: string): Response => {
    gets.push(`node/${path}`);
    const reply = onDataNode?.(path, gets.length - 1);
    if (reply === "timeout") timeout();
    if (reply !== undefined) return reply;
    const bytes = files[decodePath(path)];
    if (bytes === undefined) return new Response("not found", { status: 404 });
    return new Response(new Uint8Array(bytes), {
      headers: {
        "Content-Type": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      },
    });
  };

  const http: Http = async (raw, init) => {
    const url = new URL(raw);
    const path = url.pathname;
    const response =
      url.host === DATA_NODE && path.startsWith("/3/items/")
        ? dataNode(path.slice("/3/items/".length))
        : url.host !== "archive.org"
          ? new Response("no route", { status: 404 })
          : path === "/services/search/v1/scrape"
            ? scrape(url)
            : path.startsWith("/metadata/")
              ? metadata(decodeURIComponent(path.slice("/metadata/".length)))
              : path.startsWith("/download/")
                ? download(path.slice("/download/".length))
                : new Response("no route", { status: 404 });
    const location = response.headers.get("location");
    if (response.status >= 300 && response.status < 400 && location !== null) {
      return init.redirect === "manual" ? response : http(new URL(location, raw).href, init);
    }
    return response;
  };
  return { http, scrapes, gets };
}

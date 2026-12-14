import { isRecord } from "@docx-corpus/shared/is-record";
import type { Http } from "../types";

export const S3_HOST = "dvn-cloud-iqss.s3.amazonaws.com";

export interface FixtureHit {
  license: string | null;
  source: string;
  access: string;
  hit: Readonly<Record<string, unknown>>;
}

export interface SearchCall {
  filters: string[];
  start: number;
  perPage: number;
}

export type Reply = Response | "timeout" | undefined;

export interface FakeDataverse {
  http: Http;
  searches: SearchCall[];
  gets: string[];
}

export interface FakeDataverseOptions {
  hits: readonly FixtureHit[];
  files?: Readonly<Record<string, Uint8Array>>;
  guestbook?: readonly string[];
  onSearch?: (call: SearchCall, index: number) => Reply;
  onAccess?: (fileId: string, index: number) => Reply;
  onS3?: (fileId: string, index: number) => Reply;
}

const fixture = (name: string) => Bun.file(new URL(`fixtures/${name}`, import.meta.url));

function isFixtureHit(value: unknown): value is FixtureHit {
  return (
    isRecord(value) &&
    (value["license"] === null || typeof value["license"] === "string") &&
    typeof value["source"] === "string" &&
    typeof value["access"] === "string" &&
    isRecord(value["hit"])
  );
}

export async function fixtureHits(): Promise<FixtureHit[]> {
  const parsed: unknown = await fixture("search-hits.json").json();
  if (!Array.isArray(parsed) || !parsed.every(isFixtureHit)) {
    throw new Error("search-hits.json is not a list of fixture hits");
  }
  return parsed;
}

export const fixtureBytes = (name: string): Promise<Uint8Array> => fixture(name).bytes();

export const guestbookBody = (): Promise<string> => fixture("access-guestbook-400.json").text();

const PHRASE = /"((?:[^"\\]|\\.)*)"/g;
const unescape = (value: string) => value.replace(/\\(.)/g, "$1");
const phrases = (value: string) => [...value.matchAll(PHRASE)].map((m) => unescape(m[1] ?? ""));

function matches(entry: FixtureHit, filter: string): boolean {
  const field = /^(-?)(\w+):(.*)$/.exec(filter);
  if (field === null) throw new Error(`the fake cannot read the filter ${filter}`);
  const [, negated = "", name = "", value = ""] = field;
  const values = phrases(value);
  const actual =
    name === "fileContentType"
      ? entry.hit["file_content_type"]
      : name === "metadataSource"
        ? entry.source
        : name === "fileAccess"
          ? entry.access
          : name === "license"
            ? entry.license
            : Symbol("unknown");
  if (typeof actual === "symbol") throw new Error(`the fake cannot filter on ${name}`);
  const hit = typeof actual === "string" && values.includes(actual);
  return negated === "-" ? !hit : hit;
}

function timeout(): never {
  throw new DOMException("The operation timed out.", "TimeoutError");
}

function publishedAt(entry: FixtureHit): string {
  const value = entry.hit["published_at"];
  return typeof value === "string" ? value : "";
}

export function fakeDataverse({
  hits,
  files = {},
  guestbook = [],
  onSearch,
  onAccess,
  onS3,
}: FakeDataverseOptions): FakeDataverse {
  const searches: SearchCall[] = [];
  const gets: string[] = [];
  const sorted = hits
    .map((entry, at) => ({ entry, at }))
    .sort((a, b) =>
      publishedAt(a.entry) === publishedAt(b.entry)
        ? a.at - b.at
        : publishedAt(a.entry) < publishedAt(b.entry)
          ? -1
          : 1,
    )
    .map(({ entry }) => entry);

  const search = (url: URL): Response => {
    const call: SearchCall = {
      filters: url.searchParams.getAll("fq"),
      start: Number(url.searchParams.get("start") ?? "0"),
      perPage: Number(url.searchParams.get("per_page") ?? "10"),
    };
    searches.push(call);
    const reply = onSearch?.(call, searches.length - 1);
    if (reply === "timeout") timeout();
    if (reply !== undefined) return reply;
    if (url.searchParams.get("sort") !== "date" || url.searchParams.get("order") !== "asc") {
      throw new Error("the fake only serves searches sorted by date, oldest first");
    }
    const found = sorted.filter((entry) => call.filters.every((f) => matches(entry, f)));
    const items = found.slice(call.start, call.start + call.perPage).map((entry) => entry.hit);
    return Response.json({
      status: "OK",
      data: {
        q: "*",
        total_count: found.length,
        start: call.start,
        spelling_alternatives: {},
        items,
        count_in_response: items.length,
      },
    });
  };

  const access = (fileId: string): Response => {
    gets.push(`access/${fileId}`);
    const reply = onAccess?.(fileId, gets.length - 1);
    if (reply === "timeout") timeout();
    if (reply !== undefined) return reply;
    if (guestbook.includes(fileId)) {
      return new Response(
        JSON.stringify({
          status: "ERROR",
          message: `You may not download this file without the required Guestbook response for guestbookID 193.`,
        }),
        { status: 400, headers: { "Content-Type": "application/json;charset=UTF-8" } },
      );
    }
    if (files[fileId] === undefined) {
      return Response.json(
        { status: "ERROR", message: `File not found for given id.` },
        { status: 404 },
      );
    }
    return new Response(null, {
      status: 303,
      headers: {
        Location: `https://${S3_HOST}/10.5072/FK2/${fileId}?X-Amz-Expires=3600&X-Amz-Signature=REDACTED`,
      },
    });
  };

  const s3 = (fileId: string): Response => {
    gets.push(`s3/${fileId}`);
    const reply = onS3?.(fileId, gets.length - 1);
    if (reply === "timeout") timeout();
    if (reply !== undefined) return reply;
    const bytes = files[fileId];
    if (bytes === undefined)
      return new Response("<Error><Code>NoSuchKey</Code></Error>", { status: 404 });
    return new Response(new Uint8Array(bytes), {
      headers: {
        "Content-Type": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "Content-Disposition": `attachment; filename*=UTF-8''${fileId}.docx`,
      },
    });
  };

  const http: Http = async (raw, init) => {
    const url = new URL(raw);
    const accessId = /^\/api\/access\/datafile\/(\d+)$/.exec(url.pathname)?.[1];
    const response =
      url.host === S3_HOST
        ? s3(url.pathname.split("/").at(-1) ?? "")
        : url.pathname === "/api/search"
          ? search(url)
          : accessId !== undefined
            ? access(accessId)
            : new Response("no route", { status: 404 });
    const location = response.headers.get("location");
    if (response.status >= 300 && response.status < 400 && location !== null) {
      return init.redirect === "manual" ? response : http(location, init);
    }
    return response;
  };
  return { http, searches, gets };
}

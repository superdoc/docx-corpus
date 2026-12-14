import { isRecord } from "@docx-corpus/shared/is-record";
import type { Http } from "../types";
import { ITEM_URL } from "./catalog";
import { CELLAR_RESOURCE, SPARQL_ENDPOINT } from "./sparql";

export type Binding = Readonly<Record<string, { readonly value: string }>>;

export interface SparqlCall {
  from: string | null;
  to: string | null;
  after: string;
  limit: number;
}

export type Reply = Response | "timeout" | undefined;

export interface FakeCellar {
  http: Http;
  sparql: SparqlCall[];
  gets: string[];
}

export interface FakeCellarOptions {
  rows: readonly Binding[];
  files?: Readonly<Record<string, Uint8Array>>;
  missing?: string;
  onSparql?: (call: SparqlCall, index: number) => Reply;
  onGet?: (itemKey: string, index: number) => Reply;
}

const fixture = (name: string) => Bun.file(new URL(`fixtures/${name}`, import.meta.url));

function isBinding(value: unknown): value is Binding {
  return (
    isRecord(value) &&
    Object.values(value).every((term) => isRecord(term) && typeof term["value"] === "string")
  );
}

export async function fixtureRows(name: string): Promise<Binding[]> {
  const parsed: unknown = await fixture(name).json();
  const bindings =
    isRecord(parsed) && isRecord(parsed["results"]) ? parsed["results"]["bindings"] : null;
  if (!Array.isArray(bindings) || !bindings.every(isBinding)) {
    throw new Error(`${name} is not SPARQL JSON results`);
  }
  return bindings;
}

export const fixtureBytes = (name: string): Promise<Uint8Array> => fixture(name).bytes();

export const missingItemBody = (): Promise<string> => fixture("404-missing-item.txt").text();

const valueOf = (binding: Binding, name: string) => binding[name]?.value ?? "";

function callOf(query: string): SparqlCall {
  return {
    from: /\?date0 >= "([^"]+)"/.exec(query)?.[1] ?? null,
    to: /\?date0 < "([^"]+)"/.exec(query)?.[1] ?? null,
    after: /STR\(\?item\) > "([^"]*)"/.exec(query)?.[1] ?? "",
    limit: Number(/LIMIT (\d+)/.exec(query)?.[1] ?? Number.NaN),
  };
}

function select(rows: readonly Binding[], { from, to, after, limit }: SparqlCall): Binding[] {
  return rows
    .filter((row) => {
      const date = valueOf(row, "date");
      return (
        (from === null || date >= from) &&
        (to === null || date < to) &&
        valueOf(row, "item").startsWith(CELLAR_RESOURCE) &&
        valueOf(row, "item") > after
      );
    })
    .sort((a, b) => (valueOf(a, "item") < valueOf(b, "item") ? -1 : 1))
    .slice(0, limit);
}

function timeout(): never {
  throw new DOMException("The operation timed out.", "TimeoutError");
}

export function fakeCellar({
  rows,
  files = {},
  missing = "not found",
  onSparql,
  onGet,
}: FakeCellarOptions): FakeCellar {
  const sparql: SparqlCall[] = [];
  const gets: string[] = [];
  const http: Http = async (url, init) => {
    if (url === SPARQL_ENDPOINT) {
      const body = typeof init.body === "string" ? init.body : "";
      const call = callOf(new URLSearchParams(body).get("query") ?? "");
      sparql.push(call);
      const reply = onSparql?.(call, sparql.length - 1);
      if (reply === "timeout") timeout();
      if (reply !== undefined) return reply;
      return Response.json({ head: { vars: [] }, results: { bindings: select(rows, call) } });
    }
    const itemKey = url.startsWith(ITEM_URL) ? url.slice(ITEM_URL.length) : url;
    gets.push(itemKey);
    const reply = onGet?.(itemKey, gets.length - 1);
    if (reply === "timeout") timeout();
    if (reply !== undefined) return reply;
    const bytes = files[itemKey];
    return bytes === undefined
      ? new Response(missing, { status: 404 })
      : new Response(new Uint8Array(bytes), {
          headers: {
            "Content-Type":
              "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml;charset=UTF-8",
          },
        });
  };
  return { http, sparql, gets };
}

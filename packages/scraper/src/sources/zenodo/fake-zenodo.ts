import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { isRecord } from "@docx-corpus/shared/is-record";
import type { Http } from "../types";
import { DELETIONS_DUMP, EXPORTER, RECORDS_DUMP } from "./dump";

export const DUMP_VERSION = "6e2e62dc-aa5d-4f9b-abe8-50c0ab2248f9";
export const DELETIONS_VERSION = "c5970bf2-517f-4a60-a40f-7f0addfd8863";
const dumpUrl = (version: string) => `${EXPORTER}/${RECORDS_DUMP}/${version}`;
export const deletionsUrl = (version: string) => `${EXPORTER}/${DELETIONS_DUMP}/${version}`;
export const DUMP_URL = dumpUrl(DUMP_VERSION);
export const DELETIONS_URL = deletionsUrl(DELETIONS_VERSION);
export const CREATED = "2026-11-15T17:55:13.709681+00:00";

const fixture = (name: string) => Bun.file(new URL(`fixtures/${name}`, import.meta.url));

export async function fixtureRecord(): Promise<Record<string, unknown>> {
  const parsed: unknown = await fixture("record.json").json();
  if (!isRecord(parsed)) throw new Error("record.json is not an object");
  return parsed;
}

export const fixtureExporter = (): Promise<unknown> => fixture("exporter.json").json();

export type Patch = (record: Record<string, unknown>) => void;

export interface FileSpec {
  key: string;
  id: string;
  bytes: Uint8Array;
}

const md5 = (bytes: Uint8Array) => createHash("md5").update(bytes).digest("hex");

export async function recordWith(
  recid: number,
  files: readonly FileSpec[],
  patch: Patch = () => {},
): Promise<Record<string, unknown>> {
  const record = await fixtureRecord();
  record["id"] = String(recid);
  record["parent"] = { id: String(recid - 1) };
  record["pids"] = { doi: { identifier: `10.5281/zenodo.${recid}` } };
  record["files"] = {
    enabled: true,
    entries: Object.fromEntries(
      files.map((file) => [
        file.key,
        {
          id: file.id,
          key: file.key,
          size: file.bytes.length,
          checksum: `md5:${md5(file.bytes)}`,
          mimetype: "application/octet-stream",
          access: { hidden: false },
        },
      ]),
    ),
  };
  patch(record);
  return record;
}

function tarHeader(name: string, size: number, type: string): Uint8Array {
  const header = new Uint8Array(512);
  const put = (text: string, at: number) => header.set(new TextEncoder().encode(text), at);
  put(name.slice(0, 99), 0);
  put("0000644\0", 100);
  put("0000000\0", 108);
  put("0000000\0", 116);
  put(`${size.toString(8).padStart(11, "0")}\0`, 124);
  put("00000000000\0", 136);
  put("        ", 148);
  put(type, 156);
  put("ustar\0", 257);
  put("00", 263);
  const sum = header.reduce((total, byte) => total + byte, 0);
  put(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
  return header;
}

export interface TarMember {
  name: string;
  body: Uint8Array | string;
  type?: string;
}

export function tar(members: readonly TarMember[]): Uint8Array {
  const parts: Uint8Array[] = [];
  for (const { name, body, type = "0" } of members) {
    const bytes = typeof body === "string" ? new TextEncoder().encode(body) : body;
    parts.push(tarHeader(name, bytes.length, type), bytes);
    parts.push(new Uint8Array((512 - (bytes.length % 512)) % 512));
  }
  parts.push(new Uint8Array(1024));
  return Buffer.concat(parts);
}

export const tarGz = (members: readonly TarMember[]): Uint8Array => gzipSync(tar(members));

export function dumpOf(records: readonly Record<string, unknown>[]): Uint8Array {
  return tarGz(
    records.map((record) => ({
      name: `${String(record["id"])}.json`,
      body: JSON.stringify(record),
    })),
  );
}

export const DELETIONS_HEADER =
  "record_id,doi,parent_id,parent_doi,removal_note,removal_reason,removal_date,citation_text\n";

export function deletionsOf(rows: readonly string[]): Uint8Array {
  return gzipSync(DELETIONS_HEADER + rows.join(""));
}

export type Reply = Response | "drop" | undefined;

export interface FakeZenodoOptions {
  dump: Uint8Array;
  deletions?: Uint8Array;
  files?: Readonly<Record<string, Uint8Array>>;
  dumpMd5?: string;
  dumpVersion?: string;
  deletionsVersion?: string;
  onRequest?: (url: string, at: number, range: string | null) => Reply;
  headers?: (url: string) => Record<string, string>;
}

export interface FakeZenodo {
  http: Http;
  requests: { url: string; range: string | null }[];
}

function exportEntry(name: string, version: string, bytes: Uint8Array, checksum: string) {
  return {
    checksum: `md5:${checksum}`,
    created: CREATED,
    is_head: true,
    links: {
      self: `${EXPORTER}/${name}/${version}`,
      self_head: `${EXPORTER}/${name}`,
    },
    size: bytes.length,
    version_id: version,
  };
}

function ranged(bytes: Uint8Array, range: string | null, extra: Record<string, string>): Response {
  const from = Number(/^bytes=(\d+)-$/.exec(range ?? "")?.[1] ?? 0);
  if (range === null || from === 0) return new Response(new Uint8Array(bytes), { headers: extra });
  return new Response(new Uint8Array(bytes.subarray(from)), {
    status: 206,
    headers: { ...extra, "Content-Range": `bytes ${from}-${bytes.length - 1}/${bytes.length}` },
  });
}

export function droppedAfter(bytes: Uint8Array, n: number): Response {
  let sent = false;
  return new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent) {
          controller.error(new Error("connection reset"));
          return;
        }
        sent = true;
        controller.enqueue(new Uint8Array(bytes.subarray(0, n)));
      },
    }),
  );
}

export function fakeZenodo({
  dump,
  deletions,
  files = {},
  dumpMd5 = md5(dump),
  dumpVersion = DUMP_VERSION,
  deletionsVersion = DELETIONS_VERSION,
  onRequest,
  headers = () => ({}),
}: FakeZenodoOptions): FakeZenodo {
  const requests: FakeZenodo["requests"] = [];
  const listing = {
    [RECORDS_DUMP]: [exportEntry(RECORDS_DUMP, dumpVersion, dump, dumpMd5)],
    ...(deletions === undefined
      ? {}
      : {
          [DELETIONS_DUMP]: [
            exportEntry(DELETIONS_DUMP, deletionsVersion, deletions, md5(deletions)),
          ],
        }),
  };
  const http: Http = async (url, init) => {
    const range = new Headers(init.headers).get("range");
    requests.push({ url, range });
    const reply = onRequest?.(url, requests.length - 1, range);
    if (reply === "drop") throw new TypeError("fetch failed");
    if (reply !== undefined) return reply;
    const extra = headers(url);
    if (url === EXPORTER) return Response.json(listing, { headers: extra });
    if (url === dumpUrl(dumpVersion)) return ranged(dump, range, extra);
    if (url === deletionsUrl(deletionsVersion) && deletions !== undefined)
      return ranged(deletions, range, extra);
    const bytes = files[url];
    return bytes === undefined
      ? new Response('{"status": 404, "message": "not found"}', { status: 404, headers: extra })
      : new Response(new Uint8Array(bytes), {
          headers: { ...extra, "Content-Type": "application/octet-stream" },
        });
  };
  return { http, requests };
}

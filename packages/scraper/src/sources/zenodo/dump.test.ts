import { createMemoryStorage, createR2Client } from "@docx-corpus/shared";
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { createSourceContext } from "../context";
import { localIndex, memoryIndex, r2Index } from "./shards";
import { type Deletion, deletionsIn, formatDeletion, RecordIds, writeDeletions } from "./deletions";
import {
  csvRows,
  DumpError,
  type Export,
  gunzip,
  headExports,
  tarFiles,
  verifiedBytes,
} from "./dump";
import {
  DELETIONS_HEADER,
  deletionsOf,
  droppedAfter,
  DUMP_URL,
  fakeZenodo,
  fixtureExporter,
  type Reply,
  tar,
  tarGz,
} from "./fake-zenodo";

async function* chunked(bytes: Uint8Array, size = 7): AsyncGenerator<Uint8Array> {
  for (let at = 0; at < bytes.length; at += size) yield bytes.subarray(at, at + size);
}

async function collect<T>(source: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of source) out.push(item);
  return out;
}

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

describe("the exporter listing", () => {
  test("names the head version of the records dump and the deletions file", async () => {
    const heads = headExports(await fixtureExporter());
    expect([...heads.values()]).toEqual([
      {
        name: "records-json.tar.gz",
        versionId: "6e2e62dc-aa5d-4f9b-abe8-50c0ab2248f9",
        created: "2026-11-15T17:55:13.709681+00:00",
        size: 14031590584,
        md5: "022bafe4c8d9a52931e7935d6a152a87",
        url: "https://zenodo.org/api/exporter/records-json.tar.gz/6e2e62dc-aa5d-4f9b-abe8-50c0ab2248f9",
      },
      {
        name: "records-deleted.csv.gz",
        versionId: "c5970bf2-517f-4a60-a40f-7f0addfd8863",
        created: "2026-11-15T17:57:50.836591+00:00",
        size: 28575826,
        md5: "7970b04cdc7816ff49ed78b33db6d7e2",
        url: "https://zenodo.org/api/exporter/records-deleted.csv.gz/c5970bf2-517f-4a60-a40f-7f0addfd8863",
      },
    ]);
  });

  test("lists nothing for a listing without a usable head", () => {
    expect(headExports(null).size).toBe(0);
    expect(headExports({ "records-json.tar.gz": [{ is_head: false }] }).size).toBe(0);
    expect(
      headExports({
        "records-json.tar.gz": [
          {
            is_head: true,
            version_id: "a",
            created: "b",
            size: 1,
            checksum: "sha1:00",
            links: { self: "https://zenodo.org/api/exporter/x" },
          },
        ],
      }).size,
    ).toBe(0);
    expect(
      headExports({
        "records-json.tar.gz": [
          {
            is_head: true,
            version_id: "../outside",
            created: "b",
            size: 1,
            checksum: `md5:${"0".repeat(32)}`,
            links: { self: "https://zenodo.org/api/exporter/x" },
          },
        ],
      }).size,
    ).toBe(0);
  });
});

describe("reading a tar stream", () => {
  test("yields each regular file in order, across chunk and block boundaries", async () => {
    const big = "x".repeat(1500);
    const files = await collect(
      tarFiles(
        chunked(
          tar([
            { name: "1.json", body: '{"id":"1"}' },
            { name: "pax", body: "30 path=some/long/name.json\n", type: "x" },
            { name: "2.json", body: big },
            { name: "dir/", body: "", type: "5" },
            { name: "empty.json", body: "" },
          ]),
        ),
      ),
    );
    expect(files.map((file) => [file.name, text(file.body).length])).toEqual([
      ["1.json", 10],
      ["2.json", 1500],
      ["empty.json", 0],
    ]);
    expect(text(files[1]?.body ?? new Uint8Array())).toBe(big);
  });

  test("refuses a stream that ends early or has a corrupt header", async () => {
    const whole = tar([{ name: "1.json", body: "{}" }]);
    await expect(collect(tarFiles(chunked(whole.subarray(0, 512 + 2))))).rejects.toThrow(
      "ended inside 1.json",
    );
    await expect(collect(tarFiles(chunked(whole.subarray(0, 1024))))).rejects.toThrow(
      "without its end blocks",
    );
    const corrupt = new Uint8Array(whole);
    corrupt[0] = 0x41;
    await expect(collect(tarFiles(chunked(corrupt)))).rejects.toBeInstanceOf(DumpError);
  });

  test("reads a gzipped tar made of several gzip members", async () => {
    const whole = tar([
      { name: "1.json", body: "one" },
      { name: "2.json", body: "two" },
    ]);
    const members = Buffer.concat([
      gzipSync(whole.subarray(0, 700)),
      gzipSync(whole.subarray(700)),
    ]);
    const files = await collect(tarFiles(gunzip(chunked(members, 50))));
    expect(files.map((file) => text(file.body))).toEqual(["one", "two"]);
  });
});

describe("downloading an export", () => {
  const dump = tarGz([{ name: "1.json", body: "x".repeat(5000) }]);
  const item = (
    bytes: Uint8Array,
    md5 = createHash("md5").update(bytes).digest("hex"),
  ): Export => ({
    name: "records-json.tar.gz",
    versionId: "v",
    created: "c",
    size: bytes.length,
    md5,
    url: DUMP_URL,
  });

  function setup(onRequest?: (url: string, at: number, range: string | null) => Reply) {
    const fake = fakeZenodo({ dump, ...(onRequest === undefined ? {} : { onRequest }) });
    const slept: number[] = [];
    let clock = 0;
    const ctx = createSourceContext({
      http: fake.http,
      env: {},
      storage: createMemoryStorage(),
      pacer: {
        fallback: { rps: 1000 },
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
      },
    });
    const options = {
      attempts: 3,
      idleTimeoutMs: 1000,
      sleep: async (ms: number) => {
        slept.push(ms);
      },
    };
    return { fake, ctx, options, slept };
  }

  test("checks the MD5 of the whole file", async () => {
    const { ctx, options, fake } = setup();
    expect(Buffer.concat(await collect(verifiedBytes(item(dump), ctx, options)))).toEqual(
      Buffer.from(dump),
    );
    expect(fake.requests).toEqual([{ url: DUMP_URL, range: null }]);
  });

  test("picks up a dropped download where it stopped, with a Range request", async () => {
    const { ctx, options, fake, slept } = setup((_url, at) =>
      at === 0 ? droppedAfter(dump, 100) : at === 1 ? "drop" : undefined,
    );
    expect(Buffer.concat(await collect(verifiedBytes(item(dump), ctx, options)))).toEqual(
      Buffer.from(dump),
    );
    expect(fake.requests.map((request) => request.range)).toEqual([
      null,
      "bytes=100-",
      "bytes=100-",
    ]);
    expect(slept).toHaveLength(2);
  });

  test("fails with a DumpError when the MD5 differs or the download keeps failing", async () => {
    const wrong = setup();
    await expect(
      collect(verifiedBytes(item(dump, "0".repeat(32)), wrong.ctx, wrong.options)),
    ).rejects.toThrow("has MD5");
    const failing = setup(() => new Response("busy", { status: 503 }));
    await expect(collect(verifiedBytes(item(dump), failing.ctx, failing.options))).rejects.toThrow(
      "failed 3 times in a row: HTTP 503",
    );
  });

  test("refuses a resumed response that does not start where it stopped", async () => {
    const { ctx, options } = setup((_url, at) =>
      at === 0 ? droppedAfter(dump, 100) : new Response(new Uint8Array(dump)),
    );
    await expect(collect(verifiedBytes(item(dump), ctx, options))).rejects.toThrow("HTTP 200");
  });

  test("turns a corrupt gzip stream into a DumpError", async () => {
    const cut = gzipSync(new TextEncoder().encode("x".repeat(5000))).subarray(0, 20);
    await expect(collect(gunzip(chunked(cut)))).rejects.toBeInstanceOf(DumpError);
  });

  test("passes a DumpError through gunzip", async () => {
    const { ctx, options } = setup();
    const inflating = gunzip(verifiedBytes(item(dump, "0".repeat(32)), ctx, options));
    await expect(collect(inflating)).rejects.toBeInstanceOf(DumpError);
  });
});

describe("the deletions file", () => {
  test("parses quoted cells with commas, quotes and line breaks", async () => {
    const csv = 'a,b,c\n1,"x, ""y""\nz",\r\n2,,"last"';
    expect(await collect(csvRows(chunked(new TextEncoder().encode(csv), 3)))).toEqual([
      ["a", "b", "c"],
      ["1", 'x, "y"\nz', ""],
      ["2", "", "last"],
    ]);
  });

  test("keeps the record id, parent id, reason and date of each deleted record", async () => {
    const bytes = deletionsOf([
      '101,10.5281/zenodo.101,100,10.5281/zenodo.100,"Note, with ""quotes""",spam,2026-01-02 10:00:00,"Cite, this"\n',
      "202,10.5281/zenodo.202,,,,,2026-02-03,\n",
      "not-a-number,,,,,spam,,\n",
    ]);
    const deletions = await collect(deletionsIn(gunzip(chunked(bytes, 11))));
    expect(deletions).toEqual([
      { recid: "101", parent_id: "100", reason: "spam", date: "2026-01-02" },
      { recid: "202", parent_id: null, reason: null, date: "2026-02-03" },
    ]);
    await expect(
      collect(
        deletionsIn(chunked(new TextEncoder().encode(DELETIONS_HEADER.replace("record_id", "x")))),
      ),
    ).rejects.toThrow("no record_id column");
  });

  test("writes each record once, where it first appears, with its last row's values", async () => {
    const rows = [
      "7,,6,,,spam,2026-01-01,\n",
      "0012,,,,,test-record,2026-01-02,\n",
      "9,,8,,,spam,2026-01-03,\n",
      "7,,6,,,personal-data,2026-01-04,\n",
      "12,,,,,duplicate,2026-01-05,\n",
      "7,,6,,,uploader-request,2026-01-06,\n",
      "99999999999999999999,,,,,spam,,\n",
    ];
    const bytes = deletionsOf(rows);
    const byRecord = new Map<string, Deletion>();
    for (const deletion of await collect(deletionsIn(gunzip(chunked(bytes, 5))))) {
      byRecord.set(deletion.recid, deletion);
    }
    const written: string[] = [];
    let opened = 0;
    const ids = await writeDeletions(
      () => {
        opened++;
        return gunzip(chunked(bytes, 5));
      },
      () => {
        let text = "";
        return {
          write: async (part) => {
            text += part;
          },
          end: async () => {
            written.push(text);
          },
          abort: async () => {},
        };
      },
    );
    expect(opened).toBe(2);
    expect(written.at(-1)).toBe([...byRecord.values()].map(formatDeletion).join(""));
    expect(ids.size).toBe(byRecord.size);
    for (const recid of ["7", "0012", "9", "12", "99999999999999999999"]) {
      expect(ids.has(recid)).toBe(true);
    }
    for (const recid of ["8", "012", "99999999999999999998", "100000000000000000000"]) {
      expect(ids.has(recid)).toBe(false);
    }
  });

  test("leaves no deletions list behind when the deletions file fails partway", async () => {
    const dir = await mkdtemp(join(tmpdir(), "zenodo-deletions-"));
    try {
      const index = localIndex(dir);
      const path = join(dir, "zenodo-index/v1/v/deletions.jsonl");
      const rows = Array.from({ length: 50_000 }, (_, at) => `${at + 1},,,,,spam,,\n`);
      const bytes = new TextEncoder().encode(DELETIONS_HEADER + rows.join(""));
      async function* failing() {
        yield* chunked(bytes.subarray(0, bytes.length - 10), 64 * 1024);
        throw new DumpError("the deletions file ended early");
      }
      await expect(
        writeDeletions(failing, () => index.writer("v/deletions.jsonl")),
      ).rejects.toThrow("ended early");
      expect(await Bun.file(path).exists()).toBe(false);
      const memory = memoryIndex();
      await expect(
        writeDeletions(failing, () => memory.writer("v/deletions.jsonl")),
      ).rejects.toThrow("ended early");
      expect(memory.files.size).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("writes nothing when the second read of a file with repeated records fails", async () => {
    const bytes = deletionsOf(["7,,,,,spam,,\n", "8,,,,,spam,,\n", "7,,,,,duplicate,,\n"]);
    const memory = memoryIndex();
    let opened = 0;
    async function* source() {
      opened++;
      yield* gunzip(chunked(bytes, 4));
      if (opened === 2) throw new DumpError("the second read failed");
    }
    await expect(writeDeletions(source, () => memory.writer("v/deletions.jsonl"))).rejects.toThrow(
      "the second read failed",
    );
    expect(memory.files.size).toBe(0);
  });

  test("uploads a long deletions list to R2 in equal parts, and a short one whole", async () => {
    const uploads = new Map<string, Uint8Array[]>();
    const objects = new Map<string, string>();
    const requests: string[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: "localhost",
      async fetch(req) {
        const url = new URL(req.url);
        const id = url.searchParams.get("uploadId");
        requests.push(`${req.method} ${url.pathname}${id === null ? "" : " part"}`);
        if (req.method === "POST" && url.searchParams.has("uploads")) {
          uploads.set("u1", []);
          return new Response(
            "<InitiateMultipartUploadResult><UploadId>u1</UploadId></InitiateMultipartUploadResult>",
          );
        }
        if (req.method === "PUT" && id !== null) {
          uploads.get(id)?.push(new Uint8Array(await req.arrayBuffer()));
          return new Response(null, {
            headers: { ETag: `"p${url.searchParams.get("partNumber")}"` },
          });
        }
        if (req.method === "POST" && id !== null) {
          objects.set(url.pathname, Buffer.concat(uploads.get(id) ?? []).toString());
          return new Response(
            `<CompleteMultipartUploadResult><ETag>"x"</ETag></CompleteMultipartUploadResult>`,
          );
        }
        if (req.method === "DELETE" && id !== null) {
          uploads.delete(id);
          return new Response(null, { status: 204 });
        }
        if (req.method === "PUT") {
          objects.set(url.pathname, await req.text());
          return new Response(null);
        }
        const stored = req.method === "GET" ? objects.get(url.pathname) : undefined;
        if (stored !== undefined) return new Response(stored);
        return new Response("<Error><Code>NoSuchKey</Code></Error>", { status: 404 });
      },
    });
    try {
      const config = {
        accountId: "",
        accessKeyId: "key",
        secretAccessKey: "secret",
        bucket: "corpus",
        endpoint: `http://localhost:${server.port}`,
      };
      const index = r2Index(config, createR2Client(config), 10);
      const lines = Array.from({ length: 9 }, (_, at) => `line ${at} caf\u00e9\n`);
      const long = index.writer("v/deletions.jsonl");
      for (const line of lines) await long.write(line);
      await long.end();
      expect(objects.get("/corpus/zenodo-index/v1/v/deletions.jsonl")).toBe(lines.join(""));
      const sizes = (uploads.get("u1") ?? []).map((part) => part.length);
      expect(sizes.slice(0, -1).every((size) => size === 10)).toBe(true);
      expect(sizes.length).toBeGreaterThan(5);
      const short = index.writer("w/deletions.jsonl");
      await short.write("one\n");
      await short.end();
      expect(await index.read("w/deletions.jsonl")).toBe("one\n");
      const dropped = r2Index(config, createR2Client(config), 1 << 20).writer("x/deletions.jsonl");
      for (let at = 0; at < 3; at++) await dropped.write("x".repeat(1 << 20));
      expect(uploads.get("u1")?.length).toBeGreaterThan(0);
      await dropped.abort();
      expect(uploads.has("u1")).toBe(false);
      expect(objects.has("/corpus/zenodo-index/v1/x/deletions.jsonl")).toBe(false);
      expect(requests.filter((r) => r.startsWith("DELETE"))).toHaveLength(1);
    } finally {
      await server.stop(true);
    }
  });

  test("reads the deletions file once when no record repeats", async () => {
    const bytes = deletionsOf(["1,,,,,spam,,\n", "2,,,,,spam,,\n"]);
    let opened = 0;
    let text = "";
    const ids = await writeDeletions(
      () => {
        opened++;
        return gunzip(chunked(bytes, 3));
      },
      () => ({
        write: async (part) => {
          text += part;
        },
        end: async () => {},
        abort: async () => {},
      }),
    );
    expect(opened).toBe(1);
    expect(text.split("\n")).toHaveLength(3);
    expect([ids.size, ids.has("2"), new RecordIds().has("2")]).toEqual([2, true, false]);
  });
});

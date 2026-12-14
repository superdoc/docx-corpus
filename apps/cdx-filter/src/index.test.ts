import { describe, expect, test } from "bun:test";
import { S3Client } from "@aws-sdk/client-s3";
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { gzipSync } from "node:zlib";
import {
  awsDeps,
  CC_MAX_ATTEMPTS,
  CdxLineFilter,
  commonCrawlClient,
  createHandler,
  type Deps,
  envDeps,
} from "./index";

const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const OOXML = "application/x-tika-ooxml";
const SHARD = "cc-index/collections/CC-MAIN-2026-17/indexes/cdx-00004.gz";
const EVENT = { cdxPath: SHARD, crawlId: "CC-MAIN-2026-17" };

function cdxLine(n: number, mime: string, detected: string, status = "200") {
  const url = `https://example.at/files/${n}`;
  const fields = {
    url,
    mime,
    "mime-detected": detected,
    status,
    digest: `DIGEST${n}`,
    length: "1000",
    offset: String(n * 1000),
    filename: "crawl-data/CC-MAIN-2026-17/segments/1/warc/a.warc.gz",
  };
  return `at,example)/files/${n} 20260419${String(n % 1_000_000).padStart(6, "0")} ${JSON.stringify(fields)}`;
}

const gzipMembers = (lines: string[], perMember: number) => {
  const members: Buffer[] = [];
  for (let i = 0; i < lines.length; i += perMember) {
    members.push(gzipSync(`${lines.slice(i, i + perMember).join("\n")}\n`));
  }
  return Buffer.concat(members);
};

function chunked(bytes: Buffer, size: number, onEnd: () => void = () => {}) {
  return Readable.from(
    (function* () {
      for (let at = 0; at < bytes.length; at += size) yield bytes.subarray(at, at + size);
      onEnd();
    })(),
  );
}

async function collect(body: Readable): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of body) {
    if (!Buffer.isBuffer(chunk)) throw new Error("Expected the upload body to yield buffers");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

describe("cdx-filter handler", () => {
  test("uploads each candidate with its timestamp to the versioned key and counts them", async () => {
    const lines = [
      cdxLine(1, DOCX, DOCX),
      cdxLine(2, "text/html", "text/html"),
      cdxLine(3, "application/msword", OOXML),
      cdxLine(4, "application/vnd.ms-excel", OOXML),
      cdxLine(5, DOCX, DOCX, "404"),
      `at,example)/broken 20260419000000 {"mime": "${DOCX}"`,
      cdxLine(6, "application/octet-stream", OOXML),
      cdxLine(7, DOCX, "application/pdf"),
      cdxLine(8, "application/octet-stream", OOXML).replaceAll("files/8", "files/8.xlsx"),
      cdxLine(9, "application/vnd.ms-excel", DOCX).replaceAll("files/9", "files/9.xlsx"),
    ];
    const uploads: { key: string; body: string }[] = [];
    const handle = createHandler({
      open: async (key) => {
        expect(key).toBe(SHARD);
        return chunked(gzipMembers(lines, 2), 7);
      },
      upload: async (key, body) => {
        uploads.push({ key, body: await collect(body) });
      },
    });

    expect(await handle(EVENT)).toEqual({
      filterVersion: 3,
      cdxPath: SHARD,
      outputKey: "cdx-filtered/v3/CC-MAIN-2026-17/cdx-00004.jsonl",
      records: 4,
      docx: 2,
      ooxml: 2,
      invalid: 1,
    });
    const [upload] = uploads;
    expect(upload?.key).toBe("cdx-filtered/v3/CC-MAIN-2026-17/cdx-00004.jsonl");
    const records = (upload?.body ?? "")
      .trimEnd()
      .split("\n")
      .map((line) => {
        const parsed: unknown = JSON.parse(line);
        return new Map<string, unknown>(
          typeof parsed === "object" && parsed !== null ? Object.entries(parsed) : [],
        );
      });
    expect(records.map((r) => [r.get("timestamp"), r.get("url"), r.get("mime-detected")])).toEqual([
      ["20260419000001", "https://example.at/files/1", DOCX],
      ["20260419000003", "https://example.at/files/3", OOXML],
      ["20260419000006", "https://example.at/files/6", OOXML],
      ["20260419000009", "https://example.at/files/9.xlsx", DOCX],
    ]);
  });

  test("writes an empty file for a shard without candidates, so the shard counts as filtered", async () => {
    const uploads: string[] = [];
    const handle = createHandler({
      open: async () => chunked(gzipMembers([cdxLine(1, "text/html", "text/html")], 1), 1024),
      upload: async (_, body) => {
        uploads.push(await collect(body));
      },
    });
    expect((await handle(EVENT)).records).toBe(0);
    expect(uploads).toEqual([""]);
  });

  test("streams records to R2 while the shard is still being read", async () => {
    const lines = Array.from({ length: 40_000 }, (_, n) => cdxLine(n, DOCX, DOCX));
    let sourceEnded = false;
    let firstChunkWhileReading: boolean | undefined;
    let uploadedLines = 0;
    const handle = createHandler({
      open: async () =>
        chunked(gzipMembers(lines, 3000), 16 * 1024, () => {
          sourceEnded = true;
        }),
      upload: async (_, body) => {
        for await (const chunk of body) {
          firstChunkWhileReading ??= !sourceEnded;
          if (Buffer.isBuffer(chunk)) uploadedLines += chunk.toString().split("\n").length - 1;
        }
      },
    });
    expect((await handle(EVENT)).records).toBe(40_000);
    expect(firstChunkWhileReading).toBe(true);
    expect(uploadedLines).toBe(40_000);
  });

  test("stops reading the shard when the upload fails", async () => {
    let destroyed = false;
    const endless = new Readable({
      read() {
        this.push(gzipSync(`${cdxLine(1, DOCX, DOCX)}\n`));
      },
      destroy(err, cb) {
        destroyed = true;
        cb(err);
      },
    });
    const handle = createHandler({
      open: async () => endless,
      upload: async () => {
        throw new Error("R2 refused the upload");
      },
    });
    await expect(handle(EVENT)).rejects.toThrow("R2 refused the upload");
    expect(destroyed).toBe(true);
  });

  test("fails, without uploading a partial shard, when the shard cannot be read", async () => {
    const outcomes: string[] = [];
    const deps: Deps = {
      open: async () =>
        Readable.from(
          (function* () {
            yield gzipMembers([cdxLine(1, DOCX, DOCX)], 1);
            throw new Error("socket hang up");
          })(),
        ),
      upload: async (_, body) => {
        try {
          await collect(body);
          outcomes.push("completed");
        } catch {
          outcomes.push("aborted");
          throw new Error("upload aborted");
        }
      },
    };
    await expect(createHandler(deps)(EVENT)).rejects.toThrow("socket hang up");
    expect(outcomes).toEqual(["aborted"]);
  });

  test("rejects events that do not name a CDX shard", async () => {
    const handle = createHandler({
      open: async () => {
        throw new Error("should not read");
      },
      upload: async () => {},
    });
    await expect(handle({ crawlId: "C" })).rejects.toThrow("Expected an event with a CDX shard");
    await expect(handle({ cdxPath: "cluster.idx", crawlId: "C" })).rejects.toThrow(
      "Expected an event with a CDX shard",
    );
  });

  test("rejects a shard from another crawl before reading or writing anything", async () => {
    const calls: string[] = [];
    const handle = createHandler({
      open: async (key) => {
        calls.push(`open ${key}`);
        return Readable.from([gzipSync("")]);
      },
      upload: async (key) => {
        calls.push(`upload ${key}`);
      },
    });
    await expect(
      handle({
        cdxPath: "cc-index/collections/CC-MAIN-2025-51/indexes/cdx-00004.gz",
        crawlId: "CC-MAIN-2026-17",
      }),
    ).rejects.toThrow("is not in crawl CC-MAIN-2026-17");
    expect(calls).toEqual([]);
  });
});

describe("CdxLineFilter", () => {
  test("keeps a character whose bytes arrive in different chunks", async () => {
    const line = Buffer.from(`${cdxLine(1, DOCX, DOCX).replaceAll("files/1", "files/ü")}\n`);
    const split = line.lastIndexOf(Buffer.from("ü")) + 1;
    const filter = new CdxLineFilter();
    const output = collect(filter);
    filter.write(line.subarray(0, split));
    filter.end(line.subarray(split));
    expect(await output).toContain('"url":"https://example.at/files/ü"');
  });
});

async function withFakeR2(
  run: (deps: Deps) => Promise<void>,
  shard: Buffer = gzipSync(""),
): Promise<string[]> {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    if (req.method === "GET") {
      requests.push(`get ${req.url ?? ""}`);
      res.end(shard);
      return;
    }
    let bytes = 0;
    req.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
    });
    req.on("end", () => {
      const { searchParams } = new URL(req.url ?? "/", "http://r2");
      const action = searchParams.has("uploads")
        ? "create"
        : searchParams.has("partNumber")
          ? "part"
          : searchParams.has("uploadId")
            ? req.method === "DELETE"
              ? "abort"
              : "complete"
            : "put";
      requests.push(`${action} ${bytes}`);
      res.setHeader("etag", '"etag"');
      if (action === "create") {
        res.end(
          "<InitiateMultipartUploadResult><UploadId>U</UploadId></InitiateMultipartUploadResult>",
        );
      } else {
        res.statusCode = action === "abort" ? 204 : 200;
        res.end();
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("No fake R2 port");
  const r2 = new S3Client({
    region: "auto",
    endpoint: `http://127.0.0.1:${address.port}`,
    forcePathStyle: true,
    credentials: { accessKeyId: "test", secretAccessKey: "test" },
  });
  try {
    await run(awsDeps(r2, r2, "bucket"));
  } finally {
    server.close();
  }
  return requests;
}

describe("R2 upload", () => {
  test("reads the shard from the commoncrawl bucket and uploads its candidates", async () => {
    const shard = gzipMembers([cdxLine(1, DOCX, DOCX), cdxLine(2, "text/html", "text/html")], 1);
    const requests = await withFakeR2(async (deps) => {
      expect((await createHandler(deps)(EVENT)).records).toBe(1);
    }, shard);
    const [get, put, ...rest] = requests;
    expect(get).toBe(`get /commoncrawl/${SHARD}?x-id=GetObject`);
    expect(put).toMatch(/^put [1-9]\d*$/);
    expect(rest).toEqual([]);
  });

  test("writes an empty object for a shard without candidates", async () => {
    const requests = await withFakeR2(async (deps) => {
      const handle = createHandler({ ...deps, open: async () => Readable.from([gzipSync("")]) });
      expect((await handle(EVENT)).records).toBe(0);
    });
    expect(requests).toEqual(["put 0"]);
  });

  test("aborts the multipart upload, and never completes it, when the shard read fails", async () => {
    const lines = Array.from({ length: 40_000 }, (_, n) => cdxLine(n, DOCX, DOCX));
    const shard = gzipSync(`${lines.join("\n")}\n`);
    const requests = await withFakeR2(async (deps) => {
      const handle = createHandler({
        ...deps,
        open: async () => Readable.from([shard.subarray(0, shard.length - 100)]),
      });
      await expect(handle(EVENT)).rejects.toThrow("unexpected end of file");
    });
    expect(requests.map((r) => r.split(" ")[0]).filter((action) => action !== "part")).toEqual([
      "create",
      "abort",
    ]);
  });
});

describe("Lambda configuration", () => {
  test("names the first missing R2 setting the way the CLI recognizes it", () => {
    const env = {
      R2_ACCOUNT_ID: "account",
      R2_ACCESS_KEY_ID: "key",
      R2_SECRET_ACCESS_KEY: "secret",
    };
    expect(() => envDeps({})).toThrow(/^R2_ACCOUNT_ID is not set$/);
    expect(() => envDeps(env)).toThrow(/^R2_BUCKET_NAME is not set$/);
    expect(Object.keys(envDeps({ ...env, R2_BUCKET_NAME: "bucket" }))).toEqual(["open", "upload"]);
  });
});

describe("Common Crawl client", () => {
  test("retries adaptively with many attempts, as Common Crawl asks", async () => {
    const client = commonCrawlClient();
    expect(await client.config.maxAttempts()).toBe(CC_MAX_ATTEMPTS);
    expect(CC_MAX_ATTEMPTS).toBeGreaterThanOrEqual(20);
    const strategy = await client.config.retryStrategy();
    expect("mode" in strategy ? strategy.mode : undefined).toBe("adaptive");
  });
});

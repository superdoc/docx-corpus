import { describe, expect, test } from "bun:test";
import { streamCdxFromR2 } from "./cdx-r2";

const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const OOXML = "application/x-tika-ooxml";

const cdxFields = (url: string) => ({
  url,
  mime: DOCX,
  status: "200",
  digest: "D",
  length: "1",
  offset: "0",
  filename: "f",
});

const cdxLine = (url: string) => JSON.stringify(cdxFields(url));

const listing = (keys: string[], nextToken?: string) =>
  `<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <Name>bucket</Name>
  ${keys.map((key) => `<Contents><Key>${key}</Key></Contents>`).join("")}
  <IsTruncated>${nextToken !== undefined}</IsTruncated>
  ${nextToken !== undefined ? `<NextContinuationToken>${nextToken}</NextContinuationToken>` : ""}
</ListBucketResult>`;

async function streamFrom(
  objects: Record<string, string>,
  { onInvalid, pageSize = 1000 }: { onInvalid?: () => void; pageSize?: number } = {},
) {
  const listed: string[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "localhost",
    fetch(req) {
      const { pathname, searchParams } = new URL(req.url);
      if (searchParams.get("list-type") === "2") {
        const prefix = searchParams.get("prefix") ?? "";
        const start = Number(searchParams.get("continuation-token") ?? "0");
        listed.push(`${prefix} from ${start}`);
        const keys = Object.keys(objects)
          .filter((key) => key.startsWith(prefix))
          .sort();
        const end = start + pageSize;
        return new Response(
          listing(keys.slice(start, end), end < keys.length ? String(end) : undefined),
          { headers: { "content-type": "application/xml" } },
        );
      }
      const body = objects[decodeURIComponent(pathname.slice("/bucket/".length))];
      return body === undefined ? new Response(null, { status: 404 }) : new Response(body);
    },
  });
  const r2 = {
    accountId: "test",
    accessKeyId: "test",
    secretAccessKey: "test",
    bucket: "bucket",
    endpoint: `http://localhost:${server.port}`,
  };
  try {
    const records = [];
    for await (const record of streamCdxFromR2(r2, "C", onInvalid)) records.push(record);
    return { records, listed: listed.sort() };
  } finally {
    await server.stop(true);
  }
}

describe("streamCdxFromR2", () => {
  test("follows R2 list continuation tokens", async () => {
    const { records, listed } = await streamFrom(
      {
        "cdx-filtered/v3/C/cdx-00000.jsonl": `${cdxLine("https://example.com/a.docx")}\n`,
        "cdx-filtered/v3/C/cdx-00001.jsonl": `${cdxLine("https://example.com/b.docx")}\n`,
      },
      { pageSize: 1 },
    );
    expect(listed).toEqual([
      "cdx-filtered/v2/C/ from 0",
      "cdx-filtered/v3/C/ from 0",
      "cdx-filtered/v3/C/ from 1",
    ]);
    expect(records.map((r) => r.url)).toEqual([
      "https://example.com/a.docx",
      "https://example.com/b.docx",
    ]);
  });

  test("reads shards the previous filter version wrote, taking the newest copy of each", async () => {
    const { records } = await streamFrom({
      "cdx-filtered/C/cdx-00000.jsonl": `${cdxLine("https://example.com/v1-0.docx")}\n`,
      "cdx-filtered/v2/C/cdx-00000.jsonl": `${cdxLine("https://example.com/v2-0.docx")}\n`,
      "cdx-filtered/v2/C/cdx-00001.jsonl": `${cdxLine("https://example.com/v2-1.docx")}\n`,
      "cdx-filtered/v3/C/cdx-00001.jsonl": `${cdxLine("https://example.com/v3-1.docx")}\n`,
      "cdx-filtered/v2/C/notes.txt": `${cdxLine("https://example.com/notes.docx")}\n`,
      "cdx-filtered/v2/CC/cdx-00002.jsonl": `${cdxLine("https://example.com/other.docx")}\n`,
    });
    expect(records.map((r) => r.url)).toEqual([
      "https://example.com/v2-0.docx",
      "https://example.com/v3-1.docx",
    ]);
  });

  test("drops records the previous filter version kept that the current one skips", async () => {
    const word = { ...cdxFields("https://example.com/word.xlsx"), "mime-detected": DOCX };
    const sheet = {
      ...cdxFields("https://example.com/book.xlsx"),
      mime: "application/octet-stream",
      "mime-detected": OOXML,
    };
    const pdf = {
      ...cdxFields("https://example.com/paper.docx"),
      "mime-detected": "application/pdf",
    };
    let invalid = 0;
    const { records } = await streamFrom(
      {
        "cdx-filtered/v2/C/cdx-00000.jsonl": [word, sheet, pdf]
          .map((r) => JSON.stringify(r))
          .join("\n"),
      },
      { onInvalid: () => invalid++ },
    );
    expect(records.map((r) => r.url)).toEqual(["https://example.com/word.xlsx"]);
    expect(invalid).toBe(0);
  });

  test("keeps the capture timestamp, detected MIME type and truncation of each record", async () => {
    const record = {
      timestamp: "20260419182211",
      url: "https://example.com/report",
      mime: "application/msword",
      "mime-detected": OOXML,
      status: "200",
      digest: "D",
      length: "1",
      offset: "0",
      filename: "f",
      truncated: "length",
    };
    const { records } = await streamFrom({
      "cdx-filtered/v3/C/cdx-00000.jsonl": `${JSON.stringify(record)}\n`,
    });
    expect(records).toEqual([{ ...record, length: 1, offset: 0 }]);
  });

  test("skips and counts lines that are not CDX records", async () => {
    const body = [
      cdxLine("https://example.com/good.docx"),
      "not json",
      JSON.stringify({ url: "https://example.com/no-filename.docx", status: "200" }),
      JSON.stringify({ ...cdxFields("https://example.com/bad.docx"), truncated: 1 }),
      JSON.stringify({ ...cdxFields("https://example.com/no-offset.docx"), offset: "" }),
      JSON.stringify({ ...cdxFields("https://example.com/empty.docx"), length: "0" }),
      "",
    ].join("\n");
    let invalid = 0;
    const { records } = await streamFrom(
      { "cdx-filtered/v3/C/cdx-00000.jsonl": body },
      { onInvalid: () => invalid++ },
    );
    expect(records.map((r) => r.url)).toEqual(["https://example.com/good.docx"]);
    expect(invalid).toBe(5);
  });
});

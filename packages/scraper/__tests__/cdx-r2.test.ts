import { describe, expect, test } from "bun:test";
import { streamCdxFromR2 } from "../commoncrawl/cdx-r2";

const cdxFields = (url: string) => ({
  url,
  mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  status: "200",
  digest: "D",
  length: "1",
  offset: "0",
  filename: "f",
});

const cdxLine = (url: string) => JSON.stringify(cdxFields(url));

const listing = (key: string, nextToken?: string) =>
  `<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <Name>bucket</Name>
  <Contents><Key>${key}</Key></Contents>
  <IsTruncated>${nextToken !== undefined}</IsTruncated>
  ${nextToken !== undefined ? `<NextContinuationToken>${nextToken}</NextContinuationToken>` : ""}
</ListBucketResult>`;

describe("streamCdxFromR2", () => {
  test("follows R2 list continuation tokens", async () => {
    const pages = new Map([
      ["first", listing("cdx-filtered/v2/C/a.jsonl", "next")],
      ["next", listing("cdx-filtered/v2/C/b.jsonl")],
    ]);
    const server = Bun.serve({
      port: 0,
      hostname: "localhost",
      fetch(req) {
        const { pathname, searchParams } = new URL(req.url);
        if (searchParams.get("list-type") === "2") {
          if (searchParams.get("prefix") !== "cdx-filtered/v2/C/") {
            return new Response(null, { status: 400 });
          }
          const page = pages.get(searchParams.get("continuation-token") ?? "first");
          return page === undefined
            ? new Response(null, { status: 400 })
            : new Response(page, { headers: { "content-type": "application/xml" } });
        }
        if (pathname.startsWith("/bucket/")) {
          return new Response(`${cdxLine(`https://example.com${pathname.slice(7)}.docx`)}\n`);
        }
        return new Response(null, { status: 400 });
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
      const urls: string[] = [];
      for await (const record of streamCdxFromR2(r2, "C")) urls.push(record.url);
      expect(urls).toEqual([
        "https://example.com/cdx-filtered/v2/C/a.jsonl.docx",
        "https://example.com/cdx-filtered/v2/C/b.jsonl.docx",
      ]);
    } finally {
      await server.stop(true);
    }
  });

  test("keeps the capture timestamp, detected MIME type and truncation of each record", async () => {
    const record = {
      timestamp: "20260419182211",
      url: "https://example.com/report",
      mime: "application/msword",
      "mime-detected": "application/x-tika-ooxml",
      status: "200",
      digest: "D",
      length: "1",
      offset: "0",
      filename: "f",
      truncated: "length",
    };
    const server = Bun.serve({
      port: 0,
      hostname: "localhost",
      fetch(req) {
        const { searchParams } = new URL(req.url);
        if (searchParams.get("list-type") === "2") {
          return new Response(listing("cdx-filtered/v2/C/a.jsonl"), {
            headers: { "content-type": "application/xml" },
          });
        }
        return new Response(`${JSON.stringify(record)}\n`);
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
      for await (const parsed of streamCdxFromR2(r2, "C")) records.push(parsed);
      expect(records).toEqual([{ ...record, length: 1, offset: 0 }]);
    } finally {
      await server.stop(true);
    }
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
    const server = Bun.serve({
      port: 0,
      hostname: "localhost",
      fetch(req) {
        const { searchParams } = new URL(req.url);
        if (searchParams.get("list-type") === "2") {
          return new Response(listing("cdx-filtered/v2/C/a.jsonl"), {
            headers: { "content-type": "application/xml" },
          });
        }
        return new Response(body);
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
      const urls: string[] = [];
      let invalid = 0;
      const onInvalid = () => {
        invalid++;
      };
      for await (const record of streamCdxFromR2(r2, "C", onInvalid)) urls.push(record.url);
      expect(urls).toEqual(["https://example.com/good.docx"]);
      expect(invalid).toBe(5);
    } finally {
      await server.stop(true);
    }
  });
});

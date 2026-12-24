import { expect, test } from "bun:test";
import { createR2Client } from "./r2";
import { r2TextWriter } from "./text-writer";

test("sends the content type whether the text fits in one part or not", async () => {
  const requests: string[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "localhost",
    async fetch(req) {
      const { searchParams } = new URL(req.url);
      const step = searchParams.has("uploads")
        ? "create"
        : (searchParams.get("partNumber") ?? (req.method === "PUT" ? "put" : "complete"));
      requests.push(`${step} ${req.headers.get("content-type")}`);
      await req.arrayBuffer();
      if (step === "create") {
        return new Response(
          "<InitiateMultipartUploadResult><UploadId>u</UploadId></InitiateMultipartUploadResult>",
        );
      }
      if (step === "complete") {
        return new Response("<CompleteMultipartUploadResult></CompleteMultipartUploadResult>");
      }
      return new Response(null, { headers: { etag: '"e"' } });
    },
  });
  try {
    const client = createR2Client({
      accountId: "",
      accessKeyId: "key",
      secretAccessKey: "secret",
      bucket: "b",
      endpoint: `http://localhost:${server.port}`,
    });
    const target = { bucket: "b", key: "list.txt", contentType: "text/plain", partBytes: 4 };
    const short = r2TextWriter(client, target);
    await short.write("abc");
    await short.end();
    const long = r2TextWriter(client, target);
    await long.write("abcdef");
    await long.end();
    expect(requests.filter((r) => /^(put|create) /.test(r))).toEqual([
      "put text/plain",
      "create text/plain",
    ]);
  } finally {
    await server.stop(true);
  }
});

import { GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { Readable, Transform } from "stream";
import { pipeline } from "stream/promises";
import { createGunzip } from "zlib";

const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

const R2_ACCOUNT_ID = requiredEnv("R2_ACCOUNT_ID");
const R2_ACCESS_KEY_ID = requiredEnv("R2_ACCESS_KEY_ID");
const R2_SECRET_ACCESS_KEY = requiredEnv("R2_SECRET_ACCESS_KEY");
const R2_BUCKET_NAME = requiredEnv("R2_BUCKET_NAME");

// Common Crawl S3 - uses Lambda's IAM role credentials (authenticated access)
const ccClient = new S3Client({
  region: "us-east-1",
});

// R2 client
const r2Client = new S3Client({
  region: "auto",
  endpoint: `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  credentials: {
    accessKeyId: R2_ACCESS_KEY_ID,
    secretAccessKey: R2_SECRET_ACCESS_KEY,
  },
});

const CDX_FIELDS = ["url", "mime", "status", "digest", "length", "offset", "filename"];

function parseCdxJson(json: string): Map<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(json);
    if (typeof value !== "object" || value === null) return null;
    const fields = new Map(Object.entries(value));
    return CDX_FIELDS.every((field) => typeof fields.get(field) === "string") ? fields : null;
  } catch {
    return null;
  }
}

class LineSplitter extends Transform {
  private buffer = "";
  invalid = 0;

  private accept(line: string) {
    if (!line.includes(DOCX_MIME)) return;
    const jsonStart = line.indexOf("{");
    const json = jsonStart === -1 ? "" : line.slice(jsonStart);
    const fields = parseCdxJson(json);
    if (!fields) this.invalid++;
    else if (fields.get("status") === "200") this.push(json + "\n");
  }

  _transform(chunk: Buffer, _: string, cb: () => void) {
    this.buffer += chunk.toString("utf8");
    const lines = this.buffer.split("\n");
    this.buffer = lines.pop() || "";
    for (const line of lines) this.accept(line);
    cb();
  }

  _flush(cb: () => void) {
    this.accept(this.buffer);
    cb();
  }
}

interface LambdaEvent {
  cdxPath: string;
  crawlId: string;
}

interface LambdaResponse {
  statusCode: number;
  body: string;
}

export async function handler(event: LambdaEvent): Promise<LambdaResponse> {
  const { cdxPath, crawlId } = event;
  const filename = cdxPath.split("/").pop()?.replace(".gz", "") || "unknown";

  process.stdout.write(`Processing: ${cdxPath}\n`);

  // Fetch from Common Crawl S3 (authenticated, no rate limits)
  const response = await ccClient.send(
    new GetObjectCommand({
      Bucket: "commoncrawl",
      Key: cdxPath,
    }),
  );

  if (!(response.Body instanceof Readable)) {
    throw new Error("No readable body in S3 response");
  }

  const chunks: Buffer[] = [];
  const splitter = new LineSplitter();
  splitter.on("data", (c: Buffer) => chunks.push(c));

  await pipeline(response.Body, createGunzip(), splitter);

  const output = Buffer.concat(chunks);
  const outputKey = `cdx-filtered/${crawlId}/${filename}.jsonl`;
  const count = output
    .toString()
    .split("\n")
    .filter((l) => l.trim()).length;

  process.stdout.write(`Found ${count} docx records\n`);
  if (splitter.invalid > 0)
    process.stdout.write(`Skipped ${splitter.invalid} malformed CDX lines\n`);

  await r2Client.send(
    new PutObjectCommand({
      Bucket: R2_BUCKET_NAME,
      Key: outputKey,
      Body: output,
      ContentType: "application/x-ndjson",
    }),
  );

  process.stdout.write(`Uploaded to: ${outputKey}\n`);

  return {
    statusCode: 200,
    body: JSON.stringify({ cdxPath, outputKey, count, invalid: splitter.invalid }),
  };
}

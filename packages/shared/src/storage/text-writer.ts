import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  PutObjectCommand,
  type S3Client,
  UploadPartCommand,
} from "@aws-sdk/client-s3";

export interface TextWriter {
  write(text: string): Promise<void>;
  end(): Promise<void>;
  abort(): Promise<void>;
}

const ENCODE_CHARS = 1 << 20;
const PART_BYTES = 8 * 1024 * 1024;

export interface R2TextWriterOptions {
  bucket: string;
  key: string;
  contentType?: string;
  partBytes?: number;
}

export function r2TextWriter(
  client: S3Client,
  { bucket, key, contentType, partBytes = PART_BYTES }: R2TextWriterOptions,
): TextWriter {
  const target = { Bucket: bucket, Key: key };
  const encoder = new TextEncoder();
  let text: string[] = [];
  let textLength = 0;
  let bytes: Uint8Array[] = [];
  let size = 0;
  let uploadId: string | null = null;
  const parts: { ETag: string | undefined; PartNumber: number }[] = [];
  const encode = () => {
    const encoded = encoder.encode(text.join(""));
    bytes.push(encoded);
    size += encoded.length;
    text = [];
    textLength = 0;
  };
  const upload = async (length: number) => {
    const all = Buffer.concat(bytes);
    const body = all.subarray(0, length);
    const rest = all.subarray(length);
    bytes = rest.length === 0 ? [] : [rest];
    size = rest.length;
    if (uploadId === null) {
      const created = await client.send(
        new CreateMultipartUploadCommand({ ...target, ContentType: contentType }),
      );
      if (created.UploadId === undefined) throw new Error(`R2 gave no upload id for ${key}`);
      uploadId = created.UploadId;
    }
    const PartNumber = parts.length + 1;
    const { ETag } = await client.send(
      new UploadPartCommand({
        ...target,
        UploadId: uploadId,
        PartNumber,
        Body: body,
        ContentLength: body.length,
      }),
    );
    parts.push({ ETag, PartNumber });
  };
  return {
    async write(part) {
      text.push(part);
      textLength += part.length;
      if (textLength >= ENCODE_CHARS) encode();
      while (size >= partBytes) await upload(partBytes);
    },
    async end() {
      encode();
      while (size >= partBytes) await upload(partBytes);
      if (uploadId === null) {
        const Body = Buffer.concat(bytes);
        await client.send(
          new PutObjectCommand({
            ...target,
            Body,
            ContentLength: Body.length,
            ContentType: contentType,
          }),
        );
        return;
      }
      if (size > 0) await upload(size);
      await client.send(
        new CompleteMultipartUploadCommand({
          ...target,
          UploadId: uploadId,
          MultipartUpload: { Parts: parts },
        }),
      );
    },
    async abort() {
      text = [];
      bytes = [];
      if (uploadId !== null) {
        await client.send(new AbortMultipartUploadCommand({ ...target, UploadId: uploadId }));
      }
    },
  };
}

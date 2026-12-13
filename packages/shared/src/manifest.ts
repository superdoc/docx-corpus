import { join } from "node:path";
import { PutObjectCommand } from "@aws-sdk/client-s3";
import { SQL } from "bun";
import { UPLOADED } from "./document-sets";
import { rows, text } from "./rows";
import { createR2Client, type R2Config } from "./storage";

export const MANIFEST_KEY = "manifest.txt";

export async function manifestIds(databaseUrl: string): Promise<string[]> {
  const sql = new SQL({ url: databaseUrl });
  try {
    const uploaded = rows(
      "manifestIds",
      { id: text },
      await sql`SELECT id FROM documents WHERE ${sql.unsafe(UPLOADED)} ORDER BY id`,
    );
    return uploaded.map((r) => r.id);
  } finally {
    await sql.close();
  }
}

function manifestContent(ids: string[]): string {
  return ids.map((id) => `${id}\n`).join("");
}

async function putManifest(r2: R2Config, content: string): Promise<void> {
  await createR2Client(r2).send(
    new PutObjectCommand({
      Bucket: r2.bucket,
      Key: MANIFEST_KEY,
      Body: content,
      ContentType: "text/plain",
    }),
  );
}

export async function publishManifest(databaseUrl: string, r2: R2Config): Promise<number> {
  const ids = await manifestIds(databaseUrl);
  await putManifest(r2, manifestContent(ids));
  return ids.length;
}

export async function generateManifest(
  databaseUrl: string,
  localPath: string,
  r2: R2Config,
): Promise<{ count: number; path: string } | null> {
  const ids = await manifestIds(databaseUrl);
  if (ids.length === 0) return null;

  const path = join(localPath, MANIFEST_KEY);
  const content = manifestContent(ids);
  await Bun.write(path, content);
  await putManifest(r2, content);
  return { count: ids.length, path };
}

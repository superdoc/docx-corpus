import { join } from "node:path";
import { PutObjectCommand } from "@aws-sdk/client-s3";
import { SQL } from "bun";
import { createR2Client, type R2Config } from "./storage";

/** The bucket-root object listing every uploaded document id; docxcorp.us serves it publicly. */
export const MANIFEST_KEY = "manifest.txt";

/** The ids the manifest lists: every uploaded document, so removed ones drop out. */
export async function manifestIds(databaseUrl: string): Promise<string[]> {
  const sql = new SQL({ url: databaseUrl });
  try {
    const rows = await sql<{ id: string }[]>`
      SELECT id FROM documents WHERE status = 'uploaded' ORDER BY id
    `;
    return rows.map((r) => r.id);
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

/** Rewrites the public manifest from the database, even when no document is left, and returns how many ids it lists. */
export async function publishManifest(databaseUrl: string, r2: R2Config): Promise<number> {
  const ids = await manifestIds(databaseUrl);
  await putManifest(r2, manifestContent(ids));
  return ids.length;
}

/** Writes the manifest to {localPath}/manifest.txt and R2, or returns null, writing nothing, when no document is uploaded. */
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

import { mkdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { type FileSink, SQL } from "bun";
import { UPLOADED } from "./document-sets";
import { rows, text } from "./rows";
import { createR2Client, type R2Config, r2TextWriter, type TextWriter } from "./storage";

export const MANIFEST_KEY = "manifest.txt";

const PAGE_ROWS = 50_000;
const PLAN_FOR_EVERY_ROW = "SET LOCAL cursor_tuple_fraction = 1";

export async function eachManifestPage(
  databaseUrl: string,
  visit: (ids: string[]) => Promise<void>,
  pageRows = PAGE_ROWS,
): Promise<void> {
  const sql = new SQL({ url: databaseUrl, max: 1 });
  let visiting = Promise.resolve();
  try {
    await sql.begin("read only", async (tx) => {
      await tx.unsafe(PLAN_FOR_EVERY_ROW);
      await tx.unsafe(
        `DECLARE manifest NO SCROLL CURSOR FOR SELECT id FROM documents WHERE ${UPLOADED} ORDER BY id`,
      );
      for (;;) {
        const page = rows(
          "eachManifestPage",
          { id: text },
          await tx.unsafe(`FETCH ${pageRows} FROM manifest`),
        );
        if (page.length === 0) return;
        visiting = visit(page.map((r) => r.id));
        await visiting;
      }
    });
  } finally {
    await sql.close();
    await visiting.catch(() => {});
  }
}

function localWriter(dir: string, name: string): TextWriter {
  const path = join(dir, name);
  const partial = `${path}.partial`;
  let sink: FileSink | null = null;
  return {
    async write(part) {
      if (sink === null) {
        await mkdir(dir, { recursive: true });
        await Bun.write(partial, "");
        sink = Bun.file(partial).writer();
      }
      await sink.write(part);
      await sink.flush();
    },
    async end() {
      if (sink === null) return;
      await sink.end();
      await rename(partial, path);
    },
    async abort() {
      try {
        await sink?.end();
      } finally {
        await rm(partial, { force: true });
      }
    },
  };
}

function r2Writer(r2: R2Config): TextWriter {
  return r2TextWriter(createR2Client(r2), {
    bucket: r2.bucket,
    key: MANIFEST_KEY,
    contentType: "text/plain",
  });
}

async function writeManifest(
  databaseUrl: string,
  writers: TextWriter[],
  { keepWhenEmpty }: { keepWhenEmpty: boolean },
): Promise<number> {
  let count = 0;
  const abort = () => Promise.allSettled(writers.map((writer) => writer.abort()));
  try {
    await eachManifestPage(databaseUrl, async (ids) => {
      const lines = ids.map((id) => `${id}\n`).join("");
      for (const writer of writers) await writer.write(lines);
      count += ids.length;
    });
    if (count === 0 && keepWhenEmpty) await abort();
    else for (const writer of writers) await writer.end();
  } catch (err) {
    await abort();
    throw err;
  }
  return count;
}

export async function publishManifest(databaseUrl: string, r2: R2Config): Promise<number> {
  return writeManifest(databaseUrl, [r2Writer(r2)], { keepWhenEmpty: false });
}

export async function generateManifest(
  databaseUrl: string,
  localPath: string,
  r2: R2Config,
): Promise<{ count: number; path: string } | null> {
  const writers = [r2Writer(r2), localWriter(localPath, MANIFEST_KEY)];
  const count = await writeManifest(databaseUrl, writers, { keepWhenEmpty: true });
  return count === 0 ? null : { count, path: join(localPath, MANIFEST_KEY) };
}

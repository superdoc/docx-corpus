import { copyFile, mkdir, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { KeyAges, Storage } from "./types";

export function createLocalStorage(basePath: string): Storage & KeyAges {
  return {
    async read(key: string): Promise<Uint8Array | null> {
      const file = Bun.file(join(basePath, key));
      if (!(await file.exists())) return null;
      return new Uint8Array(await file.arrayBuffer());
    },

    exists: (key: string): Promise<boolean> => Bun.file(join(basePath, key)).exists(),

    async write(key: string, content: Uint8Array | string): Promise<void> {
      const filePath = join(basePath, key);
      await mkdir(dirname(filePath), { recursive: true });
      await Bun.write(filePath, content);
    },

    async writeIfNotExists(key: string, content: Uint8Array): Promise<boolean> {
      const file = Bun.file(join(basePath, key));
      if (await file.exists()) return false;
      const filePath = join(basePath, key);
      await mkdir(dirname(filePath), { recursive: true });
      await Bun.write(filePath, content);
      return true;
    },

    async copy(from: string, to: string): Promise<boolean> {
      if (!(await Bun.file(join(basePath, from)).exists())) return false;
      const filePath = join(basePath, to);
      await mkdir(dirname(filePath), { recursive: true });
      await copyFile(join(basePath, from), filePath);
      return true;
    },

    async delete(key: string): Promise<void> {
      await rm(join(basePath, key), { force: true });
    },

    async modified(key: string): Promise<number | null> {
      try {
        return (await stat(join(basePath, key))).mtimeMs;
      } catch (err) {
        if (err instanceof Error && "code" in err && err.code === "ENOENT") return null;
        throw err;
      }
    },
  };
}

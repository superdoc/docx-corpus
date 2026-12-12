import { mkdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Storage } from "./types";

export function createLocalStorage(basePath: string): Storage {
  return {
    async read(key: string): Promise<Uint8Array | null> {
      const file = Bun.file(join(basePath, key));
      if (!(await file.exists())) return null;
      return new Uint8Array(await file.arrayBuffer());
    },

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

    async delete(key: string): Promise<void> {
      await rm(join(basePath, key), { force: true });
    },
  };
}

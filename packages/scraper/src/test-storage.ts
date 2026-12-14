import { createMemoryStorage, type MemoryStorage } from "@docx-corpus/shared";

export function recordingStorage(written: string[], files = createMemoryStorage()): MemoryStorage {
  return {
    ...files,
    writeIfNotExists: async (key, content) => {
      written.push(key);
      return files.writeIfNotExists(key, content);
    },
  };
}

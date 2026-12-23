import { describe, expect, spyOn, test } from "bun:test";
import { ConfigError } from "@docx-corpus/shared";
import { runManifest } from "./manifest";

const r2 = () => ({ accountId: "a", accessKeyId: "k", secretAccessKey: "s", bucket: "b" });
const databaseUrl = () => "postgres://localhost/none";

describe("corpus manifest", () => {
  test("regenerates the manifest from the database into the storage path", async () => {
    const calls: [string, string, string][] = [];
    const out = spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      await runManifest([], {
        r2,
        databaseUrl,
        storagePath: "/tmp/corpus",
        generate: async (url, path, config) => {
          calls.push([url, path, config.bucket]);
          return { count: 3, path: `${path}/manifest.txt` };
        },
      });
    } finally {
      out.mockRestore();
    }
    expect(calls).toEqual([["postgres://localhost/none", "/tmp/corpus", "b"]]);
  });

  test("writes nothing when no document is published", async () => {
    const out = spyOn(console, "log").mockImplementation(() => {});
    try {
      await runManifest([], { r2, databaseUrl, generate: async () => null });
      expect(out).toHaveBeenCalledWith("No published documents, so the manifest was not written.");
    } finally {
      out.mockRestore();
    }
  });

  test("needs R2 credentials", async () => {
    await expect(
      runManifest([], { r2: () => null, databaseUrl, generate: async () => null }),
    ).rejects.toBeInstanceOf(ConfigError);
  });
});

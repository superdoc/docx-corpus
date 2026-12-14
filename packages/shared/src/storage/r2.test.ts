import { describe, expect, test } from "bun:test";
import { createR2Client, createR2Storage } from "./r2";

const CONFIG = { accountId: "account", accessKeyId: "key", secretAccessKey: "secret", bucket: "b" };
const AT = new Date("2026-12-01T10:00:00.123Z");

function stubbed(pages: Record<string, { key: string; at?: Date; etag?: string }[]>) {
  const client = createR2Client(CONFIG);
  const sent: string[] = [];
  client.middlewareStack.add(
    () => async (args) => {
      const { input } = args;
      if ("ContinuationToken" in input || "Prefix" in input) {
        const token = "ContinuationToken" in input ? input.ContinuationToken : undefined;
        const page = token ?? "first";
        sent.push(`list ${page}`);
        return {
          response: {},
          output: {
            $metadata: {},
            Contents: (pages[page] ?? []).map(({ key, at, etag }) => ({
              Key: key,
              LastModified: at,
              ETag: etag,
            })),
            IsTruncated: page === "first" && pages.second !== undefined,
            NextContinuationToken: "second",
          },
        };
      }
      const key = "Key" in input ? input.Key : undefined;
      sent.push(`head ${key}`);
      if (key === "missing") {
        throw Object.assign(new Error("not found"), { name: "NotFound" });
      }
      return { response: {}, output: { $metadata: {}, LastModified: AT } };
    },
    { step: "initialize" },
  );
  return { storage: createR2Storage(CONFIG, client), sent };
}

describe("R2 storage", () => {
  test("lists every page of a prefix with each key's last-modified time and ETag", async () => {
    const { storage, sent } = stubbed({
      first: [{ key: "documents/a.docx", at: AT, etag: '"a1"' }],
      second: [{ key: "documents/b.docx", at: new Date(AT.getTime() + 1), etag: '"b2"' }],
    });
    const listed = [];
    for await (const entry of storage.list("documents/")) listed.push(entry);
    expect(listed).toEqual([
      { key: "documents/a.docx", modified: AT.getTime(), etag: '"a1"' },
      { key: "documents/b.docx", modified: AT.getTime() + 1, etag: '"b2"' },
    ]);
    expect(sent).toEqual(["list first", "list second"]);
  });

  test("refuses a listed key with no last-modified time", async () => {
    const { storage } = stubbed({ first: [{ key: "documents/a.docx" }] });
    const listing = async () => {
      for await (const entry of storage.list("documents/")) expect(entry).toBeUndefined();
    };
    await expect(listing()).rejects.toThrow("no last-modified time for documents/a.docx");
  });

  test("refuses a listed key with no ETag", async () => {
    const { storage } = stubbed({ first: [{ key: "documents/a.docx", at: AT }] });
    const listing = async () => {
      for await (const entry of storage.list("documents/")) expect(entry).toBeUndefined();
    };
    await expect(listing()).rejects.toThrow("no ETag for documents/a.docx");
  });

  test("reads a key's last-modified time, and null for a missing key", async () => {
    const { storage } = stubbed({});
    expect(await storage.modified("documents/a.docx")).toBe(AT.getTime());
    expect(await storage.modified("missing")).toBeNull();
  });
});

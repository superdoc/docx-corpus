import { describe, expect, test } from "bun:test";
import { DeleteObjectCommand, ListObjectsV2Command } from "@aws-sdk/client-s3";
import {
  deleteStagedObjects,
  findOrphanedStagedObjects,
  type IncomingBucket,
  r2IncomingBucket,
  type StagedObject,
} from "../incoming";

const NOW = new Date("2026-12-12T12:00:00Z");
const hoursAgo = (hours: number) => new Date(NOW.getTime() - hours * 3_600_000);
const staged = (n: number) =>
  `incoming/${"a".repeat(64)}/00000000-0000-0000-0000-00000000000${n}.docx`;

function fakeBucket(pages: StagedObject[][], failing: string[] = []) {
  const deleted: string[] = [];
  const tokens: (string | undefined)[] = [];
  const bucket: IncomingBucket = {
    async list(token) {
      tokens.push(token);
      const index = token === undefined ? 0 : Number(token);
      const next = index + 1 < pages.length ? String(index + 1) : undefined;
      return next === undefined
        ? { objects: pages[index] ?? [] }
        : { objects: pages[index] ?? [], next };
    },
    async delete(key) {
      if (failing.includes(key)) throw new Error("AccessDenied");
      deleted.push(key);
    },
  };
  return { bucket, deleted, tokens };
}

describe("findOrphanedStagedObjects", () => {
  test("returns staged files older than the cutoff across every page", async () => {
    const old1 = { key: staged(1), lastModified: hoursAgo(30), size: 10 };
    const fresh = { key: staged(2), lastModified: hoursAgo(2), size: 10 };
    const old3 = { key: staged(3), lastModified: hoursAgo(25), size: 10 };
    const notStaged = { key: "incoming/readme.txt", lastModified: hoursAgo(99), size: 1 };
    const { bucket, tokens } = fakeBucket([
      [old1, fresh],
      [notStaged, old3],
    ]);
    expect(await findOrphanedStagedObjects(bucket, 24, NOW)).toEqual([old1, old3]);
    expect(tokens).toEqual([undefined, "1"]);
  });

  test("refuses an age that could catch a running scrape's files", async () => {
    const { bucket } = fakeBucket([[]]);
    await expect(findOrphanedStagedObjects(bucket, 0.5, NOW)).rejects.toThrow("at least 1");
  });
});

describe("deleteStagedObjects", () => {
  test("deletes each file and reports the ones it could not delete", async () => {
    const objects = [1, 2, 3].map((n) => ({ key: staged(n), lastModified: hoursAgo(30), size: 1 }));
    const { bucket, deleted } = fakeBucket([objects], [staged(2)]);
    expect(await deleteStagedObjects(bucket, objects)).toEqual({
      deleted: 2,
      errors: [`${staged(2)}: AccessDenied`],
    });
    expect(deleted.sort()).toEqual([staged(1), staged(3)]);
  });

  test("refuses to delete anything outside incoming/{sha256}/{id}.docx", async () => {
    const objects = [
      { key: staged(1), lastModified: hoursAgo(30), size: 1 },
      { key: `documents/${"a".repeat(64)}.docx`, lastModified: hoursAgo(30), size: 1 },
    ];
    const { bucket, deleted } = fakeBucket([objects]);
    await expect(deleteStagedObjects(bucket, objects)).rejects.toThrow("Refusing to delete");
    expect(deleted).toEqual([]);
  });
});

describe("r2IncomingBucket", () => {
  test("lists under incoming/ with the continuation token and deletes one key at a time", async () => {
    const sent: unknown[] = [];
    const lastModified = hoursAgo(30);
    const bucket = r2IncomingBucket(async (command) => {
      sent.push([command.constructor.name, command.input]);
      if (command instanceof ListObjectsV2Command) {
        return {
          Contents: [{ Key: staged(1), LastModified: lastModified, Size: 7 }, { Key: 42 }],
          NextContinuationToken: "t2",
        };
      }
      return {};
    }, "bucket");
    expect(await bucket.list("t1")).toEqual({
      objects: [{ key: staged(1), lastModified, size: 7 }],
      next: "t2",
    });
    await bucket.delete(staged(1));
    expect(sent).toEqual([
      [
        ListObjectsV2Command.name,
        { Bucket: "bucket", Prefix: "incoming/", ContinuationToken: "t1" },
      ],
      [DeleteObjectCommand.name, { Bucket: "bucket", Key: staged(1) }],
    ]);
  });

  test("lists nothing when a response has no listing", async () => {
    const bucket = r2IncomingBucket(async () => undefined, "bucket");
    expect(await bucket.list()).toEqual({ objects: [] });
  });
});

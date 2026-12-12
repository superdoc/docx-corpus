import { describe, expect, spyOn, test } from "bun:test";
import type { IncomingBucket } from "@docx-corpus/scraper";
import { cleanIncoming, parseOlderThan } from "./commands/incoming";

const NOW = new Date("2026-12-12T12:00:00Z");
const key = `incoming/${"b".repeat(64)}/00000000-0000-0000-0000-000000000001.docx`;

function bucket() {
  const deleted: string[] = [];
  const incoming: IncomingBucket = {
    list: async () => ({
      objects: [{ key, lastModified: new Date(NOW.getTime() - 48 * 3_600_000), size: 2048 }],
    }),
    delete: async (k) => {
      deleted.push(k);
    },
  };
  return { incoming, deleted };
}

async function quietly<T>(run: () => Promise<T>): Promise<{ result: T; output: string }> {
  const lines: string[] = [];
  const log = spyOn(console, "log").mockImplementation((line: string) => {
    lines.push(line);
  });
  try {
    return { result: await run(), output: lines.join("\n") };
  } finally {
    log.mockRestore();
  }
}

describe("corpus incoming", () => {
  test("only lists orphaned staged files unless --delete is passed", async () => {
    const { incoming, deleted } = bucket();
    const { result, output } = await quietly(() =>
      cleanIncoming(incoming, { olderThanHours: 24, remove: false }, NOW),
    );
    expect(result).toEqual({ found: 1, deleted: 0 });
    expect(deleted).toEqual([]);
    expect(output).toContain("Pass --delete to delete them");
  });

  test("deletes them with --delete", async () => {
    const { incoming, deleted } = bucket();
    const { result } = await quietly(() =>
      cleanIncoming(incoming, { olderThanHours: 24, remove: true }, NOW),
    );
    expect(result).toEqual({ found: 1, deleted: 1 });
    expect(deleted).toEqual([key]);
  });

  test("--older-than defaults to 24 hours and refuses less than one", () => {
    expect(parseOlderThan(undefined)).toBe(24);
    expect(parseOlderThan("48")).toBe(48);
    expect(() => parseOlderThan("0.5")).toThrow("at least 1");
    expect(() => parseOlderThan("soon")).toThrow("at least 1");
  });
});

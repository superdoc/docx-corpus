import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { IncomingBucket } from "@docx-corpus/scraper";
import { cleanIncoming, parseOlderThan, runIncoming } from "./commands/incoming";
import { version } from "../../../package.json";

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

const R2_KEYS = [
  "CLOUDFLARE_ACCOUNT_ID",
  "R2_ACCESS_KEY_ID",
  "R2_SECRET_ACCESS_KEY",
  "R2_BUCKET_NAME",
  "R2_ENDPOINT",
] as const;
const savedEnv = Object.fromEntries(R2_KEYS.map((k) => [k, process.env[k]]));

function setR2Env(values: Partial<Record<(typeof R2_KEYS)[number], string>>) {
  for (const k of R2_KEYS) delete process.env[k];
  Object.assign(process.env, values);
}

afterEach(() => {
  for (const k of R2_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

const staged = (n: number) =>
  `incoming/${"c".repeat(64)}/00000000-0000-0000-0000-00000000000${n}.docx`;

function fakeR2(objects: { key: string; lastModified: Date }[], refused: string[] = []) {
  const listed: (string | null)[] = [];
  const deleted: string[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "localhost",
    fetch(req) {
      const { pathname, searchParams } = new URL(req.url);
      if (req.method === "GET" && searchParams.get("list-type") === "2") {
        listed.push(searchParams.get("prefix"));
        const contents = objects
          .map(
            (o) =>
              `<Contents><Key>${o.key}</Key><LastModified>${o.lastModified.toISOString()}</LastModified><Size>1048576</Size></Contents>`,
          )
          .join("");
        return new Response(
          `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>bucket</Name>${contents}<IsTruncated>false</IsTruncated></ListBucketResult>`,
          { headers: { "content-type": "application/xml" } },
        );
      }
      const key = decodeURIComponent(pathname.replace(/^\/bucket\//, ""));
      if (req.method === "DELETE" && refused.includes(key)) {
        return new Response(
          `<?xml version="1.0" encoding="UTF-8"?><Error><Code>AccessDenied</Code><Message>Access Denied</Message></Error>`,
          { status: 403, headers: { "content-type": "application/xml" } },
        );
      }
      if (req.method === "DELETE") {
        deleted.push(key);
        return new Response(null, { status: 204 });
      }
      return new Response(null, { status: 400 });
    },
  });
  setR2Env({
    R2_ACCESS_KEY_ID: "test",
    R2_SECRET_ACCESS_KEY: "test",
    R2_BUCKET_NAME: "bucket",
    R2_ENDPOINT: `http://localhost:${server.port}`,
  });
  return { server, listed, deleted };
}

describe("runIncoming", () => {
  const old = new Date(Date.now() - 48 * 3_600_000);
  const objects = [
    { key: staged(1), lastModified: old },
    { key: staged(2), lastModified: new Date() },
    { key: "incoming/notes.txt", lastModified: old },
    { key: staged(3), lastModified: old },
  ];

  test("lists the orphaned staged files in R2 without deleting them", async () => {
    const { server, listed, deleted } = fakeR2(objects);
    try {
      const { output } = await quietly(() => runIncoming([]));
      expect(listed).toEqual(["incoming/"]);
      expect(deleted).toEqual([]);
      expect(output).toContain("2 (2.0 MB)");
      expect(output).toContain("Pass --delete to delete them");
    } finally {
      await server.stop(true);
    }
  });

  test("the header names the CLI version", async () => {
    const { server } = fakeR2(objects);
    try {
      const { output } = await quietly(() => runIncoming([]));
      expect(output.split("\n").slice(0, 3)).toEqual(["", `docx-corpus v${version}`, ""]);
    } finally {
      await server.stop(true);
    }
  });

  test("--delete deletes only staged files older than --older-than", async () => {
    const { server, deleted } = fakeR2(objects);
    try {
      await quietly(() => runIncoming(["--delete", "--older-than", "24"]));
      expect(deleted.sort()).toEqual([staged(1), staged(3)]);
    } finally {
      await server.stop(true);
    }
  });

  test("--delete fails and names each file R2 refused to delete", async () => {
    const { server, deleted } = fakeR2(objects, [staged(3)]);
    try {
      await expect(quietly(() => runIncoming(["--delete"]))).rejects.toThrow(
        `Could not delete 1 staged files:\n  ${staged(3)}: Access Denied`,
      );
      expect(deleted).toEqual([staged(1)]);
    } finally {
      await server.stop(true);
    }
  });

  test("refuses to run without R2 credentials", async () => {
    setR2Env({ R2_BUCKET_NAME: "bucket" });
    await expect(runIncoming(["--delete"])).rejects.toThrow("R2 credentials are required");
  });
});

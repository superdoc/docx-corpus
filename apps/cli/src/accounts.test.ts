import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { createDb, type DbClient, type DownloadAccount } from "@docx-corpus/shared";
import { SQL } from "bun";
import { runAccounts } from "./commands/accounts";
import { testDatabaseUrl } from "@docx-corpus/shared/test-database";

const ACCOUNT: DownloadAccount = {
  created_on: "2026-12-11",
  email: "a@example.com",
  name: "Ada\tExample",
  company: null,
  building: "research_or_ml",
  building_note: "line one\nline two",
  contact_opt_in_on: null,
  active_keys: 1,
  downloads_recent: 12,
  downloads_total: 40,
  last_used_on: "2026-12-11",
};

describe("corpus accounts", () => {
  async function run(args: string[], accounts: DownloadAccount[]) {
    const lines: string[] = [];
    const asked: number[] = [];
    let closed = false;
    await runAccounts(args, {
      openDb: async () => ({
        async getDownloadAccounts(days) {
          asked.push(days);
          return accounts;
        },
        async close() {
          closed = true;
        },
      }),
      log: (line) => lines.push(line),
    });
    return { lines, asked, closed };
  }

  test("prints one tab-separated row per account, with tabs and newlines in answers flattened", async () => {
    const { lines, asked, closed } = await run([], [ACCOUNT]);
    expect(asked).toEqual([30]);
    expect(closed).toBe(true);
    expect(lines).toEqual([
      "SIGNED UP\tEMAIL\tNAME\tCOMPANY\tBUILDING\tNOTE\tCONTACT OK SINCE\tACTIVE KEYS\tDOWNLOADS 30D\tDOWNLOADS\tLAST USED",
      "2026-12-11\ta@example.com\tAda Example\t\tresearch_or_ml\tline one line two\t\t1\t12\t40\t2026-12-11",
    ]);
  });

  test("strips terminal escapes and keeps formula-like answers as text", async () => {
    const { lines } = await run(
      [],
      [
        {
          ...ACCOUNT,
          name: '=HYPERLINK("http://x")',
          company: "\u001b]0;title\u0007Evil\u001b[2J",
          building_note: "@SUM(A1)\u009b",
        },
      ],
    );
    expect(lines[1]?.split("\t").slice(2, 6)).toEqual([
      '\'=HYPERLINK("http://x")',
      " ]0;title Evil [2J",
      "research_or_ml",
      "'@SUM(A1) ",
    ]);
  });

  test("--days sets the recent window", async () => {
    const { lines, asked } = await run(["--days", "7"], []);
    expect(asked).toEqual([7]);
    expect(lines[0]).toContain("DOWNLOADS 7D");
    expect(lines[1]).toBe("No accounts yet.");
  });

  test("rejects a bad --days", async () => {
    await expect(run(["--days", "0"], [])).rejects.toThrow("--days must be a positive integer");
  });
});

const url = testDatabaseUrl() ?? "";

describe.skipIf(!url)("getDownloadAccounts", () => {
  let db: DbClient;
  let sql: SQL;

  beforeEach(async () => {
    db ??= await createDb(url);
    sql ??= new SQL({ url: url, max: 1 });
    await sql`DELETE FROM download_key_usage`;
    await sql`DELETE FROM download_keys`;
    await sql`DELETE FROM download_accounts`;
  });

  afterAll(async () => {
    await db?.close();
    await sql?.close();
  });

  test("sums each account's downloads across its keys, in the window and in total", async () => {
    await sql`
      INSERT INTO download_accounts (clerk_user_id, email, building, contact_opt_in_at, created_at)
      VALUES ('user_old', 'old@example.com', 'other', NULL, '2026-12-01T00:00:00Z'),
             ('user_new', 'new@example.com', 'internal_tooling', '2026-12-10T08:00:00Z',
              '2026-12-10T00:00:00Z')
    `;
    await sql`
      INSERT INTO download_keys (prefix, key_hash, clerk_user_id, last_used_on, revoked_at)
      VALUES ('00000000000a', ${"a".repeat(64)}, 'user_new', (NOW() AT TIME ZONE 'UTC')::date, NULL),
             ('00000000000b', ${"b".repeat(64)}, 'user_new', (NOW() AT TIME ZONE 'UTC')::date - 40, NOW())
    `;
    await sql`
      INSERT INTO download_key_usage (key_prefix, day, downloads)
      VALUES ('00000000000a', (NOW() AT TIME ZONE 'UTC')::date, 5),
             ('00000000000a', (NOW() AT TIME ZONE 'UTC')::date - 6, 3),
             ('00000000000b', (NOW() AT TIME ZONE 'UTC')::date - 40, 100)
    `;
    const accounts = await db.getDownloadAccounts(7);
    expect(accounts.map((a) => a.email)).toEqual(["new@example.com", "old@example.com"]);
    expect(accounts[0]).toMatchObject({
      created_on: "2026-12-10",
      building: "internal_tooling",
      contact_opt_in_on: "2026-12-10",
      active_keys: 1,
      downloads_recent: 8,
      downloads_total: 108,
    });
    expect(accounts[1]).toMatchObject({
      active_keys: 0,
      downloads_recent: 0,
      downloads_total: 0,
      last_used_on: null,
      contact_opt_in_on: null,
    });
    expect((await db.getDownloadAccounts(1))[0]?.downloads_recent).toBe(5);
  });
});

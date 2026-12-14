import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { rows, text } from "@docx-corpus/shared/rows";
import { testDatabaseUrl } from "@docx-corpus/shared/test-database";
import { SQL } from "bun";
import { CAPTURE_OUTCOMES } from "./capture-store";
import { candidateOf } from "./commoncrawl";
import { SOURCE_IDS } from "./types";

const url = testDatabaseUrl();

describe.skipIf(!url)("the captures table", () => {
  let sql: SQL;

  beforeAll(() => {
    sql = new SQL({ url: url ?? "", max: 1 });
  });

  afterAll(async () => {
    await sql.close();
  });

  const definition = async (name: string) => {
    const [row] = rows(
      "constraint",
      { definition: text },
      await sql`
        SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint
        WHERE conrelid = 'captures'::regclass AND conname = ${name}
      `,
    );
    if (!row) throw new Error(`captures has no constraint ${name}`);
    return row.definition;
  };

  test("allows exactly the outcomes the runner records", async () => {
    const allowed = [...(await definition("valid_capture_outcome")).matchAll(/'([a-z_]+)'/g)].map(
      (m) => m[1] ?? "",
    );
    expect(new Set(allowed)).toEqual(new Set(CAPTURE_OUTCOMES));
    expect(allowed).toHaveLength(CAPTURE_OUTCOMES.length);
  });

  test("accepts every source id", async () => {
    const rollback = new Error("rollback");
    await expect(
      sql.begin(async (tx) => {
        await tx`
          INSERT INTO captures (source, collection, item_key, outcome, publishable)
          SELECT id, 'c', 'k', 'skipped', false
          FROM unnest(${sql.array([...SOURCE_IDS], "TEXT")}::text[]) id
        `;
        throw rollback;
      }),
    ).rejects.toBe(rollback);
  });

  test("keys a Common Crawl capture as the adapter does: the crawl, then md5 of the URL", async () => {
    const record = {
      url: "https://a.example/1.docx",
      mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      status: "200",
      digest: "A".repeat(32),
      offset: 1,
      length: 2,
      filename: "f.warc.gz",
    };
    const candidate = candidateOf("CC-MAIN-2026-01", record);
    const [row] = rows(
      "backfill key",
      { item_key: text },
      await sql`SELECT md5(${record.url}) AS item_key`,
    );
    expect(candidate.collection).toBe("CC-MAIN-2026-01");
    expect(candidate.itemKey).toBe(row?.item_key ?? "");
  });
});

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { generateKey, hashKey } from "@docx-corpus/shared/download-keys";
import { isRecord } from "@docx-corpus/shared/is-record";
import { applyWorkerRoles, testDatabaseUrl } from "@docx-corpus/shared/test-database";
import { SQL } from "bun";
import { type HandlerDeps, handleRequest } from "./handler";

const id = (n: number) => n.toString(16).padStart(2, "0").repeat(32);

function record(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`Expected an object, got ${JSON.stringify(value)}`);
  return value;
}

function ids(body: Record<string, unknown>): unknown[] {
  if (!Array.isArray(body.documents)) throw new Error("Expected documents");
  return body.documents.map((d) => record(d).id);
}

test("the team part does not exist until it has a database", async () => {
  const deps: HandlerDeps = { query: async () => [], corsOrigin: "*" };
  const res = await handleRequest(new Request("https://api.docxcorp.us/team"), deps);
  expect(res.status).toBe(404);
});

describe.skipIf(!testDatabaseUrl())("team", () => {
  const database = `team_test_${process.pid}`;
  const roles = {
    files: `${database}_files`,
    api: `${database}_api`,
    team: `${database}_team`,
  };
  const member = generateKey();
  const outsider = generateKey();
  const revoked = generateKey();
  let server: SQL;
  let sql: SQL;
  let team: SQL;

  beforeAll(async () => {
    const url = testDatabaseUrl();
    if (!url) throw new Error("TEST_DATABASE_URL is not set");
    server = new SQL({ url, max: 1 });
    await server.unsafe(`CREATE DATABASE ${database}`);
    const own = new URL(url);
    own.pathname = `/${database}`;
    sql = new SQL({ url: own.toString(), max: 1 });
    await sql.unsafe(await Bun.file(new URL("../../../db/schema.sql", import.meta.url)).text());
    await sql`INSERT INTO download_accounts (clerk_user_id, email, building, team) VALUES
      ('member', 'a@example.com', 'other', true), ('outsider', 'b@example.com', 'other', false)`;
    for (const [key, user, when] of [
      [member, "member", null],
      [outsider, "outsider", null],
      [revoked, "member", new Date()],
    ] as const) {
      await sql`INSERT INTO download_keys (prefix, key_hash, clerk_user_id, revoked_at)
        VALUES (${key.prefix}, ${await hashKey(key.key)}, ${user}, ${when})`;
    }
    for (let n = 1; n <= 6; n++) {
      const removed = n === 6;
      await sql`INSERT INTO documents (id, source_url, crawl_id, status, visibility, language,
          document_type, file_size_bytes, served_sha256, removed_at, removal_reason)
        VALUES (${id(n)}, ${`https://www.site${n}.example/f.docx`}, 'C1',
          ${removed ? "removed" : "uploaded"}, ${n === 5 ? "private" : "public"}, 'en',
          ${n === 1 ? "legal" : null}, ${n * 1000}, ${id(n)},
          ${removed ? new Date() : null}, ${removed ? "asked" : null})`;
      await sql`INSERT INTO extractions (document_id, extractor, status, extracted_at, word_count,
          page_count, has_comments, has_fields)
        VALUES (${id(n)}, 'docxir/1.0.0', 'ok', NOW(), ${n * 100}, ${n}, ${n !== 4}, false)`;
    }
    await applyWorkerRoles(sql, roles);
    team = new SQL({ url: own.toString(), max: 1 });
    await team.unsafe(`SET ROLE ${roles.team}`);
  });

  afterAll(async () => {
    await team.close();
    await sql.close();
    await server.unsafe(`DROP DATABASE ${database} WITH (FORCE)`);
    for (const role of Object.values(roles)) await server.unsafe(`DROP ROLE ${role}`);
    await server.close();
  });

  async function call(path: string, body?: unknown, key = member.key) {
    const query: HandlerDeps["query"] = (text, params) => team.unsafe(text, params);
    const res = await handleRequest(
      new Request(`https://api.docxcorp.us/team${path}`, {
        headers: { Authorization: `Bearer ${key}` },
        ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
      }),
      { query, corsOrigin: "*", team: { query } },
    );
    return { status: res.status, body: record(await res.json()) };
  }

  test("only an active key of a team account gets in", async () => {
    const statuses = [];
    for (const key of [member.key, outsider.key, revoked.key, generateKey().key, "x"]) {
      statuses.push((await call("/sets", undefined, key)).status);
    }
    expect(statuses).toEqual([200, 401, 401, 401, 401]);
  });

  test("its database role can't change a saved set or read who has an account", async () => {
    for (const denied of [
      "DELETE FROM document_sets",
      "UPDATE document_set_members SET split = NULL",
      "SELECT email FROM download_accounts",
      "UPDATE documents SET visibility = 'public'",
    ]) {
      await expect(team.unsafe(denied)).rejects.toThrow(/permission denied/);
    }
  });

  test("search finds public files with no category, and never private or removed ones", async () => {
    const { body } = await call("/documents?has=comments");
    expect(body.total).toBe(3);
    expect(ids(body)).toEqual([id(1), id(2), id(3)]);
    expect(Array.isArray(body.documents) && body.documents[0]).toMatchObject({
      type: "legal",
      site: "site1.example",
      bytes: 1000,
      has: ["comments"],
      text_url: `https://docxcorp.us/extracted/${id(1)}.txt`,
    });
  });

  test("filters combine, and paging continues in the same order", async () => {
    expect(ids((await call("/documents?without=comments")).body)).toEqual([id(4)]);
    const both = await call("/documents?has=comments&min_words=200&max_bytes=2000");
    expect(ids(both.body)).toEqual([id(2)]);
    expect(ids((await call(`/documents?limit=2&after=${id(2)}`)).body)).toEqual([id(3), id(4)]);
  });

  test("a wrong filter is refused, not ignored", async () => {
    for (const search of ["has=nothing", "max_size=5", "type=zzz", "min_words=-1", "after=7c"]) {
      expect([search, (await call(`/documents?${search}`)).status]).toEqual([search, 400]);
    }
  });

  test("a saved set keeps its files and split, and cannot be replaced", async () => {
    const set = { name: "comments-v1", purpose: "Test", search: "has=comments", size: 2 };
    const saved = await call("/sets", { ...set, test_share: 0.5 });
    expect(saved.status).toBe(201);
    expect(saved.body).toMatchObject({ name: "comments-v1", asked: 2, size: 2, train: 0, test: 2 });
    expect((await call("/sets", { ...set, size: 3 })).status).toBe(409);
    const files = ids((await call("/sets/comments-v1")).body);
    expect(files).toHaveLength(2);
    const again = await call("/sets", { ...set, name: "comments-v2", size: 3 });
    expect(again.body.size).toBe(3);
    const all = ids((await call("/sets/comments-v2")).body);
    expect(files.filter((file) => !all.includes(file))).toEqual([]);
  });

  test("a set of listed files leaves out what is not public and reports it", async () => {
    const documents = [{ id: id(1), split: "train" }, { id: id(5) }, { id: id(6) }];
    const { body } = await call("/sets", { name: "listed", purpose: "Test", documents });
    expect([body.asked, body.size]).toEqual([3, 1]);
  });

  test("a file taken down later leaves the set, which says one is missing", async () => {
    const documents = [{ id: id(3) }, { id: id(4) }];
    await call("/sets", { name: "takedown", purpose: "Test", documents });
    await sql`UPDATE documents SET status = 'removed', removed_at = NOW(), removal_reason = 'asked'
              WHERE id = ${id(4)}`;
    const { body } = await call("/sets/takedown");
    expect([ids(body), body.size, body.missing]).toEqual([[id(3)], 2, 1]);
  });

  test("a set gives the latest label by the labeler asked for", async () => {
    await sql`INSERT INTO labels (document_id, labeler, taxonomy_version, type, topic, confidence)
      VALUES (${id(1)}, 'person', '2.0.0', 'forms', 'finance', 1),
             (${id(1)}, 'person', '2.0.0', 'legal', 'finance', 1),
             (${id(1)}, 'model', '2.0.0', 'reports', 'finance', 0.5)`;
    await call("/sets", { name: "labels", purpose: "Test", documents: [{ id: id(1) }] });
    const { body } = await call("/sets/labels?labeler=person");
    expect(Array.isArray(body.documents) && body.documents[0]).toMatchObject({
      label: { type: "legal", topic: "finance", confidence: 1 },
    });
  });
});

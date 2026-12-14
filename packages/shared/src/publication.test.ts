import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { createDb, type DbClient } from "./db";
import {
  type CommittedPublication,
  ExtractionChanged,
  ExtractionMissing,
  publish,
  PublicationLeak,
  withdraw,
} from "./publication";
import { createMemoryStorage, type MemoryStorage } from "./storage";
import {
  documentKeys,
  type ExtractionHashes,
  keptExtractionKeys,
  promotionCopies,
} from "./storage/keys";
import { testDatabaseUrl } from "./test-database";

const url = testDatabaseUrl() ?? "";
const ID = "a".repeat(64);
const FAST = { giveUpMs: 50, firstDelayMs: 5, maxDelayMs: 10 };

const keysOf = (files: MemoryStorage) => [...files.objects.keys()].sort();

async function keptFiles() {
  const files = createMemoryStorage();
  for (const { from } of COPIES) await files.write(from, from);
  return files;
}

const COPIES = promotionCopies(ID, { text: "1".repeat(64), json: "2".repeat(64) });
const PRIVATE_KEYS = COPIES.map(({ from }) => from).sort();
const PUBLIC_KEYS = COPIES.map(({ to }) => to).sort();
const LEGACY = documentKeys(ID, "private");
const LEGACY_KEYS = [LEGACY.document, LEGACY.json, LEGACY.text];

describe("publish, without a database", () => {
  test("refuses a copy to a private key", async () => {
    const files = await keptFiles();
    await expect(
      publish(ID, [{ from: "documents/x.docx", to: "private/documents/x.docx" }], {
        db: { isPublic: async () => true },
        storage: files,
      }),
    ).rejects.toThrow("private/documents/x.docx is not a public key");
  });

  test("writes nothing while the database cannot say the document is public", async () => {
    const files = await keptFiles();
    const outcome = await publish(ID, COPIES, {
      db: {
        isPublic: async () => {
          throw new Error("connection refused");
        },
      },
      storage: files,
      retry: FAST,
    });
    expect(outcome).toEqual({ state: "unconfirmed", written: [] });
    expect(keysOf(files)).toEqual(PRIVATE_KEYS);
  });

  test("deletes what it wrote when the confirmation never answers", async () => {
    const files = await keptFiles();
    let asked = 0;
    const outcome = await publish(ID, COPIES, {
      db: {
        isPublic: async () => {
          asked++;
          if (asked === 1) return true;
          throw new Error("connection reset");
        },
      },
      storage: files,
      retry: FAST,
    });
    expect(outcome.state).toBe("unconfirmed");
    expect(outcome.written.sort()).toEqual(PUBLIC_KEYS);
    expect(asked).toBeGreaterThan(2);
    expect(keysOf(files)).toEqual(PRIVATE_KEYS);
  });

  test("gives up on a confirmation that hangs and deletes what it wrote", async () => {
    const files = await keptFiles();
    let asked = 0;
    const outcome = await publish(ID, COPIES, {
      db: {
        isPublic: () => (asked++ === 0 ? Promise.resolve(true) : new Promise(() => {})),
      },
      storage: files,
      retry: FAST,
    });
    expect(outcome.state).toBe("unconfirmed");
    expect(keysOf(files)).toEqual(PRIVATE_KEYS);
  });

  test("checks a copy that failed, and deletes it when the document is no longer public", async () => {
    const files = await keptFiles();
    let asked = 0;
    const outcome = await publish(ID, COPIES, {
      db: { isPublic: async () => asked++ === 0 },
      storage: {
        ...files,
        copy: async (from, to) => {
          if (to.endsWith(".txt")) {
            await files.copy(from, to);
            throw new Error("socket hang up");
          }
          return files.copy(from, to);
        },
      },
    });
    expect(outcome).toEqual({
      state: "hidden",
      written: [`documents/${ID}.docx`, `extracted/${ID}.txt`],
    });
    expect(keysOf(files)).toEqual(PRIVATE_KEYS);
  });

  test("rethrows a failed copy once the document is confirmed public, keeping what it wrote", async () => {
    const files = await keptFiles();
    await expect(
      publish(ID, COPIES, {
        db: { isPublic: async () => true },
        storage: {
          ...files,
          copy: async (from, to) => {
            if (to.endsWith(".txt")) throw new Error("socket hang up");
            return files.copy(from, to);
          },
        },
      }),
    ).rejects.toThrow("socket hang up");
    expect(files.objects.has(`documents/${ID}.docx`)).toBe(true);
  });

  test("names the keys it could not delete", async () => {
    const files = await keptFiles();
    let asked = 0;
    const failed = await publish(ID, COPIES, {
      db: { isPublic: async () => asked++ === 0 },
      storage: {
        ...files,
        delete: async (key) => {
          if (key.endsWith(".json")) throw new Error("R2 is down");
          return files.delete(key);
        },
      },
    }).catch((err: unknown) => err);
    expect(failed).toBeInstanceOf(PublicationLeak);
    expect(failed).toMatchObject({ keys: [`extracted/${ID}.json`] });
  });

  test("copies nothing it has no private copy of, and so has nothing to confirm", async () => {
    let asked = 0;
    const outcome = await publish(ID, COPIES, {
      db: {
        isPublic: async () => {
          asked++;
          return true;
        },
      },
      storage: createMemoryStorage(),
    });
    expect(outcome).toEqual({ state: "published", written: [] });
    expect(asked).toBe(1);
  });
});

describe("publish, while the database records another extraction", () => {
  const pair = (n: number): ExtractionHashes => ({
    text: String(n).repeat(64),
    json: String(n + 1).repeat(64),
  });
  const V1 = pair(1);
  const V2 = pair(3);
  const V3 = pair(5);
  const PUBLIC = documentKeys(ID, "public");

  async function keptPairs(...pairs: ExtractionHashes[]) {
    const files = createMemoryStorage();
    for (const extraction of pairs) {
      const kept = keptExtractionKeys(ID, extraction);
      await files.write(kept.text, kept.text);
      await files.write(kept.json, kept.json);
    }
    return files;
  }

  const publicPair = (files: MemoryStorage) =>
    [PUBLIC.text, PUBLIC.json].map((key) => {
      const bytes = files.objects.get(key);
      return bytes && new TextDecoder().decode(bytes);
    });

  const recorded = (answers: CommittedPublication[]) => {
    let asked = 0;
    return {
      isPublic: async () => true,
      committedPublication: async () =>
        answers[Math.min(asked++, answers.length - 1)] ?? { isPublic: false, extraction: null },
    };
  };

  test("copies the pair recorded at the confirmation when it is not the pair it copied, and deletes nothing", async () => {
    const files = await keptPairs(V1, V2);
    const deleted: string[] = [];
    const outcome = await publish(
      ID,
      promotionCopies(ID, V1).slice(1),
      {
        db: recorded([
          { isPublic: true, extraction: V2 },
          { isPublic: true, extraction: V2 },
        ]),
        storage: {
          ...files,
          delete: async (key) => {
            deleted.push(key);
            return files.delete(key);
          },
        },
      },
      V1,
    );
    expect(outcome).toEqual({ state: "published", written: [PUBLIC.text, PUBLIC.json] });
    expect(publicPair(files)).toEqual(Object.values(keptExtractionKeys(ID, V2)));
    expect(deleted).toEqual([]);
  });

  test("deletes every file it wrote when the document stops being public after it copied a later pair", async () => {
    const files = await keptPairs(V1, V2);
    const outcome = await publish(
      ID,
      promotionCopies(ID, V1),
      {
        db: recorded([
          { isPublic: true, extraction: V2 },
          { isPublic: false, extraction: V2 },
        ]),
        storage: files,
      },
      V1,
    );
    expect(outcome.state).toBe("hidden");
    expect(publicPair(files)).toEqual([undefined, undefined]);
    expect(files.objects.has(PUBLIC.document)).toBe(false);
  });

  test("stops with ExtractionChanged, leaving its files, when the recorded pair keeps changing", async () => {
    const files = await keptPairs(V1, V2, V3);
    let asked = 0;
    const failed = await publish(
      ID,
      promotionCopies(ID, V1).slice(1),
      {
        db: {
          isPublic: async () => true,
          committedPublication: async () => ({
            isPublic: true,
            extraction: asked++ % 2 === 0 ? V2 : V3,
          }),
        },
        storage: files,
      },
      V1,
    ).catch((err: unknown) => err);
    expect(failed).toBeInstanceOf(ExtractionChanged);
    expect(String(failed)).toContain("corpus publish --repair --apply");
    expect(publicPair(files)).toEqual(Object.values(keptExtractionKeys(ID, V3)));
  });

  test("does not report published when the later recorded pair it copied lacks its JSON", async () => {
    const files = await keptPairs(V1, V2);
    const missingJson = keptExtractionKeys(ID, V2).json;
    await files.delete(missingJson);
    const deleted: string[] = [];
    const failed = await publish(
      ID,
      promotionCopies(ID, V1).slice(1),
      {
        db: recorded([
          { isPublic: true, extraction: V2 },
          { isPublic: true, extraction: V2 },
        ]),
        storage: {
          ...files,
          delete: async (key) => {
            deleted.push(key);
            return files.delete(key);
          },
        },
      },
      V1,
    ).catch((err: unknown) => err);
    expect(failed).toBeInstanceOf(ExtractionMissing);
    expect(failed).toMatchObject({ id: ID, keys: [missingJson] });
    expect(String(failed)).toContain(`corpus extract --ids ${ID}`);
    expect(publicPair(files)).toEqual([
      keptExtractionKeys(ID, V2).text,
      keptExtractionKeys(ID, V1).json,
    ]);
    expect(deleted).toEqual([]);
  });

  test("does not report published when a recorded file is missing on the first copy", async () => {
    const files = await keptPairs(V1);
    const missingText = keptExtractionKeys(ID, V1).text;
    await files.delete(missingText);
    await files.write(LEGACY.document, LEGACY.document);
    const failed = await publish(
      ID,
      promotionCopies(ID, V1),
      { db: recorded([{ isPublic: true, extraction: V1 }]), storage: files },
      V1,
    ).catch((err: unknown) => err);
    expect(failed).toBeInstanceOf(ExtractionMissing);
    expect(failed).toMatchObject({ keys: [missingText] });
    expect(files.objects.has(PUBLIC.document)).toBe(true);
  });

  test("confirms a recorded pair it found nothing of, and publishes the pair recorded since", async () => {
    const files = await keptPairs(V2);
    const outcome = await publish(
      ID,
      promotionCopies(ID, V1).slice(1),
      { db: recorded([{ isPublic: true, extraction: V2 }]), storage: files },
      V1,
    );
    expect(outcome).toEqual({ state: "published", written: [PUBLIC.text, PUBLIC.json] });
    expect(publicPair(files)).toEqual(Object.values(keptExtractionKeys(ID, V2)));
  });

  test("deletes nothing and reports hidden when a recorded file is missing and the document stopped being public", async () => {
    const files = await keptPairs(V1);
    await files.delete(keptExtractionKeys(ID, V1).json);
    const outcome = await publish(
      ID,
      promotionCopies(ID, V1).slice(1),
      { db: recorded([{ isPublic: false, extraction: V1 }]), storage: files },
      V1,
    );
    expect(outcome.state).toBe("hidden");
    expect(publicPair(files)).toEqual([undefined, undefined]);
  });
});

describe("withdraw", () => {
  test("keeps a private copy of a document still stored, then deletes its public files", async () => {
    const files = createMemoryStorage();
    for (const { to } of COPIES) await files.write(to, to);
    await files.write(`private/extracted/${ID}.txt`, "kept");
    await withdraw(ID, files, { keepPrivately: true });
    expect(keysOf(files)).toEqual(LEGACY_KEYS);
    expect(new TextDecoder().decode(files.objects.get(`private/extracted/${ID}.txt`))).toBe("kept");
  });

  test("keeps the public file privately when it is newer than the private copy", async () => {
    const files = createMemoryStorage();
    await files.write(`private/extracted/${ID}.json`, "stale");
    for (const { to } of COPIES) await files.write(to, to);
    await withdraw(ID, files, { keepPrivately: true });
    expect(keysOf(files)).toEqual(LEGACY_KEYS);
    expect(new TextDecoder().decode(files.objects.get(`private/extracted/${ID}.json`))).toBe(
      `extracted/${ID}.json`,
    );
  });

  test("keeps the private copy when both were written at the same time", async () => {
    const files = createMemoryStorage();
    await files.write(`extracted/${ID}.json`, "public");
    await files.write(`private/extracted/${ID}.json`, "private");
    await withdraw(
      ID,
      { ...files, modified: async (key) => ((await files.exists(key)) ? 5 : null) },
      {
        keepPrivately: true,
      },
    );
    expect(keysOf(files)).toEqual([`private/extracted/${ID}.json`]);
    expect(new TextDecoder().decode(files.objects.get(`private/extracted/${ID}.json`))).toBe(
      "private",
    );
  });

  test("only deletes the public files of a document no longer stored", async () => {
    const files = createMemoryStorage();
    for (const { to } of COPIES) await files.write(to, to);
    await withdraw(ID, files, { keepPrivately: false });
    expect(keysOf(files)).toEqual([]);
  });
});

describe.skipIf(!url)("publish against PostgreSQL", () => {
  let db: DbClient;
  let sql: SQL;

  beforeEach(async () => {
    db ??= await createDb(url);
    sql ??= new SQL({ url });
    await sql`DELETE FROM removals`;
    await sql`DELETE FROM documents`;
    await sql`
      INSERT INTO documents (id, source_url, crawl_id, status, uploaded_at, served_sha256, visibility)
      VALUES (${ID}, 'https://example.com/a.docx', 'pmc/oa', 'uploaded', now(), ${ID}, 'public')
    `;
  });

  afterAll(async () => {
    await sql?.unsafe("DELETE FROM removals; DELETE FROM documents");
    await db?.close();
    await sql?.close();
  });

  const takedown = () => db.markRemoved([ID], "Owner request");

  test("publishes the files of a public document", async () => {
    const files = await keptFiles();
    const outcome = await publish(ID, COPIES, { db, storage: files });
    expect(outcome.state).toBe("published");
    expect(keysOf(files)).toEqual([...PUBLIC_KEYS, ...PRIVATE_KEYS].sort());
  });

  test("writes nothing for a private document", async () => {
    await sql`UPDATE documents SET visibility = 'private'`;
    const files = await keptFiles();
    expect((await publish(ID, COPIES, { db, storage: files })).state).toBe("hidden");
    expect(keysOf(files)).toEqual(PRIVATE_KEYS);
  });

  test("a takedown that commits between the authorization and the copy leaves no public file", async () => {
    const files = await keptFiles();
    let raced = false;
    const outcome = await publish(ID, COPIES, {
      db,
      storage: {
        ...files,
        copy: async (from, to) => {
          if (!raced) {
            raced = true;
            await takedown();
            for (const { to: key } of COPIES) await files.delete(key);
          }
          return files.copy(from, to);
        },
      },
    });
    expect(outcome.state).toBe("hidden");
    expect(keysOf(files)).toEqual(PRIVATE_KEYS);
  });

  test("a confirmation waits for a demotion in flight and sees it", async () => {
    const files = await keptFiles();
    const writer = new SQL({ url, max: 1 });
    try {
      let release = () => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let locked = () => {};
      const lockTaken = new Promise<void>((resolve) => {
        locked = resolve;
      });
      const inFlight = writer.begin(async (tx) => {
        await tx`UPDATE documents SET visibility = 'private' WHERE id = ${ID}`;
        locked();
        await held;
      });
      let asked = 0;
      const publishing = publish(ID, COPIES, {
        db: {
          isPublic: async (id) => {
            asked++;
            if (asked === 1) return true;
            await lockTaken;
            const answer = db.isPublic(id);
            setTimeout(release, 50);
            return answer;
          },
        },
        storage: files,
      });
      expect((await publishing).state).toBe("hidden");
      await inFlight;
    } finally {
      await writer.close();
    }
    expect(keysOf(files)).toEqual(PRIVATE_KEYS);
  });
});

describe.skipIf(!url)("markRemoved, for the files it leaves to withdraw", () => {
  const NAMED = "1".repeat(64);
  const QUARANTINED = "2".repeat(64);
  const CORRECTED = "3".repeat(64);
  const CORRECTED_COPY = "4".repeat(64);
  const STILL_PUBLIC = "5".repeat(64);
  const SHARED_URL = "https://shared.example/a.docx";
  let db: DbClient;
  let sql: SQL;

  beforeEach(async () => {
    db ??= await createDb(url);
    sql ??= new SQL({ url });
    await sql`DELETE FROM captures`;
    await sql`DELETE FROM removals`;
    await sql`DELETE FROM documents`;
    await sql`
      INSERT INTO documents (id, source_url, crawl_id, status, served_sha256, visibility)
      VALUES
        (${NAMED}, ${SHARED_URL}, 'pmc/oa', 'uploaded', ${NAMED}, 'public'),
        (${QUARANTINED}, ${SHARED_URL}, 'pmc/oa', 'failed', ${QUARANTINED}, 'public'),
        (${CORRECTED}, ${SHARED_URL}, 'pmc/oa', 'uploaded', ${CORRECTED_COPY}, 'public'),
        (${STILL_PUBLIC}, ${SHARED_URL}, 'pmc/oa', 'uploaded', ${STILL_PUBLIC}, 'public')
    `;
    await sql`
      INSERT INTO captures (source, collection, item_key, outcome, document_id, sha256,
                            source_url, publishable)
      SELECT 'pmc', 'oa', id, 'stored', id, id, ${SHARED_URL}, true FROM documents
    `;
    await sql`
      INSERT INTO captures (source, collection, item_key, outcome, document_id, sha256,
                            source_url, publishable)
      VALUES ('zenodo', 'records', 'z1', 'stored', ${STILL_PUBLIC}, ${STILL_PUBLIC},
              'https://other.example/a.docx', true)
    `;
  });

  afterAll(async () => {
    await sql?.unsafe("DELETE FROM captures; DELETE FROM removals; DELETE FROM documents");
    await db?.close();
    await sql?.close();
  });

  const takedown = () =>
    db.markRemoved([NAMED], "Owner request", {
      urls: [SHARED_URL],
      items: [],
      content: [NAMED],
    });

  test("keeps a private copy of a quarantined file, and withdraws the corrected bytes a document served", async () => {
    const marked = await takedown();
    expect(marked.unpublished).toEqual([
      { id: QUARANTINED, stored: true },
      { id: CORRECTED, stored: true },
      { id: CORRECTED_COPY, stored: false },
    ]);
  });

  test("names the same files again when the takedown is rerun, so a failed withdrawal can be retried", async () => {
    await takedown();
    expect((await takedown()).unpublished.map(({ id }) => id)).toEqual([
      QUARANTINED,
      CORRECTED,
      CORRECTED_COPY,
    ]);
  });

  test("leaves the corrected bytes public while another public document serves them", async () => {
    const peer = "6".repeat(64);
    await sql`
      INSERT INTO documents (id, source_url, crawl_id, status, served_sha256, visibility)
      VALUES (${peer}, 'https://peer.example/a.docx', 'C1', 'uploaded', ${CORRECTED_COPY}, 'public')
    `;
    expect((await takedown()).unpublished.map(({ id }) => id)).toEqual([QUARANTINED, CORRECTED]);
  });
});

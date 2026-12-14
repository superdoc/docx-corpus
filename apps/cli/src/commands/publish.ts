import {
  ConfigError,
  createDb,
  createR2Storage,
  type DbClient,
  type FileState,
  type KeyListing,
  type ListedKey,
  loadDatabaseUrl,
  loadR2Config,
  publish,
  type PublicationRetry,
  type Storage,
  supersedes,
  writeLine,
} from "@docx-corpus/shared";
import { PRIVATE_PREFIX } from "@docx-corpus/shared/storage/keys";
import { parseFlags } from "../flags";

const HELP = `
corpus publish - Make the public files in R2 match the database

Usage
  corpus publish --repair [--apply]

A document's files may sit under the public keys, documents/{id}.docx,
extracted/{id}.txt and extracted/{id}.json, only while the database says the
document is uploaded and public: the files Worker and the bucket serve them
without asking the database. Every writer publishes a file after the database
makes its document public and deletes it if the document stopped being public
meanwhile, and every takedown deletes the files after it commits. A crash
between those steps can leave a public document without its public files, or
in rare cases a file of a document that is no longer public.

--repair lists documents/, extracted/ and the same prefixes under private/,
in order, with the time each file was last written, and compares each key
with the database:

  a public key of a document that is not public is deleted, after copying it
  under private/ when it is newer than the document's private copy, or there
  is none, and the document was neither taken down nor removed by its
  content, so no stored file is lost;
  a private file of a public document with no public copy, or with an older
  one that a failed publication left stale, is copied to the public key, then
  the document is checked again, as every publication is.

A publication copies a private file to its public key, so a private file
newer than its public copy is one no publication has copied yet.

A file named by the SHA-256 a public document serves, the corrected bytes of
a legacy Common Crawl document, stays public.

Without --apply it only prints what it would change. Stop source runs,
scrapes and extractions before passing --apply: \`corpus scrape\` still writes
a Common Crawl file before its row. Rerunning it is safe.

Options
  --repair            Compare R2 with the database
  --apply             Delete and copy the files it finds
  --help, -h          Show this help

Environment Variables
  DATABASE_URL        PostgreSQL connection string (required)
  CLOUDFLARE_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET_NAME
                      R2 bucket holding the files (required)
`;

type RepairStorage = Pick<Storage, "copy" | "delete"> & KeyListing;

export interface PublishDeps {
  openDb: () => Promise<Pick<DbClient, "isPublic" | "publicationStates" | "close">>;
  openStorage: () => RepairStorage;
  log: (line: string) => void;
  retry?: Partial<PublicationRetry>;
  batchSize?: number;
}

const defaultDeps: PublishDeps = {
  openDb: () => createDb(loadDatabaseUrl()),
  openStorage: () => {
    const r2 = loadR2Config();
    if (!r2) throw new ConfigError("publish --repair needs R2 credentials: the files are in R2");
    return createR2Storage(r2);
  },
  log: (line) => writeLine(line),
};

const PREFIXES = ["documents/", "extracted/"];
const FILE_KEY = /^(?:documents\/([0-9a-f]{64})\.docx|extracted\/([0-9a-f]{64})\.(?:txt|json))$/;
const BATCH = 1000;

interface Entry {
  key: string;
  id: string;
  published: number | null;
  kept: number | null;
}

export interface RepairTally {
  withdrawn: number;
  published: number;
  stale: number;
  unconfirmed: number;
  hidden: number;
  skipped: number;
}

async function* merged(storage: KeyListing, prefix: string): AsyncGenerator<Entry | string> {
  const published = storage.list(prefix)[Symbol.asyncIterator]();
  const kept = storage.list(`${PRIVATE_PREFIX}${prefix}`)[Symbol.asyncIterator]();
  const next = async (it: AsyncIterator<ListedKey>, strip: number) => {
    const step = await it.next();
    return step.done ? undefined : { ...step.value, key: step.value.key.slice(strip) };
  };
  let a = await next(published, 0);
  let b = await next(kept, PRIVATE_PREFIX.length);
  while (a !== undefined || b !== undefined) {
    const key = a === undefined ? b?.key : b === undefined || a.key < b.key ? a.key : b.key;
    if (key === undefined) break;
    const inPublic = a?.key === key ? a : undefined;
    const inPrivate = b?.key === key ? b : undefined;
    if (inPublic) a = await next(published, 0);
    if (inPrivate) b = await next(kept, PRIVATE_PREFIX.length);
    const match = FILE_KEY.exec(key);
    const id = match?.[1] ?? match?.[2];
    if (id === undefined) yield key;
    else {
      yield {
        key,
        id,
        published: inPublic?.modified ?? null,
        kept: inPrivate?.modified ?? null,
      };
    }
  }
}

export async function repairPublication(
  db: Pick<DbClient, "isPublic" | "publicationStates">,
  storage: RepairStorage,
  {
    apply,
    log,
    retry,
    batchSize = BATCH,
  }: Pick<PublishDeps, "log" | "retry" | "batchSize"> & {
    apply: boolean;
  },
): Promise<RepairTally> {
  const tally: RepairTally = {
    withdrawn: 0,
    published: 0,
    stale: 0,
    unconfirmed: 0,
    hidden: 0,
    skipped: 0,
  };
  const republish = async (entry: Entry, kind: "published" | "stale") => {
    log(kind === "stale" ? `  republish ${entry.key} (stale)` : `  publish ${entry.key}`);
    if (!apply) {
      tally[kind]++;
      return;
    }
    const outcome = await publish(
      entry.id,
      [{ from: `${PRIVATE_PREFIX}${entry.key}`, to: entry.key }],
      { db, storage, ...(retry ? { retry } : {}) },
    );
    tally[outcome.state === "published" ? kind : outcome.state]++;
  };
  const settle = async (entries: Entry[]) => {
    const states = await db.publicationStates([...new Set(entries.map((e) => e.id))]);
    for (const entry of entries) {
      const state: FileState = states.get(entry.id) ?? "gone";
      if (entry.published !== null && (state === "private" || state === "gone")) {
        log(`  withdraw ${entry.key} (${state})`);
        tally.withdrawn++;
        if (!apply) continue;
        const kept = `${PRIVATE_PREFIX}${entry.key}`;
        if (state === "private" && supersedes(entry.published, entry.kept)) {
          await storage.copy(entry.key, kept);
        }
        await storage.delete(entry.key);
      } else if (entry.kept !== null && state === "public") {
        if (entry.published === null) await republish(entry, "published");
        else if (entry.published < entry.kept) await republish(entry, "stale");
      }
    }
  };
  for (const prefix of PREFIXES) {
    let batch: Entry[] = [];
    for await (const entry of merged(storage, prefix)) {
      if (typeof entry === "string") {
        log(`  skip ${entry}: not a document file`);
        tally.skipped++;
        continue;
      }
      batch.push(entry);
      if (batch.length >= batchSize) {
        await settle(batch);
        batch = [];
      }
    }
    if (batch.length > 0) await settle(batch);
  }
  return tally;
}

export async function runPublish(args: string[], deps: PublishDeps = defaultDeps) {
  const flags = parseFlags(args, HELP, {
    repair: { type: "boolean", default: false },
    apply: { type: "boolean", default: false },
  });
  if (!flags.repair) throw new ConfigError("publish needs --repair");
  const storage = deps.openStorage();
  const db = await deps.openDb();
  const { log } = deps;
  try {
    log(flags.apply ? "Repair" : "Repair (dry run; pass --apply to change files)");
    const tally = await repairPublication(db, storage, {
      apply: flags.apply,
      log,
      ...(deps.retry ? { retry: deps.retry } : {}),
      ...(deps.batchSize ? { batchSize: deps.batchSize } : {}),
    });
    log("");
    log(
      `${flags.apply ? "Withdrew" : "Would withdraw"} ${tally.withdrawn} public files of documents that are not public.`,
    );
    log(
      `${flags.apply ? "Published" : "Would publish"} ${tally.published} private files of public documents.`,
    );
    log(
      `${flags.apply ? "Republished" : "Would republish"} ${tally.stale} public files older than their private copies.`,
    );
    if (tally.hidden > 0) log(`${tally.hidden} documents stopped being public meanwhile.`);
    if (tally.unconfirmed > 0) {
      log(
        `The database could not confirm ${tally.unconfirmed} documents, whose public files were deleted again; rerun the repair.`,
      );
    }
    if (tally.skipped > 0) log(`Left alone ${tally.skipped} keys that name no document file.`);
  } finally {
    await db.close();
  }
}

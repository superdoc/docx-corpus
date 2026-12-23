import {
  ConfigError,
  createDb,
  createR2Storage,
  type DbClient,
  ExtractionMissing,
  type FileState,
  type KeyListing,
  type ListedKey,
  loadDatabaseUrl,
  loadR2Config,
  type OwedFiles,
  publish,
  type PublicationRetry,
  type Storage,
  supersedes,
  writeLine,
} from "@docx-corpus/shared";
import {
  documentKeys,
  type ExtractionHashes,
  type KeyCopy,
  keptExtractionKeys,
  PRIVATE_PREFIX,
} from "@docx-corpus/shared/storage/keys";
import { parseFlags } from "../flags";

const IDS_PER_COMMAND = 500;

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

The text and JSON of an extraction are kept under keys named by their SHA-256,
private/extracted/{id}/{sha256}.txt and .json, and the database records the
two hashes of each document's last successful extraction. Only that pair may
be published.

--repair lists documents/, extracted/ and the same prefixes under private/,
in order, with the time each file was last written and its ETag, and compares
each document's files with the database:

  a public key of a document that is not public is deleted, after copying it
  under private/ when it is newer than the document's private copy, or there
  is none, and the document was neither taken down nor removed by its
  content, so no stored file is lost; the text and JSON of a document whose
  recorded extraction is kept are deleted without a copy;
  a private file of a public document with no public copy, or with an older
  one that a failed publication left stale, is copied to the public key, then
  the document is checked again, as every publication is;
  the recorded text and JSON of a public document are copied to
  extracted/{id}.txt and .json where either is missing or has another ETag,
  so it serves no text or JSON of another extraction;
  a public document with no recorded hashes, extracted before they were
  recorded, keeps its public text and JSON, and nothing is published from its
  private copies, which nothing can check;
  a public document that has no recorded hashes and no public text or JSON,
  such as one extracted while private before the hashes were recorded and
  promoted since, or whose recorded text or JSON is missing from
  private/extracted/, is left as it is and named in a \`corpus extract --ids\`
  command, which extracts it again with the installed extractor and publishes
  its text and JSON.

It reads the database in the same id order, beside the listings, so a file
missing from every listing is found too:

  a public document with no documents/{id}.docx and no private copy to
  publish is named as lost;
  a document with a successful extraction is named in a
  \`corpus extract --ids\` command when it is public, has no recorded hashes
  and misses its public text or JSON, or when its recorded text or JSON is
  missing from private/extracted/;
  a private document with a successful extraction and no recorded hashes,
  which \`corpus extract --unrecorded\` also covers, is named in one too.

Each \`corpus extract --ids\` command names at most ${IDS_PER_COMMAND} documents. The
summary ends with the number of findings; 0 means no check found anything.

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
type RepairDb = Pick<
  DbClient,
  | "isPublic"
  | "committedPublication"
  | "publicationStates"
  | "committedExtractions"
  | "documentsOwingFiles"
>;

export interface PublishDeps {
  openDb: () => Promise<RepairDb & Pick<DbClient, "close">>;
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

const ID = "([0-9a-f]{64})";
const PREFIXES: {
  prefix: string;
  owing: OwedFiles;
  published: RegExp;
  kept: RegExp;
}[] = [
  {
    prefix: "documents/",
    owing: "documents",
    published: new RegExp(`^documents/${ID}\\.docx$`),
    kept: new RegExp(`^private/documents/${ID}\\.docx$`),
  },
  {
    prefix: "extracted/",
    owing: "extracted",
    published: new RegExp(`^extracted/${ID}\\.(?:txt|json)$`),
    kept: new RegExp(`^private/extracted/${ID}(?:/[0-9a-f]{64})?\\.(?:txt|json)$`),
  },
];
const BATCH = 1000;

interface Group {
  id: string;
  owed: boolean;
  published: ListedKey[];
  kept: ListedKey[];
}

export interface RepairTally {
  withdrawn: number;
  published: number;
  stale: number;
  replaced: number;
  missing: number;
  unverified: number;
  unextracted: string[];
  lost: string[];
  unrecorded: string[];
  unconfirmed: number;
  hidden: number;
  skipped: number;
}

function documentFiles(
  listing: AsyncIterable<ListedKey>,
  pattern: RegExp,
  onSkip: (key: string) => void,
) {
  const files = listing[Symbol.asyncIterator]();
  let head: { file: ListedKey; id: string } | null | undefined;
  const peek = async () => {
    while (head === undefined) {
      const step = await files.next();
      if (step.done) {
        head = null;
        break;
      }
      const id = pattern.exec(step.value.key)?.[1];
      if (id === undefined) onSkip(step.value.key);
      else head = { file: step.value, id };
    }
    return head;
  };
  const take = async (id: string) => {
    const taken: ListedKey[] = [];
    for (let next = await peek(); next?.id === id; next = await peek()) {
      taken.push(next.file);
      head = undefined;
    }
    return taken;
  };
  return { peek, take };
}

async function* owedIds(db: RepairDb, files: OwedFiles, pageSize: number) {
  let after = "";
  for (;;) {
    const ids = await db.documentsOwingFiles(files, after, pageSize);
    for (const id of ids) {
      if (id <= after) {
        throw new Error(
          `the database ordered ${id} after ${after}, not in the order R2 lists keys`,
        );
      }
      after = id;
      yield id;
    }
    if (ids.length < pageSize) return;
  }
}

async function* grouped(
  storage: KeyListing,
  db: RepairDb,
  { prefix, owing, published, kept }: (typeof PREFIXES)[number],
  pageSize: number,
  onSkip: (key: string) => void,
): AsyncGenerator<Group> {
  const publicFiles = documentFiles(storage.list(prefix), published, onSkip);
  const keptFiles = documentFiles(storage.list(`${PRIVATE_PREFIX}${prefix}`), kept, onSkip);
  const owed = owedIds(db, owing, pageSize);
  let owedHead: string | null | undefined;
  const peekOwed = async () => {
    if (owedHead === undefined) {
      const step = await owed.next();
      owedHead = step.done ? null : step.value;
    }
    return owedHead;
  };
  for (;;) {
    const [a, b, c] = await Promise.all([publicFiles.peek(), keptFiles.peek(), peekOwed()]);
    const id = [a?.id, b?.id, c ?? undefined].reduce<string | undefined>(
      (low, next) => (next !== undefined && (low === undefined || next < low) ? next : low),
      undefined,
    );
    if (id === undefined) return;
    const isOwed = c === id;
    if (isOwed) owedHead = undefined;
    yield {
      id,
      owed: isOwed,
      published: await publicFiles.take(id),
      kept: await keptFiles.take(id),
    };
  }
}

export async function repairPublication(
  db: RepairDb,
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
    replaced: 0,
    missing: 0,
    unverified: 0,
    unextracted: [],
    lost: [],
    unrecorded: [],
    unconfirmed: 0,
    hidden: 0,
    skipped: 0,
  };
  type Copy = KeyCopy & { kind: "published" | "stale" | "replaced" };
  const label = { published: "", stale: " (stale)", replaced: " (not the recorded extraction)" };
  const republish = async (
    id: string,
    copies: Copy[],
    extraction: ExtractionHashes | null = null,
  ) => {
    for (const { to, kind } of copies) {
      log(`  ${kind === "published" ? "publish" : "republish"} ${to}${label[kind]}`);
    }
    if (!apply) {
      for (const { kind } of copies) tally[kind]++;
      return;
    }
    const outcome = await publish(
      id,
      copies,
      { db, storage, ...(retry ? { retry } : {}) },
      extraction,
    ).catch((err: unknown) => {
      if (!(err instanceof ExtractionMissing)) throw err;
      for (const key of err.keys) {
        log(
          `  missing ${key}: the recorded extraction, so the public text and JSON of ${id} may be incomplete or from different extractions until it is extracted again`,
        );
        tally.missing++;
      }
      tally.unextracted.push(id);
      return undefined;
    });
    if (!outcome) return;
    if (outcome.state === "published") for (const { kind } of copies) tally[kind]++;
    else tally[outcome.state]++;
  };
  const withdraw = async (
    file: ListedKey,
    state: "private" | "gone",
    kept: Map<string, ListedKey>,
    keepCopy: boolean,
  ) => {
    log(`  withdraw ${file.key} (${state})`);
    tally.withdrawn++;
    if (!apply) return;
    const keptKey = `${PRIVATE_PREFIX}${file.key}`;
    if (
      keepCopy &&
      state === "private" &&
      supersedes(file.modified, kept.get(keptKey)?.modified ?? null)
    ) {
      await storage.copy(file.key, keptKey);
    }
    await storage.delete(file.key);
  };
  const settleDocument = async (group: Group, state: FileState) => {
    const kept = new Map(group.kept.map((file) => [file.key, file]));
    const file = group.published[0];
    if (file && (state === "private" || state === "gone")) {
      await withdraw(file, state, kept, true);
      return;
    }
    if (state !== "public") return;
    const source = kept.get(documentKeys(group.id, "private").document);
    const to = documentKeys(group.id, "public").document;
    if (!source) {
      if (!file && group.owed) {
        log(`  lost ${to}: nothing under private/documents/ to publish it from`);
        tally.lost.push(group.id);
      }
      return;
    }
    if (!file) await republish(group.id, [{ from: source.key, to, kind: "published" }]);
    else if (file.modified < source.modified) {
      await republish(group.id, [{ from: source.key, to, kind: "stale" }]);
    }
  };
  const settleExtraction = async (
    group: Group,
    state: FileState,
    committed: ExtractionHashes | undefined,
  ) => {
    const published = new Map(group.published.map((file) => [file.key, file]));
    const kept = new Map(group.kept.map((file) => [file.key, file]));
    const recorded = committed && keptExtractionKeys(group.id, committed);
    const missing = recorded ? [recorded.text, recorded.json].filter((key) => !kept.has(key)) : [];
    const reportMissing = () => {
      for (const key of missing) {
        log(`  missing ${key}: the recorded extraction, so ${group.id} is left as it is`);
        tally.missing++;
      }
      tally.unextracted.push(group.id);
    };
    if (state === "private" || state === "gone") {
      const keepCopy = !recorded || missing.length > 0;
      for (const file of group.published) await withdraw(file, state, kept, keepCopy);
      if (state === "private" && group.owed) {
        if (!recorded) {
          log(`  unrecorded ${group.id}: extracted while private, and no text and JSON recorded`);
          tally.unrecorded.push(group.id);
        } else if (missing.length > 0) reportMissing();
      }
      return;
    }
    if (state !== "public") return;
    const { text, json } = documentKeys(group.id, "public");
    if (!recorded) {
      const absent = [text, json].filter((key) => !published.has(key));
      if (absent.length === 2) {
        log(`  unextracted ${group.id}: no recorded extraction to publish its text and JSON from`);
        tally.unextracted.push(group.id);
        return;
      }
      if (absent.length > 0 && group.owed) {
        for (const key of absent)
          log(`  missing ${key}: no recorded extraction to publish it from`);
        tally.unextracted.push(group.id);
      }
      for (const to of [text, json]) {
        const legacy = kept.get(`${PRIVATE_PREFIX}${to}`);
        if (legacy && legacy.etag !== published.get(to)?.etag) {
          log(`  leave ${to}: no recorded extraction to check ${legacy.key} against`);
          tally.unverified++;
        }
      }
      return;
    }
    if (missing.length > 0) {
      reportMissing();
      return;
    }
    const copies = [
      { from: recorded.text, to: text },
      { from: recorded.json, to: json },
    ].flatMap(({ from, to }): Copy[] => {
      const current = published.get(to);
      if (current?.etag === kept.get(from)?.etag) return [];
      return [{ from, to, kind: current ? "replaced" : "published" }];
    });
    if (copies.length > 0) await republish(group.id, copies, committed);
  };
  const settle = async (prefix: string, groups: Group[]) => {
    const ids = groups.map((group) => group.id);
    const [states, committed] = await Promise.all([
      db.publicationStates(ids),
      prefix === "extracted/" ? db.committedExtractions(ids) : new Map<string, ExtractionHashes>(),
    ]);
    for (const group of groups) {
      const state: FileState = states.get(group.id) ?? "gone";
      if (prefix === "extracted/") await settleExtraction(group, state, committed.get(group.id));
      else await settleDocument(group, state);
    }
  };
  const skip = (key: string) => {
    log(`  skip ${key}: not a document file`);
    tally.skipped++;
  };
  for (const listing of PREFIXES) {
    let batch: Group[] = [];
    for await (const group of grouped(storage, db, listing, batchSize, skip)) {
      batch.push(group);
      if (batch.length >= batchSize) {
        await settle(listing.prefix, batch);
        batch = [];
      }
    }
    if (batch.length > 0) await settle(listing.prefix, batch);
  }
  return tally;
}

const findings = (tally: RepairTally): number =>
  tally.withdrawn +
  tally.published +
  tally.stale +
  tally.replaced +
  tally.hidden +
  tally.unconfirmed +
  tally.lost.length +
  tally.unextracted.length +
  tally.unrecorded.length;

function extractCommands(ids: readonly string[]): string[] {
  const commands: string[] = [];
  for (let i = 0; i < ids.length; i += IDS_PER_COMMAND) {
    commands.push(`corpus extract --ids ${ids.slice(i, i + IDS_PER_COMMAND).join(",")}`);
  }
  return commands;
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
    log(
      `${flags.apply ? "Replaced" : "Would replace"} ${tally.replaced} public extracted files that are not the recorded extraction.`,
    );
    log(
      `${tally.lost.length} public documents have no DOCX under documents/ or private/documents/ to publish.`,
    );
    log(
      `${tally.unextracted.length} documents with a successful extraction miss text or JSON that has no recorded copy to publish.`,
    );
    if (tally.missing > 0) {
      log(
        `${tally.missing} of those are recorded extracted files missing from private/extracted/, so the public text and JSON of those documents may be incomplete or from different extractions until they are extracted again.`,
      );
    }
    if (tally.unextracted.length > 0) {
      log("This extracts them again with the installed extractor, and publishes what is public:");
      for (const command of extractCommands(tally.unextracted)) log(command);
    }
    log(
      `${tally.unrecorded.length} private documents have a successful extraction and no recorded text and JSON.`,
    );
    if (tally.unrecorded.length > 0) {
      log("This extracts them again with the installed extractor and records them:");
      for (const command of extractCommands(tally.unrecorded)) log(command);
    }
    if (tally.unverified > 0) {
      log(
        `Left alone ${tally.unverified} extracted files of public documents extracted before the database recorded their hashes.`,
      );
    }
    if (tally.hidden > 0) log(`${tally.hidden} documents stopped being public meanwhile.`);
    if (tally.unconfirmed > 0) {
      log(
        `The database could not confirm ${tally.unconfirmed} documents, whose public files were deleted again; rerun the repair.`,
      );
    }
    if (tally.skipped > 0) log(`Left alone ${tally.skipped} keys that name no document file.`);
    const found = findings(tally);
    log(
      found === 0
        ? "0 findings: no file to withdraw, publish, republish or replace, no missing file and no unrecorded extraction."
        : `${found} findings. A repair reports 0 only when the checks for withdrawals, publications, missing files and unrecorded extractions all find nothing.`,
    );
  } finally {
    await db.close();
  }
}

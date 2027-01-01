import {
  type CaptureStore,
  type DocumentPromotions,
  contextFor,
  findSource,
  listSources,
  processStopSignals,
  postgresCaptureStore,
  type ReadySource,
  type RegisteredSource,
  runSource,
  type SourceStorage,
} from "@docx-corpus/scraper";
import {
  ConfigError,
  createLocalStorage,
  createR2Storage,
  loadDatabaseUrl,
  loadR2Config,
  localStoragePath,
  positiveInt,
  type R2Config,
  writeErrorLine,
  writeLine,
} from "@docx-corpus/shared";
import { STORED } from "@docx-corpus/shared/document-sets";
import { boolean, rows, text } from "@docx-corpus/shared/rows";
import { documentKeys, VISIBILITIES } from "@docx-corpus/shared/storage/keys";
import { SQL } from "bun";
import { parseFlags } from "../flags";

const SOURCES_HELP = `
corpus sources - List the sources the corpus can collect from

Usage
  corpus sources

A ready source can be enumerated and run. A planned one is registered so its
ID is reserved, but it has no adapter yet.
`;

const ENUMERATE_HELP = `
corpus enumerate - Print a source's candidates as JSON lines, without fetching

Usage
  corpus enumerate <source> [options]

Options
  --collection <c>  Collection to enumerate (default: the source's first)
  --limit <n>       Stop after n candidates (default: 20)
  --help, -h        Show this help

Nothing is fetched, stored or recorded. Run 'corpus sources' for the IDs.
`;

const RUN_HELP = `
corpus run - Collect documents from a source

Usage
  corpus run <source> [options]

Options
  --collection <c>  Run only these collections, comma-separated
  --refresh         Check completed collections for new item keys
  --progress        Log JSON progress to stderr at most once per minute
                    per collection, plus a final status. Reviewed items
                    include previously settled keys in this run.
  --retry-failed    Also refetch failed items whose failure may pass
  --local           Store files in STORAGE_PATH instead of R2. Give a local
                    run its own database. Refused while R2 credentials are
                    set, because the other commands would look in R2.
  --help, -h        Show this help

For example, 'corpus run dataverse --refresh' walks the catalog again and
downloads new items. It resumes an unfinished walk from its saved cursor.
It skips settled item keys even if the file or license changed. Failed
items still require --retry-failed. With --refresh, an unfinished walk
exits nonzero. To check for changed or missing listings before a refresh,
use 'corpus audit dataverse'.

Only one run per source can hold the database lock, across all collections.
A concurrent run exits nonzero before fetching anything. The lock requires
a direct PostgreSQL session. For Neon pooler URLs the lock uses the direct
endpoint. For other providers use a session connection in DATABASE_URL.
The worker checks lock ownership every 30 seconds. It exits if the check
fails or takes longer than 10 seconds.

Each collection resumes from its saved cursor and completes once nothing the
source still lists is interrupted. An interrupted item the source dropped is
left for review in 'corpus status --sources', and fetched again if it is
listed again (migration 041).

A transient R2 error on a store is retried, then the item is left
interrupted and the run goes on. A database call that fails with a
transient error is retried too; an item it leaves unrecorded is interrupted,
and a failed batch write stops the run. Captures are saved in batches of up
to 100. The cursor advances after a full page. On restart the runner reads
the page again and skips settled items. Ctrl-C records in-flight results
and stops. Press it again to quit at once.

Captures, removals and each collection's cursor are recorded in the tables
migration 025 adds. Every file is stored first in private/documents/, outside
what a public bucket should serve. It is copied to documents/ only
after the database records it as public, when its capture or a later capture of
the same bytes may be published, and the copy is deleted again if the document
stopped being public meanwhile. Each run first copies the files an earlier run
of the source left unpublished when it stopped (migration 040).
'corpus publish --repair' previews anything else that differs from the
database, and --apply copies it.

Zenodo and PubMed Central say what they deleted. A run of either downloads
nothing they deleted, and lists the stored items they have deleted since in
'corpus status --sources' (migration 042). Once a collection is complete, only
--refresh or --retry-failed checks it again. It never withdraws a file. Review
each one, then use 'corpus takedown --item <source>:<item key>'.

For Common Crawl, use 'corpus scrape' and 'corpus backfill'.

Environment Variables
  PMC_METADATA_ONLY   Set to 1 to read metadata for every PMC article. By
                      default a complete listing with no DOCX skips that
                      version, including references to files absent from S3.
  DATABASE_URL        PostgreSQL connection string (required)
  CLOUDFLARE_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET_NAME
                      R2 bucket the documents are stored in (required
                      unless --local)
  STORAGE_PATH        Folder --local stores documents in (default: ./corpus)
`;

export function runSources(
  args: string[],
  write: (line: string) => void = writeLine,
  sources: RegisteredSource[] = listSources(),
) {
  parseFlags(args, SOURCES_HELP, {});
  for (const source of sources) {
    write(
      source.status === "ready"
        ? `${source.id.padEnd(12)} ready    ${source.name}`
        : `${source.id.padEnd(12)} planned  ${source.name} (${source.homepage})`,
    );
  }
}

export function splitSource(args: string[]): { id: string | undefined; rest: string[] } {
  const [first, ...rest] = args;
  return first === undefined || first.startsWith("-")
    ? { id: undefined, rest: args }
    : { id: first, rest };
}

type FindSource = (id: string) => RegisteredSource | undefined;

function readySource(id: string | undefined, help: string, find: FindSource): ReadySource {
  if (id === undefined) throw new ConfigError(`Name a source.\n${help}`);
  const source = find(id);
  if (source === undefined) {
    throw new ConfigError(`Unknown source "${id}". Run 'corpus sources' for the IDs.`);
  }
  if (source.status === "planned") {
    throw new ConfigError(`${source.name} is planned, but its adapter is not built yet.`);
  }
  return source;
}

const refuse = async (key: string): Promise<boolean> => {
  throw new Error(`Read-only command cannot access ${key}`);
};

export const DRY_RUN_STORAGE: SourceStorage = {
  writeIfNotExists: refuse,
  exists: refuse,
  copy: (_from, to) => refuse(to),
  delete: async (key) => {
    await refuse(key);
  },
};

export interface EnumerateDeps {
  find?: FindSource;
  r2?: () => R2Config | null;
  write?: (line: string) => void;
  warn?: (line: string) => void;
}

export async function runEnumerate(
  args: string[],
  {
    find = findSource,
    r2 = loadR2Config,
    write = writeLine,
    warn = writeErrorLine,
  }: EnumerateDeps = {},
) {
  const { id, rest } = splitSource(args);
  const flags = parseFlags(rest, ENUMERATE_HELP, {
    collection: { type: "string" },
    limit: { type: "string" },
  });
  const limit = positiveInt(flags.limit, "--limit") ?? 20;
  const source = readySource(id, ENUMERATE_HELP, find);
  await source.use(async (adapter) => {
    const ctx = contextFor(adapter, { storage: DRY_RUN_STORAGE, r2: r2() });
    const collection = flags.collection ?? (await adapter.collections(ctx))[0];
    if (collection === undefined) throw new ConfigError(`${adapter.name} lists no collections.`);
    const prepared = (await adapter.prepare?.(collection, ctx)) ?? { ready: true };
    if (!prepared.ready) throw new ConfigError(`${collection} is not ready: ${prepared.reason}`);
    let printed = 0;
    for await (const page of adapter.enumerate(collection, null, ctx)) {
      for (const candidate of page.candidates) {
        write(JSON.stringify(candidate));
        if (++printed >= limit) return;
      }
    }
    if (printed === 0) warn(`${collection} listed no candidates.`);
  });
}

export interface OpenStore {
  store: CaptureStore & DocumentPromotions;
  anyStoredId: () => Promise<string | null>;
  close: () => Promise<void>;
}

export interface RunDeps {
  find?: FindSource;
  openStore?: (source: string) => Promise<OpenStore>;
  r2?: () => R2Config | null;
  storage?: (r2: R2Config) => SourceStorage;
  localStorage?: () => SourceStorage;
  onStopSignal?: (stop: () => void) => () => void;
  write?: (line: string) => void;
  warn?: (line: string) => void;
}

function collectionList(value: string): string[] {
  const collections = value
    .split(",")
    .map((c) => c.trim())
    .filter((c) => c !== "");
  if (collections.length === 0) throw new ConfigError("--collection needs at least one name");
  return collections;
}

export function sourceLockUrl(databaseUrl: string): string {
  const url = URL.parse(databaseUrl);
  if (!url) throw new ConfigError("DATABASE_URL must be a valid PostgreSQL URL.");
  if (/^[^.]+-pooler\..+\.neon\.tech$/.test(url.hostname)) {
    url.hostname = url.hostname.replace("-pooler.", ".");
  }
  return url.toString();
}

async function ownsSourceLock(session: SQL, source: string) {
  const [result] = rows(
    "source lock heartbeat",
    { owned: boolean },
    await session`
      SELECT EXISTS (
        SELECT FROM pg_locks
        WHERE pid = pg_backend_pid() AND locktype = 'advisory'
          AND classid = hashtext('corpus run')::oid AND objid = hashtext(${source})::oid
          AND objsubid = 2 AND mode = 'ExclusiveLock' AND granted
      ) AS owned
    `,
  );
  return result?.owned === true;
}

const LOCK_OPEN_MS = 60_000;

export async function openPostgresStore(
  source: string,
  databaseUrl = loadDatabaseUrl(),
  onLockLost: () => void = () => {
    writeErrorLine(`Cannot confirm the database lock for ${source}. Stopping the run.`);
    process.exit(1);
  },
  heartbeat: { intervalMs: number; timeoutMs: number; openMs?: number } = {
    intervalMs: 30_000,
    timeoutMs: 10_000,
  },
): Promise<OpenStore> {
  let state: "opening" | "held" | "closed" = "opening";
  let timer: ReturnType<typeof setTimeout> | undefined;
  const lost = () => {
    const wasHeld = state === "held";
    state = "closed";
    clearTimeout(timer);
    if (wasHeld) onLockLost();
  };
  const lockSession = new SQL({
    url: sourceLockUrl(databaseUrl),
    max: 1,
    idleTimeout: 0,
    maxLifetime: 0,
    onclose: lost,
  });
  const check = async () => {
    if (state !== "held") return;
    timer = setTimeout(lost, heartbeat.timeoutMs);
    const owned = await ownsSourceLock(lockSession, source).catch(() => false);
    clearTimeout(timer);
    if (state !== "held") return;
    if (!owned) return lost();
    timer = setTimeout(check, heartbeat.intervalMs);
  };
  const startHeartbeat = () => {
    if (state === "closed") throw new Error(`Database connection closed while locking ${source}.`);
    state = "held";
    timer = setTimeout(check, heartbeat.intervalMs);
  };
  const store = postgresCaptureStore(databaseUrl, source);
  const opening = setTimeout(
    () => void lockSession.close({ timeout: 0 }),
    heartbeat.openMs ?? LOCK_OPEN_MS,
  );
  const close = async () => {
    clearTimeout(opening);
    try {
      await store.close();
    } finally {
      state = "closed";
      clearTimeout(timer);
      await lockSession.close({ timeout: 0 });
    }
  };
  try {
    const [result] = rows(
      "source lock",
      { acquired: boolean },
      await lockSession`SELECT pg_try_advisory_lock(hashtext('corpus run'), hashtext(${source})) AS acquired`,
    );
    clearTimeout(opening);
    if (!result?.acquired) throw new ConfigError(`Another run of ${source} is already active.`);
    startHeartbeat();
    const missing = await store.missingTables();
    if (missing.length > 0) {
      throw new ConfigError(
        `corpus run needs the tables of migrations 025 and 040 to 042, and the database has no ` +
          `${missing.join(", ")}. Run 'corpus db migrate'.`,
      );
    }
  } catch (err) {
    await close();
    throw err;
  }
  const anyStoredId = async () => {
    const [document] = rows(
      "a stored document",
      { id: text },
      await lockSession`SELECT id FROM documents WHERE ${lockSession.unsafe(STORED)} LIMIT 1`,
    );
    return document?.id ?? null;
  };
  return { store, anyStoredId, close };
}

async function requireLocalFiles(
  anyStoredId: OpenStore["anyStoredId"],
  files: SourceStorage,
): Promise<void> {
  const id = await anyStoredId();
  if (id === null) return;
  for (const visibility of VISIBILITIES) {
    if (await files.exists(documentKeys(id, visibility).document)) return;
  }
  throw new ConfigError(
    `The database lists document ${id}, but STORAGE_PATH does not hold its file. ` +
      "Give a local run its own database, and keep using the same folder with it.",
  );
}

export async function runSourceCommand(
  args: string[],
  {
    find = findSource,
    openStore = openPostgresStore,
    r2 = loadR2Config,
    storage = createR2Storage,
    localStorage = () => createLocalStorage(localStoragePath()),
    onStopSignal = processStopSignals,
    write = writeLine,
    warn = writeErrorLine,
  }: RunDeps = {},
) {
  const { id, rest } = splitSource(args);
  const flags = parseFlags(rest, RUN_HELP, {
    collection: { type: "string" },
    refresh: { type: "boolean" },
    progress: { type: "boolean" },
    "retry-failed": { type: "boolean" },
    local: { type: "boolean" },
  });
  const collections = flags.collection === undefined ? undefined : collectionList(flags.collection);
  const source = readySource(id, RUN_HELP, find);
  const config = r2();
  if (config && flags.local) {
    throw new ConfigError(
      "--local needs the R2 credentials unset: corpus extract would look for these files in R2. " +
        "Give a local run its own database too.",
    );
  }
  if (!config && !flags.local) {
    throw new ConfigError(
      "corpus run needs R2 credentials to store documents, or --local to store them in a folder.",
    );
  }
  const files = config ? storage(config) : localStorage();
  const { store, anyStoredId, close } = await openStore(source.id);
  const controller = new AbortController();
  const unsubscribe = onStopSignal(() => {
    if (controller.signal.aborted) return;
    controller.abort();
    warn("Stopping after in-flight captures are recorded. Press Ctrl-C again to quit now.");
  });
  try {
    if (flags.local) await requireLocalFiles(anyStoredId, files);
    let nextReport = 0;
    let latest = { pages: 0, reviewed: 0 };
    const started = performance.now();
    const report = (event: object) =>
      warn(
        JSON.stringify({
          source: source.id,
          elapsedSeconds: Math.floor((performance.now() - started) / 1000),
          ...event,
        }),
      );
    const runs = await source.use((adapter) =>
      runSource(source, {
        store,
        context: contextFor(adapter, {
          storage: files,
          r2: config,
          signal: controller.signal,
        }),
        onProgress: flags.progress
          ? (progress) => {
              latest = { pages: progress.pages, reviewed: progress.reviewed };
              const now = performance.now();
              if (now < nextReport) return;
              nextReport = now + 60_000;
              report({ status: "running", ...progress });
            }
          : undefined,
        onCollection: flags.progress
          ? (collection, status, tally) => {
              report({ collection, status, tally, ...latest });
              nextReport = 0;
              latest = { pages: 0, reviewed: 0 };
            }
          : undefined,
        refresh: flags.refresh ?? false,
        retryFailed: flags["retry-failed"] ?? false,
        ...(collections === undefined ? {} : { collections }),
      }),
    );
    for (const run of runs) {
      const { stored, duplicate, removed, skipped, failed, interrupted } = run.tally;
      write(
        `  ${run.collection.padEnd(10)} ${run.status}: ${stored} stored, ${duplicate} duplicate, ` +
          `${removed} removed, ${skipped} skipped, ${failed} failed, ${interrupted} interrupted` +
          (run.detail === undefined ? "" : `. ${run.detail}`),
      );
      if (run.unlisted !== undefined) {
        write(
          `  ${run.unlisted} interrupted ${run.unlisted === 1 ? "item is" : "items are"} no longer in the source's listing. ` +
            `'corpus status --sources --json' names them.`,
        );
      }
      if (run.deletedUpstream !== undefined) {
        write(
          `  ${run.deletedUpstream} stored ${run.deletedUpstream === 1 ? "item was" : "items were"} deleted by the source since. Nothing was withdrawn. ` +
            `Review them in 'corpus status --sources --json'.`,
        );
      }
    }
    if (
      flags.refresh &&
      (controller.signal.aborted || runs.some((run) => run.status !== "complete"))
    ) {
      throw new ConfigError(`Refresh of ${source.id} did not finish.`);
    }
  } finally {
    unsubscribe();
    await close();
  }
}

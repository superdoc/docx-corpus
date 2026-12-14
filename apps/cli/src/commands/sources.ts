import {
  type CaptureStore,
  contextFor,
  defineSource,
  findSource,
  listSources,
  processStopSignals,
  postgresCaptureStore,
  type ReadySource,
  type RegisteredSource,
  runSource,
  SourceHalt,
} from "@docx-corpus/scraper";
import {
  ConfigError,
  createR2Storage,
  loadDatabaseUrl,
  loadR2Config,
  positiveInt,
  type R2Config,
  type Storage,
  writeErrorLine,
  writeLine,
} from "@docx-corpus/shared";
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
  --retry-failed    Also refetch failed items whose failure may pass
  --help, -h        Show this help

Each collection resumes from its saved cursor and completes once nothing in
it is interrupted. A transient R2 error on a store is retried, then the item
is left interrupted and the run goes on. A database call that fails with a
transient error is retried too; an item it leaves unrecorded is interrupted,
and a page it cannot record stops the run, which resumes from that page.
Ctrl-C finishes the page in flight, records it and stops; press it again to
quit at once.

Captures, removals and each collection's cursor are recorded in the tables
migration 025 adds. A candidate its source may not publish stops the run
before it is fetched, because every stored file is served. For Common Crawl, use 'corpus scrape' and 'corpus backfill'.

Environment Variables
  DATABASE_URL        PostgreSQL connection string (required)
  CLOUDFLARE_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET_NAME
                      R2 bucket the documents are stored in (required)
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

function splitSource(args: string[]): { id: string | undefined; rest: string[] } {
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

const DRY_RUN_STORAGE = {
  writeIfNotExists: async (key: string): Promise<boolean> => {
    throw new Error(`corpus enumerate does not store files, but was asked to store ${key}`);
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
  store: CaptureStore;
  close: () => Promise<void>;
}

export interface RunDeps {
  find?: FindSource;
  openStore?: () => Promise<OpenStore>;
  r2?: () => R2Config | null;
  storage?: (r2: R2Config) => Pick<Storage, "writeIfNotExists">;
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

export function publishableOnly(source: ReadySource): ReadySource {
  return source.use((adapter) =>
    defineSource({
      ...adapter,
      open(ctx) {
        const fetcher = adapter.open(ctx);
        return {
          concurrency: fetcher.concurrency,
          preflight: async () => {
            await fetcher.preflight?.();
          },
          stop: () => fetcher.stop?.(),
          fetch: async (candidate, signal) => {
            if (!adapter.publishable(candidate)) {
              throw new SourceHalt(
                `${candidate.itemKey} in ${candidate.collection} may not be published, and ` +
                  "corpus run cannot yet keep such a file out of the served documents",
              );
            }
            return fetcher.fetch(candidate, signal);
          },
        };
      },
    }),
  );
}

export async function openPostgresStore(databaseUrl = loadDatabaseUrl()): Promise<OpenStore> {
  const store = postgresCaptureStore(databaseUrl);
  try {
    const missing = await store.missingTables();
    if (missing.length > 0) {
      throw new ConfigError(
        `corpus run records captures in the tables of migration 025, and the database has no ` +
          `${missing.join(", ")}. Run 'corpus db migrate'.`,
      );
    }
  } catch (err) {
    await store.close();
    throw err;
  }
  return { store, close: () => store.close() };
}

export async function runSourceCommand(
  args: string[],
  {
    find = findSource,
    openStore = openPostgresStore,
    r2 = loadR2Config,
    storage = createR2Storage,
    onStopSignal = processStopSignals,
    write = writeLine,
    warn = writeErrorLine,
  }: RunDeps = {},
) {
  const { id, rest } = splitSource(args);
  const flags = parseFlags(rest, RUN_HELP, {
    collection: { type: "string" },
    "retry-failed": { type: "boolean" },
  });
  const collections = flags.collection === undefined ? undefined : collectionList(flags.collection);
  const source = publishableOnly(readySource(id, RUN_HELP, find));
  const config = r2();
  if (!config) throw new ConfigError("corpus run needs R2 credentials to store documents.");
  const { store, close } = await openStore();
  const controller = new AbortController();
  const unsubscribe = onStopSignal(() => {
    if (controller.signal.aborted) return;
    controller.abort();
    warn("Stopping after the page in flight is recorded. Press Ctrl-C again to quit now.");
  });
  try {
    const runs = await source.use((adapter) =>
      runSource(source, {
        store,
        context: contextFor(adapter, {
          storage: storage(config),
          r2: config,
          signal: controller.signal,
        }),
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
    }
  } finally {
    unsubscribe();
    await close();
  }
}

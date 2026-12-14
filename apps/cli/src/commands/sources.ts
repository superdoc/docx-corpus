import {
  type CaptureStore,
  contextFor,
  findSource,
  listSources,
  type ReadySource,
  runSource,
} from "@docx-corpus/scraper";
import {
  ConfigError,
  createR2Storage,
  keyValue,
  loadR2Config,
  positiveInt,
  type R2Config,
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
  --collection <c>  Run only this collection (repeatable as a comma list)
  --retry-failed    Also refetch failed items whose failure may pass
  --help, -h        Show this help

Each collection resumes from its saved cursor and completes once nothing in
it is interrupted. A transient R2 error on a store is retried, then the item
is left interrupted and the run goes on. Ctrl-C finishes the page in flight,
records it and stops.

For Common Crawl, use 'corpus scrape' and 'corpus backfill'.
`;

export function runSources(args: string[], write: (line: string) => void = writeLine) {
  parseFlags(args, SOURCES_HELP, {});
  for (const source of listSources()) {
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

function readySource(id: string | undefined, help: string): ReadySource {
  if (id === undefined) throw new ConfigError(`Name a source.\n${help}`);
  const source = findSource(id);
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
  r2?: () => R2Config | null;
  write?: (line: string) => void;
}

export async function runEnumerate(
  args: string[],
  { r2 = loadR2Config, write = writeLine }: EnumerateDeps = {},
) {
  const { id, rest } = splitSource(args);
  const flags = parseFlags(rest, ENUMERATE_HELP, {
    collection: { type: "string" },
    limit: { type: "string" },
  });
  const limit = positiveInt(flags.limit, "--limit") ?? 20;
  const source = readySource(id, ENUMERATE_HELP);
  await source.use(async (adapter) => {
    const ctx = contextFor(adapter, { storage: DRY_RUN_STORAGE, r2: r2() });
    const collection = flags.collection ?? (await adapter.collections(ctx))[0];
    if (collection === undefined) throw new ConfigError(`${adapter.name} lists no collections.`);
    let printed = 0;
    for await (const page of adapter.enumerate(collection, null, ctx)) {
      for (const candidate of page.candidates) {
        if (printed++ >= limit) return;
        write(JSON.stringify(candidate));
      }
    }
  });
}

export interface RunDeps {
  openStore?: () => Promise<CaptureStore>;
  r2?: () => R2Config | null;
}

const NO_CAPTURE_TABLES = async (): Promise<CaptureStore> => {
  throw new ConfigError(
    "corpus run records captures, and the database has no captures tables yet. " +
      "Common Crawl still runs through 'corpus scrape' and 'corpus backfill'.",
  );
};

export async function runSourceCommand(
  args: string[],
  { openStore = NO_CAPTURE_TABLES, r2 = loadR2Config }: RunDeps = {},
) {
  const { id, rest } = splitSource(args);
  const flags = parseFlags(rest, RUN_HELP, {
    collection: { type: "string" },
    "retry-failed": { type: "boolean" },
  });
  const source = readySource(id, RUN_HELP);
  const store = await openStore();
  const config = r2();
  if (!config) throw new ConfigError("corpus run needs R2 credentials to store documents.");
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    const runs = await source.use((adapter) =>
      runSource(source, {
        store,
        context: contextFor(adapter, {
          storage: createR2Storage(config),
          r2: config,
          signal: controller.signal,
        }),
        retryFailed: flags["retry-failed"] ?? false,
        ...(flags.collection === undefined
          ? {}
          : { collections: flags.collection.split(",").map((c) => c.trim()) }),
      }),
    );
    for (const run of runs) {
      const { stored, duplicate, removed, skipped, failed, interrupted } = run.tally;
      keyValue(
        run.collection,
        `${run.status}: ${stored} stored, ${duplicate} duplicate, ${removed} removed, ` +
          `${skipped} skipped, ${failed} failed, ${interrupted} interrupted`,
      );
    }
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

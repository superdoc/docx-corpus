import {
  ConfigError,
  createDb,
  createR2Storage,
  type DbClient,
  type KeyAges,
  type KeyListing,
  loadDatabaseUrl,
  loadR2Config,
  MANIFEST_KEY,
  publishManifest,
  type R2Config,
  type SourceItem,
  type Storage,
  type UnpublishedDocument,
  withdraw,
  writeLine,
} from "@docx-corpus/shared";
import { createStoreGuard, type RetryGuard } from "@docx-corpus/scraper";
import {
  documentKeys,
  everyDocumentKey,
  keptExtractionPrefix,
  PRIVATE_PREFIX,
  publicUrl,
} from "@docx-corpus/shared/storage/keys";
import { parseFlags } from "../flags";

const HELP = `
corpus takedown - Remove documents on request

Usage
  corpus takedown --id <id> --reason <text> [--delete]
  corpus takedown --url <url> --reason <text> [--delete]
  corpus takedown --item <source>:<item key> --reason <text> [--delete]
  corpus takedown --sweep [--delete]

Marks the named documents removed and deletes their files from R2:
documents/{id}.docx, extracted/{id}.txt, and extracted/{id}.json, the same
three under private/, where a document no source lets us publish is kept, and
every extraction kept under private/extracted/{id}/, for the document's id and
for the corrected bytes served in its place, then rewrites manifest.txt so it
no longer lists them. Without --delete it only prints what it would change.

The removals it records can make other documents private, such as another
file from a removed URL that no other source lets us publish. It deletes their
public files too, and those of the corrected bytes they served, keeping a
private copy of each one not taken down: the public file when it is newer
than the private one or there is none, else the private one. Without --delete
it lists those files, from the same removals recorded in a transaction it
rolls back.

An --id is the document's id (or the SHA-256 the API lists for it). A --url
removes every capture and row from that URL, in any source. An --item removes
one source's item, as captures name it, such as pmc:PMC123456. Either way,
every file stored under them is removed, and with it every document holding
the same file: captures of the same bytes from other URLs, items and sources,
the document a retired copy kept, and documents whose corrected bytes are the
same.

It reads captures (migration 025) and documents together: until \`corpus
captures backfill --apply\` has run, some captures exist only as documents
rows. A legacy duplicate row names its document only in error_message, which
is read only for rows that no capture or canonical_id links. Both fallbacks go
once the contract step stops writing and reading those documents rows.

The takedown is recorded in removals: every URL and item that held a removed
file, and every removed file's SHA-256. Removed rows stay in the database too,
so later scrapes and source runs refuse the same bytes from any URL, and
anything from a removed URL or item. Rerunning a takedown is safe. Stop
running scrapes before passing --delete: a scrape already past its removal
check can store the file again after it is deleted.

A file R2 fails to delete is tried again, and the rest are still deleted. The
command then lists what is left, with what to run next, and exits nonzero.
Until that has run, those files may still be downloadable.

--sweep deletes those files for every document already marked removed,
and for its corrected bytes unless an uploaded document still serves them, in
case a run that was interrupted before cleaning up stored one again after its
takedown. It changes no rows and is safe to rerun.

Options
  --id <id>           Document to remove (repeatable)
  --url <url>         Source URL to remove (repeatable)
  --item <s>:<key>    Source item to remove (repeatable)
  --reason <text>     Why, in at most 200 characters. Never name who asked.
  --sweep             Delete the files of every removed document
  --delete            Mark the rows removed, record the removals, delete the files
                      and rewrite the manifest
  --help, -h          Show this help

Environment Variables
  DATABASE_URL        PostgreSQL connection string (required)
  CLOUDFLARE_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET_NAME
                      R2 bucket holding the published files (required with --delete)
  R2_ENDPOINT         Must be unset with --delete: a takedown removes the public files

Examples
  corpus takedown --id 3f2a... --reason "Site owner request"
  corpus takedown --url https://example.com/a.docx --reason "Author request" --delete
`;

const MAX_REASON_LENGTH = 200;

export interface TakedownDeps {
  openDb: () => Promise<
    Pick<
      DbClient,
      "getTakedownPlan" | "markRemoved" | "previewRemoval" | "getRemovedFileIds" | "close"
    >
  >;
  openStorage: () => Pick<Storage, "delete" | "copy"> & KeyAges & KeyListing;
  publishManifest: () => Promise<number>;
  log: (line: string) => void;
  storeGuard?: RetryGuard;
}

function requireR2(): R2Config {
  const r2 = loadR2Config();
  if (!r2) throw new ConfigError("takedown --delete needs R2 credentials: the files are in R2");
  if (r2.endpoint) {
    throw new ConfigError(
      `takedown --delete removes the public files from R2, not ${r2.endpoint}: unset R2_ENDPOINT`,
    );
  }
  return r2;
}

const defaultDeps: TakedownDeps = {
  openDb: () => createDb(loadDatabaseUrl()),
  openStorage: () => createR2Storage(requireR2()),
  publishManifest: () => publishManifest(loadDatabaseUrl(), requireR2()),
  log: (line) => writeLine(line),
};

const isServed = (key: string) => !key.startsWith(PRIVATE_PREFIX);
const served = (keys: string[]) => keys.filter(isServed);
const servedKeys = (ids: string[]) => served(ids.flatMap(everyDocumentKey));

const patientGuard = (): RetryGuard =>
  createStoreGuard({ breakerThreshold: Number.POSITIVE_INFINITY });

type Attempt = <T>(names: readonly string[], work: () => Promise<T>) => Promise<T | undefined>;

function trackFailures(guard: RetryGuard, log: (line: string) => void) {
  const failed: string[] = [];
  const attempt: Attempt = async (names, work) => {
    try {
      return await guard.run(work);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      for (const name of names) {
        log(`Failed: ${name}: ${detail}`);
        failed.push(name);
      }
      return undefined;
    }
  };
  return { failed, attempt };
}

async function deleteFiles(
  storage: Pick<Storage, "delete"> & KeyListing,
  ids: readonly string[],
  attempt: Attempt,
): Promise<number> {
  let deleted = 0;
  const remove = async (key: string) => {
    const done = await attempt([key], async () => {
      await storage.delete(key);
      return true;
    });
    if (done) deleted++;
  };
  for (const key of ids.flatMap(everyDocumentKey)) await remove(key);
  for (const id of ids) {
    const prefix = keptExtractionPrefix(id);
    const kept = await attempt([`every file under ${prefix}`], async () => {
      const keys: string[] = [];
      for await (const { key } of storage.list(prefix)) keys.push(key);
      return keys;
    });
    for (const key of kept ?? []) await remove(key);
  }
  return deleted;
}

const unfinished = (failed: readonly string[], next: string) =>
  `${failed.length} ${failed.length === 1 ? "file is" : "files are"} not done:\n` +
  `${failed.map((name) => `  ${name}`).join("\n")}\n${next}`;

const logKeptExtractions = (log: (line: string) => void, ids: readonly string[]) => {
  log(`Kept extractions to delete, every file under (${ids.length}):`);
  for (const id of ids) log(`  ${keptExtractionPrefix(id)}`);
};

const othersThan = (unpublished: UnpublishedDocument[], fileIds: string[]) => {
  const deleted = new Set(fileIds);
  return unpublished.filter(({ id }) => !deleted.has(id));
};

const SOURCE_ITEM = /^([a-z][a-z0-9-]{0,39}):(.+)$/s;

function sourceItem(value: string): SourceItem {
  const parts = SOURCE_ITEM.exec(value);
  if (!parts?.[1] || !parts[2]) {
    throw new ConfigError(`--item takes <source>:<item key>, such as pmc:PMC123456, not ${value}`);
  }
  return { source: parts[1], itemKey: parts[2] };
}

export async function runTakedown(args: string[], deps: TakedownDeps = defaultDeps) {
  const flags = parseFlags(args, HELP, {
    id: { type: "string", multiple: true },
    url: { type: "string", multiple: true },
    item: { type: "string", multiple: true },
    reason: { type: "string" },
    sweep: { type: "boolean", default: false },
    delete: { type: "boolean", default: false },
  });
  const ids = flags.id ?? [];
  const urls = flags.url ?? [];
  const items = (flags.item ?? []).map(sourceItem);
  const reason = flags.reason?.trim() ?? "";
  if (flags.sweep) {
    if (ids.length > 0 || urls.length > 0 || items.length > 0 || reason) {
      throw new ConfigError("--sweep takes no --id, --url, --item or --reason");
    }
    return sweep(flags.delete, deps);
  }
  if (ids.length === 0 && urls.length === 0 && items.length === 0) {
    throw new ConfigError("takedown needs at least one --id, --url or --item");
  }
  if (!reason) throw new ConfigError("takedown needs a --reason");
  if (Array.from(reason).length > MAX_REASON_LENGTH) {
    throw new ConfigError(`--reason must be at most ${MAX_REASON_LENGTH} characters`);
  }

  const storage = flags.delete ? deps.openStorage() : null;
  const db = await deps.openDb();
  try {
    const plan = await db.getTakedownPlan({ ids, urls, items });
    if (plan.unmatched.length > 0) {
      throw new ConfigError(`no document matches ${plan.unmatched.join(", ")}`);
    }
    const keys = plan.fileIds.flatMap(everyDocumentKey);

    const { log } = deps;
    log(storage ? "Takedown" : "Takedown (dry run; pass --delete to apply)");
    log(`Reason: ${reason}`);
    log("");
    log(`Rows to mark removed (${plan.rows.length}):`);
    for (const row of plan.rows) log(`  ${row.id}  ${row.status}  ${row.source_url}`);
    log(`Captures of them (${plan.captures.length}):`);
    for (const c of plan.captures) {
      const held = c.document_id ?? c.sha256 ?? "-";
      log(
        `  ${c.source}:${c.item_key}  ${c.collection}  ${c.outcome}  ${held}  ${c.source_url ?? "-"}`,
      );
    }
    const { removals } = plan;
    log(
      `Removals to record (${removals.urls.length + removals.items.length + removals.content.length}):`,
    );
    for (const u of removals.urls) log(`  url  ${u}`);
    for (const i of removals.items) log(`  item  ${i.source}:${i.itemKey}`);
    for (const sha of removals.content) log(`  content  ${sha}`);
    log(`Files to delete if present (${keys.length}):`);
    for (const key of keys) log(`  ${key}`);
    logKeptExtractions(log, plan.fileIds);

    if (!storage) {
      const ids = plan.rows.map((r) => r.id);
      const others = othersThan(await db.previewRemoval(ids, reason, plan.removals), plan.fileIds);
      const kept = servedKeys(others.filter((d) => d.stored).map((d) => d.id));
      const dropped = servedKeys(others.filter((d) => !d.stored).map((d) => d.id));
      log(`Public files of other documents it makes private, to keep privately (${kept.length}):`);
      for (const key of kept) log(`  ${key}`);
      log(`Public files of other documents it leaves unstored, to delete (${dropped.length}):`);
      for (const key of dropped) log(`  ${key}`);
      return;
    }

    const marked = await db.markRemoved(
      plan.rows.map((r) => r.id),
      reason,
      plan.removals,
    );
    const unpublished = othersThan(marked.unpublished, plan.fileIds);
    const guard = deps.storeGuard ?? patientGuard();
    const deletions = trackFailures(guard, log);
    const deleted = await deleteFiles(storage, plan.fileIds, deletions.attempt);
    const withdrawals = trackFailures(guard, log);
    for (const { id, stored } of unpublished) {
      await withdrawals.attempt(Object.values(documentKeys(id, "public")), () =>
        withdraw(id, storage, { keepPrivately: stored }),
      );
    }
    const manifest = trackFailures(guard, log);
    const listed = await manifest.attempt([MANIFEST_KEY], deps.publishManifest);

    log("");
    log(
      `Marked ${marked.rows} rows removed, recorded ${marked.removals} new removals ` +
        `and deleted ${deleted} files.`,
    );
    const withdrawn = servedKeys(unpublished.map(({ id }) => id));
    if (unpublished.length > 0 && withdrawals.failed.length === 0) {
      log(`Withdrew the public files of ${unpublished.length} documents left private:`);
      for (const { id } of unpublished) log(`  ${id}`);
    }
    if (listed !== undefined) log(`Rewrote ${MANIFEST_KEY} with ${listed} documents.`);
    log("Purge these URLs from the CDN cache:");
    for (const key of [...served(keys), ...withdrawn, MANIFEST_KEY]) log(`  ${publicUrl(key)}`);
    log(
      "If you publish a dataset or a website that lists these documents, drop them from its next version and rebuild the site.",
    );
    const problems = [
      deletions.failed.length > 0 &&
        unfinished(deletions.failed, "Run the same takedown again to delete them."),
      withdrawals.failed.length > 0 &&
        unfinished(
          withdrawals.failed,
          "Run 'corpus publish --repair --apply' to withdraw them: a second takedown does not.",
        ),
      manifest.failed.length > 0 &&
        unfinished(manifest.failed, "Run 'corpus manifest' to rewrite it."),
    ].filter((problem) => problem !== false);
    if (problems.length > 0) {
      throw new ConfigError(
        `the takedown is recorded, but some files may still be public. ${problems.join("\n")}`,
      );
    }
  } finally {
    await db.close();
  }
}

async function sweep(apply: boolean, deps: TakedownDeps) {
  const storage = apply ? deps.openStorage() : null;
  const db = await deps.openDb();
  try {
    const ids = await db.getRemovedFileIds();
    const keys = ids.flatMap(everyDocumentKey);
    const { log } = deps;
    log(storage ? "Sweep" : "Sweep (dry run; pass --delete to apply)");
    log(`Files of removed documents to delete if present (${keys.length}):`);
    if (!storage) {
      for (const key of keys) log(`  ${key}`);
      logKeptExtractions(log, ids);
      return;
    }
    const deletions = trackFailures(deps.storeGuard ?? patientGuard(), log);
    log(`Deleted ${await deleteFiles(storage, ids, deletions.attempt)} files.`);
    log("Purge these URLs from the CDN cache:");
    for (const key of served(keys)) log(`  ${publicUrl(key)}`);
    if (deletions.failed.length > 0) {
      throw new ConfigError(
        unfinished(
          deletions.failed,
          "Run 'corpus takedown --sweep --delete' again to delete them.",
        ),
      );
    }
  } finally {
    await db.close();
  }
}

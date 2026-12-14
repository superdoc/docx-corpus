import {
  ConfigError,
  loadDatabaseUrl,
  NEVER_STORED,
  SETTLED_CAPTURE,
  writeLine,
} from "@docx-corpus/shared";
import { failureReasonOf } from "@docx-corpus/shared/failure-reasons";
import { boolean, integer, nullable, rows, text } from "@docx-corpus/shared/rows";
import { SQL } from "bun";
import { parseFlags } from "../flags";

const HELP = `
corpus db requeue-duplicates - Fetch again duplicates of a file that was never stored

Usage
  corpus db requeue-duplicates [--dry-run | --apply]

Before 0.22.0, corpus scrape recorded a capture as a duplicate of a document
row with the same SHA-256 even when that row had failed and its file was never
stored, so the capture's bytes were stored nowhere. Such a duplicate row
settles its URL, so --retry-failed never fetches it again.

This finds the duplicate rows (dup- IDs) that name a failed or cross-crawl
row whose file was never stored, and turns each one into the failed row the
scraper writes for its crawl and URL, as a valid docx that was not uploaded,
which --retry-failed fetches again. A Common Crawl capture that
'corpus captures backfill' recorded for it becomes the same failure. It
leaves a duplicate of a file that is not a valid docx, and one whose URL
another row settles, since --retry-failed would not fetch it.

The changes are one transaction, and a rerun finds nothing left to change.
corpus backfill skips the crawls its --state file records complete, so
remove the crawls it lists from that file, or scrape them with
'corpus scrape --crawl <id> --fetch lambda --retry-failed'.

Options
  --dry-run   Report without writing (default)
  --apply     Change the rows
  --help, -h  Show this help

Environment Variables
  DATABASE_URL        PostgreSQL connection string (required)
`;

const DUPLICATE_OF = "duplicate content of ";
const REQUEUED_PREFIX = "backfill: valid docx but not uploaded, as a duplicate of ";
const REQUEUED_SUFFIX = ", which was never stored";

const ACTIONS = {
  requeue: "requeued for --retry-failed",
  invalid: "left: the file is not a valid docx",
  taken: "left: a failed row already holds its crawl and URL",
  settled: "left: another row settles its URL, so --retry-failed would not fetch it",
} as const;

type Action = keyof typeof ACTIONS;

const PLAN = `
WITH named AS (
  SELECT d.id, d.source_url, d.crawl_id,
         documents.id AS named_id, documents.status AS named_status,
         documents.error_message AS named_message, documents.is_valid_docx AS named_valid,
         'failed-' || encode(sha256(convert_to(d.source_url || d.crawl_id, 'UTF8')), 'hex') AS failed_id
  FROM documents d
  JOIN documents ON documents.id = substring(d.error_message FROM ${DUPLICATE_OF.length + 1})
  WHERE d.status = 'duplicate' AND d.error_message LIKE '${DUPLICATE_OF}%'
    AND d.id !~ '^[0-9a-f]{64}$' AND documents.id ~ '^[0-9a-f]{64}$'
    AND ${NEVER_STORED}
),
taken AS (
  SELECT n.id FROM named n WHERE EXISTS (SELECT FROM documents e WHERE e.id = n.failed_id)
),
recoverable AS (
  SELECT n.id FROM named n WHERE n.named_valid IS NOT FALSE AND n.id NOT IN (SELECT id FROM taken)
),
plan AS (
  SELECT n.*, CASE
    WHEN n.named_valid IS FALSE THEN 'invalid'
    WHEN n.id IN (SELECT id FROM taken) THEN 'taken'
    WHEN EXISTS (
      SELECT FROM documents o
      WHERE o.source_url = n.source_url AND ${SETTLED_CAPTURE}
        AND o.id NOT IN (SELECT id FROM recoverable)
    ) THEN 'settled'
    ELSE 'requeue' END AS action
  FROM named n
)`;

const PLANNED = {
  action: text,
  named_id: text,
  named_status: text,
  named_message: nullable(text),
  named_valid: nullable(boolean),
  crawl_id: text,
};

interface RequeuePlan {
  rows: number;
  files: number;
  byNamed: { status: string; valid: boolean | null; code: string; rows: number; files: number }[];
  byAction: { action: Action; rows: number; files: number }[];
  crawls: { crawlId: string; rows: number }[];
}

const ORDER = Object.keys(ACTIONS);

const isAction = (value: string): value is Action => Object.hasOwn(ACTIONS, value);

async function planRequeue(sql: SQL): Promise<RequeuePlan> {
  const planned = rows(
    "requeue plan",
    PLANNED,
    await sql.unsafe(
      `${PLAN} SELECT action, named_id, named_status, named_message, named_valid, crawl_id FROM plan`,
    ),
  );
  const tally = <K>(key: (row: (typeof planned)[number]) => K) => {
    const groups = new Map<string, { id: string; key: K; rows: number; files: Set<string> }>();
    for (const row of planned) {
      const k = key(row);
      const id = JSON.stringify(k);
      const group = groups.get(id) ?? { id, key: k, rows: 0, files: new Set<string>() };
      group.rows++;
      group.files.add(row.named_id);
      groups.set(id, group);
    }
    return [...groups.values()].sort((a, b) => b.rows - a.rows || (a.id < b.id ? -1 : 1));
  };
  return {
    rows: planned.length,
    files: new Set(planned.map((row) => row.named_id)).size,
    byNamed: tally((row) => ({
      status: row.named_status,
      valid: row.named_valid,
      code: failureReasonOf(row.named_message ?? "", row.named_valid),
    })).map(({ key, rows, files }) => ({ ...key, rows, files: files.size })),
    byAction: tally((row) => row.action)
      .flatMap(({ key, rows, files }) =>
        isAction(key) ? [{ action: key, rows, files: files.size }] : [],
      )
      .sort((a, b) => ORDER.indexOf(a.action) - ORDER.indexOf(b.action)),
    crawls: tally((row) => (row.action === "requeue" ? row.crawl_id : null))
      .flatMap(({ key, rows }) => (key === null ? [] : [{ crawlId: key, rows }]))
      .sort((a, b) => b.crawlId.localeCompare(a.crawlId)),
  };
}

async function requeueDuplicates(sql: SQL): Promise<{ documents: number; captures: number }> {
  return sql.begin(async (tx) => {
    const locked = rows(
      "requeue locks",
      { id: text },
      await tx.unsafe(
        `${PLAN}
         SELECT id FROM (
           SELECT id, pg_advisory_xact_lock(hashtext(source_url), hashtext(crawl_id))
           FROM plan WHERE action = 'requeue'
           ORDER BY hashtext(source_url), hashtext(crawl_id)
         ) l`,
      ),
    ).map((row) => row.id);
    const [result] = rows(
      "requeue",
      { documents: integer, captures: integer },
      await tx.unsafe(
        `${PLAN},
         requeued AS (
           UPDATE documents d
           SET id = p.failed_id, status = 'failed', is_valid_docx = p.named_valid,
               error_message = '${REQUEUED_PREFIX}' || p.named_id || '${REQUEUED_SUFFIX}'
           FROM plan p
           WHERE d.id = p.id AND p.action = 'requeue' AND p.id IN (SELECT jsonb_array_elements_text($1::text::jsonb))
           RETURNING d.source_url, d.crawl_id, d.error_message
         ),
         captured AS (
           UPDATE captures c
           SET outcome = 'failed', failure_reason = 'legacy_not_uploaded', error_detail = r.error_message
           FROM requeued r
           WHERE c.source = 'commoncrawl' AND c.collection = r.crawl_id
             AND c.item_key = md5(r.source_url) AND c.document_id IS NULL
             AND c.outcome = 'duplicate' AND c.locator IS NULL
           RETURNING c.id
         )
         SELECT (SELECT count(*) FROM requeued)::int AS documents,
                (SELECT count(*) FROM captured)::int AS captures`,
        [JSON.stringify(locked)],
      ),
    );
    if (!result) throw new Error("the requeue returned no counts");
    return result;
  });
}

export interface RequeueDeps {
  databaseUrl: () => string;
  log: (line: string) => void;
}

const defaultDeps: RequeueDeps = { databaseUrl: loadDatabaseUrl, log: (line) => writeLine(line) };

export async function runRequeueDuplicates(args: string[], deps: RequeueDeps = defaultDeps) {
  const flags = parseFlags(args, HELP, {
    "dry-run": { type: "boolean", default: false },
    apply: { type: "boolean", default: false },
  });
  if (flags.apply && flags["dry-run"]) throw new ConfigError("pass --dry-run or --apply, not both");
  const { log } = deps;
  const sql = new SQL({ url: deps.databaseUrl(), max: 1 });
  try {
    const plan = await planRequeue(sql);
    for (const line of planLines(plan)) log(line);
    const planned = plan.byAction.find((group) => group.action === "requeue")?.rows ?? 0;
    if (!flags.apply) {
      log("");
      log(`Dry run: nothing changed. --apply would requeue ${planned} of these rows.`);
      return;
    }
    const done = await requeueDuplicates(sql);
    log("");
    log(
      `Requeued ${done.documents} duplicate rows, and turned ${done.captures} of their ` +
        "captures into failures.",
    );
  } finally {
    await sql.close();
  }
}

function planLines(plan: RequeuePlan): string[] {
  const lines = [
    `Duplicate rows naming a file that was never stored: ${plan.rows} rows naming ${plan.files} files`,
    "",
    "By the row they name (status, is_valid_docx, failure code): rows, files",
    ...plan.byNamed.map(
      (group) =>
        `  ${group.status.padEnd(9)} ${String(group.valid).padEnd(5)} ${group.code.padEnd(29)} ` +
        `${group.rows} ${group.files}`,
    ),
    "",
    "What happens to them: rows, files",
    ...plan.byAction.map((group) => `  ${ACTIONS[group.action]}: ${group.rows} ${group.files}`),
  ];
  if (plan.crawls.length > 0) {
    lines.push(
      "",
      "Crawls with requeued rows, to remove from corpus backfill's --state file: rows",
      ...plan.crawls.map((crawl) => `  ${crawl.crawlId} ${crawl.rows}`),
    );
  }
  return lines;
}

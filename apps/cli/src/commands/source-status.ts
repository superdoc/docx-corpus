import { SQL } from "bun";
import { listSources } from "@docx-corpus/scraper";
import { COMMON_CRAWL } from "@docx-corpus/shared/document-source";
import { boolean, integer, nullable, rows, text } from "@docx-corpus/shared/rows";

async function snapshot(db: SQL) {
  return db.begin(async (tx) => {
    await tx`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY`;
    const outcomes = rows(
      "source activity",
      {
        source: text,
        outcome: text,
        reason: nullable(text),
        total: integer,
        recent: integer,
        latest: nullable(text),
      },
      await tx`
        SELECT source, outcome, failure_reason AS reason, count(*)::int AS total,
               count(*) FILTER (WHERE last_attempted_at >= now() - interval '1 hour')::int AS recent,
               to_char(max(last_attempted_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS latest
        FROM captures WHERE source <> ${COMMON_CRAWL}
        GROUP BY source, outcome, failure_reason
        UNION ALL
        SELECT ${COMMON_CRAWL}::text, status, NULL, count(*)::int,
               count(*) FILTER (WHERE activity >= now() - interval '1 hour')::int,
               to_char(max(activity) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
        FROM (
          SELECT status, greatest(discovered_at, uploaded_at) AS activity
          FROM documents WHERE position('/' in crawl_id) = 0
        ) AS legacy
        GROUP BY status
        ORDER BY 1, 2, 3
      `,
    );
    const collections = rows(
      "source progress",
      {
        source: text,
        tracked: integer,
        completed: integer,
        lastUpdate: text,
        lastCompletion: nullable(text),
      },
      await tx`
        SELECT source, count(*)::int AS tracked, count(completed_at)::int AS completed,
               to_char(max(updated_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS "lastUpdate",
               to_char(max(completed_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS "lastCompletion"
        FROM source_collections WHERE source <> ${COMMON_CRAWL} GROUP BY source
      `,
    );
    const unlisted = rows(
      "unlisted captures",
      { source: text, collection: text, itemKey: text },
      await tx`
        SELECT c.source, c.collection, c.item_key AS "itemKey"
        FROM captures c JOIN source_collections s USING (source, collection)
        WHERE c.source <> ${COMMON_CRAWL} AND c.unlisted AND c.outcome = 'interrupted'
          AND s.completed_at IS NOT NULL
          AND NOT EXISTS (
            SELECT FROM captures settled
            WHERE settled.source = c.source AND settled.collection = c.collection
              AND settled.item_key = c.item_key
              AND settled.outcome IN ('stored', 'duplicate', 'removed')
          )
        ORDER BY 1, 2, 3
      `,
    );
    const deleted = rows(
      "upstream deletions",
      { source: text, itemKey: text, reason: text, documentId: text, public: boolean },
      await tx`
        SELECT DISTINCT u.source, u.item_key AS "itemKey", u.reason, d.id AS "documentId",
               d.visibility = 'public' AS public
        FROM upstream_deletions u
        JOIN captures c ON c.source = u.source AND c.item_key = u.item_key
         AND c.outcome IN ('stored', 'duplicate')
        JOIN documents d ON d.id = c.document_id AND d.status <> 'removed'
        WHERE NOT EXISTS (
          SELECT FROM removals r
          WHERE r.match = 'item' AND r.source = u.source AND r.value = u.item_key
        )
        ORDER BY 1, 2, 4
      `,
    );
    return { outcomes, collections, unlisted, deleted };
  });
}

export async function sourceStatus(url: string) {
  const db = new SQL({ url, max: 1 });
  try {
    const { outcomes, collections, unlisted, deleted } = await snapshot(db);
    return listSources()
      .filter((source) => source.status === "ready")
      .map(({ id }) => {
        const activity = outcomes.filter((row) => row.source === id);
        const progress = collections.find((row) => row.source === id);
        const totals: Record<string, number> = {};
        const lastHour: Record<string, number> = {};
        const failures = [];
        let lastActivity: string | null = null;
        for (const row of activity) {
          totals[row.outcome] = (totals[row.outcome] ?? 0) + row.total;
          lastHour[row.outcome] = (lastHour[row.outcome] ?? 0) + row.recent;
          if (row.latest && (!lastActivity || row.latest > lastActivity)) lastActivity = row.latest;
          if (row.reason)
            failures.push({
              outcome: row.outcome,
              reason: row.reason,
              total: row.total,
              lastHour: row.recent,
            });
        }
        return {
          source: id,
          unit: id === COMMON_CRAWL ? "documents" : "captures",
          lastActivity,
          totals,
          lastHour,
          failures: id === COMMON_CRAWL ? null : failures,
          collections: progress
            ? {
                tracked: progress.tracked,
                completed: progress.completed,
                lastUpdate: progress.lastUpdate,
                lastCompletion: progress.lastCompletion,
              }
            : null,
          unlisted: unlisted
            .filter((row) => row.source === id)
            .map(({ collection, itemKey }) => ({ collection, itemKey })),
          deletedUpstream: deleted
            .filter((row) => row.source === id)
            .map(({ itemKey, reason, documentId, public: isPublic }) => ({
              itemKey,
              reason,
              documentId,
              public: isPublic,
            })),
        };
      });
  } finally {
    await db.close();
  }
}

function counts(values: Record<string, number>) {
  return (
    Object.entries(values)
      .map(([key, n]) => `${n} ${key}`)
      .join(", ") || "none"
  );
}

export async function printSourceStatus(url: string, json: boolean, write: (line: string) => void) {
  const sources = await sourceStatus(url);
  if (json) {
    write(JSON.stringify({ sources }));
    return;
  }
  for (const entry of sources) {
    const { source, unit, lastActivity, totals, lastHour, failures, collections, unlisted } = entry;
    const { deletedUpstream } = entry;
    write(`${source} (${unit})   last activity ${lastActivity ?? "unknown"}`);
    write(`  Total       ${counts(totals)}`);
    write(`  Last hour   ${counts(lastHour)}`);
    if (collections) {
      write(
        `  Completed   ${collections.completed}/${collections.tracked} tracked collections, last update ${collections.lastUpdate}`,
      );
    }
    for (const failure of failures ?? []) {
      write(
        `  ${failure.outcome} ${failure.reason}   ${failure.total} total, ${failure.lastHour} in last hour`,
      );
    }
    if (unlisted.length > 0) {
      write(
        `  Unlisted    ${unlisted.length} interrupted ${unlisted.length === 1 ? "capture" : "captures"} the source no longer lists (--json names them)`,
      );
    }
    if (deletedUpstream.length > 0) {
      const open = deletedUpstream.filter((item) => item.public).length;
      write(
        `  Deleted     ${deletedUpstream.length} stored files the source has since deleted, ${open} of them public (--json names them)`,
      );
    }
  }
}

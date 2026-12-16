import { SQL } from "bun";
import { contextFor, dataverseAdapter, HARVARD } from "@docx-corpus/scraper";
import { ConfigError, loadDatabaseUrl, writeLine } from "@docx-corpus/shared";
import { boolean, nullable, rows, text } from "@docx-corpus/shared/rows";
import { parseFlags } from "../flags";
import { DRY_RUN_STORAGE, splitSource } from "./sources";

const HELP = `
corpus audit dataverse - Compare Harvard Dataverse metadata with saved captures

Usage
  corpus audit dataverse [--json] [--items]

Read DATABASE_URL and walk all license partitions from the beginning.
No file downloads, cursor changes, database writes or publication changes.
New keys have no capture. Only stored and duplicate captures are checked for
changes. A missing listing may have been restricted, filtered or moved during
the scan. It is not proof of deletion. Content changes are signals from size
or MD5. Without two checksums, equal size leaves content unverified.
License and permission counts can overlap with other findings.

Options
  --json    Emit a single JSON report
  --items   Include affected file IDs for review
`;

async function baseline(url: string) {
  const db = new SQL({ url, max: 1 });
  try {
    const saved = rows(
      "Dataverse catalog baseline",
      {
        item_key: text,
        collected: boolean,
        size: nullable(text),
        md5: nullable(text),
        license: nullable(text),
        publishable: boolean,
      },
      await db`
        SELECT DISTINCT ON (item_key) item_key, outcome IN ('stored', 'duplicate') AS collected,
               locator->>'size' AS size, locator->>'md5' AS md5,
               locator->>'license' AS license, publishable
        FROM captures WHERE source = 'dataverse' AND collection = ${HARVARD}
        ORDER BY item_key, (outcome IN ('stored', 'duplicate')) DESC,
                 last_attempted_at DESC NULLS LAST, id DESC
      `,
    );
    return new Map(saved.map((row) => [row.item_key, row]));
  } finally {
    await db.close();
  }
}

interface AuditDeps {
  url?: string;
  context?: Pick<Parameters<typeof contextFor>[1], "http" | "pacer">;
  write?: (line: string) => void;
}

export async function runAudit(
  args: string[],
  { url, context, write = writeLine }: AuditDeps = {},
) {
  const { id, rest } = splitSource(args);
  const flags = parseFlags(rest, HELP, {
    json: { type: "boolean" },
    items: { type: "boolean" },
  });
  if (id !== "dataverse") throw new ConfigError(HELP);
  const saved = await baseline(url ?? loadDatabaseUrl());
  const adapter = dataverseAdapter({ audit: true });
  const ctx = contextFor(adapter, { ...context, storage: DRY_RUN_STORAGE });
  const seen = new Set<string>();
  const counts = {
    listed: 0,
    compared: 0,
    newKeys: 0,
    contentChanged: 0,
    unverified: 0,
    licenseChanged: 0,
    permissionLost: 0,
    permissionGained: 0,
    absent: 0,
  };
  type Finding = Exclude<keyof typeof counts, "listed" | "compared">;
  const items: { itemKey: string; finding: Finding }[] = [];
  const flag = (itemKey: string, finding: Finding) => {
    counts[finding]++;
    if (flags.items) items.push({ itemKey, finding });
  };
  for await (const page of adapter.enumerate(HARVARD, null, ctx)) {
    for (const candidate of page.candidates) {
      const { itemKey, locator } = candidate;
      if (seen.has(itemKey)) throw new Error("Duplicate Dataverse listing. Retry the audit.");
      seen.add(itemKey);
      counts.listed++;
      const before = saved.get(itemKey);
      if (!before) {
        flag(itemKey, "newKeys");
        continue;
      }
      if (!before.collected) continue;
      counts.compared++;
      const sizeChanged = before.size !== null && before.size !== String(locator.size);
      if (sizeChanged || (before.md5 && locator.md5 && before.md5 !== locator.md5)) {
        flag(itemKey, "contentChanged");
      } else if (!before.md5 || !locator.md5) {
        flag(itemKey, "unverified");
      }
      if (before.license !== locator.license) flag(itemKey, "licenseChanged");
      const allowed = adapter.publishable(candidate);
      if (before.publishable !== allowed)
        flag(itemKey, allowed ? "permissionGained" : "permissionLost");
    }
  }
  for (const [key, row] of saved) {
    if (row.collected && !seen.has(key)) flag(key, "absent");
  }
  if (counts.listed === 0 && counts.absent > 0)
    throw new Error("Empty Dataverse catalog. Cannot assess missing listings.");
  if (flags.json) {
    write(JSON.stringify({ source: "dataverse", counts, ...(flags.items ? { items } : {}) }));
    return;
  }
  write(
    "Dataverse metadata audit (read only). Absent listings need review and do not prove deletion.",
  );
  for (const [key, count] of Object.entries(counts)) write(`${key}\t${count}`);
  for (const item of items) write(`${item.finding}\t${item.itemKey}`);
}

import {
  blank,
  CHARS_PER_WORD,
  createDb,
  ConfigError,
  writeLine,
  DEFAULT_MIN_WORDS,
  header,
  keyValue,
  loadDatabaseUrl,
  section,
} from "@docx-corpus/shared";
import { printSourceStatus } from "./source-status";
import { parseFlags } from "../flags";
import { version } from "../../../../package.json";

const HELP = `
corpus status - Show pipeline stats

Usage
  corpus status
  corpus status --sources [--json]

--sources reports current outcomes, last-hour activity and collection progress
from the database. Each capture counts once, by its latest attempt. Common
Crawl uses document status and discovery or upload time because its backfill
writes documents directly. These counts do not indicate worker liveness.
Unlisted captures were interrupted and then left out of the next complete
listing. They are fetched again only if the source lists them again.
Deleted files are stored ones their source has since deleted. Review each,
then run 'corpus takedown --item <source>:<itemKey> --reason <text>', which
only prints what it would remove until you add --delete.
Only tracked collections are counted. Upstream totals are unknown here.
Use 'corpus audit dataverse' to count newly listed keys.

Classification counts unclassified documents with no words as "no text" and
those with fewer than ${DEFAULT_MIN_WORDS} words and ${DEFAULT_MIN_WORDS * CHARS_PER_WORD} characters as "too short":
neither gets a category.

Environment Variables
  DATABASE_URL   PostgreSQL connection string (required)
`;

export async function runStatus(
  args: string[],
  { url, write = writeLine }: { url?: string; write?: (line: string) => void } = {},
) {
  const flags = parseFlags(args, HELP, { sources: { type: "boolean" }, json: { type: "boolean" } });
  if (flags.sources) return printSourceStatus(url ?? loadDatabaseUrl(), flags.json ?? false, write);
  if (flags.json) throw new ConfigError("--json requires --sources.");
  header("docx-corpus", version);

  const db = await createDb(url ?? loadDatabaseUrl());

  try {
    const scrapingStats = await db.getStats();
    section("Scraping");
    let total = 0;
    for (const { status, count } of scrapingStats) {
      keyValue(status ?? "none", count);
      total += count;
    }
    keyValue("total", total);

    const extractionStats = await db.getExtractionStats();
    blank();
    section("Extraction");
    keyValue("extracted", extractionStats.extracted);
    keyValue("pending", extractionStats.pending);
    keyValue("errors", extractionStats.errors);

    const classificationStats = await db.getClassificationStats();
    blank();
    section("Classification (ML)");
    keyValue("classified", classificationStats.classified);
    keyValue("pending", classificationStats.pending);
    keyValue("no text", classificationStats.noText);
    keyValue("too short", classificationStats.tooShort);
    if (Object.keys(classificationStats.byType).length > 0) {
      blank();
      section("By type");
      for (const [type, count] of Object.entries(classificationStats.byType)) {
        keyValue(type, count);
      }
    }
  } finally {
    await db.close();
  }
}

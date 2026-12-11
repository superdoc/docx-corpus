import {
  blank,
  CHARS_PER_WORD,
  createDb,
  DEFAULT_MIN_WORDS,
  header,
  keyValue,
  loadDatabaseUrl,
  section,
} from "@docx-corpus/shared";
import { parseFlags } from "../flags";
import { version } from "../package.json";

const HELP = `
corpus status - Show pipeline stats

Usage
  corpus status

Classification counts unclassified documents with no words as "no text" and
those with fewer than ${DEFAULT_MIN_WORDS} words and ${DEFAULT_MIN_WORDS * CHARS_PER_WORD} characters as "too short";
corpus classify skips both.

Environment Variables
  DATABASE_URL   PostgreSQL connection string (required)
`;

export async function runStatus(args: string[]) {
  parseFlags(args, HELP, {});
  header("docx-corpus", version);

  const db = await createDb(loadDatabaseUrl());

  try {
    // Scraping stats
    const scrapingStats = await db.getStats();
    section("Scraping");
    let total = 0;
    for (const { status, count } of scrapingStats) {
      keyValue(status, count);
      total += count;
    }
    keyValue("total", total);

    // Extraction stats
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

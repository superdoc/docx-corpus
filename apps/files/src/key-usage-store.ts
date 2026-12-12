import type { KeyDayUsage } from "./accounts";
import { type Sql, textColumn } from "./usage-store";

export const FLUSH_INTERVAL_MS = 5 * 60 * 1000;
const KEEP_DAYS = 2;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * One key's downloads per UTC day, in its `KeyCounter` Durable Object. `flushed` is the
 * total last written to Postgres, so only days with new downloads are written again.
 */
export class KeyUsageStore {
  constructor(private readonly sql: Sql) {
    sql.exec(`CREATE TABLE IF NOT EXISTS key_downloads (
      prefix TEXT NOT NULL, day TEXT NOT NULL, downloads INTEGER NOT NULL,
      flushed INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (prefix, day))`);
  }

  record(prefix: string, day: string): number {
    const [row] = this.sql
      .exec(
        `INSERT INTO key_downloads (prefix, day, downloads) VALUES (?, ?, 1)
         ON CONFLICT (prefix, day) DO UPDATE SET downloads = downloads + 1
         RETURNING downloads`,
        prefix,
        day,
      )
      .toArray();
    return Number(row?.downloads ?? 0);
  }

  unflushed(): KeyDayUsage[] {
    return this.sql
      .exec(
        "SELECT prefix, day, downloads FROM key_downloads WHERE downloads > flushed ORDER BY day",
      )
      .toArray()
      .map((row) => ({
        prefix: textColumn(row.prefix),
        day: textColumn(row.day),
        downloads: Number(row.downloads),
      }));
  }

  markFlushed(usage: KeyDayUsage[], now: Date): void {
    for (const { prefix, day, downloads } of usage) {
      this.sql.exec(
        `UPDATE key_downloads SET flushed = MAX(flushed, ?) WHERE prefix = ? AND day = ?`,
        downloads,
        prefix,
        day,
      );
    }
    const oldest = new Date(now.getTime() - KEEP_DAYS * DAY_MS).toISOString().slice(0, 10);
    this.sql.exec("DELETE FROM key_downloads WHERE day < ? AND downloads = flushed", oldest);
  }
}

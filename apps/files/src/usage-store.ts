import {
  CLIENT_KINDS,
  type ClientKind,
  type DayUsage,
  LIMITS,
  RETENTION_DAYS,
  utcDay,
} from "./metering";

type SqlBinding = string | number | null;

export interface Sql {
  exec(
    query: string,
    ...bindings: SqlBinding[]
  ): { toArray(): Record<string, ArrayBuffer | SqlBinding>[] };
}

export function textColumn(value: unknown): string {
  if (typeof value !== "string") throw new Error(`Expected a text column, got ${typeof value}`);
  return value;
}

const CLOSE_DELAY_MS = 5 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export function nextClose(now: Date): Date {
  const midnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const today = midnight + CLOSE_DELAY_MS;
  return new Date(today > now.getTime() ? today : today + DAY_MS);
}

export class UsageStore {
  constructor(private readonly sql: Sql) {
    sql.exec(`CREATE TABLE IF NOT EXISTS client_downloads (
      day TEXT NOT NULL, client TEXT NOT NULL, downloads INTEGER NOT NULL,
      PRIMARY KEY (day, client))`);
    sql.exec(`CREATE TABLE IF NOT EXISTS kind_downloads (
      day TEXT NOT NULL, kind TEXT NOT NULL, downloads INTEGER NOT NULL,
      PRIMARY KEY (day, kind))`);
    sql.exec(`CREATE TABLE IF NOT EXISTS closed_days (
      day TEXT PRIMARY KEY, clients INTEGER NOT NULL, downloads INTEGER NOT NULL)`);
    sql.exec(`CREATE TABLE IF NOT EXISTS closed_limits (
      day TEXT NOT NULL, threshold INTEGER NOT NULL, clients INTEGER NOT NULL,
      excess INTEGER NOT NULL, PRIMARY KEY (day, threshold))`);
  }

  record(day: string, client: string, kind: ClientKind): number {
    if (this.sql.exec("SELECT 1 FROM closed_days WHERE day = ?", day).toArray().length) return 0;
    this.sql.exec(
      `INSERT INTO kind_downloads (day, kind, downloads) VALUES (?, ?, 1)
       ON CONFLICT (day, kind) DO UPDATE SET downloads = downloads + 1`,
      day,
      kind,
    );
    const [row] = this.sql
      .exec(
        `INSERT INTO client_downloads (day, client, downloads) VALUES (?, ?, 1)
         ON CONFLICT (day, client) DO UPDATE SET downloads = downloads + 1
         RETURNING downloads`,
        day,
        client,
      )
      .toArray();
    return Number(row?.downloads ?? 0);
  }

  close(now: Date): void {
    const today = utcDay(now);
    const open = this.sql
      .exec("SELECT DISTINCT day FROM client_downloads WHERE day < ?", today)
      .toArray();
    for (const { day } of open) {
      const usage = this.measure(textColumn(day));
      this.sql.exec(
        "INSERT OR IGNORE INTO closed_days (day, clients, downloads) VALUES (?, ?, ?)",
        usage.day,
        usage.clients,
        usage.downloads,
      );
      for (const { limit, clients, excess } of usage.limits) {
        this.sql.exec(
          `INSERT OR IGNORE INTO closed_limits (day, threshold, clients, excess)
           VALUES (?, ?, ?, ?)`,
          usage.day,
          limit,
          clients,
          excess,
        );
      }
      this.sql.exec("DELETE FROM client_downloads WHERE day = ?", usage.day);
    }
    const oldest = utcDay(new Date(now.getTime() - (RETENTION_DAYS - 1) * DAY_MS));
    for (const table of ["kind_downloads", "closed_days", "closed_limits"]) {
      this.sql.exec(`DELETE FROM ${table} WHERE day < ?`, oldest);
    }
  }

  usage(): DayUsage[] {
    const closed = this.sql
      .exec("SELECT day, clients, downloads FROM closed_days ORDER BY day")
      .toArray();
    const open = this.sql.exec("SELECT DISTINCT day FROM client_downloads ORDER BY day").toArray();
    const closedDays = new Set(closed.map(({ day }) => textColumn(day)));
    const result: DayUsage[] = closed.map((row) => ({
      day: textColumn(row.day),
      clients: Number(row.clients),
      downloads: Number(row.downloads),
      limits: this.sql
        .exec(
          "SELECT threshold, clients, excess FROM closed_limits WHERE day = ?",
          textColumn(row.day),
        )
        .toArray()
        .map((limit) => ({
          limit: Number(limit.threshold),
          clients: Number(limit.clients),
          excess: Number(limit.excess),
        })),
      kinds: this.kinds(textColumn(row.day)),
    }));
    for (const { day } of open) {
      if (!closedDays.has(textColumn(day))) result.push(this.measure(textColumn(day)));
    }
    return result;
  }

  private measure(day: string): DayUsage {
    const [totals] = this.sql
      .exec(
        `SELECT COUNT(*) AS clients, COALESCE(SUM(downloads), 0) AS downloads
         FROM client_downloads WHERE day = ?`,
        day,
      )
      .toArray();
    return {
      day,
      clients: Number(totals?.clients ?? 0),
      downloads: Number(totals?.downloads ?? 0),
      limits: LIMITS.map((limit) => {
        const [row] = this.sql
          .exec(
            `SELECT COUNT(*) AS clients, COALESCE(SUM(downloads - ?), 0) AS excess
             FROM client_downloads WHERE day = ? AND downloads > ?`,
            limit,
            day,
            limit,
          )
          .toArray();
        return { limit, clients: Number(row?.clients ?? 0), excess: Number(row?.excess ?? 0) };
      }),
      kinds: this.kinds(day),
    };
  }

  private kinds(day: string): DayUsage["kinds"] {
    return this.sql
      .exec("SELECT kind, downloads FROM kind_downloads WHERE day = ? ORDER BY kind", day)
      .toArray()
      .flatMap((row) => {
        const kind = CLIENT_KINDS.find((name) => name === row.kind);
        return kind ? [{ kind, downloads: Number(row.downloads) }] : [];
      });
  }
}

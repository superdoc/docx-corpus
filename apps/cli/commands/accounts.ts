import { createDb, type DownloadAccount, loadDatabaseUrl, writeLine } from "@docx-corpus/shared";
import { parseFlags, positiveInt } from "../flags";

const HELP = `
corpus accounts - List the people who signed up for download keys

Usage
  corpus accounts [--days <n>]

Prints one tab-separated row per account from docxcorp.us/keys, newest first:
sign-up date, email, name, company, what they are building and their note,
the date they agreed to be contacted (empty if they didn't), active keys,
downloads in the last <n> UTC days, downloads in total, and the last day a
key was used. Download counts reach the database within about 5 minutes.
Control characters in answers become spaces, and answers that start with
=, +, - or @ get a leading ' so spreadsheets read them as text.

Options
  --days <n>          Window for recent downloads, in days (default: 30)
  --help, -h          Show this help

Environment Variables
  DATABASE_URL        PostgreSQL connection string (required)

Examples
  secretspec run --profile production -- bun run corpus accounts
  secretspec run --profile production -- bun run corpus accounts --days 7
`;

export interface AccountsDeps {
  openDb: () => Promise<{
    getDownloadAccounts(days: number): Promise<DownloadAccount[]>;
    close(): Promise<void>;
  }>;
  log: (line: string) => void;
}

const defaultDeps: AccountsDeps = {
  openDb: () => createDb(loadDatabaseUrl()),
  log: (line) => writeLine(line),
};

/**
 * Turns control characters into spaces, so answers can't split rows or send escape
 * sequences to a terminal, and starts formula-like answers with ' so sheets read text.
 */
function cell(value: string | number | null): string {
  if (value === null) return "";
  if (typeof value === "number") return String(value);
  const text = value.replace(/\p{Cc}+/gu, " ");
  return /^[=+\-@]/.test(text) ? `'${text}` : text;
}

export async function runAccounts(args: string[], deps: AccountsDeps = defaultDeps) {
  const flags = parseFlags(args, HELP, { days: { type: "string" } });
  const days = positiveInt(flags.days, "--days") ?? 30;
  const db = await deps.openDb();
  try {
    const accounts = await db.getDownloadAccounts(days);
    deps.log(
      [
        "SIGNED UP",
        "EMAIL",
        "NAME",
        "COMPANY",
        "BUILDING",
        "NOTE",
        "CONTACT OK SINCE",
        "ACTIVE KEYS",
        `DOWNLOADS ${days}D`,
        "DOWNLOADS",
        "LAST USED",
      ].join("\t"),
    );
    for (const account of accounts) {
      deps.log(
        [
          account.created_on,
          account.email,
          account.name,
          account.company,
          account.building,
          account.building_note,
          account.contact_opt_in_on,
          account.active_keys,
          account.downloads_recent,
          account.downloads_total,
          account.last_used_on,
        ]
          .map(cell)
          .join("\t"),
      );
    }
    if (accounts.length === 0) deps.log("No accounts yet.");
  } finally {
    await db.close();
  }
}

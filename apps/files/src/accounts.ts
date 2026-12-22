import { TERMS_VERSION } from "@docx-corpus/shared/api-contract";

export type QueryFn = (text: string, params?: unknown[]) => Promise<Record<string, unknown>[]>;
export type TransactionFn = (
  statements: { text: string; params: unknown[] }[],
) => Promise<Record<string, unknown>[][]>;

export const BUILDING_CHOICES = [
  "editor_or_renderer",
  "document_ai_or_agent",
  "research_or_ml",
  "internal_tooling",
  "other",
] as const;
export type Building = (typeof BUILDING_CHOICES)[number];

export const MAX_ACTIVE_KEYS = 5;
const LIMIT_DAYS = 30;

export interface AccountAnswers {
  name: string | null;
  company: string | null;
  building: Building;
  buildingNote: string | null;
  contactOptIn: boolean;
  termsAccepted: boolean;
}

export interface Account extends AccountAnswers {
  email: string;
  createdAt: string;
}

export interface KeySummary {
  prefix: string;
  createdAt: string;
  lastUsedOn: string | null;
  revokedAt: string | null;
}

export type CreateKeyResult =
  | { ok: true; key: KeySummary }
  | { ok: false; reason: "no_account" | "terms_not_accepted" | "too_many_keys" };

export interface AccountStore {
  account(userId: string): Promise<Account | null>;
  keys(userId: string): Promise<KeySummary[]>;
  activeKey(userId: string): Promise<string | null>;
  saveAccount(userId: string, email: string, answers: AccountAnswers): Promise<Account>;
  createKey(userId: string, prefix: string, keyHash: string): Promise<CreateKeyResult>;
  revokeKey(userId: string, prefix: string): Promise<{ keyHash: string } | null>;
}

export interface ActiveKey {
  prefix: string;
  accountDownloads: number;
  downloadLimit: number | null;
}

export interface KeyDirectory {
  findByHash(keyHash: string): Promise<ActiveKey | null>;
  findByPrefix(prefix: string): Promise<ActiveKey | null>;
}

export interface KeyDayUsage {
  prefix: string;
  day: string;
  downloads: number;
}

const ISO = (column: string) =>
  `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`;

const ACCOUNT_COLUMNS = `email, name, company, building, building_note,
  contact_opt_in_at IS NOT NULL AS contact_opt_in,
  terms_version IS NOT DISTINCT FROM '${TERMS_VERSION}' AS terms_accepted, ${ISO("created_at")} AS created_at`;

const KEY_COLUMNS = `prefix, ${ISO("created_at")} AS created_at,
  last_used_on::text AS last_used_on, ${ISO("revoked_at")} AS revoked_at`;

function text(row: Record<string, unknown>, column: string): string {
  const value = row[column];
  if (typeof value !== "string") throw new Error(`Expected "${column}" to be text`);
  return value;
}

function nullableText(row: Record<string, unknown>, column: string): string | null {
  return row[column] === null ? null : text(row, column);
}

function count(row: Record<string, unknown>, column: string): number {
  const value = row[column];
  if (typeof value !== "number") throw new Error(`Expected "${column}" to be a number`);
  return value;
}

function toAccount(row: Record<string, unknown>): Account {
  return {
    email: text(row, "email"),
    name: nullableText(row, "name"),
    company: nullableText(row, "company"),
    building: BUILDING_CHOICES.find((choice) => choice === row.building) ?? "other",
    buildingNote: nullableText(row, "building_note"),
    contactOptIn: row.contact_opt_in === true,
    termsAccepted: row.terms_accepted === true,
    createdAt: text(row, "created_at"),
  };
}

function toKey(row: Record<string, unknown>): KeySummary {
  return {
    prefix: text(row, "prefix"),
    createdAt: text(row, "created_at"),
    lastUsedOn: nullableText(row, "last_used_on"),
    revokedAt: nullableText(row, "revoked_at"),
  };
}

export function createAccountStore(query: QueryFn, transaction: TransactionFn): AccountStore {
  return {
    async account(userId) {
      const [row] = await query(
        `SELECT ${ACCOUNT_COLUMNS} FROM download_accounts WHERE clerk_user_id = $1`,
        [userId],
      );
      return row ? toAccount(row) : null;
    },

    async keys(userId) {
      const rows = await query(
        `SELECT ${KEY_COLUMNS} FROM download_keys WHERE clerk_user_id = $1
         ORDER BY revoked_at IS NOT NULL, created_at DESC`,
        [userId],
      );
      return rows.map(toKey);
    },

    async activeKey(userId) {
      const [row] = await query(
        `SELECT prefix FROM download_keys WHERE clerk_user_id = $1 AND revoked_at IS NULL
         ORDER BY created_at DESC, prefix LIMIT 1`,
        [userId],
      );
      return row ? text(row, "prefix") : null;
    },

    async saveAccount(userId, email, answers) {
      const [row] = await query(
        `INSERT INTO download_accounts AS a
           (clerk_user_id, email, name, company, building, building_note, contact_opt_in_at,
            terms_version, terms_accepted_at)
         VALUES ($1, $2, $3, $4, $5, $6, CASE WHEN $7::boolean THEN NOW() END,
                 CASE WHEN $8::boolean THEN $9::text END, CASE WHEN $8::boolean THEN NOW() END)
         ON CONFLICT (clerk_user_id) DO UPDATE SET
           email = EXCLUDED.email, name = EXCLUDED.name, company = EXCLUDED.company,
           building = EXCLUDED.building, building_note = EXCLUDED.building_note,
           contact_opt_in_at = CASE WHEN $7::boolean
             THEN COALESCE(a.contact_opt_in_at, NOW()) END,
           terms_version = COALESCE(EXCLUDED.terms_version, a.terms_version),
           terms_accepted_at = CASE WHEN a.terms_version = EXCLUDED.terms_version
             THEN a.terms_accepted_at
             ELSE COALESCE(EXCLUDED.terms_accepted_at, a.terms_accepted_at) END,
           updated_at = NOW()
         RETURNING ${ACCOUNT_COLUMNS}`,
        [
          userId,
          email,
          answers.name,
          answers.company,
          answers.building,
          answers.buildingNote,
          answers.contactOptIn,
          answers.termsAccepted,
          TERMS_VERSION,
        ],
      );
      if (!row) throw new Error("Saving the account returned no row");
      return toAccount(row);
    },

    async createKey(userId, prefix, keyHash) {
      const [accounts = [], inserted = []] = await transaction([
        {
          text: `SELECT ${ACCOUNT_COLUMNS} FROM download_accounts
                 WHERE clerk_user_id = $1 FOR NO KEY UPDATE`,
          params: [userId],
        },
        {
          text: `INSERT INTO download_keys (prefix, key_hash, clerk_user_id)
                 SELECT $1, $2, $3
                 WHERE EXISTS (SELECT 1 FROM download_accounts
                               WHERE clerk_user_id = $3 AND terms_version = $5)
                   AND (SELECT COUNT(*) FROM download_keys
                        WHERE clerk_user_id = $3 AND revoked_at IS NULL) < $4
                 RETURNING ${KEY_COLUMNS}`,
          params: [prefix, keyHash, userId, MAX_ACTIVE_KEYS, TERMS_VERSION],
        },
      ]);
      const [row] = inserted;
      if (row) return { ok: true, key: toKey(row) };
      const [account] = accounts;
      if (!account) return { ok: false, reason: "no_account" };
      if (!toAccount(account).termsAccepted) return { ok: false, reason: "terms_not_accepted" };
      return { ok: false, reason: "too_many_keys" };
    },

    async revokeKey(userId, prefix) {
      const [row] = await query(
        `UPDATE download_keys SET revoked_at = COALESCE(revoked_at, NOW())
         WHERE prefix = $1 AND clerk_user_id = $2
         RETURNING key_hash`,
        [prefix, userId],
      );
      return row ? { keyHash: text(row, "key_hash") } : null;
    },
  };
}

const ACTIVE_KEY = `
  SELECT k.prefix, a.download_limit,
         (SELECT COALESCE(SUM(u.downloads), 0)::float8
          FROM download_keys every_key JOIN download_key_usage u ON u.key_prefix = every_key.prefix
          WHERE every_key.clerk_user_id = k.clerk_user_id
            AND u.day > (NOW() AT TIME ZONE 'UTC')::date - ${LIMIT_DAYS}) AS account_downloads
  FROM download_keys k JOIN download_accounts a ON a.clerk_user_id = k.clerk_user_id
  WHERE k.revoked_at IS NULL`;

function toActiveKey(row: Record<string, unknown>): ActiveKey {
  return {
    prefix: text(row, "prefix"),
    accountDownloads: count(row, "account_downloads"),
    downloadLimit: row.download_limit === null ? null : count(row, "download_limit"),
  };
}

export function createKeyDirectory(query: QueryFn): KeyDirectory {
  return {
    async findByHash(keyHash) {
      const [row] = await query(`${ACTIVE_KEY} AND k.key_hash = $1`, [keyHash]);
      return row ? toActiveKey(row) : null;
    },
    async findByPrefix(prefix) {
      const [row] = await query(`${ACTIVE_KEY} AND k.prefix = $1`, [prefix]);
      return row ? toActiveKey(row) : null;
    },
  };
}

export async function writeKeyUsage(query: QueryFn, usage: KeyDayUsage[]): Promise<void> {
  if (usage.length === 0) return;
  const params: unknown[] = [];
  const values = usage.map(({ prefix, day, downloads }) => {
    params.push(prefix, day, downloads);
    const at = params.length;
    return `($${at - 2}, $${at - 1}::date, $${at}::integer)`;
  });
  await query(
    `WITH usage (key_prefix, day, downloads) AS (VALUES ${values.join(", ")}),
     written AS (
       INSERT INTO download_key_usage AS u (key_prefix, day, downloads)
       SELECT usage.key_prefix, usage.day, usage.downloads
       FROM usage JOIN download_keys k ON k.prefix = usage.key_prefix
       ON CONFLICT (key_prefix, day) DO UPDATE
         SET downloads = GREATEST(u.downloads, EXCLUDED.downloads)
       RETURNING key_prefix
     )
     UPDATE download_keys k SET last_used_on = GREATEST(k.last_used_on, latest.day)
     FROM (SELECT key_prefix, MAX(day) AS day FROM usage GROUP BY key_prefix) latest
     WHERE k.prefix = latest.key_prefix`,
    params,
  );
}

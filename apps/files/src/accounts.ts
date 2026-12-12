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

export interface AccountAnswers {
  name: string | null;
  company: string | null;
  building: Building;
  buildingNote: string | null;
  contactOptIn: boolean;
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
  | { ok: false; reason: "no_account" | "too_many_keys" };

export interface AccountStore {
  account(userId: string): Promise<Account | null>;
  keys(userId: string): Promise<KeySummary[]>;
  saveAccount(userId: string, email: string, answers: AccountAnswers): Promise<Account>;
  createKey(userId: string, prefix: string, keyHash: string): Promise<CreateKeyResult>;
  revokeKey(userId: string, prefix: string): Promise<{ keyHash: string } | null>;
}

export interface KeyDirectory {
  prefixForHash(keyHash: string): Promise<string | null>;
  isActive(prefix: string): Promise<boolean>;
}

export interface KeyDayUsage {
  prefix: string;
  day: string;
  downloads: number;
}

const ISO = (column: string) =>
  `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`;

const ACCOUNT_COLUMNS = `email, name, company, building, building_note,
  contact_opt_in_at IS NOT NULL AS contact_opt_in, ${ISO("created_at")} AS created_at`;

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

function toAccount(row: Record<string, unknown>): Account {
  return {
    email: text(row, "email"),
    name: nullableText(row, "name"),
    company: nullableText(row, "company"),
    building: BUILDING_CHOICES.find((choice) => choice === row.building) ?? "other",
    buildingNote: nullableText(row, "building_note"),
    contactOptIn: row.contact_opt_in === true,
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

    async saveAccount(userId, email, answers) {
      const [row] = await query(
        `INSERT INTO download_accounts AS a
           (clerk_user_id, email, name, company, building, building_note, contact_opt_in_at)
         VALUES ($1, $2, $3, $4, $5, $6, CASE WHEN $7::boolean THEN NOW() END)
         ON CONFLICT (clerk_user_id) DO UPDATE SET
           email = EXCLUDED.email, name = EXCLUDED.name, company = EXCLUDED.company,
           building = EXCLUDED.building, building_note = EXCLUDED.building_note,
           contact_opt_in_at = CASE WHEN $7::boolean
             THEN COALESCE(a.contact_opt_in_at, NOW()) END,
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
        ],
      );
      if (!row) throw new Error("Saving the account returned no row");
      return toAccount(row);
    },

    async createKey(userId, prefix, keyHash) {
      // Locking the account row first makes concurrent creates wait, and the count then
      // runs with a new snapshot that sees the keys they added.
      const [account = [], inserted = []] = await transaction([
        {
          text: "SELECT 1 FROM download_accounts WHERE clerk_user_id = $1 FOR NO KEY UPDATE",
          params: [userId],
        },
        {
          text: `INSERT INTO download_keys (prefix, key_hash, clerk_user_id)
                 SELECT $1, $2, $3
                 WHERE EXISTS (SELECT 1 FROM download_accounts WHERE clerk_user_id = $3)
                   AND (SELECT COUNT(*) FROM download_keys
                        WHERE clerk_user_id = $3 AND revoked_at IS NULL) < $4
                 RETURNING ${KEY_COLUMNS}`,
          params: [prefix, keyHash, userId, MAX_ACTIVE_KEYS],
        },
      ]);
      const [row] = inserted;
      if (row) return { ok: true, key: toKey(row) };
      return { ok: false, reason: account.length > 0 ? "too_many_keys" : "no_account" };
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

export function createKeyDirectory(query: QueryFn): KeyDirectory {
  return {
    async prefixForHash(keyHash) {
      const [row] = await query(
        "SELECT prefix FROM download_keys WHERE key_hash = $1 AND revoked_at IS NULL",
        [keyHash],
      );
      return row ? text(row, "prefix") : null;
    },
    async isActive(prefix) {
      const [row] = await query(
        "SELECT 1 FROM download_keys WHERE prefix = $1 AND revoked_at IS NULL",
        [prefix],
      );
      return row !== undefined;
    },
  };
}

/**
 * Writes each key's running total for a day; a total never goes down, so a retry is safe.
 * Totals for a key that is no longer in download_keys are dropped, so they can't block the rest.
 */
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

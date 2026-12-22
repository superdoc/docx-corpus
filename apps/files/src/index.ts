import { DurableObject } from "cloudflare:workers";
import { ACCOUNT_30_DAY_LIMIT, importSigningKey } from "@docx-corpus/shared/download-keys";
import { routeLocalNeon } from "@docx-corpus/shared/neon";
import { logWorkerError } from "@docx-corpus/shared/worker-log";
import { neon, neonConfig } from "@neondatabase/serverless";
import {
  createAccountStore,
  createKeyDirectory,
  type KeyDirectory,
  type QueryFn,
  type TransactionFn,
  writeKeyUsage,
} from "./accounts";
import { createClerkAuth } from "./clerk";
import { handleRequest } from "./handler";
import { createKeyAccess, type KeyAccess } from "./key-access";
import { FLUSH_INTERVAL_MS, KeyUsageStore } from "./key-usage-store";
import { handleKeysApi } from "./keys-api";
import { type ClientKind, createMeter, type DayUsage } from "./metering";
import { nextClose, UsageStore } from "./usage-store";

routeLocalNeon(neonConfig);

interface Env {
  DOCUMENTS: R2Bucket;
  USAGE: DurableObjectNamespace<UsageCounter>;
  KEY_USAGE: DurableObjectNamespace<KeyCounter>;
  METER_SECRET?: string;
  USAGE_TOKEN?: string;
  ANON_DAILY_LIMIT?: string;
  ACCOUNT_30_DAY_LIMIT?: string;
  FILES_DATABASE_URL?: string;
  URL_SIGNING_SECRET?: string;
  CLERK_SECRET_KEY?: string;
  CLERK_PUBLISHABLE_KEY?: string;
}

export class UsageCounter extends DurableObject<Env> {
  private readonly store: UsageStore;
  private alarmChecked = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.store = new UsageStore(ctx.storage.sql);
  }

  async record(day: string, client: string, kind: ClientKind): Promise<number> {
    if (!this.alarmChecked) {
      if ((await this.ctx.storage.getAlarm()) === null) {
        await this.ctx.storage.setAlarm(nextClose(new Date()));
      }
      this.alarmChecked = true;
    }
    return this.store.record(day, client, kind);
  }

  usage(): DayUsage[] {
    return this.store.usage();
  }

  override async alarm(): Promise<void> {
    try {
      this.store.close(new Date());
      await this.ctx.storage.setAlarm(nextClose(new Date()));
    } catch (error) {
      this.alarmChecked = false;
      throw error;
    }
  }
}

export class KeyCounter extends DurableObject<Env> {
  private readonly store: KeyUsageStore;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.store = new KeyUsageStore(ctx.storage.sql);
  }

  async record(prefix: string, day: string): Promise<void> {
    this.store.record(prefix, day);
    if ((await this.ctx.storage.getAlarm()) === null) {
      await this.ctx.storage.setAlarm(Date.now() + FLUSH_INTERVAL_MS);
    }
  }

  override async alarm(): Promise<void> {
    const usage = this.store.unflushed();
    if (usage.length === 0) return;
    try {
      if (!this.env.FILES_DATABASE_URL) throw new Error("FILES_DATABASE_URL is not set");
      await writeKeyUsage(database(this.env.FILES_DATABASE_URL), usage);
      this.store.markFlushed(usage, new Date());
    } catch (error) {
      logWorkerError("Writing key usage failed:", error instanceof Error ? error.message : error);
      await this.ctx.storage.setAlarm(Date.now() + FLUSH_INTERVAL_MS);
    }
  }
}

function database(url: string): QueryFn {
  const sql = neon(url);
  return (text, params) => sql.query(text, params);
}

function transactions(url: string): TransactionFn {
  const sql = neon(url);
  return (statements) =>
    sql.transaction(statements.map(({ text, params }) => sql.query(text, params)));
}

const unavailable: KeyDirectory = {
  findByHash: () => Promise.reject(new Error("FILES_DATABASE_URL is not set")),
  findByPrefix: () => Promise.reject(new Error("FILES_DATABASE_URL is not set")),
};

const DEFAULT_ANON_DAILY_LIMIT = 100;

function limitFrom(value: string | undefined, fallback: number): number {
  if (!value?.trim()) return fallback;
  const limit = Number(value);
  return Number.isInteger(limit) && limit >= 0 ? limit : fallback;
}

let keyAccess: { url: string | undefined; access: KeyAccess } | undefined;
let signing: { secret: string; key: Promise<CryptoKey> } | undefined;

function keyAccessFor(env: Env): KeyAccess {
  const url = env.FILES_DATABASE_URL;
  if (keyAccess && keyAccess.url === url) return keyAccess.access;
  const directory = url ? createKeyDirectory(database(url)) : unavailable;
  const access = createKeyAccess(directory, Date.now);
  keyAccess = { url, access };
  return access;
}

function signingKeyFor(env: Env): Promise<CryptoKey> | undefined {
  const secret = env.URL_SIGNING_SECRET;
  if (!secret) return undefined;
  if (signing?.secret !== secret) signing = { secret, key: importSigningKey(secret) };
  return signing.key;
}

export default {
  fetch(request, env, ctx) {
    const meter = createMeter(env.METER_SECRET, (index) => {
      const stub = env.USAGE.get(env.USAGE.idFromName(`shard-${index}`));
      return {
        record: (day, client, kind) => stub.record(day, client, kind),
        usage: () => stub.usage(),
      };
    });
    const keys = keyAccessFor(env);
    const signingKey = signingKeyFor(env);
    const now = () => new Date();
    return handleRequest(request, {
      bucket: env.DOCUMENTS,
      meter,
      keys,
      keyUsage: {
        record: (prefix, day) =>
          env.KEY_USAGE.get(env.KEY_USAGE.idFromName(prefix)).record(prefix, day),
      },
      signingKey,
      keysApi: (apiRequest) => {
        const clerk =
          env.CLERK_SECRET_KEY && env.CLERK_PUBLISHABLE_KEY
            ? createClerkAuth({
                secretKey: env.CLERK_SECRET_KEY,
                publishableKey: env.CLERK_PUBLISHABLE_KEY,
              })
            : undefined;
        return handleKeysApi(apiRequest, {
          authenticate: clerk && ((authRequest) => clerk.authenticate(authRequest)),
          lookupUser: (userId) => {
            if (!clerk) throw new Error("Clerk is not configured");
            return clerk.lookupUser(userId);
          },
          accounts: env.FILES_DATABASE_URL
            ? createAccountStore(
                database(env.FILES_DATABASE_URL),
                transactions(env.FILES_DATABASE_URL),
              )
            : undefined,
          keyAccess: keys,
          signingKey,
          now,
        });
      },
      anonymousLimit: limitFrom(env.ANON_DAILY_LIMIT, DEFAULT_ANON_DAILY_LIMIT),
      accountLimit: limitFrom(env.ACCOUNT_30_DAY_LIMIT, ACCOUNT_30_DAY_LIMIT),
      usageToken: env.USAGE_TOKEN,
      now,
      waitUntil: (promise) => ctx.waitUntil(promise),
    });
  },
} satisfies ExportedHandler<Env>;

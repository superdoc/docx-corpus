import { ConfigError, loadDatabaseUrl, loadR2Config, type R2Config } from "@docx-corpus/shared";

export interface Config {
  crawl: {
    id: string;
    concurrency: number;
    rateLimitRps: number;
    maxRps: number;
    minRps: number;
    timeoutMs: number;
  };
  storage: {
    localPath: string;
  };
  database: {
    url: string;
  };
  r2: R2Config | null;
}

type Env = Record<string, string | undefined>;

const MAX_TIMEOUT_MS = 2_147_483_647;

export function positiveIntEnv(
  env: Env,
  name: string,
  fallback: number,
  max = Number.POSITIVE_INFINITY,
): number {
  const value = env[name];
  if (value === undefined || value === "") return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) {
    throw new ConfigError(`${name} must be a positive integer, got "${value}"`);
  }
  if (n > max) throw new ConfigError(`${name} must be at most ${max}, got "${value}"`);
  return n;
}

export function loadConfig(): Config {
  const env = process.env;
  return {
    crawl: {
      id: env.CRAWL_ID || "",
      concurrency: positiveIntEnv(env, "CONCURRENCY", 1),
      rateLimitRps: positiveIntEnv(env, "RATE_LIMIT_RPS", 2),
      maxRps: positiveIntEnv(env, "MAX_RPS", 5),
      minRps: positiveIntEnv(env, "MIN_RPS", 1),
      timeoutMs: positiveIntEnv(env, "TIMEOUT_MS", 45000, MAX_TIMEOUT_MS),
    },
    storage: {
      localPath: env.STORAGE_PATH || "./corpus",
    },
    database: {
      url: loadDatabaseUrl(),
    },
    r2: loadR2Config(),
  };
}

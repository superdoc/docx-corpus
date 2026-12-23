import {
  ConfigError,
  loadDatabaseUrl,
  loadR2Config,
  positiveInt,
  type R2Config,
} from "@docx-corpus/shared";
import { isCrawlId } from "./commoncrawl/cdx-filter-protocol";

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

const MAX_TIMEOUT_MS = 2_147_483_647;

export function loadConfig(): Config {
  const env = process.env;
  const positiveIntEnv = (name: string, fallback: number, max?: number): number =>
    positiveInt(env[name] || undefined, name, max) ?? fallback;
  const crawlId = env.CRAWL_ID || "";
  if (crawlId && !isCrawlId(crawlId)) {
    throw new ConfigError(`CRAWL_ID got an invalid crawl ID "${crawlId}"`);
  }
  return {
    crawl: {
      id: crawlId,
      concurrency: positiveIntEnv("CONCURRENCY", 1),
      rateLimitRps: positiveIntEnv("RATE_LIMIT_RPS", 2),
      maxRps: positiveIntEnv("MAX_RPS", 5),
      minRps: positiveIntEnv("MIN_RPS", 1),
      timeoutMs: positiveIntEnv("TIMEOUT_MS", 45000, MAX_TIMEOUT_MS),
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

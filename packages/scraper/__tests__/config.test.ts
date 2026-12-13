import { afterEach, describe, expect, test } from "bun:test";
import { ConfigError } from "@docx-corpus/shared";
import { loadConfig, positiveIntEnv } from "../config";

describe("positiveIntEnv", () => {
  test("uses the default when the variable is unset or empty", () => {
    expect(positiveIntEnv({}, "CONCURRENCY", 3)).toBe(3);
    expect(positiveIntEnv({ CONCURRENCY: "" }, "CONCURRENCY", 3)).toBe(3);
  });

  test("reads a positive integer", () => {
    expect(positiveIntEnv({ CONCURRENCY: "8" }, "CONCURRENCY", 1)).toBe(8);
  });

  test.each(["0", "-1", "1.5", "abc", "8 workers", "Infinity"])(
    "rejects %p with an error that names the variable",
    (value) => {
      expect(() => positiveIntEnv({ TIMEOUT_MS: value }, "TIMEOUT_MS", 45000)).toThrow(
        new ConfigError(`TIMEOUT_MS must be a positive integer, got "${value}"`),
      );
    },
  );

  test("rejects a value above the maximum it is given", () => {
    expect(positiveIntEnv({ CONCURRENCY: "8" }, "CONCURRENCY", 1, 8)).toBe(8);
    expect(() => positiveIntEnv({ CONCURRENCY: "9" }, "CONCURRENCY", 1, 8)).toThrow(
      new ConfigError('CONCURRENCY must be at most 8, got "9"'),
    );
  });
});

describe("loadConfig", () => {
  const NAMES = [
    "DATABASE_URL",
    "CRAWL_ID",
    "CONCURRENCY",
    "RATE_LIMIT_RPS",
    "MAX_RPS",
    "MIN_RPS",
    "TIMEOUT_MS",
  ];
  const saved = new Map(NAMES.map((name) => [name, process.env[name]]));
  afterEach(() => {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  function setEnv(values: Record<string, string>) {
    for (const name of NAMES) delete process.env[name];
    Object.assign(process.env, { DATABASE_URL: "postgres://unused" }, values);
  }

  test("defaults every crawl setting that is not set", () => {
    setEnv({});
    expect(loadConfig().crawl).toEqual({
      id: "",
      concurrency: 1,
      rateLimitRps: 2,
      maxRps: 5,
      minRps: 1,
      timeoutMs: 45000,
    });
  });

  test("reads the crawl settings that are set", () => {
    setEnv({
      CONCURRENCY: "4",
      RATE_LIMIT_RPS: "3",
      MAX_RPS: "9",
      MIN_RPS: "2",
      TIMEOUT_MS: "60000",
    });
    expect(loadConfig().crawl).toMatchObject({
      concurrency: 4,
      rateLimitRps: 3,
      maxRps: 9,
      minRps: 2,
      timeoutMs: 60000,
    });
  });

  test("fails at load on a value it used to replace with the default", () => {
    setEnv({ RATE_LIMIT_RPS: "0" });
    expect(() => loadConfig()).toThrow(ConfigError);
    setEnv({ CONCURRENCY: "two" });
    expect(() => loadConfig()).toThrow('CONCURRENCY must be a positive integer, got "two"');
  });

  test("rejects a TIMEOUT_MS too long for a timer, which would fire at once", () => {
    setEnv({ TIMEOUT_MS: "2147483647" });
    expect(loadConfig().crawl.timeoutMs).toBe(2147483647);
    setEnv({ TIMEOUT_MS: "2147483648" });
    expect(() => loadConfig()).toThrow(
      new ConfigError('TIMEOUT_MS must be at most 2147483647, got "2147483648"'),
    );
  });
});

import { expect, test } from "bun:test";
import { ConfigError, positiveInt } from "./config";

test("positiveInt parses a positive integer and passes through an absent value", () => {
  expect(positiveInt("50", "--batch")).toBe(50);
  expect(positiveInt(undefined, "--batch")).toBeUndefined();
});

test.each(["", "0", "-1", "1.5", "abc", "8 workers", "Infinity"])(
  "positiveInt rejects %p with an error that names the setting",
  (value) => {
    expect(() => positiveInt(value, "TIMEOUT_MS")).toThrow(
      new ConfigError(`TIMEOUT_MS must be a positive integer, got "${value}"`),
    );
  },
);

test("positiveInt rejects a value above the maximum it is given", () => {
  expect(positiveInt("8", "CONCURRENCY", 8)).toBe(8);
  expect(() => positiveInt("9", "CONCURRENCY", 8)).toThrow(
    new ConfigError('CONCURRENCY must be at most 8, got "9"'),
  );
});

import { type ParseArgsOptionsConfig, parseArgs } from "node:util";
import { ConfigError, writeLine } from "@docx-corpus/shared";

export function parseFlags<T extends ParseArgsOptionsConfig>(
  args: string[],
  help: string,
  options: T,
) {
  if (args.includes("--help") || args.includes("-h")) {
    writeLine(help);
    process.exit(0);
  }
  try {
    return parseArgs({ args, options }).values;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new ConfigError(message.replace(/\s*\n\s*/g, " "));
  }
}

export function positiveInt(value: string | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) {
    throw new ConfigError(`${name} must be a positive integer, got "${value}"`);
  }
  return n;
}

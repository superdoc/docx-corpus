export function writeLine(text = "") {
  console.log(text);
}

export function writeErrorLine(text: string) {
  console.error(text);
}

export function header(name: string, version: string) {
  writeLine(`\n${name} v${version}\n`);
}

export function section(title: string) {
  writeLine(title);
}

export function keyValue(key: string, value: string | number) {
  writeLine(`  ${key.padEnd(10)} ${value}`);
}

export function blank() {
  writeLine();
}

function progressBar(current: number, total: number, width = 20): string {
  const ratio = total > 0 ? Math.min(current / total, 1) : 0;
  const filled = Math.round(ratio * width);
  const empty = width - filled;
  return "━".repeat(filled) + "░".repeat(empty);
}

export interface ProgressOutput {
  isTTY?: boolean;
  write(text: string): unknown;
}

export const PLAIN_PROGRESS_INTERVAL_MS = 60_000;

const lastPlainProgress = new WeakMap<ProgressOutput, number>();

export function clearLines(count: number, out: ProgressOutput = process.stdout) {
  if (!out.isTTY) return;
  for (let i = 0; i < count; i++) {
    out.write("\x1b[2K");
    if (i < count - 1) {
      out.write("\x1b[1A");
    }
  }
  out.write("\r");
}

export function writeMultiLineProgress(
  lines: string[],
  prevLineCount: number,
  out: ProgressOutput = process.stdout,
  now = Date.now(),
) {
  if (!out.isTTY) {
    const last = lastPlainProgress.get(out);
    if (last === undefined || now - last >= PLAIN_PROGRESS_INTERVAL_MS) {
      lastPlainProgress.set(out, now);
      out.write(`${lines.join("\n")}\n`);
    }
    return 0;
  }
  clearLines(prevLineCount, out);
  out.write(lines.join("\n"));
  return lines.length;
}

export function formatDuration(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  const remainingSeconds = seconds % 60;

  if (minutes > 0) {
    return `${minutes}m ${remainingSeconds}s`;
  }
  return `${seconds}s`;
}

export interface ProgressStats {
  saved: number;
  total: number;
  docsPerSec: number;
  currentRps?: number;
  discovered?: number;
  skipped?: number;
  failed?: number;
  retried?: number;
  elapsedMs: number;
}

export function formatProgress(stats: ProgressStats): string[] {
  const { saved, total, docsPerSec, currentRps, discovered, skipped, failed, retried, elapsedMs } =
    stats;

  const lines: string[] = [];

  if (total === Infinity) {
    lines.push(
      `━━━━━━━━━━━━━━━━━━━━ ${saved} saved${discovered ? ` (${discovered} scanned)` : ""}`,
    );
  } else {
    const bar = progressBar(saved, total);
    const pct = total > 0 ? ((saved / total) * 100).toFixed(1) : "0.0";
    lines.push(`${bar} ${saved}/${total} (${pct}%)`);
  }

  const metrics: string[] = [];
  if (currentRps !== undefined && currentRps > 0) {
    metrics.push(`${docsPerSec.toFixed(1)}/s @ ${currentRps} RPS`);
  } else {
    metrics.push(`${docsPerSec.toFixed(1)}/s`);
  }
  if (skipped !== undefined && skipped > 0) metrics.push(`${skipped} dup`);
  if (failed !== undefined && failed > 0) metrics.push(`${failed} fail`);
  if (retried !== undefined && retried > 0) metrics.push(`${retried} retried`);
  metrics.push(formatDuration(elapsedMs));

  lines.push(metrics.join(" · "));

  return lines;
}

export function logError(message: string) {
  const now = new Date();
  const time = now.toLocaleTimeString("en-US", { hour12: false });
  writeLine(`[${time}] ${message}`);
}

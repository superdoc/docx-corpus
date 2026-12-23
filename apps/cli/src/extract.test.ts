import { describe, expect, test } from "bun:test";
import { IncompleteExtractionError } from "@docx-corpus/extractor";
import { ConfigError } from "@docx-corpus/shared";
import { runExtract, WATCH_PAUSE_MS, type WatchDeps, watchExtraction } from "./commands/extract";

const START = Date.parse("2026-12-13T00:00:00.000Z");

class Exited extends Error {
  constructor(readonly code: number) {
    super(`exited with ${code}`);
  }
}

function harness(runs: (() => Promise<void>)[], { stopAfterPauses = 2 } = {}) {
  const events: string[] = [];
  const lines: string[] = [];
  let clock = START;
  let pauses = 0;
  let stopSignal: (() => void) | undefined;
  const sendStopSignal = () => {
    events.push("signal");
    if (!stopSignal) throw new Error("no stop signal handler");
    stopSignal();
  };
  const deps: WatchDeps = {
    run: async () => {
      events.push("run");
      const next = runs.shift();
      if (next) await next();
    },
    onStopSignal: (stop) => {
      stopSignal = stop;
      return () => {
        stopSignal = undefined;
        events.push("unsubscribed");
      };
    },
    exit: (code) => {
      events.push(`exit ${code}`);
      throw new Exited(code);
    },
    sleep: async (ms) => {
      events.push(`sleep ${ms}`);
      clock += ms;
      pauses++;
      if (pauses >= stopAfterPauses) sendStopSignal();
    },
    now: () => clock,
    log: (line) => lines.push(line),
    logError: (line) => lines.push(line),
  };
  return { deps, sendStopSignal, events, lines };
}

describe("watchExtraction", () => {
  test("runs again after a 30 minute pause until it is stopped", async () => {
    const { deps, events, lines } = harness([]);
    await watchExtraction(deps);
    expect(WATCH_PAUSE_MS).toBe(30 * 60_000);
    expect(events).toEqual([
      "run",
      `sleep ${WATCH_PAUSE_MS}`,
      "run",
      `sleep ${WATCH_PAUSE_MS}`,
      "signal",
      "unsubscribed",
    ]);
    expect(lines).toEqual([
      "2026-12-13T00:00:00.000Z extract: run 1 starting",
      "2026-12-13T00:00:00.000Z extract: run 1 done in 0s",
      "2026-12-13T00:00:00.000Z extract: next run at 2026-12-13T00:30:00.000Z",
      "2026-12-13T00:30:00.000Z extract: run 2 starting",
      "2026-12-13T00:30:00.000Z extract: run 2 done in 0s",
      "2026-12-13T00:30:00.000Z extract: next run at 2026-12-13T01:00:00.000Z",
      "2026-12-13T01:00:00.000Z extract: stopped",
    ]);
  });

  test("a run that leaves documents unprocessed or fails is logged and the next run goes ahead", async () => {
    const { deps, events, lines } = harness(
      [
        async () => {
          throw new IncompleteExtractionError(2, 5);
        },
        async () => {
          throw new Error("connection reset");
        },
      ],
      { stopAfterPauses: 3 },
    );
    await watchExtraction(deps);
    expect(events.filter((event) => event === "run")).toHaveLength(3);
    expect(lines).toContain(
      "2026-12-13T00:00:00.000Z extract: run 1 ended after 0s. " +
        "Extraction incomplete: 2 of 5 documents were not processed",
    );
    expect(lines.some((line) => line.includes("run 2 ended after 0s. Fatal error:"))).toBe(true);
    expect(lines).toContain("2026-12-13T01:00:00.000Z extract: run 3 done in 0s");
  });

  test("a configuration error stops it without another run", async () => {
    const error = new ConfigError("the installed extractor is docxir/1.0.0, not docxir/9.9.9");
    const { deps, events } = harness([
      async () => {
        throw error;
      },
    ]);
    await expect(watchExtraction(deps)).rejects.toBe(error);
    expect(events).toEqual(["run", "unsubscribed"]);
  });

  test("a stop signal during a run exits 130 at once", async () => {
    let exited: unknown;
    const { deps, sendStopSignal, events, lines } = harness(
      [
        async () => {
          try {
            sendStopSignal();
          } catch (err) {
            exited = err;
          }
        },
      ],
      { stopAfterPauses: 1 },
    );
    await watchExtraction(deps);
    expect(exited).toEqual(new Exited(130));
    expect(events.slice(0, 3)).toEqual(["run", "signal", "exit 130"]);
    expect(lines[1]).toBe(
      "2026-12-13T00:00:00.000Z extract: stopping now: " +
        "the documents in flight are not recorded, so the next start extracts them",
    );
  });

  test("the default pause wakes as soon as it is stopped", async () => {
    let stopSignal: (() => void) | undefined;
    let runs = 0;
    const watching = watchExtraction({
      run: async () => {
        runs++;
      },
      onStopSignal: (stop) => {
        stopSignal = stop;
        return () => {};
      },
      log: () => {},
    });
    await Bun.sleep(10);
    stopSignal?.();
    await watching;
    expect(stopSignal).toBeDefined();
    expect(runs).toBe(1);
  });
});

describe("runExtract", () => {
  test("rejects --watch with --retry-errors before reading any config", async () => {
    await expect(runExtract(["--watch", "--retry-errors", "timeout"])).rejects.toThrow(
      new ConfigError(
        "--watch cannot be combined with --retry-errors: every run would retry the same documents",
      ),
    );
  });

  test("rejects --ids or --unrecorded with another selection, and an --ids value that is not document ids", async () => {
    const id = "a".repeat(64);
    await expect(runExtract(["--ids", id, "--reextract", "docxir/1.1.0"])).rejects.toThrow(
      new ConfigError("--ids cannot be combined with --reextract"),
    );
    await expect(runExtract(["--unrecorded", "--watch"])).rejects.toThrow(
      new ConfigError("--unrecorded cannot be combined with --watch"),
    );
    await expect(runExtract(["--ids", `${id},abc`])).rejects.toThrow(
      new ConfigError('--ids takes document ids, 64 lowercase hex characters, got "abc"'),
    );
  });
});

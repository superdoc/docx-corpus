import { describe, expect, test } from "bun:test";
import { IncompleteExtractionError } from "@docx-corpus/extractor";
import { ConfigError } from "@docx-corpus/shared";
import { runExtract, WATCH_PAUSE_MS, type WatchDeps, watchExtraction } from "./commands/extract";

const START = Date.parse("2026-12-13T00:00:00.000Z");

function harness(runs: (() => Promise<void>)[], { stopAfterPauses = 2 } = {}) {
  const stop = new AbortController();
  const events: string[] = [];
  const lines: string[] = [];
  let clock = START;
  let pauses = 0;
  const deps: WatchDeps = {
    signal: stop.signal,
    run: async () => {
      events.push("run");
      const next = runs.shift();
      if (next) await next();
    },
    sleep: async (ms) => {
      events.push(`sleep ${ms}`);
      clock += ms;
      pauses++;
      if (pauses >= stopAfterPauses) stop.abort();
    },
    now: () => clock,
    log: (line) => lines.push(line),
    logError: (line) => lines.push(line),
  };
  return { deps, stop, events, lines };
}

describe("watchExtraction", () => {
  test("runs again after a 30 minute pause until it is stopped", async () => {
    const { deps, events, lines } = harness([]);
    await watchExtraction(deps);
    expect(WATCH_PAUSE_MS).toBe(30 * 60_000);
    expect(events).toEqual(["run", `sleep ${WATCH_PAUSE_MS}`, "run", `sleep ${WATCH_PAUSE_MS}`]);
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
    expect(events).toEqual(["run"]);
  });

  test("a stop during a run ends it without pausing or starting another run", async () => {
    const { deps, stop, events, lines } = harness([
      async () => {
        stop.abort();
        throw new IncompleteExtractionError(3, 4, "the run was stopped");
      },
    ]);
    await watchExtraction(deps);
    expect(events).toEqual(["run"]);
    expect(lines.at(-1)).toBe("2026-12-13T00:00:00.000Z extract: stopped");
  });

  test("the default pause wakes as soon as it is stopped", async () => {
    const stop = new AbortController();
    let runs = 0;
    const watching = watchExtraction({
      signal: stop.signal,
      run: async () => {
        runs++;
      },
      log: () => {},
    });
    await Bun.sleep(10);
    stop.abort();
    await watching;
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
});

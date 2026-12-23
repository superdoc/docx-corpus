import { describe, expect, test } from "bun:test";
import { clearLines, PLAIN_PROGRESS_INTERVAL_MS, writeMultiLineProgress } from "./ui";

function output(isTTY: boolean) {
  const writes: string[] = [];
  return { out: { isTTY, write: (text: string) => writes.push(text) }, writes };
}

describe("writeMultiLineProgress", () => {
  test("on a terminal, redraws the progress lines in place on every update", () => {
    const { out, writes } = output(true);
    const drawn = writeMultiLineProgress(["1 saved", "0.0/s"], 0, out, 0);
    writeMultiLineProgress(["2 saved", "1.0/s"], drawn, out, 1);
    expect(drawn).toBe(2);
    expect(writes.join("")).toBe("\r1 saved\n0.0/s\x1b[2K\x1b[1A\x1b[2K\r2 saved\n1.0/s");
  });

  test("elsewhere, such as a container log, writes plain lines at most once an interval", () => {
    const { out, writes } = output(false);
    const updates = [0, 1, PLAIN_PROGRESS_INTERVAL_MS - 1, PLAIN_PROGRESS_INTERVAL_MS];
    const drawn = updates.map((at) => writeMultiLineProgress([`at ${at}`, "rate"], 2, out, at));
    clearLines(2, out);
    expect(drawn).toEqual([0, 0, 0, 0]);
    expect(writes).toEqual(["at 0\nrate\n", `at ${PLAIN_PROGRESS_INTERVAL_MS}\nrate\n`]);
  });
});

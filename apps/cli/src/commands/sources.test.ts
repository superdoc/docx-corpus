import { describe, expect, test } from "bun:test";
import { ConfigError } from "@docx-corpus/shared";
import { runEnumerate, runSourceCommand, runSources } from "./sources";

describe("corpus sources", () => {
  test("lists every registered source with its status", () => {
    const lines: string[] = [];
    runSources([], (line) => lines.push(line));
    expect(lines).toHaveLength(8);
    expect(lines.find((line) => line.startsWith("zenodo"))).toBe(
      "zenodo       planned  Zenodo (https://zenodo.org)",
    );
  });
});

describe("corpus enumerate and corpus run", () => {
  test("refuse an unknown source, a planned one and a missing name", async () => {
    const enumerate = (args: string[]) => runEnumerate(args, { r2: () => null, write: () => {} });
    await expect(enumerate(["nope"])).rejects.toThrow('Unknown source "nope"');
    await expect(enumerate(["figshare"])).rejects.toThrow(
      "Figshare is planned, but its adapter is not built yet.",
    );
    await expect(enumerate(["--limit", "2"])).rejects.toBeInstanceOf(ConfigError);
    await expect(runSourceCommand(["zenodo"])).rejects.toThrow("is planned");
  });
});

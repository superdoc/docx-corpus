import { expect, spyOn, test } from "bun:test";
import { getAllCrawlIds } from "../commoncrawl/index";

test("skips malformed collinfo entries and reports how many", async () => {
  const entries = [{ id: "CC-MAIN-2" }, { name: "no id" }, { id: 3 }, { id: "CC-MAIN-1" }];
  const fetch = spyOn(globalThis, "fetch").mockResolvedValue(Response.json(entries));
  const stderr = spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    expect(await getAllCrawlIds()).toEqual(["CC-MAIN-2", "CC-MAIN-1"]);
    expect(stderr).toHaveBeenCalledWith(
      "Skipped 2 malformed crawl entries in https://index.commoncrawl.org/collinfo.json\n",
    );
  } finally {
    fetch.mockRestore();
    stderr.mockRestore();
  }
});

test("a crawl list that is not an array still fails", async () => {
  const fetch = spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ crawls: [] }));
  try {
    await expect(getAllCrawlIds()).rejects.toThrow("Unexpected crawl list");
  } finally {
    fetch.mockRestore();
  }
});

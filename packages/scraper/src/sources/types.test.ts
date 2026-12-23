import { expect, test } from "bun:test";
import { fakeSource } from "./fake-source";
import { isSourceId, plannedSource } from "./types";

test("a registered source is either ready with an adapter or planned with a homepage", () => {
  const { entry } = fakeSource({ id: "zenodo", collections: {} });
  expect(entry).toMatchObject({ status: "ready", id: "zenodo", name: "Fake source" });
  expect(entry.use((adapter) => adapter.parseLocator({ v: 1, index: 3 }))).toEqual({
    v: 1,
    index: 3,
  });
  expect(plannedSource("figshare", "Figshare", "https://figshare.com")).toEqual({
    status: "planned",
    id: "figshare",
    name: "Figshare",
    homepage: "https://figshare.com",
  });
  expect(isSourceId("figshare")).toBe(true);
  expect(isSourceId("geocities")).toBe(false);
});

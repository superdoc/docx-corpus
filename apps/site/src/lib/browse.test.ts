import { expect, test } from "bun:test";
import type { DocumentFacets } from "@docx-corpus/shared/api-contract";
import type { BrowseApi, DocumentsPage, Facets, Filters } from "./browse-api.ts";
import { type BrowseView, type FilterChange, createBrowse } from "./browse.ts";

const NONE: Filters = { type: "", topic: "", lang: "", source: "", minConf: 0 };

function facets(count: number): DocumentFacets {
  return {
    types: [{ id: "legal", label: "Legal", count }],
    topics: [{ id: "finance", label: "Finance", count }],
    languages: [{ code: "en", name: "English", count, percentage: 100 }],
    sources: [
      { id: "commoncrawl", count },
      { id: "dataverse", count: 1 },
    ],
  };
}

const CORPUS = facets(120);
const FILTERED = facets(30);

function page(total: number): DocumentsPage {
  return { documents: [], total, page: 1, facets: FILTERED };
}

interface Request {
  filters: Filters;
  page: number;
}

function fakeApi(
  stats: Promise<Facets | null>,
  documents: (request: Request) => Promise<DocumentsPage>,
) {
  const requests: Request[] = [];
  const api: BrowseApi = {
    stats: () => stats,
    documents: (filters, pageNumber) => {
      const request = { filters, page: pageNumber };
      requests.push(request);
      return documents(request);
    },
  };
  return { api, requests };
}

function recordingView() {
  const calls: string[] = [];
  const shownFacets: Facets[] = [];
  const view = (): BrowseView => {
    return {
      showSkeletons: () => calls.push("skeletons"),
      showLoading: () => calls.push("loading"),
      showFilters: (filters) => calls.push(`filters ${JSON.stringify(filters)}`),
      showDocuments: (result) => calls.push(`documents ${result.total}`),
      showDocumentsError: () => calls.push("error"),
      showFacets: (shown) => {
        calls.push("facets");
        shownFacets.push(shown);
      },
      showSources: (sources, active) =>
        calls.push(`sources ${sources.map((s) => s.id).join(",")} active=${active}`),
    };
  };
  return { view, calls, shownFacets };
}

test("start draws skeletons, loads the first page and shows its facets", async () => {
  const { api, requests } = fakeApi(Promise.resolve(null), async () => page(30));
  const view = recordingView();
  await createBrowse(api, view.view, { ...NONE, type: "legal" }).start();
  expect(requests).toEqual([{ filters: { ...NONE, type: "legal" }, page: 1 }]);
  expect(view.calls).toEqual([
    "skeletons",
    "loading",
    "loading",
    `filters ${JSON.stringify({ ...NONE, type: "legal" })}`,
    "documents 30",
    "facets",
    "sources commoncrawl,dataverse active=",
  ]);
  expect(view.shownFacets).toEqual([FILTERED]);
});

test("a failed /documents request shows the error state", async () => {
  const { api } = fakeApi(Promise.resolve(null), () => Promise.reject(new Error("HTTP 500")));
  const view = recordingView();
  await createBrowse(api, view.view, NONE).start();
  expect(view.calls.at(-1)).toBe("error");
  expect(view.shownFacets).toEqual([]);
});

test("without filters, corpus-wide /stats facets replace the first page's", async () => {
  const { api } = fakeApi(Promise.resolve(CORPUS), async () => page(120));
  const view = recordingView();
  await createBrowse(api, view.view, NONE).start();
  expect(view.shownFacets.at(-1)).toBe(CORPUS);
});

test("changing a filter toggles it, resets to page 1 and refetches", async () => {
  const { api, requests } = fakeApi(Promise.resolve(null), async () => page(30));
  const view = recordingView();
  const browse = createBrowse(api, view.view, NONE);
  await browse.start();
  browse.goTo(3);
  expect(requests.at(-1)?.page).toBe(3);
  browse.toggle("type", "legal");
  expect(requests.at(-1)).toEqual({ filters: { ...NONE, type: "legal" }, page: 1 });
  browse.toggle("type", "legal");
  expect(browse.filters().type).toBe("");
  browse.setMinConfidence(0.7);
  browse.toggle("lang", "en");
  browse.clear("minConf");
  expect(browse.filters()).toEqual({ ...NONE, lang: "en" });
  expect(browse.page()).toBe(1);
});

test("with a filter in the URL, facets come from the filtered /documents response, not /stats", async () => {
  const { api } = fakeApi(Promise.resolve(CORPUS), async () => page(30));
  const view = recordingView();
  await createBrowse(api, view.view, { ...NONE, type: "legal" }).start();
  expect(view.shownFacets).toEqual([FILTERED]);
});

test("a filter chosen before /stats arrives keeps the filtered facets", async () => {
  const { promise: stats, resolve: resolveStats } = Promise.withResolvers<Facets>();
  const { api } = fakeApi(stats, async ({ filters }) => ({
    ...page(filters.type ? 30 : 120),
    facets: filters.type ? FILTERED : CORPUS,
  }));
  const view = recordingView();
  const browse = createBrowse(api, view.view, NONE);
  const started = browse.start();
  await Promise.resolve();
  browse.toggle("type", "legal");
  await Promise.resolve();
  resolveStats(CORPUS);
  await started;
  expect(view.shownFacets.at(-1)).toBe(FILTERED);
});

test("a slow response for filters the reader has left does not overwrite the current ones", async () => {
  const { promise: unfiltered, resolve: resolveUnfiltered } =
    Promise.withResolvers<DocumentsPage>();
  const { api } = fakeApi(Promise.resolve(null), ({ filters }) =>
    filters.type ? Promise.resolve(page(30)) : unfiltered,
  );
  const view = recordingView();
  const browse = createBrowse(api, view.view, NONE);
  const started = browse.start();
  browse.toggle("type", "legal");
  await Promise.resolve();
  resolveUnfiltered({ ...page(120), facets: CORPUS });
  await started;
  expect(view.calls.filter((call) => call.startsWith("documents"))).toEqual(["documents 30"]);
  expect(view.shownFacets).toEqual([FILTERED]);
});

test("a failure for filters the reader has left does not replace the current results", async () => {
  const { promise: unfiltered, reject: rejectUnfiltered } = Promise.withResolvers<DocumentsPage>();
  const { api } = fakeApi(Promise.resolve(null), ({ filters }) =>
    filters.type ? Promise.resolve(page(30)) : unfiltered,
  );
  const view = recordingView();
  const browse = createBrowse(api, view.view, NONE);
  const started = browse.start();
  browse.toggle("type", "legal");
  await Promise.resolve();
  rejectUnfiltered(new Error("HTTP 500"));
  await started;
  expect(view.calls).not.toContain("error");
  expect(view.calls).toContain("documents 30");
});

test("filters cleared back to none before /stats arrives show the corpus-wide facets", async () => {
  const { promise: stats, resolve: resolveStats } = Promise.withResolvers<Facets>();
  const { api } = fakeApi(stats, async ({ filters }) => ({
    ...page(filters.type ? 30 : 120),
    facets: filters.type ? FILTERED : CORPUS,
  }));
  const view = recordingView();
  const browse = createBrowse(api, view.view, { ...NONE, type: "legal" });
  const started = browse.start();
  browse.clear("type");
  await Promise.resolve();
  const corpus = facets(120);
  resolveStats(corpus);
  await started;
  expect(view.shownFacets).toContain(corpus);
});

test("with a filter in the URL and /documents down, /stats still replaces the skeleton facets", async () => {
  const { api } = fakeApi(Promise.resolve(CORPUS), () => Promise.reject(new Error("HTTP 500")));
  const view = recordingView();
  await createBrowse(api, view.view, { ...NONE, type: "legal" }).start();
  expect(view.calls).toContain("error");
  expect(view.shownFacets).toEqual([CORPUS]);
});

test("/stats does not replace facets an earlier filtered response drew when a later one fails", async () => {
  const { promise: stats, resolve: resolveStats } = Promise.withResolvers<Facets>();
  const { api } = fakeApi(stats, ({ filters }) =>
    filters.topic ? Promise.reject(new Error("HTTP 500")) : Promise.resolve(page(30)),
  );
  const view = recordingView();
  const browse = createBrowse(api, view.view, { ...NONE, type: "legal" });
  const started = browse.start();
  await Bun.sleep(0);
  browse.toggle("topic", "finance");
  await Bun.sleep(0);
  resolveStats(CORPUS);
  await started;
  expect(view.calls).toContain("error");
  expect(view.shownFacets).toEqual([FILTERED]);
});

test("a replacement request that fails after /stats arrived still replaces the skeleton facets", async () => {
  const { promise: original, resolve: resolveOriginal } = Promise.withResolvers<DocumentsPage>();
  const { promise: replacement, reject: rejectReplacement } =
    Promise.withResolvers<DocumentsPage>();
  const { api } = fakeApi(Promise.resolve(CORPUS), ({ filters }) =>
    filters.topic ? original : replacement,
  );
  const view = recordingView();
  const browse = createBrowse(api, view.view, { ...NONE, type: "legal", topic: "finance" });
  const started = browse.start();
  browse.clear("topic");
  resolveOriginal(page(30));
  await started;
  expect(view.shownFacets).toEqual([]);
  rejectReplacement(new Error("HTTP 500"));
  await Bun.sleep(0);
  expect(view.calls).toContain("error");
  expect(view.shownFacets).toEqual([CORPUS]);
});

test("selecting a filter and clearing it from its pill each report one change", async () => {
  const { api } = fakeApi(Promise.resolve(null), async () => page(30));
  const changes: FilterChange[] = [];
  const browse = createBrowse(api, recordingView().view, NONE, (change) => changes.push(change));
  await browse.start();
  browse.toggle("type", "legal");
  browse.clear("type");
  browse.clear("type");
  expect(changes).toEqual([
    { filter: "type", value: "legal", selected: true },
    { filter: "type", value: "legal", selected: false },
  ]);
});

test("a second click before the first response arrives reports the deselection", async () => {
  const { promise: pending } = Promise.withResolvers<DocumentsPage>();
  const { api, requests } = fakeApi(Promise.resolve(null), () => pending);
  const changes: FilterChange[] = [];
  const browse = createBrowse(api, recordingView().view, NONE, (change) => changes.push(change));
  void browse.start();
  browse.toggle("topic", "finance");
  browse.toggle("topic", "finance");
  expect(requests).toHaveLength(3);
  expect(changes).toEqual([
    { filter: "topic", value: "finance", selected: true },
    { filter: "topic", value: "finance", selected: false },
  ]);
});

test("confidence is reported once the slider settles, and again when its pill clears it", async () => {
  const { api } = fakeApi(Promise.resolve(null), async () => page(30));
  const changes: FilterChange[] = [];
  const browse = createBrowse(api, recordingView().view, NONE, (change) => changes.push(change));
  await browse.start();
  browse.setMinConfidence(0.5);
  browse.setMinConfidence(0.7);
  browse.settleMinConfidence();
  browse.settleMinConfidence();
  browse.clear("minConf");
  expect(changes).toEqual([
    { filter: "min_confidence", value: "0.7", selected: true },
    { filter: "min_confidence", value: "0.7", selected: false },
  ]);
});

test("choosing a source refetches with it, marks it active and reports the change like any filter", async () => {
  const { api, requests } = fakeApi(Promise.resolve(null), async () => page(30));
  const view = recordingView();
  const changes: FilterChange[] = [];
  const browse = createBrowse(api, view.view, NONE, (change) => changes.push(change));
  await browse.start();
  browse.toggle("source", "dataverse");
  await Bun.sleep(0);
  expect(requests.at(-1)).toEqual({ filters: { ...NONE, source: "dataverse" }, page: 1 });
  expect(view.calls.at(-1)).toBe("sources commoncrawl,dataverse active=dataverse");
  browse.clear("source");
  expect(browse.filters()).toEqual(NONE);
  expect(changes).toEqual([
    { filter: "source", value: "dataverse", selected: true },
    { filter: "source", value: "dataverse", selected: false },
  ]);
});

import { expect, test } from "bun:test";
import type { BrowseApi, DocumentsPage, Facets, Filters } from "../apps/site/src/lib/browse-api.ts";
import { type BrowseView, createBrowse } from "../apps/site/src/lib/browse.ts";

const NONE: Filters = { type: "", topic: "", lang: "", minConf: 0 };

function facets(count: number): Facets {
  return {
    types: [{ id: "legal", label: "Legal", count }],
    topics: [{ id: "finance", label: "Finance", count }],
    languages: [{ code: "en", name: "English", count, percentage: 100 }],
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

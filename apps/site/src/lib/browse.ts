import {
  type BrowseApi,
  type ClearKey,
  type DocumentsPage,
  type Facets,
  type FilterKey,
  type Filters,
  hasActiveFilters,
} from "./browse-api";

export interface BrowseView {
  showSkeletons(): void;
  showLoading(): void;
  showFilters(filters: Filters): void;
  showDocuments(result: DocumentsPage): void;
  showDocumentsError(): void;
  showFacets(facets: Facets, filters: Filters): void;
}

export interface BrowseActions {
  toggle(key: FilterKey, value: string): void;
  clear(key: ClearKey): void;
  setMinConfidence(value: number): void;
  goTo(page: number): void;
}

export interface Browse extends BrowseActions {
  start(): Promise<void>;
  filters(): Filters;
  page(): number;
}

export function createBrowse(
  api: BrowseApi,
  makeView: (actions: BrowseActions) => BrowseView,
  initial: Filters,
): Browse {
  let filters: Filters = { ...initial };
  let currentPage = 1;
  let latestRequest = 0;
  let latestFailed = false;
  let facetsDrawn = false;
  let corpusFacets: Facets | null = null;

  function showCorpusFacetsIfNoneDrawn(): void {
    if (corpusFacets && latestFailed && !facetsDrawn) view.showFacets(corpusFacets, filters);
  }

  async function loadDocuments(): Promise<void> {
    const request = ++latestRequest;
    view.showLoading();
    view.showFilters(filters);
    try {
      const result = await api.documents(filters, currentPage);
      if (request !== latestRequest) return;
      latestFailed = false;
      view.showDocuments(result);
      view.showFacets(result.facets, filters);
      facetsDrawn = true;
    } catch {
      if (request !== latestRequest) return;
      latestFailed = true;
      view.showDocumentsError();
      showCorpusFacetsIfNoneDrawn();
    }
  }

  function refilter(next: Filters): void {
    filters = next;
    currentPage = 1;
    void loadDocuments();
  }

  const actions: BrowseActions = {
    toggle(key, value) {
      refilter({ ...filters, [key]: filters[key] === value ? "" : value });
    },
    clear(key) {
      refilter({ ...filters, [key]: key === "minConf" ? 0 : "" });
    },
    setMinConfidence(value) {
      refilter({ ...filters, minConf: value });
    },
    goTo(page) {
      currentPage = page;
      void loadDocuments();
    },
  };

  const view = makeView(actions);

  return {
    ...actions,
    filters: () => filters,
    page: () => currentPage,
    async start() {
      view.showSkeletons();
      view.showLoading();
      [corpusFacets] = await Promise.all([api.stats(), loadDocuments()]);
      if (corpusFacets && !hasActiveFilters(filters)) view.showFacets(corpusFacets, filters);
      else showCorpusFacetsIfNoneDrawn();
    },
  };
}

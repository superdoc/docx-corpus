import {
  type BrowseApi,
  type ClearKey,
  type DocumentsPage,
  type Facets,
  type FilterKey,
  type Filters,
  hasActiveFilters,
  type SourceFacet,
} from "./browse-api";

export interface BrowseView {
  showSkeletons(): void;
  showLoading(): void;
  showFilters(filters: Filters): void;
  showDocuments(result: DocumentsPage): void;
  showDocumentsError(): void;
  showFacets(facets: Facets, filters: Filters): void;
  showSources(sources: SourceFacet[], active: string): void;
}

export interface BrowseActions {
  toggle(key: FilterKey, value: string): void;
  clear(key: ClearKey): void;
  setMinConfidence(value: number): void;
  goTo(page: number): void;
}

export type FilterChange = {
  filter: FilterKey | "min_confidence";
  value: string;
  selected: boolean;
};

export interface Browse extends BrowseActions {
  start(): Promise<void>;
  settleMinConfidence(): void;
  filters(): Filters;
  page(): number;
}

export function createBrowse(
  api: BrowseApi,
  makeView: (actions: BrowseActions) => BrowseView,
  initial: Filters,
  onChange: (change: FilterChange) => void = () => {},
): Browse {
  let filters: Filters = { ...initial };
  let reported: Filters = { ...initial };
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
      view.showSources(result.facets.sources, filters.source);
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

  function report(key: ClearKey): void {
    const before = reported[key];
    const after = filters[key];
    if (before === after) return;
    reported = { ...reported, [key]: after };
    onChange({
      filter: key === "minConf" ? "min_confidence" : key,
      value: String(after || before),
      selected: Boolean(after),
    });
  }

  const actions: BrowseActions = {
    toggle(key, value) {
      refilter({ ...filters, [key]: filters[key] === value ? "" : value });
      report(key);
    },
    clear(key) {
      refilter({ ...filters, [key]: key === "minConf" ? 0 : "" });
      report(key);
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
    settleMinConfidence: () => report("minConf"),
    async start() {
      view.showSkeletons();
      view.showLoading();
      [corpusFacets] = await Promise.all([api.stats(), loadDocuments()]);
      if (corpusFacets && !hasActiveFilters(filters)) view.showFacets(corpusFacets, filters);
      else showCorpusFacetsIfNoneDrawn();
    },
  };
}

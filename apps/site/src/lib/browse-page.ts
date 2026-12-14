import {
  apiBase,
  browseApi,
  type Facets,
  type FilterKey,
  type Filters,
  filterParams,
  filtersFromSearch,
  hasActiveFilters,
  isClearKey,
  manifestFilename,
} from "./browse-api";
import {
  activeFiltersHtml,
  confidenceLabel,
  fmt,
  languageStripHtml,
  messageRowHtml,
  paginationHtml,
  SKELETON_BAR,
  SKELETON_CELL,
  tableHtml,
  taxonomyGridHtml,
} from "./browse-render";
import { track } from "./analytics";
import { type BrowseActions, type BrowseView, createBrowse } from "./browse";
import { isRecord } from "@docx-corpus/shared/is-record";
import { documentUrl } from "@docx-corpus/shared/storage/keys";

declare global {
  interface Window {
    SuperDocLibrary?: unknown;
  }
}

interface SuperDocViewer {
  destroy(): void;
}

interface SuperDocOptions {
  selector: string;
  document: File;
  documentMode: "viewing";
  role: "viewer";
  hideToolbar: boolean;
  onReady: () => void;
  onContentError: () => void;
}

type SuperDocConstructor = new (options: SuperDocOptions) => SuperDocViewer;

type Kind<T> = abstract new (...args: never[]) => T;

const SUPERDOC_CSS = "https://cdn.jsdelivr.net/npm/superdoc/dist/style.css";
const SUPERDOC_JS = "https://cdn.jsdelivr.net/npm/superdoc/dist/superdoc.umd.js";

function element(id: string): HTMLElement {
  const found = document.getElementById(id);
  if (!found) throw new Error(`Missing #${id}`);
  return found;
}

function elementOf<T>(id: string, kind: Kind<T>): T {
  const found = element(id);
  if (!(found instanceof kind)) throw new Error(`Expected #${id} to be a ${kind.name}`);
  return found;
}

function isSuperDocLibrary(value: unknown): value is { SuperDoc: SuperDocConstructor } {
  return isRecord(value) && typeof value.SuperDoc === "function";
}

let superdocLoading: Promise<void> | null = null;

function loadSuperdoc(): Promise<void> {
  if (superdocLoading) return superdocLoading;
  superdocLoading = new Promise((resolve, reject) => {
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = SUPERDOC_CSS;
    document.head.appendChild(link);

    const script = document.createElement("script");
    script.src = SUPERDOC_JS;
    script.onload = () => resolve();
    script.onerror = () => reject(new Error("Failed to load SuperDoc"));
    document.body.appendChild(script);
  });
  return superdocLoading;
}

let currentViewer: SuperDocViewer | null = null;
let previewToken = 0;

function destroyViewer(): void {
  const viewer = currentViewer;
  currentViewer = null;
  if (!viewer) return;
  try {
    viewer.destroy();
  } catch {
    return;
  }
}

function showPreviewLimit(): void {
  const message = document.createElement("p");
  message.className = "preview-limit";
  message.textContent =
    "Your IP address has reached today's limit of 100 downloads without a key. Previews count as downloads, so they work again after 00:00 UTC. To download more files, get a ";
  const link = document.createElement("a");
  link.href = "/keys";
  link.textContent = "free key";
  message.append(link, ".");
  element("preview-loading").replaceChildren(message);
}

async function downloadPreview(url: string): Promise<Blob | "limit"> {
  const response = await fetch(url);
  if (response.status === 429) return "limit";
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.blob();
}

function openPreview(docId: string, filename: string): void {
  track("document_preview_opened");
  const url = documentUrl(docId);
  const name = filename || "unknown.docx";
  const token = ++previewToken;
  const loading = element("preview-loading");

  element("preview-title").textContent = name;
  elementOf("preview-dl", HTMLAnchorElement).href = url;
  loading.style.display = "flex";
  loading.textContent = "Loading preview…";
  element("preview-container").innerHTML = "";
  element("preview-overlay").classList.add("open");
  document.body.style.overflow = "hidden";
  destroyViewer();

  Promise.all([loadSuperdoc(), downloadPreview(url)])
    .then(([, blob]) => {
      if (token !== previewToken) return;
      if (blob === "limit") {
        showPreviewLimit();
        return;
      }
      const library = window.SuperDocLibrary;
      if (!isSuperDocLibrary(library)) {
        loading.textContent = "Could not load SuperDoc viewer";
        return;
      }
      try {
        currentViewer = new library.SuperDoc({
          selector: "#preview-container",
          document: new File([blob], name, { type: blob.type }),
          documentMode: "viewing",
          role: "viewer",
          hideToolbar: true,
          onReady: () => {
            loading.style.display = "none";
          },
          onContentError: () => {
            loading.textContent = "Could not render this document";
          },
        });
      } catch {
        loading.textContent = "Could not load SuperDoc viewer";
      }
    })
    .catch(() => {
      if (token !== previewToken) return;
      loading.textContent = "Could not load this document";
    });
}

function closePreview(): void {
  previewToken++;
  element("preview-overlay").classList.remove("open");
  document.body.style.overflow = "";
  destroyViewer();
  element("preview-container").innerHTML = "";
}

async function downloadManifest(base: string, filters: Filters): Promise<void> {
  const button = elementOf("manifest-btn", HTMLButtonElement);
  if (button.disabled) return;
  button.disabled = true;
  button.textContent = "Generating...";

  try {
    const response = await fetch(`${base}/manifest?${filterParams(filters)}`);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const blob = await response.blob();
    track("manifest_downloaded", { filtered: hasActiveFilters(filters) });
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = manifestFilename(response.headers.get("Content-Disposition"));
    link.click();
    URL.revokeObjectURL(link.href);
  } catch {
    button.textContent = "Failed — retry";
    button.disabled = false;
    return;
  }

  button.textContent = "Download manifest";
  button.disabled = false;
}

function toggleFilter(
  actions: BrowseActions,
  filters: Filters,
  filter: FilterKey,
  value: string,
): void {
  track("browse_filter_changed", { filter, value, selected: filters[filter] !== value });
  actions.toggle(filter, value);
}

function scrollToExplore(): void {
  element("explore").scrollIntoView({ behavior: "smooth", block: "start" });
}

function onClick(
  root: ParentNode,
  selector: string,
  handle: (target: HTMLElement, event: MouseEvent) => void,
): void {
  for (const target of root.querySelectorAll<HTMLElement>(selector)) {
    target.addEventListener("click", (event) => handle(target, event));
  }
}

function domView(actions: BrowseActions): BrowseView {
  const tbody = element("doc-tbody");
  const pager = element("pagination");

  return {
    showSkeletons() {
      element("types-grid").innerHTML = SKELETON_CELL.repeat(10);
      element("topics-grid").innerHTML = SKELETON_CELL.repeat(9);
      element("lang-row").innerHTML = SKELETON_BAR;
      element("lang-legend").innerHTML = "";
    },
    showLoading() {
      tbody.innerHTML = messageRowHtml("Loading...");
    },
    showFilters(filters) {
      elementOf("conf-slider", HTMLInputElement).value = String(filters.minConf);
      element("conf-value").textContent = confidenceLabel(filters.minConf);
      const pills = element("active-filters");
      pills.innerHTML = activeFiltersHtml(filters);
      onClick(pills, "button[data-clear]", (button) => {
        const key = button.dataset.clear;
        if (isClearKey(key)) actions.clear(key);
      });
    },
    showDocuments(result) {
      element("explore-count").textContent = `${fmt(result.total)} results`;
      tbody.innerHTML = tableHtml(result.documents);
      onClick(tbody, ".doc-link[data-doc-id]", (link, event) => {
        event.preventDefault();
        openPreview(link.dataset.docId ?? "", link.dataset.docName ?? "");
      });
      pager.innerHTML = paginationHtml(result.total, result.page);
      onClick(pager, ".pg-btn[data-page]", (button) => {
        if (button instanceof HTMLButtonElement && button.disabled) return;
        actions.goTo(Number.parseInt(button.dataset.page ?? "", 10));
      });
    },
    showDocumentsError() {
      element("explore-count").textContent = "API unavailable";
      tbody.innerHTML = messageRowHtml("Could not load documents");
      pager.innerHTML = "";
    },
    showFacets(facets: Facets, filters: Filters) {
      const types = element("types-grid");
      types.innerHTML = taxonomyGridHtml(facets.types, filters.type, "data-type");
      onClick(types, ".tax-cell", (cell) => {
        toggleFilter(actions, filters, "type", cell.dataset.type ?? "");
        scrollToExplore();
      });

      const topics = element("topics-grid");
      topics.innerHTML = taxonomyGridHtml(facets.topics, filters.topic, "data-topic");
      onClick(topics, ".tax-cell", (cell) => {
        toggleFilter(actions, filters, "topic", cell.dataset.topic ?? "");
        scrollToExplore();
      });

      const { row, legend } = languageStripHtml(facets.languages, filters.lang);
      const languageRow = element("lang-row");
      const languageLegend = element("lang-legend");
      languageRow.innerHTML = row;
      languageLegend.innerHTML = legend;
      for (const root of [languageRow, languageLegend]) {
        onClick(root, "[data-lang]", (item) => {
          toggleFilter(actions, filters, "lang", item.dataset.lang ?? "");
          scrollToExplore();
        });
      }
    },
  };
}

async function start(): Promise<void> {
  const base = apiBase(window.location.hostname);
  const browse = createBrowse(browseApi(base), domView, filtersFromSearch(window.location.search));

  await browse.start();

  const slider = elementOf("conf-slider", HTMLInputElement);
  slider.addEventListener("input", () => browse.setMinConfidence(Number.parseFloat(slider.value)));
  slider.addEventListener("change", () =>
    track("browse_filter_changed", { filter: "min_confidence", value: slider.value }),
  );
  element("manifest-btn").addEventListener("click", () => {
    void downloadManifest(base, browse.filters());
  });

  const hash = window.location.hash;
  if (hasActiveFilters(browse.filters()) || hash === "#explore" || hash === "#download") {
    element("explore").scrollIntoView({ behavior: "smooth" });
  }

  const overlay = element("preview-overlay");
  element("preview-close").addEventListener("click", closePreview);
  overlay.addEventListener("click", (event) => {
    if (event.target === overlay) closePreview();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && overlay.classList.contains("open")) closePreview();
  });
}

void start();

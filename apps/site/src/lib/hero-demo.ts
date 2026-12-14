import { track } from "./analytics";

export interface DemoDocument {
  file: string;
  type: string;
  topic: string;
  language: string;
  source: string;
}

export const DEMO_DOCUMENTS: readonly DemoDocument[] = [
  {
    file: "supplementary-table-s1.docx",
    type: "Reference",
    topic: "Healthcare",
    language: "English",
    source: "Dataverse",
  },
  {
    file: "atlanta-journal-1913-11-20.docx",
    type: "Reference",
    topic: "General",
    language: "English",
    source: "archive.org",
  },
  {
    file: "sdeleni-komise-2009-665.docx",
    type: "Policies",
    topic: "Government",
    language: "Czech",
    source: "EU Publications Office",
  },
  {
    file: "rapport-directive-bateaux-de-plaisance.docx",
    type: "Reports",
    topic: "Government",
    language: "French",
    source: "EU Publications Office",
  },
  {
    file: "recreational-craft-directive-report.docx",
    type: "Reports",
    topic: "Government",
    language: "English",
    source: "EU Publications Office",
  },
];

export type DemoMode = "editing" | "suggesting" | "viewing";

export function isDemoMode(value: unknown): value is DemoMode {
  return value === "editing" || value === "suggesting" || value === "viewing";
}

export function nextIndex(current: number, length: number): number {
  return length === 0 ? 0 : (current + 1) % length;
}

export function editedName(file: string): string {
  return `${file.replace(/\.docx$/i, "")}-edited`;
}

export function describeDocument(doc: DemoDocument): string {
  return [doc.type, doc.language, doc.source].join(" · ");
}

function showLoader(loader: HTMLElement): void {
  loader.hidden = false;
  delete loader.dataset.state;
}

function showError(loader: HTMLElement, message: string): void {
  loader.hidden = false;
  loader.dataset.state = "error";
  const text = loader.querySelector(".doc-loader-error");
  if (text) text.textContent = message;
}

export function demoUrl(doc: DemoDocument): string {
  return `/demo/${doc.file}`;
}

type SuperDocInstance = import("superdoc").SuperDoc;

let loading: Promise<typeof import("superdoc").SuperDoc> | null = null;

function loadSuperdoc(): Promise<typeof import("superdoc").SuperDoc> {
  loading ??= Promise.all([import("superdoc"), import("superdoc/style.css")]).then(
    ([module]) => module.SuperDoc,
  );
  return loading;
}

function find<T extends Element>(
  root: ParentNode,
  selector: string,
  kind: abstract new () => T,
): T {
  const found = root.querySelector(selector);
  if (!(found instanceof kind)) throw new Error(`Missing ${selector}`);
  return found;
}

function destroy(instance: SuperDocInstance | null): void {
  if (!instance) return;
  try {
    instance.destroy();
  } catch {
    return;
  }
}

export function setupHeroDemo(root: HTMLElement): void {
  const viewer = find(root, "#hero-demo-viewer", HTMLElement);
  const status = find(root, ".doc-loader", HTMLElement);
  const name = find(root, ".hero-demo-name", HTMLElement);
  const meta = find(root, ".hero-demo-meta", HTMLElement);
  const editButton = find(root, ".hero-demo-edit", HTMLButtonElement);
  const shuffleButton = find(root, ".hero-demo-shuffle", HTMLButtonElement);

  const overlay = find(document, "#demo-editor", HTMLElement);
  const editorName = find(overlay, ".demo-editor-name", HTMLElement);
  const editorMeta = find(overlay, ".demo-editor-meta", HTMLElement);
  const editorStatus = find(overlay, ".doc-loader", HTMLElement);
  const original = find(overlay, ".demo-editor-original", HTMLAnchorElement);
  const save = find(overlay, ".demo-editor-save", HTMLButtonElement);
  const close = find(overlay, ".demo-editor-close", HTMLButtonElement);
  const modes = Array.from(overlay.querySelectorAll<HTMLButtonElement>("[data-mode]"));

  let index = 0;
  let file: File | null = null;
  let preview: SuperDocInstance | null = null;
  let editor: SuperDocInstance | null = null;
  let token = 0;

  const current = (): DemoDocument => DEMO_DOCUMENTS[index] ?? DEMO_DOCUMENTS[0] ?? fallback();

  async function show(): Promise<void> {
    const mine = ++token;
    const doc = current();
    name.textContent = doc.file;
    meta.textContent = describeDocument(doc);
    showLoader(status);
    editButton.disabled = true;
    destroy(preview);
    preview = null;
    viewer.replaceChildren();
    try {
      const [SuperDoc, blob] = await Promise.all([
        loadSuperdoc(),
        fetch(demoUrl(doc)).then((response) => {
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          return response.blob();
        }),
      ]);
      if (mine !== token) return;
      file = new File([blob], doc.file, {
        type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      });
      preview = new SuperDoc({
        selector: "#hero-demo-viewer",
        document: file,
        documentMode: "viewing",
        role: "viewer",
        ui: { loading: false },
        onReady: () => {
          if (mine !== token) return;
          fit();
          status.hidden = true;
          editButton.disabled = false;
        },
        onContentError: () => {
          showError(status, "Could not render this document");
        },
      });
    } catch {
      if (mine === token) showError(status, "Could not load SuperDoc");
    }
  }

  function fit(): void {
    viewer.style.zoom = "1";
    const page = viewer.querySelector(".superdoc");
    const width = page instanceof HTMLElement ? page.scrollWidth : 0;
    if (width === 0) return;
    viewer.style.zoom = String(Math.min(1, (viewer.clientWidth - 14) / width));
  }

  function setMode(mode: DemoMode): void {
    for (const button of modes) {
      button.setAttribute("aria-pressed", String(button.dataset.mode === mode));
    }
    overlay.dataset.mode = mode;
    editor?.setDocumentMode(mode);
  }

  async function openEditor(): Promise<void> {
    if (!file) return;
    const doc = current();
    track("hero_demo_edit_opened");
    editorName.textContent = doc.file;
    editorMeta.textContent = `${describeDocument(doc)} · ${doc.topic}`;
    original.href = demoUrl(doc);
    original.download = doc.file;
    showLoader(editorStatus);
    save.disabled = true;
    overlay.hidden = false;
    document.body.style.overflow = "hidden";
    destroy(editor);
    find(overlay, "#demo-editor-document", HTMLElement).replaceChildren();
    find(overlay, "#demo-editor-toolbar", HTMLElement).replaceChildren();
    setMode("editing");
    const SuperDoc = await loadSuperdoc();
    editor = new SuperDoc({
      selector: "#demo-editor-document",
      ui: { loading: false, toolbar: { container: "#demo-editor-toolbar" } },
      document: file,
      documentMode: "editing",
      role: "editor",
      user: { name: "You", email: "you@example.com" },
      onReady: () => {
        editorStatus.hidden = true;
        save.disabled = false;
      },
      onContentError: () => {
        showError(editorStatus, "Could not open this document for editing");
      },
    });
  }

  function closeEditor(): void {
    destroy(editor);
    editor = null;
    overlay.hidden = true;
    document.body.style.overflow = "";
    editButton.focus();
  }

  async function download(): Promise<void> {
    if (!editor) return;
    save.disabled = true;
    const label = save.textContent;
    save.textContent = "Preparing…";
    try {
      await editor.export({ exportedName: editedName(current().file) });
      track("hero_demo_edited_downloaded");
    } finally {
      save.textContent = label;
      save.disabled = false;
    }
  }

  editButton.addEventListener("click", () => void openEditor());
  shuffleButton.addEventListener("click", () => {
    index = nextIndex(index, DEMO_DOCUMENTS.length);
    track("hero_demo_shuffled");
    void show();
  });
  close.addEventListener("click", closeEditor);
  save.addEventListener("click", () => void download());
  for (const button of modes) {
    button.addEventListener("click", () => {
      const mode = button.dataset.mode;
      if (isDemoMode(mode)) setMode(mode);
    });
  }
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !overlay.hidden) closeEditor();
  });

  window.addEventListener("resize", fit);

  const observer = new IntersectionObserver((entries) => {
    if (entries.some((entry) => entry.isIntersecting)) {
      observer.disconnect();
      void show();
    }
  });
  observer.observe(root);
}

function fallback(): never {
  throw new Error("No demo documents");
}

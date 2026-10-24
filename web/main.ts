import {
  connectWS,
  getDocState,
  getModels,
  getSelectedModel,
  listDocs,
  setSelectedModel,
  uploadDoc,
} from "./api.ts";
import { exportNotes } from "./export.ts";
import { initHighlights, type HighlightsController } from "./highlights.ts";
import { initMargins, type MarginsController } from "./margins.ts";
import { createViewer, type Viewer } from "./viewer.ts";

const app = document.getElementById("app");
if (!app) throw new Error("missing #app root");

// Surface uncaught failures visibly — internal bugs must not die silently.
window.addEventListener("error", (e) => {
  showToast(`Error: ${e.message}`);
  document.title = `bookish — ERROR: ${e.message}`;
});
window.addEventListener("unhandledrejection", (e) => {
  const msg = e.reason instanceof Error ? e.reason.message : String(e.reason);
  showToast(`Error: ${msg}`);
  document.title = `bookish — ERROR: ${msg}`;
});

let activeViewer: Viewer | null = null;
let activeHighlights: HighlightsController | null = null;
let activeMargins: MarginsController | null = null;
let activeWs: { close: () => void } | null = null;

// ---------------------------------------------------------------- toast

export function showToast(message: string): void {
  const el = document.createElement("div");
  el.className = "toast";
  el.textContent = message;
  document.body.append(el);
  setTimeout(() => el.remove(), 4000);
}

// ---------------------------------------------------------------- routing

function route(): void {
  activeWs?.close();
  activeWs = null;
  activeMargins?.destroy();
  activeMargins = null;
  activeHighlights?.destroy();
  activeHighlights = null;
  activeViewer?.destroy();
  activeViewer = null;
  const match = /^#\/doc\/([a-f0-9]+)$/.exec(location.hash);
  if (match) {
    void renderReader(match[1]!);
  } else {
    void renderLanding();
  }
}
window.addEventListener("hashchange", route);

// ---------------------------------------------------------------- landing

async function renderLanding(): Promise<void> {
  app!.replaceChildren();
  app!.className = "landing";
  document.title = "bookish";

  const title = document.createElement("h1");
  title.textContent = "bookish";
  const subtitle = document.createElement("p");
  subtitle.className = "subtitle";
  subtitle.textContent = "Read a PDF. Highlight it. Talk to it.";

  const dropZone = document.createElement("div");
  dropZone.className = "drop-zone";
  dropZone.textContent = "Drop a PDF here, or click to choose";
  const fileInput = document.createElement("input");
  fileInput.type = "file";
  fileInput.accept = "application/pdf";
  fileInput.hidden = true;

  dropZone.addEventListener("click", () => fileInput.click());
  dropZone.addEventListener("dragover", (e) => {
    e.preventDefault();
    dropZone.classList.add("drag");
  });
  dropZone.addEventListener("dragleave", () => dropZone.classList.remove("drag"));
  dropZone.addEventListener("drop", (e) => {
    e.preventDefault();
    dropZone.classList.remove("drag");
    const file = e.dataTransfer?.files[0];
    if (file) void handleUpload(file);
  });
  fileInput.addEventListener("change", () => {
    const file = fileInput.files?.[0];
    if (file) void handleUpload(file);
  });

  async function handleUpload(file: File): Promise<void> {
    dropZone.textContent = "Extracting text…";
    try {
      const { doc } = await uploadDoc(file);
      location.hash = `#/doc/${doc.id}`;
    } catch (err) {
      dropZone.textContent = "Drop a PDF here, or click to choose";
      showToast(err instanceof Error ? err.message : String(err));
    }
  }

  const list = document.createElement("div");
  list.className = "doc-list";
  const docs = await listDocs();
  for (const doc of docs) {
    const item = document.createElement("a");
    item.className = "doc-item";
    item.href = `#/doc/${doc.id}`;
    const name = document.createElement("span");
    name.className = "doc-name";
    name.textContent = doc.filename;
    const meta = document.createElement("span");
    meta.className = "doc-meta";
    meta.textContent = `${doc.page_count} pages · ${new Date(doc.created_at).toLocaleDateString()}`;
    item.append(name, meta);
    list.append(item);
  }

  if (docs.length === 0) {
    const empty = document.createElement("p");
    empty.className = "empty-hint";
    empty.textContent = "No documents yet. Upload a PDF to get started.";
    list.append(empty);
  }

  app!.append(title, subtitle, dropZone, list);
}

// ---------------------------------------------------------------- reader

async function renderReader(docId: string): Promise<void> {
  app!.replaceChildren();
  app!.className = "reader";

  let state;
  try {
    state = await getDocState(docId);
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err));
    location.hash = "";
    return;
  }

  // Top nav
  const nav = document.createElement("nav");
  nav.className = "topnav";

  const back = document.createElement("a");
  back.href = "#";
  back.className = "back";
  back.textContent = "‹";
  back.title = "All documents";

  const docTitle = document.createElement("span");
  docTitle.className = "doc-title";
  docTitle.textContent = state.doc.filename;

  const spacer = document.createElement("span");
  spacer.className = "spacer";

  const hlCount = document.createElement("span");
  hlCount.className = "hl-count";
  hlCount.textContent = `${state.highlights.length} highlights`;

  const zoomOut = navButton("−", "Zoom out");
  const zoomLevel = document.createElement("span");
  zoomLevel.className = "zoom-level";
  const zoomIn = navButton("+", "Zoom in");

  const exportBtn = navButton("Export", "Export highlights as Markdown");

  const modelSelect = document.createElement("select");
  modelSelect.className = "model-select";
  modelSelect.title = "Model for new threads";
  void initModelPicker(modelSelect);

  nav.append(back, docTitle, spacer, hlCount, zoomOut, zoomLevel, zoomIn, exportBtn, modelSelect);

  // 3-column layout: left margin | pages | right margin
  const layout = document.createElement("div");
  layout.className = "reader-layout";
  const marginLeft = document.createElement("div");
  marginLeft.className = "margin-col";
  marginLeft.id = "margin-left";
  const pagesCol = document.createElement("div");
  pagesCol.className = "pages-col";
  const marginRight = document.createElement("div");
  marginRight.className = "margin-col";
  marginRight.id = "margin-right";
  layout.append(marginLeft, pagesCol, marginRight);

  app!.append(nav, layout);

  const viewer = await createViewer(pagesCol, docId);
  activeViewer = viewer;
  document.title = `${state.doc.filename} — bookish`;

  const hlCtrl = initHighlights(docId, state.highlights, viewer.pageEls, () => viewer.scale);
  activeHighlights = hlCtrl;

  const marginsCtrl = initMargins(
    marginLeft,
    marginRight,
    pagesCol,
    () => hlCtrl.highlights,
    () => viewer.scale,
    (hlId: string) => {
      hlCtrl.removeHighlight(hlId);
      updateCounts();
    },
  );
  activeMargins = marginsCtrl;

  const emptyHint = document.createElement("div");
  emptyHint.className = "empty-highlights-hint";
  emptyHint.textContent = "Select text to create your first highlight";
  marginRight.append(emptyHint);

  function updateCounts(): void {
    hlCount.textContent = `${hlCtrl.highlights.length} highlights`;
    emptyHint.style.display = hlCtrl.highlights.length > 0 ? "none" : "";
  }
  updateCounts();

  hlCtrl.onHighlightsChange = () => {
    updateCounts();
    marginsCtrl.update();
  };
  hlCtrl.onHighlightClick = (hlId: string) => {
    marginsCtrl.focusCard(hlId);
  };
  hlCtrl.onHighlightAsk = (hlId: string) => {
    marginsCtrl.openCardInput(hlId);
  };

  viewer.onPageRendered = (pageNum: number) => {
    hlCtrl.renderPage(pageNum);
    marginsCtrl.update();
  };

  const updateZoomLabel = (s: number): void => {
    zoomLevel.textContent = `${Math.round(s * 100)}%`;
  };
  updateZoomLabel(viewer.scale);
  viewer.onScaleChange = (s: number) => {
    updateZoomLabel(s);
    hlCtrl.rescale();
    marginsCtrl.update();
  };
  zoomIn.addEventListener("click", () => viewer.zoomIn());
  zoomOut.addEventListener("click", () => viewer.zoomOut());

  exportBtn.addEventListener("click", () => {
    exportNotes(
      hlCtrl.highlights,
      (hlId: string) => marginsCtrl.getMessages(hlId),
      state.doc.filename,
    );
  });

  activeWs = connectWS(docId, (event) => {
    marginsCtrl.handleWsEvent(event);
  });
}

async function initModelPicker(select: HTMLSelectElement): Promise<void> {
  try {
    const [models, { model: current }] = await Promise.all([
      getModels(),
      getSelectedModel(),
    ]);
    for (const m of models) {
      const opt = document.createElement("option");
      opt.value = `${m.provider}/${m.id}`;
      opt.textContent = m.name;
      if (current === `${m.provider}/${m.id}`) opt.selected = true;
      select.append(opt);
    }
    select.addEventListener("change", () => {
      void setSelectedModel(select.value).catch((err) =>
        showToast(err instanceof Error ? err.message : String(err)),
      );
    });
  } catch {
    const opt = document.createElement("option");
    opt.textContent = "No models available";
    select.append(opt);
    select.disabled = true;
  }
}

function navButton(label: string, title: string): HTMLButtonElement {
  const btn = document.createElement("button");
  btn.className = "nav-btn";
  btn.textContent = label;
  btn.title = title;
  return btn;
}

route();

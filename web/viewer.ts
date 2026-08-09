import { GlobalWorkerOptions, getDocument, TextLayer } from "pdfjs-dist";
import type { PDFDocumentProxy, PDFPageProxy, RenderTask } from "pdfjs-dist";
import { docPdfUrl } from "./api.ts";
import { disableSelectionFix, enableSelectionFix } from "./textselection.ts";

GlobalWorkerOptions.workerSrc = "/assets/pdf.worker.min.mjs";

/** How far outside the viewport pages are kept rendered. */
const RENDER_MARGIN = "1500px";
const MIN_SCALE = 0.5;
const MAX_SCALE = 4;
const ZOOM_STEP = 1.2;

interface PageState {
  pageNum: number; // 1-based
  proxy: PDFPageProxy;
  baseWidth: number; // scale-1 CSS px
  baseHeight: number;
  el: HTMLDivElement;
  visible: boolean;
  rendered: boolean;
  rendering: boolean;
  renderTask: RenderTask | null;
  textLayer: TextLayer | null;
}

export interface Viewer {
  readonly scale: number;
  readonly pageCount: number;
  /** Page container elements, index 0 = page 1. */
  readonly pageEls: HTMLDivElement[];
  zoomIn(): void;
  zoomOut(): void;
  onScaleChange: ((scale: number) => void) | null;
  onPageRendered: ((pageNum: number) => void) | null;
  destroy(): void;
}

export async function createViewer(container: HTMLElement, docId: string): Promise<Viewer> {
  const loadingTask = getDocument({ url: docPdfUrl(docId) });
  const pdf: PDFDocumentProxy = await loadingTask.promise;

  const pages: PageState[] = [];
  for (let i = 1; i <= pdf.numPages; i++) {
    const proxy = await pdf.getPage(i);
    const vp = proxy.getViewport({ scale: 1 });
    const el = document.createElement("div");
    el.className = "page";
    el.dataset.page = String(i);
    el.style.setProperty("--user-unit", String(proxy.userUnit));
    pages.push({
      pageNum: i,
      proxy,
      baseWidth: vp.width,
      baseHeight: vp.height,
      el,
      visible: false,
      rendered: false,
      rendering: false,
      renderTask: null,
      textLayer: null,
    });
  }

  // Initial scale: fit page 1 to the container's width (capped).
  const availableWidth = container.clientWidth;
  if (availableWidth <= 0) throw new Error("viewer container has no width");
  let scale = clamp(availableWidth / pages[0]!.baseWidth, MIN_SCALE, 1.5);

  function applyPageDimensions(p: PageState): void {
    p.el.style.width = `${p.baseWidth * scale}px`;
    p.el.style.height = `${p.baseHeight * scale}px`;
    p.el.style.setProperty("--scale-factor", String(scale));
  }

  for (const p of pages) {
    applyPageDimensions(p);
    container.append(p.el);
  }

  async function renderPage(p: PageState): Promise<void> {
    if (p.rendered || p.rendering) return;
    p.rendering = true;
    const renderScale = scale;
    const viewport = p.proxy.getViewport({ scale: renderScale });
    const dpr = window.devicePixelRatio || 1;

    const canvas = document.createElement("canvas");
    canvas.className = "page-canvas";
    canvas.width = Math.floor(viewport.width * dpr);
    canvas.height = Math.floor(viewport.height * dpr);

    const highlightLayer = document.createElement("div");
    highlightLayer.className = "highlightLayer";

    const textLayerDiv = document.createElement("div");
    textLayerDiv.className = "textLayer";

    p.el.append(canvas, highlightLayer, textLayerDiv);

    p.renderTask = p.proxy.render({
      canvas,
      viewport,
      transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined,
    });
    p.textLayer = new TextLayer({
      textContentSource: p.proxy.streamTextContent(),
      container: textLayerDiv,
      viewport,
    });

    try {
      await Promise.all([p.renderTask.promise, p.textLayer.render()]);
    } catch (err) {
      // Cancellation (zoom / scroll-away mid-render) is expected; anything else is a bug.
      if ((err as { name?: string }).name !== "RenderingCancelledException") throw err;
      clearPage(p);
      return;
    } finally {
      p.rendering = false;
    }
    p.rendered = true;
    enableSelectionFix(textLayerDiv);
    onPageRendered?.(p.pageNum);
    if (renderScale !== scale) {
      // Zoom changed while rendering — redo at the current scale.
      clearPage(p);
      if (p.visible) void renderPage(p);
    }
  }

  function clearPage(p: PageState): void {
    const textLayerDiv = p.el.querySelector<HTMLElement>(".textLayer");
    if (textLayerDiv) disableSelectionFix(textLayerDiv);
    p.renderTask?.cancel();
    p.renderTask = null;
    p.textLayer?.cancel();
    p.textLayer = null;
    p.el.replaceChildren();
    p.rendered = false;
    p.rendering = false;
  }

  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        const p = pages[Number((entry.target as HTMLElement).dataset.page) - 1]!;
        p.visible = entry.isIntersecting;
        if (p.visible) void renderPage(p);
        else if (p.rendered || p.rendering) clearPage(p);
      }
    },
    { rootMargin: `${RENDER_MARGIN} 0px` },
  );
  for (const p of pages) observer.observe(p.el);

  let onScaleChange: ((s: number) => void) | null = null;
  let onPageRendered: ((pageNum: number) => void) | null = null;

  function setScale(next: number): void {
    const clamped = clamp(next, MIN_SCALE, MAX_SCALE);
    if (clamped === scale) return;

    // Keep the viewport anchored at the same document position.
    const scrollRatio =
      (window.scrollY + window.innerHeight / 2 - container.offsetTop) / container.scrollHeight;

    scale = clamped;
    for (const p of pages) {
      if (p.rendered || p.rendering) clearPage(p);
      applyPageDimensions(p);
    }
    window.scrollTo({
      top: container.offsetTop + scrollRatio * container.scrollHeight - window.innerHeight / 2,
    });
    for (const p of pages) if (p.visible) void renderPage(p);
    onScaleChange?.(scale);
  }

  function onKeyDown(e: KeyboardEvent): void {
    if (!(e.metaKey || e.ctrlKey)) return;
    if (e.key === "=" || e.key === "+") {
      e.preventDefault();
      setScale(scale * ZOOM_STEP);
    } else if (e.key === "-") {
      e.preventDefault();
      setScale(scale / ZOOM_STEP);
    }
  }
  window.addEventListener("keydown", onKeyDown);

  return {
    get scale() {
      return scale;
    },
    get pageCount() {
      return pages.length;
    },
    get pageEls() {
      return pages.map((p) => p.el);
    },
    zoomIn: () => setScale(scale * ZOOM_STEP),
    zoomOut: () => setScale(scale / ZOOM_STEP),
    set onScaleChange(fn: ((s: number) => void) | null) {
      onScaleChange = fn;
    },
    get onScaleChange() {
      return onScaleChange;
    },
    set onPageRendered(fn: ((pageNum: number) => void) | null) {
      onPageRendered = fn;
    },
    get onPageRendered() {
      return onPageRendered;
    },
    destroy() {
      window.removeEventListener("keydown", onKeyDown);
      observer.disconnect();
      for (const p of pages) clearPage(p);
      container.replaceChildren();
      void loadingTask.destroy();
    },
  };
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

import { GlobalWorkerOptions, getDocument, TextLayer } from "pdfjs-dist";
import type { PDFDocumentProxy, PDFPageProxy, RenderTask } from "pdfjs-dist";
import { docPdfUrl } from "./api.ts";
import { disableSelectionFix, enableSelectionFix } from "./textselection.ts";

GlobalWorkerOptions.workerSrc = "/assets/pdf.worker.min.mjs";

/** How far outside the viewport pages are kept rendered. */
const RENDER_MARGIN = "1500px";
const MIN_SCALE = 0.5;
const MAX_SCALE = 4;
/** Fit-to-width never enlarges past this; explicit zoom can. */
const MAX_FIT_SCALE = 1.5;
const ZOOM_STEP = 1.2;
const RESIZE_DEBOUNCE_MS = 150;

interface DeviceSize {
  width: number;
  height: number;
}

interface PageState {
  pageNum: number; // 1-based
  /** Loaded on first render; until then dimensions are page 1's. */
  proxy: PDFPageProxy | null;
  proxyPromise: Promise<PDFPageProxy> | null;
  baseWidth: number; // scale-1 CSS px
  baseHeight: number;
  el: HTMLDivElement;
  visible: boolean;
  rendered: boolean;
  rendering: boolean;
  renderTask: RenderTask | null;
  canvas: HTMLCanvasElement | null;
  /** Latest device-pixel size of the canvas as laid out by the browser. */
  deviceSize: DeviceSize | null;
  textLayer: TextLayer | null;
  /** Bumped by clearPage so an in-flight renderPage knows it was cancelled. */
  generation: number;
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

  // Only page 1 is fetched up front; the rest use its size as a placeholder
  // and load their own proxy (and real size) when first scrolled near.
  const firstProxy = await pdf.getPage(1);
  const firstVp = firstProxy.getViewport({ scale: 1 });
  const pages: PageState[] = [];
  for (let i = 1; i <= pdf.numPages; i++) {
    const el = document.createElement("div");
    el.className = "page";
    el.dataset.page = String(i);
    const p: PageState = {
      pageNum: i,
      proxy: null,
      proxyPromise: null,
      baseWidth: firstVp.width,
      baseHeight: firstVp.height,
      el,
      visible: false,
      rendered: false,
      rendering: false,
      renderTask: null,
      canvas: null,
      deviceSize: null,
      textLayer: null,
      generation: 0,
    };
    if (i === 1) setProxy(p, firstProxy);
    pages.push(p);
  }

  function setProxy(p: PageState, proxy: PDFPageProxy): void {
    const vp = proxy.getViewport({ scale: 1 });
    p.proxy = proxy;
    p.baseWidth = vp.width;
    p.baseHeight = vp.height;
    p.el.style.setProperty("--user-unit", String(proxy.userUnit));
  }

  async function loadProxy(p: PageState): Promise<PDFPageProxy> {
    if (p.proxy) return p.proxy;
    p.proxyPromise ??= pdf.getPage(p.pageNum).then((proxy) => {
      setProxy(p, proxy);
      applyPageDimensions(p);
      return proxy;
    });
    return p.proxyPromise;
  }

  // The container's min-width is the width pages should fit (it tracks the
  // viewport via CSS). Zoom is kept relative to that fit, so resizing the
  // window rescales pages while preserving the user's zoom.
  function fitScale(): number {
    const availableWidth = parseFloat(getComputedStyle(container).minWidth);
    if (!(availableWidth > 0)) throw new Error("viewer container has no min-width");
    return clamp(availableWidth / pages[0]!.baseWidth, MIN_SCALE, MAX_FIT_SCALE);
  }
  let scale = fitScale();
  let zoomFactor = 1;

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
    const generation = p.generation;
    const proxy = await loadProxy(p);
    if (generation !== p.generation) return; // cleared while loading
    const renderScale = scale;
    const viewport = proxy.getViewport({ scale: renderScale });

    const canvas = document.createElement("canvas");
    canvas.className = "page-canvas";
    canvas.dataset.page = String(p.pageNum);
    p.canvas = canvas;

    const highlightLayer = document.createElement("div");
    highlightLayer.className = "highlightLayer";

    const textLayerDiv = document.createElement("div");
    textLayerDiv.className = "textLayer";

    p.el.append(canvas, highlightLayer, textLayerDiv);

    // Size the backing store to the exact device pixels the browser will
    // display the canvas at. Anything else (e.g. floor(cssWidth * dpr), or a
    // page at a fractional offset that gets pixel-snapped) makes the browser
    // resample the bitmap, which visibly softens text.
    const size = await measureCanvas(canvas);
    if (!size || generation !== p.generation) return; // cleared while measuring
    canvas.width = size.width;
    canvas.height = size.height;

    p.renderTask = proxy.render({
      canvas,
      viewport,
      transform: [size.width / viewport.width, 0, 0, size.height / viewport.height, 0, 0],
    });
    p.textLayer = new TextLayer({
      textContentSource: proxy.streamTextContent(),
      container: textLayerDiv,
      viewport,
    });

    try {
      await Promise.all([p.renderTask.promise, p.textLayer.render()]);
    } catch (err) {
      // Cleared mid-render (zoom / scroll-away / density change): the page may
      // already be re-rendering, so leave its state alone.
      if (generation !== p.generation) return;
      p.rendering = false;
      if ((err as { name?: string }).name !== "RenderingCancelledException") throw err;
      clearPage(p);
      return;
    }
    if (generation !== p.generation) return;
    p.rendering = false;
    p.rendered = true;
    enableSelectionFix(textLayerDiv);
    onPageRendered?.(p.pageNum);
    if (renderScale !== scale || !matchesDeviceSize(p)) {
      // Zoom or display density changed while rendering — redo.
      clearPage(p);
      if (p.visible) void renderPage(p);
    }
  }

  function clearPage(p: PageState): void {
    p.generation++;
    const textLayerDiv = p.el.querySelector<HTMLElement>(".textLayer");
    if (textLayerDiv) disableSelectionFix(textLayerDiv);
    p.renderTask?.cancel();
    p.renderTask = null;
    if (p.canvas) {
      canvasObserver.unobserve(p.canvas);
      pendingMeasure.get(p.canvas)?.(null);
      pendingMeasure.delete(p.canvas);
      p.canvas = null;
    }
    p.deviceSize = null;
    p.textLayer?.cancel();
    p.textLayer = null;
    p.el.replaceChildren();
    p.rendered = false;
    p.rendering = false;
  }

  // Watches each rendered canvas's device-pixel size: the first report sizes
  // the backing store; later changes (browser zoom, moving to a display with a
  // different density, layout shifts that change pixel snapping) re-render.
  const pendingMeasure = new Map<HTMLCanvasElement, (size: DeviceSize | null) => void>();
  const canvasObserver = new ResizeObserver((entries) => {
    for (const entry of entries) {
      const canvas = entry.target as HTMLCanvasElement;
      const p = pages[Number(canvas.dataset.page) - 1]!;
      p.deviceSize = deviceSize(entry);
      const resolve = pendingMeasure.get(canvas);
      if (resolve) {
        pendingMeasure.delete(canvas);
        resolve(p.deviceSize);
      } else if (p.rendered && !matchesDeviceSize(p)) {
        clearPage(p);
        if (p.visible) void renderPage(p);
      }
    }
  });

  function measureCanvas(canvas: HTMLCanvasElement): Promise<DeviceSize | null> {
    return new Promise((resolve) => {
      pendingMeasure.set(canvas, resolve);
      try {
        canvasObserver.observe(canvas, { box: "device-pixel-content-box" });
      } catch {
        canvasObserver.observe(canvas); // Safari: no device-pixel-content-box
      }
    });
  }

  function matchesDeviceSize(p: PageState): boolean {
    const { canvas, deviceSize } = p;
    if (!canvas || !deviceSize) return true;
    return canvas.width === deviceSize.width && canvas.height === deviceSize.height;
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

  /** Explicit zoom by the user. */
  function setScale(next: number): void {
    const clamped = clamp(next, MIN_SCALE, MAX_SCALE);
    zoomFactor = clamped / fitScale();
    applyScale(clamped);
  }

  function applyScale(next: number): void {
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

  let resizeTimer: ReturnType<typeof setTimeout> | undefined;
  function onResize(): void {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => applyScale(fitScale() * zoomFactor), RESIZE_DEBOUNCE_MS);
  }
  window.addEventListener("resize", onResize);

  // Safari doesn't report device-pixel-content-box, so the canvas observer
  // misses density changes there; catch them via a resolution media query.
  let dprQuery: MediaQueryList | null = null;
  function watchDevicePixelRatio(): void {
    dprQuery = matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
    dprQuery.addEventListener("change", onDevicePixelRatioChange, { once: true });
  }
  function onDevicePixelRatioChange(): void {
    for (const p of pages) {
      if (!p.rendered && !p.rendering) continue;
      clearPage(p);
      if (p.visible) void renderPage(p);
    }
    watchDevicePixelRatio();
  }
  watchDevicePixelRatio();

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
      window.removeEventListener("resize", onResize);
      clearTimeout(resizeTimer);
      dprQuery?.removeEventListener("change", onDevicePixelRatioChange);
      observer.disconnect();
      canvasObserver.disconnect();
      for (const p of pages) clearPage(p);
      container.replaceChildren();
      void loadingTask.destroy();
    },
  };
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

function deviceSize(entry: ResizeObserverEntry): DeviceSize {
  const dpr = window.devicePixelRatio || 1;
  const estimate = {
    width: Math.round(entry.contentRect.width * dpr),
    height: Math.round(entry.contentRect.height * dpr),
  };
  // The exact size can differ from the estimate by a pixel of snapping. A
  // larger gap means it's unreliable (DevTools DPR emulation doesn't scale it).
  const box = entry.devicePixelContentBoxSize?.[0];
  if (
    box &&
    Math.abs(box.inlineSize - estimate.width) <= 1 &&
    Math.abs(box.blockSize - estimate.height) <= 1
  ) {
    return { width: box.inlineSize, height: box.blockSize };
  }
  return estimate;
}

import type { Highlight } from "./api.ts";
import { createHighlight as apiCreateHighlight } from "./api.ts";
import { showToast } from "./main.ts";
import type { HighlightColor, SelectionInfo } from "./picker.ts";
import { initPicker } from "./picker.ts";

export interface HighlightsController {
  readonly highlights: Highlight[];
  onHighlightsChange: (() => void) | null;
  onHighlightClick: ((hlId: string) => void) | null;
  onHighlightAsk: ((hlId: string) => void) | null;
  renderPage(pageNum: number): void;
  rescale(): void;
  removeHighlight(hlId: string): void;
  destroy(): void;
}

export function initHighlights(
  docId: string,
  existing: Highlight[],
  pageEls: HTMLDivElement[],
  scaleFn: () => number,
): HighlightsController {
  const highlights: Highlight[] = [...existing];
  const needsReanchor = new Set(existing.map((h) => h.id));
  let onChange: (() => void) | null = null;
  let onClickHL: ((hlId: string) => void) | null = null;
  let onAskHL: ((hlId: string) => void) | null = null;

  function renderHighlightRects(hl: Highlight): void {
    const pageEl = pageEls[hl.page - 1];
    if (!pageEl) return;
    const layer = pageEl.querySelector<HTMLElement>(".highlightLayer");
    if (!layer) return;

    const scale = scaleFn();
    for (const r of hl.rects) {
      const div = document.createElement("div");
      div.className = "hl-rect";
      div.dataset.hlId = hl.id;
      div.style.left = `${r.x * scale}px`;
      div.style.top = `${r.y * scale}px`;
      div.style.width = `${r.w * scale}px`;
      div.style.height = `${r.h * scale}px`;
      div.style.background = hl.color + "33";
      div.style.position = "absolute";
      div.style.cursor = "pointer";
      div.addEventListener("click", () => onClickHL?.(hl.id));
      layer.append(div);
    }
  }

  function clearHighlightRects(hlId: string): void {
    for (const el of document.querySelectorAll<HTMLElement>(`.hl-rect[data-hl-id="${hlId}"]`)) {
      el.remove();
    }
  }

  function rescaleAllRects(): void {
    const scale = scaleFn();
    for (const hl of highlights) {
      const rects = document.querySelectorAll<HTMLElement>(`.hl-rect[data-hl-id="${hl.id}"]`);
      rects.forEach((div, i) => {
        const r = hl.rects[i];
        if (!r) return;
        div.style.left = `${r.x * scale}px`;
        div.style.top = `${r.y * scale}px`;
        div.style.width = `${r.w * scale}px`;
        div.style.height = `${r.h * scale}px`;
      });
    }
  }

  function renderPageHighlights(pageNum: number): void {
    for (const hl of highlights) {
      if (hl.page !== pageNum) continue;
      if (needsReanchor.has(hl.id)) {
        reanchor(hl, pageEls);
        needsReanchor.delete(hl.id);
      }
      clearHighlightRects(hl.id);
      renderHighlightRects(hl);
    }
  }

  const destroyPicker = initPicker(
    document.body,
    {
      onHighlightOnly(color: HighlightColor, sel: SelectionInfo) {
        void createHighlight(color, sel, false);
      },
      onHighlightAsk(color: HighlightColor, sel: SelectionInfo) {
        void createHighlight(color, sel, true);
      },
    },
    scaleFn,
  );

  async function createHighlight(
    color: HighlightColor,
    sel: SelectionInfo,
    ask: boolean,
  ): Promise<void> {
    window.getSelection()?.removeAllRanges();
    try {
      const hl = await apiCreateHighlight(docId, {
        page: sel.page,
        start_offset: sel.startOffset,
        end_offset: sel.endOffset,
        text: sel.text,
        color,
        rects: sel.rects,
      });
      highlights.push(hl);
      renderHighlightRects(hl);
      onChange?.();
      if (ask) {
        onAskHL?.(hl.id);
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    }
  }

  return {
    get highlights() {
      return highlights;
    },
    set onHighlightsChange(fn: (() => void) | null) {
      onChange = fn;
    },
    get onHighlightsChange() {
      return onChange;
    },
    set onHighlightClick(fn: ((hlId: string) => void) | null) {
      onClickHL = fn;
    },
    get onHighlightClick() {
      return onClickHL;
    },
    set onHighlightAsk(fn: ((hlId: string) => void) | null) {
      onAskHL = fn;
    },
    get onHighlightAsk() {
      return onAskHL;
    },
    renderPage(pageNum: number) {
      renderPageHighlights(pageNum);
    },
    rescale() {
      rescaleAllRects();
    },
    removeHighlight(hlId: string) {
      const idx = highlights.findIndex((h) => h.id === hlId);
      if (idx === -1) return;
      highlights.splice(idx, 1);
      clearHighlightRects(hlId);
      onChange?.();
    },
    destroy() {
      destroyPicker();
    },
  };
}

function reanchor(hl: Highlight, pageEls: HTMLDivElement[]): void {
  const pageEl = pageEls[hl.page - 1];
  if (!pageEl) return;
  const textLayer = pageEl.querySelector<HTMLElement>(".textLayer");
  if (!textLayer) return;

  const layerText = textLayerText(textLayer);
  const expected = hl.text;
  const slice = layerText.slice(hl.start_offset, hl.end_offset);

  if (slice === expected) return;

  const idx = layerText.indexOf(expected);
  if (idx !== -1) {
    hl.start_offset = idx;
    hl.end_offset = idx + expected.length;
    return;
  }
  (hl as any).lost = true;
}

function textLayerText(textLayer: HTMLElement): string {
  const walker = document.createTreeWalker(textLayer, NodeFilter.SHOW_TEXT);
  let text = "";
  while (walker.nextNode()) {
    text += walker.currentNode.textContent;
  }
  return text;
}

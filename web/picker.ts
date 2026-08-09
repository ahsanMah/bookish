import { showToast } from "./main.ts";

export const COLORS = ["#0088b0", "#d6006c", "#edbb00", "#605d5d"] as const;
export type HighlightColor = (typeof COLORS)[number];

export interface SelectionInfo {
  page: number;
  startOffset: number;
  endOffset: number;
  text: string;
  rects: Array<{ x: number; y: number; w: number; h: number }>;
  selectionRect: DOMRect;
}

export interface PickerCallbacks {
  onHighlightOnly(color: HighlightColor, sel: SelectionInfo): void;
  onHighlightAsk(color: HighlightColor, sel: SelectionInfo): void;
}

let pickerEl: HTMLElement | null = null;
let selectedColor: HighlightColor = COLORS[0];
let pendingSelection: SelectionInfo | null = null;
let callbacks: PickerCallbacks | null = null;
let getScale: (() => number) | null = null;

export function initPicker(
  container: HTMLElement,
  cbs: PickerCallbacks,
  scaleFn: () => number,
): () => void {
  callbacks = cbs;
  getScale = scaleFn;

  const onMouseUp = (e: MouseEvent) => {
    if (pickerEl) return;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.toString().trim()) return;

    const range = sel.getRangeAt(0);
    const text = sel.toString().trim();
    if (text.length < 3) return;

    const textLayer = (range.commonAncestorContainer instanceof HTMLElement
      ? range.commonAncestorContainer
      : range.commonAncestorContainer.parentElement
    )?.closest(".textLayer");
    if (!textLayer) return;

    const pageEl = textLayer.closest<HTMLElement>(".page");
    if (!pageEl) return;

    const startPage = range.startContainer instanceof HTMLElement
      ? range.startContainer.closest(".page")
      : range.startContainer.parentElement?.closest(".page");
    const endPage = range.endContainer instanceof HTMLElement
      ? range.endContainer.closest(".page")
      : range.endContainer.parentElement?.closest(".page");
    if (startPage !== endPage) {
      showToast("Multi-page selections are not supported yet");
      return;
    }

    const page = Number(pageEl.dataset.page);
    const scale = getScale!();
    const pageRect = pageEl.getBoundingClientRect();

    const { startOffset, endOffset } = computeOffsets(
      textLayer as HTMLElement,
      range,
    );

    const clientRects = range.getClientRects();
    const rects: SelectionInfo["rects"] = [];
    for (let i = 0; i < clientRects.length; i++) {
      const r = clientRects[i]!;
      rects.push({
        x: (r.left - pageRect.left) / scale,
        y: (r.top - pageRect.top) / scale,
        w: r.width / scale,
        h: r.height / scale,
      });
    }

    pendingSelection = {
      page,
      startOffset,
      endOffset,
      text,
      rects,
      selectionRect: range.getBoundingClientRect(),
    };

    showPicker(pendingSelection.selectionRect);
  };

  const onMouseDown = (e: MouseEvent) => {
    if (pickerEl && !pickerEl.contains(e.target as Node)) {
      dismissPicker();
    }
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Escape" && pickerEl) dismissPicker();
  };

  document.addEventListener("mouseup", onMouseUp);
  document.addEventListener("mousedown", onMouseDown);
  document.addEventListener("keydown", onKeyDown);

  return () => {
    document.removeEventListener("mouseup", onMouseUp);
    document.removeEventListener("mousedown", onMouseDown);
    document.removeEventListener("keydown", onKeyDown);
    dismissPicker();
  };
}

function computeOffsets(
  textLayer: HTMLElement,
  range: Range,
): { startOffset: number; endOffset: number } {
  const walker = document.createTreeWalker(textLayer, NodeFilter.SHOW_TEXT);
  let total = 0;
  let startOffset = -1;
  let endOffset = -1;
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (node === range.startContainer) startOffset = total + range.startOffset;
    if (node === range.endContainer) endOffset = total + range.endOffset;
    total += node.textContent!.length;
  }
  if (startOffset === -1 || endOffset === -1) {
    throw new Error("selection not within text layer");
  }
  return { startOffset, endOffset };
}

function showPicker(selRect: DOMRect): void {
  dismissPicker();
  const el = document.createElement("div");
  el.className = "highlight-picker";

  const x = Math.max(8, Math.min(selRect.left + selRect.width / 2 - 110, window.innerWidth - 240));
  const y = selRect.top - 44;
  el.style.left = `${x}px`;
  el.style.top = `${y}px`;

  for (const color of COLORS) {
    const btn = document.createElement("button");
    btn.className = "picker-color";
    btn.style.background = color;
    if (color === selectedColor) btn.style.borderColor = color;
    btn.addEventListener("click", () => {
      selectedColor = color;
      el.querySelectorAll<HTMLElement>(".picker-color").forEach((b) => {
        b.style.borderColor = b.style.background === color ? color : "transparent";
      });
    });
    el.append(btn);
  }

  const sep = document.createElement("div");
  sep.className = "picker-sep";
  el.append(sep);

  const hlBtn = document.createElement("button");
  hlBtn.className = "picker-action";
  hlBtn.textContent = "✓";
  hlBtn.title = "Highlight only";
  hlBtn.addEventListener("click", () => {
    if (!pendingSelection) return;
    callbacks!.onHighlightOnly(selectedColor, pendingSelection);
    dismissPicker();
  });

  const askBtn = document.createElement("button");
  askBtn.className = "picker-action";
  askBtn.textContent = "💬";
  askBtn.title = "Highlight & ask";
  askBtn.addEventListener("click", () => {
    if (!pendingSelection) return;
    callbacks!.onHighlightAsk(selectedColor, pendingSelection);
    dismissPicker();
  });

  const closeBtn = document.createElement("button");
  closeBtn.className = "picker-action picker-close";
  closeBtn.textContent = "✕";
  closeBtn.title = "Dismiss";
  closeBtn.addEventListener("click", dismissPicker);

  el.append(hlBtn, askBtn, closeBtn);
  document.body.append(el);
  pickerEl = el;
}

function dismissPicker(): void {
  pickerEl?.remove();
  pickerEl = null;
  pendingSelection = null;
}

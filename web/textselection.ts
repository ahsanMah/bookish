/**
 * Fixes text-selection flicker when the cursor crosses between lines: the gap
 * between text-layer spans makes the browser momentarily extend the selection
 * to the layer boundary. Port of pdfjs TextLayerBuilder's `.endOfContent` +
 * `selecting`-class technique (web/pdf_viewer.mjs) — the CSS side ships in the
 * extracted textlayer.css.
 */

const textLayers = new Map<HTMLElement, HTMLElement>();
const layerACs = new Map<HTMLElement, AbortController>();
let selectionAC: AbortController | null = null;

/** Call after a TextLayer has rendered into `textLayerDiv`. */
export function enableSelectionFix(textLayerDiv: HTMLElement): void {
  const end = document.createElement("div");
  end.className = "endOfContent";
  textLayerDiv.append(end);
  const ac = new AbortController();
  textLayerDiv.addEventListener("mousedown", () => textLayerDiv.classList.add("selecting"), {
    signal: ac.signal,
  });
  layerACs.set(textLayerDiv, ac);
  textLayers.set(textLayerDiv, end);
  enableGlobalListener();
}

/** Call when the text layer is destroyed. */
export function disableSelectionFix(textLayerDiv: HTMLElement): void {
  layerACs.get(textLayerDiv)?.abort();
  layerACs.delete(textLayerDiv);
  textLayers.delete(textLayerDiv);
  if (textLayers.size === 0) {
    selectionAC?.abort();
    selectionAC = null;
  }
}

function reset(end: HTMLElement, textLayer: HTMLElement): void {
  textLayer.append(end);
  end.style.width = "";
  end.style.height = "";
  textLayer.classList.remove("selecting");
}

function enableGlobalListener(): void {
  if (selectionAC) return;
  selectionAC = new AbortController();
  const { signal } = selectionAC;

  let isPointerDown = false;
  document.addEventListener("pointerdown", () => (isPointerDown = true), { signal });
  document.addEventListener(
    "pointerup",
    () => {
      isPointerDown = false;
      textLayers.forEach(reset);
    },
    { signal },
  );
  window.addEventListener(
    "blur",
    () => {
      isPointerDown = false;
      textLayers.forEach(reset);
    },
    { signal },
  );
  document.addEventListener(
    "keyup",
    () => {
      if (!isPointerDown) textLayers.forEach(reset);
    },
    { signal },
  );

  // Firefox and Chromium >= 148 handle inter-line selection correctly once the
  // endOfContent div exists; older Chromium and Safari need the div moved next
  // to the selection anchor with user-select re-enabled.
  let isFirefoxOrModernChromium: boolean | undefined;
  let prevRange: Range | undefined;

  document.addEventListener(
    "selectionchange",
    () => {
      const selection = document.getSelection();
      if (!selection || selection.rangeCount === 0) {
        textLayers.forEach(reset);
        return;
      }

      const activeTextLayers = new Set<HTMLElement>();
      for (let i = 0; i < selection.rangeCount; i++) {
        const range = selection.getRangeAt(i);
        for (const textLayerDiv of textLayers.keys()) {
          if (!activeTextLayers.has(textLayerDiv) && range.intersectsNode(textLayerDiv)) {
            activeTextLayers.add(textLayerDiv);
          }
        }
      }
      for (const [textLayerDiv, endDiv] of textLayers) {
        if (activeTextLayers.has(textLayerDiv)) {
          textLayerDiv.classList.add("selecting");
        } else {
          reset(endDiv, textLayerDiv);
        }
      }

      if (isFirefoxOrModernChromium === undefined) {
        const firstLayer = textLayers.keys().next().value;
        if (!firstLayer) return;
        isFirefoxOrModernChromium =
          getComputedStyle(firstLayer).getPropertyValue("-moz-user-select") === "none";
        if (!isFirefoxOrModernChromium) {
          const uaData = (
            navigator as Navigator & {
              userAgentData?: { brands: Array<{ brand: string; version: string }> };
            }
          ).userAgentData;
          const chromiumVersion = uaData
            ? uaData.brands.find(({ brand }) => brand === "Chromium")?.version
            : /\bChrome\/(\d+)\b/.exec(navigator.userAgent)?.[1];
          isFirefoxOrModernChromium = !!chromiumVersion && parseInt(chromiumVersion, 10) >= 148;
        }
      }
      if (isFirefoxOrModernChromium) return;

      // Legacy path (older Chromium, Safari): park the endOfContent div beside
      // the moving edge of the selection so the browser has a stable, full-size
      // selectable target between lines.
      const range = selection.getRangeAt(0);
      const modifyStart =
        prevRange &&
        (range.compareBoundaryPoints(Range.END_TO_END, prevRange) === 0 ||
          range.compareBoundaryPoints(Range.START_TO_END, prevRange) === 0);
      let anchor: Node | null = modifyStart ? range.startContainer : range.endContainer;
      if (anchor.nodeType === Node.TEXT_NODE) anchor = anchor.parentNode;
      if (!anchor) return;

      if (!modifyStart && range.endOffset === 0) {
        do {
          while (anchor && !anchor.previousSibling) anchor = anchor.parentNode;
          if (!anchor) return;
          anchor = anchor.previousSibling;
        } while (anchor && !anchor.childNodes.length);
      }
      if (!anchor) return;

      const parentTextLayer = (anchor as Element).parentElement?.closest?.(
        ".textLayer",
      ) as HTMLElement | null;
      const endDiv = parentTextLayer ? textLayers.get(parentTextLayer) : undefined;
      if (endDiv && parentTextLayer) {
        endDiv.style.width = parentTextLayer.style.width;
        endDiv.style.height = parentTextLayer.style.height;
        endDiv.style.userSelect = "text";
        (anchor as Element).parentElement!.insertBefore(
          endDiv,
          modifyStart ? (anchor as Element) : anchor.nextSibling,
        );
      }
      prevRange = range.cloneRange();
    },
    { signal },
  );
}

import type { Highlight, WsEvent } from "./api.ts";
import {
  createThread,
  deleteHighlight as apiDeleteHighlight,
  editMessage,
  sendMessage,
} from "./api.ts";
import { showToast } from "./main.ts";

export interface MarginsController {
  update(): void;
  destroy(): void;
  focusCard(highlightId: string): void;
  openCardInput(highlightId: string): void;
  handleWsEvent(event: WsEvent): void;
  getMessages(hlId: string): Array<{ role: string; text: string }>;
}

interface CardState {
  collapsed: boolean;
  showInput: boolean;
  inputVal: string;
  /** Index into `messages` of the user message being edited, if any. */
  editing: number | null;
  editVal: string;
  messages: Array<{ role: "user" | "assistant" | "loading"; text: string }>;
}

export function initMargins(
  leftCol: HTMLElement,
  rightCol: HTMLElement,
  pagesCol: HTMLElement,
  getHighlights: () => Highlight[],
  getScale: () => number,
  onHighlightDeleted: (hlId: string) => void,
): MarginsController {
  const cardStates = new Map<string, CardState>();
  const cardEls = new Map<string, HTMLElement>();
  const cardSides = new Map<string, "left" | "right">();

  const svgOverlay = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svgOverlay.id = "lines-overlay";
  svgOverlay.style.cssText =
    "position:fixed;top:0;left:0;width:100%;height:100%;pointer-events:none;z-index:50";
  document.body.append(svgOverlay);

  function getOrCreateState(hlId: string): CardState {
    let s = cardStates.get(hlId);
    if (!s) {
      s = {
        collapsed: false,
        showInput: false,
        inputVal: "",
        editing: null,
        editVal: "",
        messages: [],
      };
      cardStates.set(hlId, s);
    }
    return s;
  }

  function buildCard(hl: Highlight): HTMLElement {
    const state = getOrCreateState(hl.id);
    const card = document.createElement("div");
    card.className = "comment-card";
    card.id = `card-${hl.id}`;

    // Header row
    const header = document.createElement("div");
    header.className = "card-header";
    header.addEventListener("click", () => {
      state.collapsed = !state.collapsed;
      rebuildCard(hl);
      scheduleUpdate();
    });

    const dot = document.createElement("div");
    dot.className = "card-dot";
    dot.style.background = hl.color;

    const snippet = document.createElement("span");
    snippet.className = "card-snippet";
    if ((hl as any).lost) {
      snippet.textContent = "⚠ Highlight lost";
      snippet.classList.add("card-snippet-lost");
    } else {
      const snippetText =
        hl.text.length > 77 ? hl.text.slice(0, 77) + "…" : hl.text;
      snippet.textContent = snippetText;
    }

    const chevron = document.createElement("span");
    chevron.className = "card-chevron";
    chevron.textContent = state.collapsed ? "›" : "⌄";

    const nonLoadingCount = state.messages.filter(
      (m) => m.role !== "loading",
    ).length;
    header.append(dot, snippet);
    if (nonLoadingCount > 0) {
      const badge = document.createElement("span");
      badge.className = "card-badge";
      badge.textContent = String(nonLoadingCount);
      header.append(badge);
    }
    header.append(chevron);

    // Delete button
    const del = document.createElement("button");
    del.className = "card-delete";
    del.textContent = "×";
    del.title = "Delete highlight";
    del.addEventListener("click", (e) => {
      e.stopPropagation();
      void apiDeleteHighlight(hl.doc_id, hl.id).then(() => {
        cardStates.delete(hl.id);
        cardEls.delete(hl.id);
        cardSides.delete(hl.id);
        onHighlightDeleted(hl.id);
        scheduleUpdate();
      }).catch((err) => showToast(err instanceof Error ? err.message : String(err)));
    });

    card.append(header, del);

    if (!state.collapsed) {
      const body = document.createElement("div");
      body.className = "card-body";

      const busy = state.messages.some((m) => m.role === "loading");
      state.messages.forEach((msg, i) => {
        const bubble = document.createElement("div");
        bubble.className = `card-msg card-msg-${msg.role}`;
        if (state.editing === i) {
          bubble.classList.add("card-msg-editing");
          const input = document.createElement("textarea");
          input.className = "card-edit-input";
          input.value = state.editVal;
          input.rows = 3;
          input.addEventListener("input", () => (state.editVal = input.value));
          const cancel = () => {
            state.editing = null;
            rebuildCard(hl);
            scheduleUpdate();
          };
          input.addEventListener("keydown", (e) => {
            e.stopPropagation();
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              if (state.editVal.trim()) void doEdit(hl, state);
            } else if (e.key === "Escape") {
              cancel();
            }
          });
          const actions = document.createElement("div");
          actions.className = "card-edit-actions";
          const cancelBtn = document.createElement("button");
          cancelBtn.className = "card-edit-cancel";
          cancelBtn.textContent = "Cancel";
          cancelBtn.addEventListener("click", cancel);
          const saveBtn = document.createElement("button");
          saveBtn.className = "card-edit-save";
          saveBtn.textContent = "Save & resend";
          saveBtn.addEventListener("click", () => {
            if (state.editVal.trim()) void doEdit(hl, state);
          });
          actions.append(cancelBtn, saveBtn);
          bubble.append(input, actions);
          requestAnimationFrame(() => input.focus({ preventScroll: true }));
        } else if (msg.role === "loading") {
          bubble.innerHTML = '<span class="thinking-pulse">Thinking…</span>';
        } else {
          const label = document.createElement("span");
          label.className = "card-msg-label";
          label.textContent = msg.role === "user" ? "You" : "Assistant";
          const text = document.createElement("span");
          text.textContent = msg.text;
          bubble.append(label, text);
          if (msg.role === "user" && hl.thread && !busy && state.editing === null) {
            const editBtn = document.createElement("button");
            editBtn.className = "card-msg-edit";
            editBtn.textContent = "Edit";
            editBtn.title = "Edit and resend (replaces the replies after it)";
            editBtn.addEventListener("click", () => {
              state.editing = i;
              state.editVal = msg.text;
              state.showInput = false;
              rebuildCard(hl);
              scheduleUpdate();
            });
            bubble.append(editBtn);
          }
        }
        body.append(bubble);
      });

      if (state.showInput) {
        const row = document.createElement("div");
        row.className = "card-input-row";
        const input = document.createElement("input");
        input.className = "card-input";
        input.placeholder = "Ask a follow-up…";
        input.value = state.inputVal;
        input.addEventListener("input", (e) => {
          state.inputVal = (e.target as HTMLInputElement).value;
        });
        input.addEventListener("keydown", (e) => {
          if (e.key === "Enter" && state.inputVal.trim()) {
            void doSend(hl, state);
          }
          if (e.key === "Escape") {
            state.showInput = false;
            state.inputVal = "";
            rebuildCard(hl);
            scheduleUpdate();
          }
        });
        const sendBtn = document.createElement("button");
        sendBtn.className = "card-send";
        sendBtn.textContent = "→";
        sendBtn.addEventListener("click", () => {
          if (state.inputVal.trim()) {
            void doSend(hl, state);
          }
        });
        row.append(input, sendBtn);
        body.append(row);
        requestAnimationFrame(() => input.focus({ preventScroll: true }));
      } else {
        const replyBtn = document.createElement("button");
        replyBtn.className = "card-reply-btn";
        replyBtn.textContent = "Reply";
        replyBtn.addEventListener("click", () => {
          state.showInput = true;
          rebuildCard(hl);
          scheduleUpdate();
        });
        body.append(replyBtn);
      }

      card.append(body);
    }

    return card;
  }

  function rebuildCard(hl: Highlight): void {
    const old = cardEls.get(hl.id);
    const body = old?.querySelector(".card-body");
    const prevScroll = body ? body.scrollTop : 0;
    const newCard = buildCard(hl);
    if (old?.parentElement) {
      old.replaceWith(newCard);
    }
    cardEls.set(hl.id, newCard);
    const newBody = newCard.querySelector(".card-body");
    if (newBody && prevScroll > 0) {
      newBody.scrollTop = prevScroll;
    }
  }

  function updateLastBubbleText(hlId: string, text: string): void {
    const card = cardEls.get(hlId);
    if (!card) return;
    const body = card.querySelector(".card-body");
    if (!body) return;
    const bubbles = body.querySelectorAll(".card-msg-assistant");
    const last = bubbles[bubbles.length - 1];
    if (!last) return;
    const textEl = last.querySelector("span:last-child");
    if (textEl) textEl.textContent = text;
    body.scrollTop = body.scrollHeight;
  }

  function determineSide(
    hl: Highlight,
    leftCount: number,
    rightCount: number,
  ): "left" | "right" {
    const existing = cardSides.get(hl.id);
    if (existing) return existing;

    const pageEl = document.querySelector<HTMLElement>(
      `.page[data-page="${hl.page}"]`,
    );
    if (!pageEl || hl.rects.length === 0) return "right";

    const scale = getScale();
    const pageRect = pageEl.getBoundingClientRect();
    const firstRect = hl.rects[0]!;
    const hlCenterX = pageRect.left + firstRect.x * scale + (firstRect.w * scale) / 2;
    const pagesRect = pagesCol.getBoundingClientRect();
    const colCenter = pagesRect.left + pagesRect.width / 2;

    if (leftCount < rightCount) return "left";
    if (rightCount < leftCount) return "right";
    return hlCenterX < colCenter ? "left" : "right";
  }

  function getHighlightViewportTop(hl: Highlight): number {
    const pageEl = document.querySelector<HTMLElement>(
      `.page[data-page="${hl.page}"]`,
    );
    if (!pageEl || hl.rects.length === 0) return 0;
    const scale = getScale();
    const pageRect = pageEl.getBoundingClientRect();
    return pageRect.top + hl.rects[0]!.y * scale;
  }

  const GAP = 12;

  let rafPending = false;
  function scheduleUpdate(): void {
    if (rafPending) return;
    rafPending = true;
    requestAnimationFrame(() => {
      rafPending = false;
      doUpdate();
    });
  }

  /** The column a card is shown in; all go right when the left margin is hidden (narrow windows). */
  function displaySide(hlId: string): "left" | "right" {
    return leftCol.offsetWidth === 0 ? "right" : cardSides.get(hlId)!;
  }

  function doUpdate(): void {
    const highlights = getHighlights();

    // Remove cards for deleted highlights
    for (const id of cardEls.keys()) {
      if (!highlights.some((h) => h.id === id)) {
        cardEls.get(id)?.remove();
        cardEls.delete(id);
        cardStates.delete(id);
        cardSides.delete(id);
      }
    }

    // Sort by vertical position
    const sorted = [...highlights].sort(
      (a, b) => getHighlightViewportTop(a) - getHighlightViewportTop(b),
    );

    // Assign sides
    let leftCount = 0;
    let rightCount = 0;
    for (const hl of sorted) {
      if (cardSides.has(hl.id)) {
        if (cardSides.get(hl.id) === "left") leftCount++;
        else rightCount++;
      }
    }
    for (const hl of sorted) {
      if (!cardSides.has(hl.id)) {
        const side = determineSide(hl, leftCount, rightCount);
        cardSides.set(hl.id, side);
        if (side === "left") leftCount++;
        else rightCount++;
      }
    }

    // Ensure cards exist
    for (const hl of sorted) {
      if (!cardEls.has(hl.id)) {
        const card = buildCard(hl);
        cardEls.set(hl.id, card);
      }
    }

    // Place cards in their columns, preserving DOM position when unchanged
    // to avoid blurring focused inputs.
    const leftSorted = sorted.filter((hl) => displaySide(hl.id) === "left");
    const rightSorted = sorted.filter((hl) => displaySide(hl.id) === "right");
    reconcileChildren(leftCol, leftSorted.map((hl) => cardEls.get(hl.id)!));
    reconcileChildren(rightCol, rightSorted.map((hl) => cardEls.get(hl.id)!));

    // Position cards: each wants to align with its highlight but is pushed
    // down to avoid overlapping the previous card.
    const scrollTop = window.scrollY;
    const leftBottoms: number[] = [];
    const rightBottoms: number[] = [];

    for (const hl of sorted) {
      const card = cardEls.get(hl.id)!;
      const side = displaySide(hl.id);
      const col = side === "left" ? leftCol : rightCol;
      const colTop = col.getBoundingClientRect().top + scrollTop;
      const hlTop = getHighlightViewportTop(hl) + scrollTop;

      let desiredTop = hlTop - colTop;
      const bucket = side === "left" ? leftBottoms : rightBottoms;
      for (const prevBottom of bucket) {
        if (desiredTop < prevBottom + GAP) {
          desiredTop = prevBottom + GAP;
        }
      }

      card.style.position = "absolute";
      card.style.top = `${desiredTop}px`;
      card.style.width = "210px";

      const cardHeight = card.getBoundingClientRect().height;
      bucket.push(desiredTop + cardHeight);
    }

    // Draw connector lines
    svgOverlay.replaceChildren();
    for (const hl of sorted) {
      const card = cardEls.get(hl.id);
      if (!card || !cardSides.has(hl.id)) continue;
      const side = displaySide(hl.id);

      const pageEl = document.querySelector<HTMLElement>(
        `.page[data-page="${hl.page}"]`,
      );
      if (!pageEl || hl.rects.length === 0) continue;

      const scale = getScale();
      const pageRect = pageEl.getBoundingClientRect();
      const r = hl.rects[0]!;
      const hlY = pageRect.top + r.y * scale + (r.h * scale) / 2;

      const cardRect = card.getBoundingClientRect();
      const cardDotY = cardRect.top + 8;

      let x1: number, x2: number;
      if (side === "right") {
        x1 = pageRect.left + r.x * scale + r.w * scale + 2;
        x2 = cardRect.left;
      } else {
        x1 = pageRect.left + r.x * scale - 2;
        x2 = cardRect.right;
      }

      const line = document.createElementNS(
        "http://www.w3.org/2000/svg",
        "line",
      );
      line.setAttribute("x1", String(x1));
      line.setAttribute("y1", String(hlY));
      line.setAttribute("x2", String(x2));
      line.setAttribute("y2", String(cardDotY));
      line.setAttribute("stroke", hl.color);
      line.setAttribute("stroke-width", "1");
      line.setAttribute("stroke-opacity", "0.35");
      line.setAttribute("stroke-dasharray", "3,3");
      svgOverlay.append(line);
    }
  }

  // Map threadId → highlightId for WS event routing
  const threadToHighlight = new Map<string, string>();

  // Initialize from existing thread data
  function parseFirstUserMessage(text: string): string {
    const marker = "Their question: ";
    const idx = text.indexOf(marker);
    if (idx !== -1) return text.slice(idx + marker.length);
    return text;
  }

  function hydrateExistingThreads(): void {
    for (const hl of getHighlights()) {
      if (hl.thread) {
        threadToHighlight.set(hl.thread.id, hl.id);
        const state = getOrCreateState(hl.id);
        if (hl.thread.messages) {
          state.messages = hl.thread.messages.map((m, i) => ({
            role: m.role as "user" | "assistant",
            text: i === 0 && m.role === "user" ? parseFirstUserMessage(m.text) : m.text,
          }));
        }
      }
    }
  }
  hydrateExistingThreads();

  async function doSend(hl: Highlight, state: CardState): Promise<void> {
    const question = state.inputVal.trim();
    if (!question) return;

    state.messages.push({ role: "user", text: question });
    state.messages.push({ role: "loading", text: "" });
    state.showInput = false;
    state.inputVal = "";
    rebuildCard(hl);
    scheduleUpdate();

    try {
      if (!hl.thread) {
        const result = await createThread(hl.doc_id, hl.id, question);
        hl.thread = {
          id: result.threadId,
          highlight_id: hl.id,
          session_file: "",
          messages: [],
        };
        threadToHighlight.set(result.threadId, hl.id);
      } else {
        await sendMessage(hl.thread.id, question);
      }
    } catch (err) {
      // Remove loading indicator and show error
      state.messages = state.messages.filter((m) => m.role !== "loading");
      state.messages.push({
        role: "assistant",
        text: `Error: ${err instanceof Error ? err.message : String(err)}`,
      });
      state.showInput = true;
      rebuildCard(hl);
      scheduleUpdate();
    }
  }

  async function doEdit(hl: Highlight, state: CardState): Promise<void> {
    const msgIndex = state.editing;
    const question = state.editVal.trim();
    if (msgIndex === null || !question || !hl.thread) return;
    // The server counts user messages only.
    const userIndex = state.messages
      .slice(0, msgIndex)
      .filter((m) => m.role === "user").length;
    const previous = state.messages;

    state.messages = [
      ...state.messages.slice(0, msgIndex),
      { role: "user", text: question },
      { role: "loading", text: "" },
    ];
    state.editing = null;
    state.editVal = "";
    rebuildCard(hl);
    scheduleUpdate();

    try {
      await editMessage(hl.thread.id, userIndex, question);
    } catch (err) {
      state.messages = previous;
      rebuildCard(hl);
      scheduleUpdate();
      showToast(err instanceof Error ? err.message : String(err));
    }
  }

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      let collapsed = false;
      for (const [hlId, state] of cardStates) {
        if (state.showInput) {
          state.showInput = false;
          state.inputVal = "";
          const hl = getHighlights().find((h) => h.id === hlId);
          if (hl) rebuildCard(hl);
          collapsed = true;
        } else if (!state.collapsed) {
          state.collapsed = true;
          const hl = getHighlights().find((h) => h.id === hlId);
          if (hl) rebuildCard(hl);
          collapsed = true;
        }
      }
      if (collapsed) scheduleUpdate();
    }
  };
  document.addEventListener("keydown", onKeyDown);

  // Event-driven repositioning (no setInterval)
  const onScroll = () => scheduleUpdate();
  window.addEventListener("scroll", onScroll, true);

  const resizeObs = new ResizeObserver(() => scheduleUpdate());
  resizeObs.observe(pagesCol);
  // Window resizes can move the columns (or hide the left one) without
  // changing the pages column's size.
  window.addEventListener("resize", onScroll);

  return {
    update: scheduleUpdate,
    destroy() {
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onScroll);
      resizeObs.disconnect();
      svgOverlay.remove();
      leftCol.replaceChildren();
      rightCol.replaceChildren();
    },
    focusCard(highlightId: string) {
      const state = getOrCreateState(highlightId);
      state.collapsed = false;
      const hl = getHighlights().find((h) => h.id === highlightId);
      if (hl) rebuildCard(hl);
      scheduleUpdate();

      requestAnimationFrame(() => {
        const card = cardEls.get(highlightId);
        if (card) {
          card.style.transition = "outline 0.2s";
          card.style.outline = "2px solid var(--accent)";
          card.style.outlineOffset = "4px";
          card.style.borderRadius = "2px";
          setTimeout(() => {
            card.style.outline = "none";
          }, 1200);
        }
      });
    },
    openCardInput(highlightId: string) {
      const state = getOrCreateState(highlightId);
      state.collapsed = false;
      state.showInput = true;
      const hl = getHighlights().find((h) => h.id === highlightId);
      if (hl) rebuildCard(hl);
      scheduleUpdate();
    },
    handleWsEvent(event: WsEvent) {
      const hlId = threadToHighlight.get(event.threadId);
      if (!hlId) return;
      const state = cardStates.get(hlId);
      if (!state) return;
      const hl = getHighlights().find((h) => h.id === hlId);
      if (!hl) return;

      if (event.type === "delta") {
        // Replace loading with streaming assistant message
        const last = state.messages[state.messages.length - 1];
        if (last?.role === "loading") {
          state.messages[state.messages.length - 1] = {
            role: "assistant",
            text: event.text,
          };
          rebuildCard(hl);
          scheduleUpdate();
        } else if (last?.role === "assistant") {
          last.text += event.text;
          updateLastBubbleText(hl.id, last.text);
        }
      } else if (event.type === "done") {
        // Remove any remaining loading indicator
        state.messages = state.messages.filter((m) => m.role !== "loading");
        state.showInput = true;
        rebuildCard(hl);
        scheduleUpdate();
      } else if (event.type === "error") {
        state.messages = state.messages.filter((m) => m.role !== "loading");
        state.messages.push({
          role: "assistant",
          text: `Error: ${event.message}`,
        });
        state.showInput = true;
        rebuildCard(hl);
        scheduleUpdate();
      }
    },
    getMessages(hlId: string): Array<{ role: string; text: string }> {
      const state = cardStates.get(hlId);
      if (!state) return [];
      return state.messages.filter((m) => m.role !== "loading");
    },
  };
}

/**
 * Makes the comment cards in `parent` match `desired`, in order. Other
 * children (e.g. the empty-state hint) are left alone.
 */
function reconcileChildren(parent: HTMLElement, desired: HTMLElement[]): void {
  const desiredSet = new Set(desired);
  const cards = () => [...parent.children].filter((c) => c.classList.contains("comment-card"));
  // Remove cards not in the desired list
  for (const child of cards()) {
    if (!desiredSet.has(child as HTMLElement)) {
      child.remove();
    }
  }
  // Append/reorder to match desired order, skipping cards already in position
  const current = cards();
  let i = 0;
  for (const el of desired) {
    const cursor = current[i] ?? null;
    if (el === cursor) {
      i++;
    } else {
      parent.insertBefore(el, cursor);
      const moved = current.indexOf(el, i);
      if (moved !== -1) current.splice(moved, 1);
    }
  }
}

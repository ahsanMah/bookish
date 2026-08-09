# bookish — Product Development Plan

A PDF reader with text highlighting and per-highlight LLM conversations rendered
as margin comments. This document is the handoff spec for implementing the
remaining build steps. Read it fully before writing code.

---

## 1. Background & Context

### 1.1 The reference implementation

`Document Reader.dc.html` (repo root) is a working prototype of the target UX,
built for an HTML article instead of a PDF. **Read it before starting any UI
step** — it is the source of truth for interaction design and contains portable
logic. Its behaviors:

1. **Select text → color-picker popover** appears above the selection with 4
   highlight colors (`#0088b0` cyan, `#d6006c` magenta, `#edbb00` yellow,
   `#605d5d` neutral), plus two actions: *highlight only* and *highlight & ask*,
   plus dismiss. Clicking outside dismisses. Selections < 3 chars are ignored.
2. **Highlights** are anchored as character offsets into the article's text
   content (computed with a `TreeWalker`), rendered as `<mark>` elements with
   `color + "33"` background and a 2px solid bottom border in the highlight color.
   Clicking a highlight scrolls/expands and briefly outlines its comment card.
3. **Margin comment cards** sit in 240px columns either side of a ~680px article
   column. Each card: color dot + italic 2-line snippet + collapse chevron +
   message count. Expanded: scrollable thread (max-height 280px), user messages
   on neutral background, assistant on accent background, "Thinking…" pulse
   while loading, reply input or "Reply" button.
4. **Card layout algorithm** (`_updatePositions`): sort highlights by vertical
   position of their first mark; each card wants to sit level with its highlight
   but is pushed down to avoid overlapping the previous card (12px gap); side
   (left/right) chosen by balancing counts, tie-broken by which half of the
   article the highlight sits in. Dashed SVG connector lines
   (`stroke-opacity 0.35`, `stroke-dasharray 3,3`, highlight color) run from the
   highlight edge to the card's color dot, in a fixed full-viewport
   `pointer-events: none` SVG overlay.
5. **LLM thread per highlight**: system prompt = subject-matter-expert
   instructions + full document text; first user message =
   `The reader highlighted this passage: "…"\n\nTheir question: …`; follow-ups
   continue the same conversation. (The reference used `window.claude.complete`;
   we replace this with pi — see §3.)
6. **Export**: top nav shows highlight count + Export button producing a
   Markdown file (`> quoted passage` + **You:**/**Assistant:** thread per
   highlight), downloaded client-side via Blob.

### 1.2 Product decisions already made

- **pi** (`@earendil-works/pi-coding-agent`) is the LLM harness — chosen so
  providers can be swapped and the system prompt modified in one place.
  Use the **SDK in-process** (not RPC mode).
- **Architecture**: browser front-end + local Bun server. Kept
  desktop-bundleable (Tauri sidecar / Electron) by two rules:
  1. All front-end network calls go through a single `web/api.ts` module with a
     configurable base URL. No fetch/WS calls anywhere else.
  2. Server binds `127.0.0.1` on a **dynamic port** (already done). All
     persistence roots under one configurable data dir (already done:
     `$BOOKISH_DATA_DIR`, default `./data`).
- **Stack**: Bun for everything (runtime, bundler via `Bun.build`, `bun:sqlite`,
  `Bun.serve` HTTP + WebSocket). Front-end is **vanilla TypeScript, no
  framework** — the reference's imperative DOM logic ports directly. One
  hand-written CSS file. Dependencies stay at: `pdfjs-dist`,
  `@earendil-works/pi-coding-agent`, `@types/bun`, `typescript`.
- **Minimal & snappy** is a product requirement: lazy page rendering, no polling
  loops (use `ResizeObserver`/`IntersectionObserver` + `requestAnimationFrame`),
  streaming LLM replies, `thinkingLevel: "off"`.
- **Both small and large PDFs from day one** via the context strategy in §3.2.

### 1.3 Engineering conventions (binding)

From the project's AGENTS.md:

- **Offensive programming**: fail fast and visibly on internal bugs. No default
  fallback values papering over broken invariants. Handle *external* errors
  gracefully (bad uploads, LLM/provider failures, missing text layers) but
  crash/throw on internal inconsistencies (e.g. a thread id with no session).
- **Do not implement more than the step asks.** Know the boundary of your task.
- **Commit as you go**, one commit per coherent unit of work.
- Follow the Bun conventions in this repo (use `bun`, `bun:sqlite`, `Bun.serve`;
  never express/vite/npm).

### 1.4 Known pdfjs gotchas (already hit in step 1)

- pdfjs v6: `destroy()` lives on the **loading task**, not the document proxy.
- `getDocument({ data })` **detaches the buffer you pass** — hand it a copy
  (`bytes.slice()`) if you need the bytes afterwards.
- In Bun/Node use `pdfjs-dist/legacy/build/pdf.mjs`. In the browser use the
  regular build and set `GlobalWorkerOptions.workerSrc` to the bundled
  `pdf.worker.min.mjs` (serve it as a static asset).

---

## 2. Current state (step 1 — DONE)

```
server/main.ts   Bun.serve, 127.0.0.1 + dynamic port, routes below
server/pdf.ts    extractPdf(bytes) → { fingerprint, pageCount, pages[], charCount }
server/db.ts     bun:sqlite (WAL), schema + query helpers, data-dir setup
web/index.html   placeholder
```

Existing API:

| Route | Behavior |
|---|---|
| `POST /api/docs` (multipart `file`) | extract text, dedupe by fingerprint, store PDF bytes at `data/pdfs/<id>.pdf`, insert `docs` + `doc_pages`. 422 on unreadable PDFs and on zero extractable text (scanned docs). Returns `{ doc, existed }`. |
| `GET /api/docs` | list docs, newest first |
| `GET /api/docs/:id/state` | `{ doc, highlights: [{...row, rects: parsed, thread}] }` |
| `GET /api/docs/:id/pdf` | raw bytes, `application/pdf` |
| `GET /` | `web/index.html` |
| `GET /assets/:name` | files from `web/dist/` |

SQLite schema (see `server/db.ts` for exact DDL):

- `docs(id /* pdf fingerprint */, filename, page_count, char_count, created_at)`
- `doc_pages(doc_id, page /* 1-based */, text)`
- `highlights(id, doc_id, page, start_offset, end_offset, text, color, rects /* JSON */, created_at)`
- `threads(id, highlight_id UNIQUE, session_file)`

---

## 3. Design decisions for the remaining steps

### 3.1 Highlight anchoring model (PDF adaptation)

The reference anchored into one HTML body; PDFs anchor **per page**:

- Anchor = `{ page, startOffset, endOffset, text }` where offsets are character
  positions into the concatenation of that page's **browser text-layer** span
  contents (same `TreeWalker` technique as the reference, scoped to one page's
  text layer). `text` is stored as a re-anchoring fallback if offsets drift
  across pdfjs versions (search the page text for `text`; if found at a
  different offset, use that; if not found, render the card with a "highlight
  lost" state — do not silently drop it).
- **Rendering**: do NOT mutate the text layer with `<mark>` (pdfjs rebuilds it).
  Compute `range.getClientRects()`, convert to **page-relative coordinates at
  scale 1** (divide by current scale), store as `rects` JSON:
  `[{ x, y, w, h }, …]`. Draw tinted, absolutely-positioned divs in a dedicated
  highlight layer per page, sandwiched between canvas and text layer, rescaled
  on zoom. Tint = `color + "33"`, plus 2px bottom border in the color, matching
  the reference. Highlight divs are click targets (focus the comment card).
- Server-extracted text (`doc_pages`) is **only** for LLM context; browser
  text-layer offsets are only for anchoring. They never need to match.

### 3.2 LLM context strategy (small AND large PDFs)

Decided per document at thread-creation time, threshold **40,000 chars** total
(`docs.char_count`):

- **Always** in the system prompt: expert-reader instructions (port from the
  reference: cite specific phrases, be concise, 2–4 sentences), doc filename,
  page count, and the full text of the highlight's page ± 1 page.
- **Small** (`char_count <= 40_000`): also inline the entire document text.
  Create the session with `noTools: "all"`.
- **Large**: register two custom tools via `defineTool`:
  - `read_pages({ from, to })` → concatenated text of pages `from..to`
    (1-based, clamp/validate against page count; reject ranges > 20 pages).
  - `search_document({ query })` → case-insensitive literal search across
    `doc_pages`, returns up to ~20 matches as `page N: …context…`.
- First user message (both cases):
  `The reader highlighted this passage on page N: "…"\n\nTheir question: …`
- Follow-ups: plain `session.prompt(question)` — pi carries history.

### 3.3 pi session model

- **One `AgentSession` per comment thread**, created lazily on first question.
- `SessionManager.create(SESSIONS_DIR)` for persistence (`SESSIONS_DIR` is
  exported by `server/db.ts`); store the resulting `session.sessionFile` in the
  `threads` row. Reopen with `SessionManager.open(sessionFile)` after restart.
- `DefaultResourceLoader` with `systemPromptOverride` (per-thread prompt from
  §3.2). Do **not** let it pick up this repo's own extensions/AGENTS.md context:
  pass a `cwd` pointing at the data dir, and verify at runtime that the built
  system prompt is what you set.
- `thinkingLevel: "off"`.
- Keep live sessions in an in-memory `Map<threadId, AgentSession>`; recreate
  from the session file on demand. Throw if a `threads` row references a
  missing session file (internal invariant).
- pi resolves provider auth from env vars / `~/.pi/agent/auth.json`
  automatically via `ModelRuntime`. Model selection: default from pi settings;
  step 6 adds a picker.

### 3.4 Streaming transport

- One WebSocket endpoint `GET /ws` (upgrade in `Bun.serve`). Server pushes JSON
  events: `{ type: "delta", threadId, text }`,
  `{ type: "done", threadId }`, `{ type: "error", threadId, message }`.
- Wire pi → WS by subscribing to session events: forward
  `message_update`/`text_delta` deltas; `agent_end` → `done`. LLM/provider
  failures surface as `error` events (external error, handled gracefully).
- `POST /threads/:tid/messages` returns `202` immediately; the reply arrives
  over the WS. The front-end appends deltas into the assistant bubble
  (replacing the "Thinking…" placeholder on first delta).

---

## 4. Remaining steps

Each step ends with: manual verification of the listed checks, then a commit.
Steps 2–4 are pure front-end + trivial API additions; step 5 is the pi
integration; step 6 is polish.

### Step 2 — Viewer: PDF rendering + text layer

**Goal**: open the app, upload/pick a PDF, read it with selectable text.

- `web/api.ts`: transport module. `const BASE = ""` (same origin) with a single
  place to override; typed wrappers for every REST call + a `connectWS()`
  helper. *All* later steps use this module — never a bare `fetch` elsewhere.
- `web/main.ts` + `web/viewer.ts`:
  - Landing state: doc list (`GET /api/docs`) + drag-drop/file-input upload
    (`POST /api/docs`), then route to `#/doc/<id>` (hash routing, no library).
  - Reader state: fetch `/api/docs/:id/pdf`, `getDocument`, render pages into a
    center column (~680–800px). Per page: `<div class="page">` wrapping canvas +
    text layer (`TextLayer` from pdfjs-dist) + (empty for now) highlight layer.
  - **Lazy rendering**: `IntersectionObserver`; render pages near the viewport,
    destroy canvases far outside it (keep ~2-page margin each side). Page divs
    get fixed dimensions from `page.getViewport({ scale })` up front so scroll
    height is stable before rendering.
  - Zoom: buttons + Cmd/Ctrl-plus/minus, re-render at new scale. Store scale as
    a module-level constant path — highlight rects (step 3) are scale-1
    normalized.
  - 3-column grid `240px 1fr 240px` and top nav (title, highlight count
    placeholder, Export button placeholder) per the reference's layout.
- Build: `Bun.build` bundling `web/main.ts` → `web/dist/`, plus copy
  `pdf.worker.min.mjs` and `pdfjs-dist` text-layer CSS into `web/dist/`. Add a
  `package.json` script (`bun run build:web`) and a `--watch` variant. Server
  already serves `web/dist` at `/assets/*`; update `index.html` accordingly.
- `web/styles.css`: hand-written; borrow the reference's look (system font
  stack or similar, neutral palette, accent `#0088b0`).

**Checks**: upload → doc opens; 100+ page PDF scrolls smoothly with lazy
rendering; text is selectable; zoom works; reload restores the doc via URL hash.

### Step 3 — Highlights

**Goal**: the full select → picker → persistent highlight loop, sans LLM.

- Port `_onMouseUp`/`_onMouseDown` picker logic from the reference
  (`web/picker.ts`): popover with the 4 colors + *highlight only* +
  *highlight & ask* + dismiss. Position above the selection, clamped to
  viewport. Ignore selections outside text layers or spanning multiple pages
  (multi-page selection: reject with a small toast — v1 boundary).
- `web/highlights.ts`:
  - On create: compute per-page char offsets (TreeWalker over the page's text
    layer), client rects → scale-1 page-relative rects, snippet (77 chars + …).
    `POST /api/docs/:id/highlights` → row; render immediately.
  - On load (`state` endpoint): re-anchor per §3.1 (offsets → verify `text`
    matches → fallback search → "lost" state), draw highlight layers.
  - Click highlight → focus its card (step 4 wires the card side).
  - Delete: small × affordance on the card (step 4) →
    `DELETE /api/docs/:id/highlights/:hid` (add route; also cascade-delete the
    thread row — session files can stay on disk).
- Server: `POST /api/docs/:id/highlights` (validate: page in range, offsets
  sane, color in the 4-color set — 400 otherwise), `DELETE` route. IDs:
  `crypto.randomUUID()`.
- *Highlight & ask* stores the highlight and opens the card with the input
  focused (LLM wiring lands in step 5; until then sending can no-op with a
  visible "not wired yet" toast).

**Checks**: create highlights in all 4 colors; reload → highlights reappear at
the right spots; zoom → highlights track; delete works; multi-page selection
rejected gracefully.

### Step 4 — Margin comments UI

**Goal**: the reference's margin experience over the PDF viewer.

- `web/margins.ts`: port `buildCommentData`, `_updatePositions`,
  `_determineSide`, `_focusComment`, and the connector-line computation from the
  reference nearly verbatim, with these changes:
  - Position cards relative to the **first highlight rect** (page-relative rect
    → viewport via the page element's bounding rect + scale) instead of
    `<mark>` elements.
  - **No `setInterval` polling.** Reposition on: scroll (rAF-throttled), resize
    (`ResizeObserver` on the layout root), zoom, card expand/collapse, message
    append, highlight create/delete.
  - Cards for far-offscreen highlights may skip DOM (viewport culling) if
    needed for perf; measure first, don't pre-optimize.
- Card contents per the reference (§1.1 #3): collapsed header, expandable
  thread, reply input, message count badge. Messages render from local state;
  step 5 populates assistant messages.
- Export (`web/export.ts`): port `_exportNotes` — Markdown with
  `## Highlight N (page P)`, quoted passage, thread transcript; Blob download.
- Top nav: live highlight count, working Export button.

**Checks**: many highlights stack without overlap on both sides; connector lines
land on cards; collapse/expand relayouts; clicking a highlight focuses+outlines
its card; export produces correct Markdown.

### Step 5 — pi integration (the core)

**Goal**: *highlight & ask* and follow-ups produce streamed assistant replies.

- `server/agent.ts`:
  - `createThreadSession(doc, highlight)` implementing §3.2 + §3.3 exactly:
    system prompt assembly, small/large branch, custom tools for large docs,
    `SessionManager.create(SESSIONS_DIR)`, `thinkingLevel: "off"`.
  - `getOrReopenSession(threadRow)` for restarts (`SessionManager.open`).
  - Session event subscription → WS broadcast (§3.4).
  - Message history for hydration: derive from `session.messages` (pi's
    `AgentMessage[]`; map to `{ role, text }`, skipping tool-call internals) —
    do not build a parallel message store.
- Routes:
  - `POST /api/docs/:id/highlights/:hid/thread` → create `threads` row +
    session, ask the initial question. Body: `{ question }`. 409 if thread
    already exists.
  - `POST /api/threads/:tid/messages` body `{ question }` → 202, reply streams
    over WS. 409 if the session is currently streaming (front-end disables the
    input while waiting — keep v1 simple, no queueing).
  - Extend `GET /api/docs/:id/state` threads with hydrated
    `messages: [{ role, text }]`.
  - `GET /ws` upgrade + per-connection subscription (single doc per connection
    is fine; client sends `{ docId }` on open).
- Front-end: wire the step-3/4 card input to these routes; "Thinking…" pulse →
  first delta swaps to streaming text; `error` events render an error bubble
  with a retry affordance (re-send the same question).
- Verify with both a small (< 40k chars) and a large PDF; for the large one,
  confirm via logs/session file that the agent actually called `read_pages` or
  `search_document` when asked something outside the highlight's pages.

**Checks**: ask on small PDF → cited, concise streamed answer; follow-up keeps
context; restart server → thread history survives (hydrated from session file)
and follow-ups still work; large PDF → tool-using answers; provider outage →
error bubble, no crash.

### Step 6 — Polish

- **Model picker**: `GET /api/models` from `modelRuntime.getAvailable()`
  (grouped `provider/model-id`); nav dropdown; selection stored server-side and
  applied to **new** sessions (existing threads keep their model; simplest
  correct behavior). Persist choice in SQLite (a 1-row `settings` table) — not
  in pi's global settings.
- Empty/edge states: no docs yet, doc with zero highlights, "highlight lost"
  cards (§3.1), scanned-PDF rejection message on upload.
- Keyboard: Enter sends (already), Esc dismisses picker / collapses card.
- README: update run instructions (`bun run build:web && bun run server/main.ts`),
  document the WS protocol and the 40k threshold.
- Optional if time allows (confirm with the user first — task boundary!):
  session resume listing, per-thread model display.

**Checks**: switch model → new threads use it; all empty states render; README
instructions work from a clean clone (`rm -rf data`).

---

## 5. File map (target)

```
server/
  main.ts        routes + static + WS upgrade
  db.ts          sqlite + helpers (extend, don't rewrite)
  pdf.ts         extraction (done)
  agent.ts       pi sessions, prompts, tools, WS broadcast   [step 5]
web/
  index.html     shell, loads /assets/main.js + styles       [step 2]
  api.ts         ALL network I/O                             [step 2]
  main.ts        routing, landing, top nav                   [step 2]
  viewer.ts      pdfjs rendering, lazy pages, zoom           [step 2]
  picker.ts      selection → color popover                   [step 3]
  highlights.ts  anchoring, rects, layers, persistence       [step 3]
  margins.ts     cards, stacking, connectors                 [step 4]
  export.ts      markdown export                             [step 4]
  styles.css                                                  [step 2]
```

## 6. Reference material

- `Document Reader.dc.html` — UX source of truth (template + `Component` class).
- pi SDK docs: `/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent/docs/sdk.md`
  (see `createAgentSession`, `DefaultResourceLoader.systemPromptOverride`,
  `defineTool`, `SessionManager`, `ModelRuntime`, event subscription); examples
  in `.../examples/sdk/`.
- pdfjs text layer: `pdfjs-dist` package (`TextLayer` export, `text_layer` CSS).

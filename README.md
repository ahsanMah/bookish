# bookish

A PDF reader with highlighting and per-highlight LLM conversations in the margins.
Modeled on `Document Reader.dc.html`; uses [pi](https://github.com/earendil-works/pi)
as the LLM agent harness.

## Stack

- **Bun** — runtime, bundler, SQLite (`bun:sqlite`), HTTP + WebSocket server
- **pdfjs-dist** — PDF rendering (browser) and text extraction (server)
- **vanilla TS** front-end, no framework
- **@earendil-works/pi-coding-agent** — one agent session per comment thread

## Run

```bash
bun install
bun run build:web
bun run server/main.ts
```

The server binds `127.0.0.1:3000` (set `PORT` to change it) and prints its URL.
Data (SQLite DB, uploaded PDFs, pi session files) lives in `./data`
or `$BOOKISH_DATA_DIR`.

### Environment variables

| Variable | Default | Description |
|---|---|---|
| `BOOKISH_DATA_DIR` | `./data` | Root for all persisted data |
| `PORT` | `3000` | Port for the HTTP server |
| `PROMPT_DEBUG` | unset | When set, dumps system prompts to `data/sessions/<id>.prompt.txt` |

## Model selection

The model picker in the top nav shows all models with valid auth (via
pi's `ModelRuntime.getAvailable()`). The selection is stored in SQLite
(`settings` table) and applied to **new** thread sessions — existing
threads keep the model they were created with.

Fallback: if no model is selected, pi uses its default from
`~/.pi/agent/settings.json`.

## LLM context strategy

The system prompt is built per thread in `server/agent.ts` → `buildSystemPrompt()`.
The small/large boundary is **40,000 characters** (`docs.char_count`).

**Always included:**
- Expert-reader instructions (cite specific phrases, 2–4 sentences)
- Document filename and page count

**Small documents** (≤ 40,000 chars):
- Full document text inlined in the system prompt
- No tools (`noTools: "all"`)

**Large documents** (> 40,000 chars):
- The highlight's page ± 1 page inlined in the system prompt
- Two custom tools available to the agent:
  - `read_pages({ from, to })` — returns up to 20 pages at a time
  - `search_document({ query })` — case-insensitive literal search, up to 20 matches

The first user message is always:
`The reader highlighted this passage on page N: "…"\nTheir question: …`

## WebSocket protocol

A single `GET /ws` endpoint upgrades to WebSocket. On open, the client
sends `{ docId }` to subscribe. The server pushes JSON events:

| Event | Shape |
|---|---|
| `delta` | `{ type: "delta", threadId, text }` — streaming token |
| `done` | `{ type: "done", threadId }` — stream complete |
| `error` | `{ type: "error", threadId, message }` — LLM/provider failure |

The client reconnects automatically after 2 seconds on close.

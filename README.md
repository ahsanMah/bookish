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
bun run server/main.ts
```

The server binds `127.0.0.1` on a dynamic port and prints its URL.
Data (SQLite DB, uploaded PDFs, pi session files) lives in `./data`
or `$BOOKISH_DATA_DIR`.

## LLM system prompt

The system prompt is built per thread in `server/agent.ts` → `buildSystemPrompt()`.

**Always included:**
- Expert-reader instructions (cite specific phrases, 2–4 sentences)
- Document filename and page count

**Small documents** (≤ 40,000 chars / `docs.char_count`):
- Full document text, all pages, inlined in the system prompt
- No tools (`noTools: "all"`)

**Large documents** (> 40,000 chars):
- The highlight's page ± 1 page (3 pages max) inlined in the system prompt
- Two custom tools available to the agent:
  - `read_pages({ from, to })` — returns up to 20 pages at a time
  - `search_document({ query })` — case-insensitive literal search, up to 20 matches

The first user message is always:
`The reader highlighted this passage on page N: "…"\nTheir question: …`

Model and provider are inherited from pi's global config
(`~/.pi/agent/settings.json` → `defaultProvider` / `defaultModel`).

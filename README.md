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

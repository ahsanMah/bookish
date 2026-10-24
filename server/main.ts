import { join } from "node:path";
import {
  PDF_DIR,
  db,
  deleteHighlight,
  getDoc,
  getHighlight,
  getThreadForHighlight,
  insertDoc,
  insertHighlight,
  listDocs,
  listHighlights,
} from "./db.ts";
import { extractPdf } from "./pdf.ts";
import {
  createThreadSession,
  getAvailableModels,
  getOrReopenSession,
  getSessionMessages,
  promptSession,
  rewindToUserMessage,
  type WsBroadcast,
  type WsEvent,
} from "./agent.ts";
import { getSetting, setSetting } from "./db.ts";
import type { ServerWebSocket } from "bun";

const WEB_DIR = join(import.meta.dir, "..", "web");

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

// ---------------------------------------------------------------- WebSocket

interface WsData {
  docId: string;
}

const wsClients = new Set<ServerWebSocket<WsData>>();

const broadcast: WsBroadcast = (docId, event) => {
  const msg = JSON.stringify(event);
  for (const ws of wsClients) {
    if (ws.data.docId === docId) {
      ws.send(msg);
    }
  }
};

/** The first message of a thread carries the highlighted passage. */
function firstThreadMessage(hl: { page: number; text: string }, question: string): string {
  return `The reader highlighted this passage on page ${hl.page}: "${hl.text}"\n\nTheir question: ${question}`;
}

// Track which threads are currently streaming to reject concurrent prompts
const streamingThreads = new Set<string>();

// ---------------------------------------------------------------- Server

const server = Bun.serve<WsData>({
  hostname: "127.0.0.1",
  port: Number(process.env.PORT ?? 3000),

  routes: {
    "/": () => new Response(Bun.file(join(WEB_DIR, "index.html"))),
    "/assets/:name": (req) => {
      const file = Bun.file(join(WEB_DIR, "dist", req.params.name));
      return file.exists().then((ok) => (ok ? new Response(file) : json({ error: "not found" }, 404)));
    },

    "/api/docs": {
      GET: () => json(listDocs()),
      POST: async (req) => {
        const form = await req.formData();
        const file = form.get("file");
        if (!(file instanceof File)) return json({ error: "missing 'file' field" }, 400);

        const bytes = new Uint8Array(await file.arrayBuffer());
        let extracted;
        try {
          extracted = await extractPdf(bytes.slice());
        } catch (err) {
          return json({ error: `not a readable PDF: ${err}` }, 422);
        }

        const existing = getDoc(extracted.fingerprint);
        if (existing) return json({ doc: existing, existed: true });

        if (extracted.charCount === 0) {
          return json({ error: "PDF has no extractable text (scanned document?)" }, 422);
        }

        await Bun.write(join(PDF_DIR, `${extracted.fingerprint}.pdf`), bytes);
        const doc = {
          id: extracted.fingerprint,
          filename: file.name,
          page_count: extracted.pageCount,
          char_count: extracted.charCount,
          created_at: Date.now(),
        };
        insertDoc(doc, extracted.pages);
        return json({ doc, existed: false });
      },
    },

    "/api/docs/:id/pdf": (req) => {
      const doc = getDoc(req.params.id);
      if (!doc) return json({ error: "unknown doc" }, 404);
      return new Response(Bun.file(join(PDF_DIR, `${doc.id}.pdf`)), {
        headers: { "Content-Type": "application/pdf" },
      });
    },

    "/api/docs/:id/highlights": {
      POST: async (req) => {
        const doc = getDoc(req.params.id);
        if (!doc) return json({ error: "unknown doc" }, 404);

        const body = (await req.json()) as Record<string, unknown>;
        const VALID_COLORS = new Set(["#0088b0", "#d6006c", "#edbb00", "#605d5d"]);
        const { page, start_offset, end_offset, text, color, rects } = body;

        if (typeof page !== "number" || page < 1 || page > doc.page_count)
          return json({ error: "page out of range" }, 400);
        if (typeof start_offset !== "number" || typeof end_offset !== "number" || start_offset >= end_offset)
          return json({ error: "invalid offsets" }, 400);
        if (typeof text !== "string" || text.length < 1)
          return json({ error: "missing text" }, 400);
        if (typeof color !== "string" || !VALID_COLORS.has(color))
          return json({ error: "invalid color" }, 400);
        if (!Array.isArray(rects) || rects.length === 0)
          return json({ error: "missing rects" }, 400);

        const row = {
          id: crypto.randomUUID(),
          doc_id: doc.id,
          page: page as number,
          start_offset: start_offset as number,
          end_offset: end_offset as number,
          text: text as string,
          color: color as string,
          rects: JSON.stringify(rects),
          created_at: Date.now(),
        };
        insertHighlight(row);
        return json({ ...row, rects });
      },
    },

    "/api/docs/:id/highlights/:hid": {
      DELETE: (req) => {
        const doc = getDoc(req.params.id);
        if (!doc) return json({ error: "unknown doc" }, 404);
        const hl = getHighlight(req.params.hid);
        if (!hl || hl.doc_id !== doc.id) return json({ error: "unknown highlight" }, 404);
        deleteHighlight(hl.id);
        return json({ ok: true });
      },
    },

    "/api/docs/:id/highlights/:hid/thread": {
      POST: async (req) => {
        const doc = getDoc(req.params.id);
        if (!doc) return json({ error: "unknown doc" }, 404);
        const hl = getHighlight(req.params.hid);
        if (!hl || hl.doc_id !== doc.id) return json({ error: "unknown highlight" }, 404);

        const existing = getThreadForHighlight(hl.id);
        if (existing) return json({ error: "thread already exists" }, 409);

        const body = (await req.json()) as Record<string, unknown>;
        const question = body.question;
        if (typeof question !== "string" || !question.trim())
          return json({ error: "missing question" }, 400);

        let sess;
        try {
          sess = await createThreadSession(doc, hl);
        } catch (err) {
          console.error("[pi] failed to create session:", err);
          return json({ error: `failed to create session: ${err instanceof Error ? err.message : err}` }, 500);
        }

        const threadId = crypto.randomUUID();
        db.query(
          `INSERT INTO threads (id, highlight_id, session_file) VALUES ($id, $highlight_id, $session_file)`,
        ).run({
          id: threadId,
          highlight_id: hl.id,
          session_file: sess.sessionFile,
        });

        const firstMessage = firstThreadMessage(hl, question.trim());

        streamingThreads.add(threadId);
        promptSession(sess.session, threadId, firstMessage, broadcast, doc.id)
          .finally(() => streamingThreads.delete(threadId));

        return json({ threadId }, 202);
      },
    },

    "/api/threads/:tid/messages": {
      POST: async (req) => {
        const threadId = req.params.tid;
        const thread = db
          .query<{ id: string; highlight_id: string; session_file: string }, { id: string }>(
            `SELECT * FROM threads WHERE id = $id`,
          )
          .get({ id: threadId });
        if (!thread) return json({ error: "unknown thread" }, 404);

        if (streamingThreads.has(threadId))
          return json({ error: "thread is currently streaming" }, 409);

        const body = (await req.json()) as Record<string, unknown>;
        const question = body.question;
        if (typeof question !== "string" || !question.trim())
          return json({ error: "missing question" }, 400);

        const hl = getHighlight(thread.highlight_id);
        if (!hl) return json({ error: "highlight not found" }, 404);
        const doc = getDoc(hl.doc_id);
        if (!doc) return json({ error: "doc not found" }, 404);

        let session;
        try {
          session = await getOrReopenSession(thread, doc, hl);
        } catch (err) {
          console.error("[pi] failed to reopen session:", err);
          return json({ error: `failed to reopen session: ${err instanceof Error ? err.message : err}` }, 500);
        }

        streamingThreads.add(threadId);
        promptSession(session, threadId, question.trim(), broadcast, doc.id)
          .finally(() => streamingThreads.delete(threadId));

        return json({ ok: true }, 202);
      },
    },

    "/api/threads/:tid/messages/:index": {
      // Edit the index-th user message (0-based): drop it and everything after
      // it, then re-ask with the new text.
      PUT: async (req) => {
        const threadId = req.params.tid;
        const userIndex = Number(req.params.index);
        if (!Number.isInteger(userIndex) || userIndex < 0)
          return json({ error: "bad message index" }, 400);
        const thread = db
          .query<{ id: string; highlight_id: string; session_file: string }, { id: string }>(
            `SELECT * FROM threads WHERE id = $id`,
          )
          .get({ id: threadId });
        if (!thread) return json({ error: "unknown thread" }, 404);

        if (streamingThreads.has(threadId))
          return json({ error: "thread is currently streaming" }, 409);

        const body = (await req.json()) as Record<string, unknown>;
        const question = body.question;
        if (typeof question !== "string" || !question.trim())
          return json({ error: "missing question" }, 400);

        const hl = getHighlight(thread.highlight_id);
        if (!hl) return json({ error: "highlight not found" }, 404);
        const doc = getDoc(hl.doc_id);
        if (!doc) return json({ error: "doc not found" }, 404);

        let session;
        try {
          session = await getOrReopenSession(thread, doc, hl);
          await rewindToUserMessage(session, userIndex);
        } catch (err) {
          console.error("[pi] failed to rewind thread:", err);
          return json({ error: `failed to edit message: ${err instanceof Error ? err.message : err}` }, 500);
        }

        const text = userIndex === 0 ? firstThreadMessage(hl, question.trim()) : question.trim();
        streamingThreads.add(threadId);
        promptSession(session, threadId, text, broadcast, doc.id)
          .finally(() => streamingThreads.delete(threadId));

        return json({ ok: true }, 202);
      },
    },

    "/api/models": {
      GET: async () => {
        const models = await getAvailableModels();
        return json(models);
      },
    },

    "/api/settings/model": {
      GET: () => {
        const model = getSetting("model");
        return json({ model });
      },
      PUT: async (req) => {
        const body = (await req.json()) as Record<string, unknown>;
        const model = body.model;
        if (typeof model !== "string" || !model.includes("/"))
          return json({ error: "model must be provider/id" }, 400);
        setSetting("model", model);
        return json({ model });
      },
    },

    "/api/docs/:id/state": async (req) => {
      const doc = getDoc(req.params.id);
      if (!doc) return json({ error: "unknown doc" }, 404);
      const highlights = [];
      for (const h of listHighlights(doc.id)) {
        const thread = getThreadForHighlight(h.id);
        let messages: Array<{ role: string; text: string }> = [];
        if (thread) {
          try {
            const session = await getOrReopenSession(thread, doc, h);
            messages = getSessionMessages(session);
          } catch (err) {
            // Session file missing or corrupt — surface empty messages
            console.error(`[pi] failed to load thread ${thread.id}:`, err);
          }
        }
        highlights.push({
          ...h,
          rects: JSON.parse(h.rects),
          thread: thread ? { ...thread, messages } : null,
        });
      }
      return json({ doc, highlights });
    },
  },

  fetch(req, server) {
    const url = new URL(req.url);
    if (url.pathname === "/ws") {
      const upgraded = server.upgrade(req, { data: { docId: "" } });
      if (upgraded) return undefined;
      return json({ error: "WebSocket upgrade failed" }, 400);
    }
    return json({ error: "not found" }, 404);
  },

  websocket: {
    open(ws) {
      wsClients.add(ws);
    },
    message(ws, message) {
      try {
        const data = JSON.parse(String(message)) as { docId?: string };
        if (data.docId) ws.data.docId = data.docId;
      } catch {
        // Ignore malformed messages
      }
    },
    close(ws) {
      wsClients.delete(ws);
    },
  },
});

console.log(`bookish listening on ${server.url}`);

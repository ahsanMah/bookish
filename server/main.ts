import { join } from "node:path";
import {
  PDF_DIR,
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

const WEB_DIR = join(import.meta.dir, "..", "web");

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: Number(process.env.PORT ?? 0),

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
          // pdfjs transfers (detaches) the buffer it receives — hand it a copy.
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

    "/api/docs/:id/state": (req) => {
      const doc = getDoc(req.params.id);
      if (!doc) return json({ error: "unknown doc" }, 404);
      const highlights = listHighlights(doc.id).map((h) => ({
        ...h,
        rects: JSON.parse(h.rects),
        thread: getThreadForHighlight(h.id),
      }));
      return json({ doc, highlights });
    },
  },

  fetch() {
    return json({ error: "not found" }, 404);
  },
});

console.log(`bookish listening on ${server.url}`);

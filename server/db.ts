import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

export const DATA_DIR = process.env.BOOKISH_DATA_DIR ?? join(process.cwd(), "data");
export const PDF_DIR = join(DATA_DIR, "pdfs");
export const SESSIONS_DIR = join(DATA_DIR, "sessions");

mkdirSync(PDF_DIR, { recursive: true });
mkdirSync(SESSIONS_DIR, { recursive: true });

export const db = new Database(join(DATA_DIR, "bookish.sqlite"), { strict: true });
db.exec("PRAGMA journal_mode = WAL;");
db.exec(`
  CREATE TABLE IF NOT EXISTS docs (
    id         TEXT PRIMARY KEY,   -- pdf fingerprint
    filename   TEXT NOT NULL,
    page_count INTEGER NOT NULL,
    char_count INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS doc_pages (
    doc_id TEXT NOT NULL REFERENCES docs(id),
    page   INTEGER NOT NULL,       -- 1-based
    text   TEXT NOT NULL,
    PRIMARY KEY (doc_id, page)
  );
  CREATE TABLE IF NOT EXISTS highlights (
    id           TEXT PRIMARY KEY,
    doc_id       TEXT NOT NULL REFERENCES docs(id),
    page         INTEGER NOT NULL,
    start_offset INTEGER NOT NULL,
    end_offset   INTEGER NOT NULL,
    text         TEXT NOT NULL,
    color        TEXT NOT NULL,
    rects        TEXT NOT NULL,    -- JSON: page-relative rects at scale 1
    created_at   INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS threads (
    id           TEXT PRIMARY KEY,
    highlight_id TEXT NOT NULL UNIQUE REFERENCES highlights(id),
    session_file TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
`);

export interface DocRow {
  id: string;
  filename: string;
  page_count: number;
  char_count: number;
  created_at: number;
}

export interface HighlightRow {
  id: string;
  doc_id: string;
  page: number;
  start_offset: number;
  end_offset: number;
  text: string;
  color: string;
  rects: string;
  created_at: number;
}

export interface ThreadRow {
  id: string;
  highlight_id: string;
  session_file: string;
}

export function insertDoc(doc: DocRow, pages: string[]): void {
  const insertDocStmt = db.query(
    `INSERT INTO docs (id, filename, page_count, char_count, created_at)
     VALUES ($id, $filename, $page_count, $char_count, $created_at)`,
  );
  const insertPageStmt = db.query(
    `INSERT INTO doc_pages (doc_id, page, text) VALUES ($doc_id, $page, $text)`,
  );
  db.transaction(() => {
    insertDocStmt.run({ ...doc });
    pages.forEach((text, i) => {
      insertPageStmt.run({ doc_id: doc.id, page: i + 1, text });
    });
  })();
}

export function getDoc(id: string): DocRow | null {
  return db.query<DocRow, { id: string }>(`SELECT * FROM docs WHERE id = $id`).get({ id });
}

export function listDocs(): DocRow[] {
  return db.query<DocRow, []>(`SELECT * FROM docs ORDER BY created_at DESC`).all();
}

export function getDocPages(docId: string, from: number, to: number): string[] {
  return db
    .query<{ text: string }, { docId: string; from: number; to: number }>(
      `SELECT text FROM doc_pages WHERE doc_id = $docId AND page BETWEEN $from AND $to ORDER BY page`,
    )
    .all({ docId, from, to })
    .map((r) => r.text);
}

export function listHighlights(docId: string): HighlightRow[] {
  return db
    .query<HighlightRow, { docId: string }>(
      `SELECT * FROM highlights WHERE doc_id = $docId ORDER BY created_at`,
    )
    .all({ docId });
}

export function getHighlight(id: string): HighlightRow | null {
  return db
    .query<HighlightRow, { id: string }>(`SELECT * FROM highlights WHERE id = $id`)
    .get({ id });
}

export function insertHighlight(h: HighlightRow): void {
  db.query(
    `INSERT INTO highlights (id, doc_id, page, start_offset, end_offset, text, color, rects, created_at)
     VALUES ($id, $doc_id, $page, $start_offset, $end_offset, $text, $color, $rects, $created_at)`,
  ).run({ ...h });
}

export function deleteHighlight(id: string): void {
  db.transaction(() => {
    db.query(`DELETE FROM threads WHERE highlight_id = $id`).run({ id });
    db.query(`DELETE FROM highlights WHERE id = $id`).run({ id });
  })();
}

export function getThreadForHighlight(highlightId: string): ThreadRow | null {
  return db
    .query<ThreadRow, { highlightId: string }>(
      `SELECT * FROM threads WHERE highlight_id = $highlightId`,
    )
    .get({ highlightId });
}

export function getSetting(key: string): string | null {
  const row = db
    .query<{ value: string }, { key: string }>(`SELECT value FROM settings WHERE key = $key`)
    .get({ key });
  return row?.value ?? null;
}

export function setSetting(key: string, value: string): void {
  db.query(
    `INSERT INTO settings (key, value) VALUES ($key, $value)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run({ key, value });
}

/**
 * ALL network I/O goes through this module (keeps the app desktop-bundleable:
 * a Tauri/Electron shell only has to change BASE and connectWS).
 */

const BASE = "";

export interface Doc {
  id: string;
  filename: string;
  page_count: number;
  char_count: number;
  created_at: number;
}

export interface ThreadMessage {
  role: string;
  text: string;
}

export interface HighlightThread {
  id: string;
  highlight_id: string;
  session_file: string;
  messages: ThreadMessage[];
}

export interface Highlight {
  id: string;
  doc_id: string;
  page: number;
  start_offset: number;
  end_offset: number;
  text: string;
  color: string;
  rects: Array<{ x: number; y: number; w: number; h: number }>;
  created_at: number;
  thread: HighlightThread | null;
}

export interface DocState {
  doc: Doc;
  highlights: Highlight[];
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(BASE + path, init);
  const body = await res.json();
  if (!res.ok) {
    throw new Error((body as { error?: string }).error ?? `request failed: ${res.status}`);
  }
  return body as T;
}

export function listDocs(): Promise<Doc[]> {
  return request("/api/docs");
}

export function uploadDoc(file: File): Promise<{ doc: Doc; existed: boolean }> {
  const form = new FormData();
  form.append("file", file);
  return request("/api/docs", { method: "POST", body: form });
}

export function getDocState(id: string): Promise<DocState> {
  return request(`/api/docs/${id}/state`);
}

export function docPdfUrl(id: string): string {
  return `${BASE}/api/docs/${id}/pdf`;
}

export function createHighlight(
  docId: string,
  data: {
    page: number;
    start_offset: number;
    end_offset: number;
    text: string;
    color: string;
    rects: Array<{ x: number; y: number; w: number; h: number }>;
  },
): Promise<Highlight> {
  return request(`/api/docs/${docId}/highlights`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
  });
}

export function deleteHighlight(docId: string, highlightId: string): Promise<{ ok: boolean }> {
  return request(`/api/docs/${docId}/highlights/${highlightId}`, { method: "DELETE" });
}

export function createThread(
  docId: string,
  highlightId: string,
  question: string,
): Promise<{ threadId: string }> {
  return request(`/api/docs/${docId}/highlights/${highlightId}/thread`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ question }),
  });
}

export function sendMessage(
  threadId: string,
  question: string,
): Promise<{ ok: boolean }> {
  return request(`/api/threads/${threadId}/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ question }),
  });
}

/** Replace the userIndex-th user message (0-based) and everything after it. */
export function editMessage(
  threadId: string,
  userIndex: number,
  question: string,
): Promise<{ ok: boolean }> {
  return request(`/api/threads/${threadId}/messages/${userIndex}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ question }),
  });
}

export interface ModelInfo {
  provider: string;
  id: string;
  name: string;
}

export function getModels(): Promise<ModelInfo[]> {
  return request("/api/models");
}

export function getSelectedModel(): Promise<{ model: string | null }> {
  return request("/api/settings/model");
}

export function setSelectedModel(model: string): Promise<{ model: string }> {
  return request("/api/settings/model", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model }),
  });
}

export type WsEvent =
  | { type: "delta"; threadId: string; text: string }
  | { type: "done"; threadId: string }
  | { type: "error"; threadId: string; message: string };

export function connectWS(
  docId: string,
  onEvent: (event: WsEvent) => void,
): { close: () => void } {
  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  let ws: WebSocket;
  let closed = false;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;

  function open(): void {
    ws = new WebSocket(`${protocol}//${location.host}/ws`);

    ws.addEventListener("open", () => {
      ws.send(JSON.stringify({ docId }));
    });

    ws.addEventListener("message", (e) => {
      const event = JSON.parse(String(e.data)) as WsEvent;
      onEvent(event);
    });

    ws.addEventListener("close", () => {
      // Reconnect after a delay, unless the caller closed us on purpose
      if (!closed) reconnectTimer = setTimeout(open, 2000);
    });
  }
  open();

  return {
    close() {
      closed = true;
      clearTimeout(reconnectTimer);
      ws.close();
    },
  };
}

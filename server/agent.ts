import { Type } from "typebox";
import {
  createAgentSession,
  createExtensionRuntime,
  DefaultResourceLoader,
  defineTool,
  ModelRuntime,
  type ResourceLoader,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  DATA_DIR,
  SESSIONS_DIR,
  type DocRow,
  type HighlightRow,
  type ThreadRow,
  getDocPages,
  getSetting,
  db,
} from "./db.ts";

const LARGE_THRESHOLD = 40_000;

let modelRuntime: ModelRuntime | null = null;

async function getModelRuntime(): Promise<ModelRuntime> {
  if (!modelRuntime) {
    modelRuntime = await ModelRuntime.create();
  }
  return modelRuntime;
}

const liveSessions = new Map<string, AgentSession>();

export async function getAvailableModels(): Promise<
  Array<{ provider: string; id: string; name: string }>
> {
  const runtime = await getModelRuntime();
  const models = await runtime.getAvailable();
  return models.map((m) => ({ provider: m.provider, id: m.id, name: m.name }));
}

function buildSystemPrompt(doc: DocRow, highlight: HighlightRow): string {
  const highlightPage = highlight.page;
  const fromPage = Math.max(1, highlightPage - 1);
  const toPage = Math.min(doc.page_count, highlightPage + 1);
  const nearbyText = getDocPages(doc.id, fromPage, toPage)
    .map((text, i) => `--- Page ${fromPage + i} ---\n${text}`)
    .join("\n\n");

  let prompt =
    `You are a subject-matter expert helping a reader understand a document. ` +
    `Always cite specific phrases from the document when relevant. Be concise — 2–4 sentences.\n\n` +
    `Document: "${doc.filename}" (${doc.page_count} pages)\n\n`;

  if (doc.char_count <= LARGE_THRESHOLD) {
    const allText = getDocPages(doc.id, 1, doc.page_count)
      .map((text, i) => `--- Page ${i + 1} ---\n${text}`)
      .join("\n\n");
    prompt += `Full document text:\n\n${allText}`;
  } else {
    prompt +=
      `The document is large (${doc.char_count} characters). ` +
      `You have tools to read specific pages and search the document. ` +
      `Use them when needed to answer questions about content outside the nearby pages.\n\n` +
      `Pages near the highlight:\n\n${nearbyText}`;
  }

  return prompt;
}

function buildLargeDocTools(doc: DocRow) {
  const readPages = defineTool({
    name: "read_pages",
    label: "Read Pages",
    description: `Read pages from the document "${doc.filename}". Returns concatenated text of the requested page range.`,
    parameters: Type.Object({
      from: Type.Number({ description: "Start page (1-based)" }),
      to: Type.Number({ description: "End page (1-based, inclusive)" }),
    }),
    execute: async (_toolCallId, params) => {
      const from = Math.max(1, Math.floor(params.from));
      const to = Math.min(doc.page_count, Math.floor(params.to));
      if (from > to) {
        return {
          content: [{ type: "text" as const, text: "Invalid range: from > to" }],
          details: {},
          isError: true,
        };
      }
      if (to - from + 1 > 20) {
        return {
          content: [{ type: "text" as const, text: "Range too large: max 20 pages at a time" }],
          details: {},
          isError: true,
        };
      }
      const pages = getDocPages(doc.id, from, to);
      const text = pages
        .map((t, i) => `--- Page ${from + i} ---\n${t}`)
        .join("\n\n");
      return { content: [{ type: "text" as const, text }], details: {} };
    },
  });

  const searchDocument = defineTool({
    name: "search_document",
    label: "Search Document",
    description: `Case-insensitive literal search across all pages of "${doc.filename}". Returns up to 20 matches with surrounding context.`,
    parameters: Type.Object({
      query: Type.String({ description: "Text to search for" }),
    }),
    execute: async (_toolCallId, params) => {
      const query = params.query.trim().toLowerCase();
      if (!query) {
        return {
          content: [{ type: "text" as const, text: "Query must not be empty." }],
          details: {},
          isError: true,
        };
      }
      const allPages = getDocPages(doc.id, 1, doc.page_count);
      const matches: string[] = [];
      for (let i = 0; i < allPages.length && matches.length < 20; i++) {
        const pageText = allPages[i]!;
        const lower = pageText.toLowerCase();
        let pos = 0;
        while (pos < lower.length && matches.length < 20) {
          const idx = lower.indexOf(query, pos);
          if (idx === -1) break;
          const contextStart = Math.max(0, idx - 40);
          const contextEnd = Math.min(pageText.length, idx + query.length + 40);
          const context = pageText.slice(contextStart, contextEnd);
          matches.push(`Page ${i + 1}: …${context}…`);
          pos = idx + query.length;
        }
      }
      if (matches.length === 0) {
        return {
          content: [{ type: "text" as const, text: "No matches found." }],
          details: {},
        };
      }
      return {
        content: [{ type: "text" as const, text: matches.join("\n") }],
        details: {},
      };
    },
  });

  return [readPages, searchDocument];
}

/**
 * Session options shared by new and reopened threads. pi rebuilds the system
 * prompt from the resource loader on every session start (it is not stored in
 * the session file), so a reopened thread must get the same prompt and tools.
 */
async function buildSessionOptions(
  doc: DocRow,
  highlight: HighlightRow,
  sessionManager: SessionManager,
): Promise<{ opts: Record<string, unknown>; systemPrompt: string }> {
  const systemPrompt = buildSystemPrompt(doc, highlight);
  const isLarge = doc.char_count > LARGE_THRESHOLD;

  const runtime = await getModelRuntime();

  const resourceLoader: ResourceLoader = {
    getExtensions: () => ({ extensions: [], errors: [], runtime: createExtensionRuntime() }),
    getSkills: () => ({ skills: [], diagnostics: [] }),
    getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles: [] }),
    getSystemPrompt: () => systemPrompt,
    getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => [],
    getAppendSystemPromptSources: () => [],
    extendResources: () => {},
    reload: async () => {},
  };

  const settingsManager = SettingsManager.create(DATA_DIR);
  settingsManager.applyOverrides({
    compaction: { enabled: false },
  });

  const opts: Record<string, unknown> = {
    cwd: DATA_DIR,
    thinkingLevel: "off",
    modelRuntime: runtime,
    resourceLoader,
    sessionManager,
    settingsManager,
  };

  if (isLarge) {
    opts.customTools = buildLargeDocTools(doc);
    opts.noTools = "builtin";
  } else {
    opts.noTools = "all";
  }

  return { opts, systemPrompt };
}

/**
 * The model picked in the UI, stored as "<provider>/<model id>". OpenRouter ids
 * contain slashes too (e.g. "openrouter/google/gemma-4-31b-it:free"), so split
 * on the first only. Null when nothing is selected (pi's default applies).
 */
async function getSelectedModel() {
  const setting = getSetting("model");
  if (!setting) return null;
  const slash = setting.indexOf("/");
  const runtime = await getModelRuntime();
  const model = runtime.getModel(setting.slice(0, slash), setting.slice(slash + 1));
  if (!model) throw new Error(`selected model "${setting}" is not available`);
  return model;
}

export async function createThreadSession(
  doc: DocRow,
  highlight: HighlightRow,
): Promise<{ session: AgentSession; sessionFile: string }> {
  const { opts, systemPrompt } = await buildSessionOptions(
    doc,
    highlight,
    SessionManager.create(SESSIONS_DIR, SESSIONS_DIR),
  );

  const model = await getSelectedModel();
  if (model) opts.model = model;

  const { session } = await createAgentSession(opts as any);
  const sessionFile = session.sessionFile;
  if (!sessionFile) throw new Error("session created without a session file");

  if (process.env.PROMPT_DEBUG) {
    const promptPath = join(SESSIONS_DIR, `${session.sessionId}.prompt.txt`);
    writeFileSync(promptPath, systemPrompt);
  }

  liveSessions.set(session.sessionId, session);
  return { session, sessionFile };
}

export async function getOrReopenSession(
  thread: ThreadRow,
  doc: DocRow,
  highlight: HighlightRow,
): Promise<AgentSession> {
  // Check live sessions by scanning for matching session file
  for (const [, s] of liveSessions) {
    if (s.sessionFile === thread.session_file) return s;
  }

  const { opts } = await buildSessionOptions(
    doc,
    highlight,
    SessionManager.open(thread.session_file),
  );
  const { session } = await createAgentSession(opts as any);

  liveSessions.set(session.sessionId, session);
  return session;
}

/**
 * Rewind the thread to just before its `userIndex`-th user message (0-based,
 * counting only the current branch), so the next prompt replaces that message
 * and everything after it. pi keeps the old replies in the session file as an
 * abandoned branch.
 */
export async function rewindToUserMessage(
  session: AgentSession,
  userIndex: number,
): Promise<void> {
  const userEntries = session.sessionManager
    .getBranch()
    .filter((e) => e.type === "message" && e.message.role === "user");
  const target = userEntries[userIndex];
  if (!target) throw new Error(`thread has no user message #${userIndex}`);
  await session.navigateTree(target.id);
}

export function getSessionMessages(
  session: AgentSession,
): Array<{ role: string; text: string }> {
  const msgs: Array<{ role: string; text: string }> = [];
  for (const m of session.messages) {
    if (m.role === "user") {
      const textParts = m.content.filter(
        (c: any) => c.type === "text",
      );
      if (textParts.length > 0) {
        msgs.push({ role: "user", text: textParts.map((c: any) => c.text).join("") });
      }
    } else if (m.role === "assistant") {
      const textParts = m.content.filter(
        (c: any) => c.type === "text",
      );
      if (textParts.length > 0) {
        msgs.push({ role: "assistant", text: textParts.map((c: any) => c.text).join("") });
      }
    }
  }
  return msgs;
}

export type WsBroadcast = (docId: string, event: WsEvent) => void;

export type WsEvent =
  | { type: "delta"; threadId: string; text: string }
  | { type: "done"; threadId: string }
  | { type: "error"; threadId: string; message: string };

export async function promptSession(
  session: AgentSession,
  threadId: string,
  question: string,
  broadcast: WsBroadcast,
  docId: string,
): Promise<void> {
  const fail = (message: string) => {
    console.error(`[pi] thread ${threadId} (${session.model?.provider}/${session.model?.id}): ${message}`);
    broadcast(docId, { type: "error", threadId, message });
  };

  // pi reports provider failures (402, 429, …) as an assistant message with
  // stopReason "error" rather than by throwing, so check every finished message.
  let failed = false;
  const unsubscribe = session.subscribe((event) => {
    if (
      event.type === "message_update" &&
      event.assistantMessageEvent.type === "text_delta"
    ) {
      broadcast(docId, {
        type: "delta",
        threadId,
        text: event.assistantMessageEvent.delta,
      });
    }
    if (event.type === "message_end" && event.message.role === "assistant") {
      const msg = event.message as { stopReason?: string; errorMessage?: string };
      if (!failed && (msg.stopReason === "error" || msg.stopReason === "aborted")) {
        failed = true;
        fail(msg.errorMessage ?? `model stopped: ${msg.stopReason}`);
      }
    }
    if (event.type === "agent_end") {
      if (!failed) broadcast(docId, { type: "done", threadId });
      unsubscribe();
    }
  });

  try {
    // Every message uses the model currently selected in the UI, so existing
    // threads switch along with it.
    const model = await getSelectedModel();
    if (model && (model.provider !== session.model?.provider || model.id !== session.model?.id)) {
      await session.setModel(model);
    }
    // Some models (and the openrouter/free router's picks) reject requests with
    // reasoning disabled, so reasoning-capable models get a low thinking level.
    const level = session.model?.reasoning ? "low" : "off";
    if (session.thinkingLevel !== level) session.setThinkingLevel(level);
    await session.prompt(question);
  } catch (err) {
    unsubscribe();
    console.error(`[pi] thread ${threadId} prompt threw:`, err);
    if (!failed) fail(err instanceof Error ? err.message : String(err));
  }
}

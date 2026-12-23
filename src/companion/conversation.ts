import { query, type SDKMessage, type HookCallback } from "@anthropic-ai/claude-agent-sdk";
import { buildSystemPrompt, COMPANION_CDP_BASE, COMPANION_CDP_PROXY, COMPANION_PORT } from "./tools";
import { HOME } from "../storage";
import { getModel, cleanEnv, REASONING } from "../env";

/**
 * Deny curl/wget (the web goes through agent-browser). The one allowed shape is
 * a plain curl of this server, which serves YouTube transcripts. A PreToolUse hook,
 * not canUseTool: under bypassPermissions the SDK approves every call before
 * canUseTool is consulted, so that guard never ran. Matches curl/wget only in
 * command position, so `agent-browser open "https://curl.se"` still runs.
 */
const FETCH_CMD = /(?:^|[;&|(`\n]|\$\()\s*(?:sudo\s+)?(?:\/\S*\/)?(?:curl|wget)\b/i;

// Matches the whole argument list, so a second URL, an upload flag or a
// "localhost" hidden in another host's query string is not covered by it.
const LOCAL_CURL = new RegExp(
  `(^|[;&|(\\n]|\\$\\()\\s*curl(?:\\s+-[sSf]+)*\\s+` +
  `(?:"http://(?:127\\.0\\.0\\.1|localhost):${COMPANION_PORT}/[^"\\s\`$\\\\]*"` +
  `|'http://(?:127\\.0\\.0\\.1|localhost):${COMPANION_PORT}/[^'\\s]*'` +
  `|http://(?:127\\.0\\.0\\.1|localhost):${COMPANION_PORT}/[\\w./?=:%-]*)` +
  `(?=\\s*(?:$|[;&|)\\n]|2>))`,
  "g",
);

export function isBlockedFetch(cmd: string): boolean {
  return FETCH_CMD.test(cmd.replace(LOCAL_CURL, "$1"));
}

const blockExternalFetch: HookCallback = async (input) => {
  if (input.hook_event_name !== "PreToolUse") return {};
  const cmd = String((input.tool_input as { command?: unknown } | null)?.command ?? "");
  if (isBlockedFetch(cmd)) {
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: "Use agent-browser to access the web, not curl/wget.",
      },
    };
  }
  return {};
};

// No maxTurns limit — let the agent run as long as needed
// No timeout — let the agent run as long as needed

function log(tag: string, ...args: any[]) {
  const ts = new Date().toISOString().slice(11, 19);
  console.error(`[${ts}] [companion:${tag}]`, ...args);
}

export interface ChatMessage {
  role: "user" | "assistant" | "tool";
  content: string;
}

export interface TabConversation {
  tabId: string;
  url: string;
  messages: ChatMessage[];
  active: boolean;
  sessionId: string | null;
  abortController: AbortController | null;
}

const conversations = new Map<string, TabConversation>();

export function getConversation(tabId: string): TabConversation | undefined {
  return conversations.get(tabId);
}

export function clearConversation(tabId: string): void {
  interruptConversation(tabId);
  conversations.delete(tabId);
}

export function interruptConversation(tabId: string): void {
  const conv = conversations.get(tabId);
  if (conv?.active && conv.abortController) {
    log("chat", `interrupting tab=${tabId.slice(0, 12)}`);
    conv.abortController.abort();
    conv.active = false;
  }
}

/** Get a free CDP proxy port from the companion range. */
async function getFreePort(): Promise<number> {
  try {
    const resp = await fetch(`http://localhost:${COMPANION_CDP_PROXY}/free?from=${COMPANION_CDP_BASE}`);
    const data = await resp.json() as { port?: number; error?: string };
    if (data.port) return data.port;
  } catch {}
  log("chat", `CDP proxy unreachable, falling back to port ${COMPANION_CDP_BASE}`);
  return COMPANION_CDP_BASE;
}

/** Pin the target tab on a specific CDP proxy port. */
async function pinTab(port: number, tabId: string, tabUrl: string): Promise<void> {
  try {
    if (tabUrl && tabUrl !== "undefined") {
      const u = new URL(tabUrl);
      const match = u.hostname + u.pathname;
      await fetch(`http://localhost:${port}/target?url=${encodeURIComponent(match)}`);
    } else if (tabId) {
      await fetch(`http://localhost:${port}/target?id=${tabId}`);
    }
  } catch {}
}

async function clearPin(port: number): Promise<void> {
  try {
    await fetch(`http://localhost:${port}/target?clear`);
  } catch {}
}

export type StreamCallback = (event: {
  type: "text" | "tool_use" | "tool_result" | "done" | "error" | "interrupted";
  content: string;
  toolName?: string;
}) => void;

/**
 * Send a user message in a tab conversation and stream Claude's response.
 * Uses session resumption so Claude has full context from previous messages.
 */
export async function chat(
  tabId: string,
  tabUrl: string,
  userMessage: string,
  onStream: StreamCallback,
): Promise<void> {
  let conv = conversations.get(tabId);
  if (!conv) {
    conv = { tabId, url: tabUrl, messages: [], active: false, sessionId: null, abortController: null };
    conversations.set(tabId, conv);
  }

  // Start port allocation early so it overlaps with any interrupt wait
  const cdpPortPromise = getFreePort();

  // If already active, interrupt the current run first
  if (conv.active) {
    log("chat", "interrupting active conversation");
    await interruptConversation(tabId);
    // Brief wait for abort to propagate
    await new Promise(r => setTimeout(r, 200));
  }

  conv.active = true;
  conv.url = tabUrl;
  conv.messages.push({ role: "user", content: userMessage });

  const cdpPort = await cdpPortPromise;
  log("chat", `tab=${tabId.slice(0, 12)} url=${tabUrl.slice(0, 50)} msg="${userMessage.slice(0, 60)}" session=${conv.sessionId?.slice(0, 8) || "new"} cdp=${cdpPort}`);

  await pinTab(cdpPort, tabId, tabUrl);

  const abortController = new AbortController();
  conv.abortController = abortController;

  // Build options — resume if we have a session, otherwise start fresh
  const isResume = !!conv.sessionId;
  const options: any = {
    permissionMode: "bypassPermissions",
    allowDangerouslySkipPermissions: true,
    model: getModel(),
    env: {
      ...cleanEnv(),
      AGENT_BROWSER_CDP: String(cdpPort),
      AGENT_BROWSER_SESSION: `companion-${cdpPort}`,
    },
    cwd: HOME,
    abortController,
    includePartialMessages: true,
    ...REASONING,
    settingSources: [], // SDK isolation — don't load ~/.claude/settings.json
    disallowedTools: ["WebFetch", "WebSearch", "ToolSearch", "Agent"],
    hooks: { PreToolUse: [{ matcher: "Bash", hooks: [blockExternalFetch] }] },
  };

  // Tools/system-prompt applied to any fresh (non-resume) session. Also reused by the
  // resume-fallback below to convert a failed resume into a fresh session.
  const FRESH_TOOLS = ["Bash", "Read", "Write", "Grep", "Glob"];
  const applyFreshSession = (opts: any) => {
    delete opts.resume;
    // Built here, not at import: the model id it embeds is only correct once
    // loadEnv() has run, and that happens after this module is imported.
    opts.systemPrompt = buildSystemPrompt();
    opts.tools = FRESH_TOOLS;
    opts.allowedTools = FRESH_TOOLS;
    opts.persistSession = true;
  };

  if (isResume) {
    // Resume the existing session — Claude has full conversation history.
    // Re-send the same system prompt and tools: left unset, the CLI resumes
    // with an empty system prompt (dropping the guidelines) and its full
    // default toolset, and on Opus 5.5 a changed tool list between turns also
    // discards the earlier reasoning.
    options.resume = conv.sessionId;
    options.systemPrompt = buildSystemPrompt();
    options.tools = FRESH_TOOLS;
    options.allowedTools = FRESH_TOOLS;
    log("chat", `resuming session ${conv.sessionId!.slice(0, 8)}`);
  } else {
    // New session — set system prompt and tools
    applyFreshSession(options);
  }

  // Always include current page URL so Claude knows what tab it's on
  const promptWithContext = tabUrl
    ? `[Current page: ${tabUrl}]\n\n${userMessage}`
    : userMessage;

  try {
    let assistantText = "";
    const streaming = { text: "" };

    const runStream = async (opts: any): Promise<void> => {
      for await (const message of query({ prompt: promptWithContext, options: opts })) {
        // Capture session ID from init message
        if (message.type === "system" && (message as any).subtype === "init") {
          const sid = (message as any).session_id;
          if (sid) {
            conv.sessionId = sid;
            log("chat", `session ID: ${sid.slice(0, 8)}`);
          }
          // The SDK reports the model it actually resolved. This cannot feed the
          // current session's system prompt (that has to exist before the query
          // starts), but logging it makes a divergence between what we asked for
          // and what we got visible instead of silent, e.g. if the configured id
          // is an alias the SDK maps elsewhere.
          const served = (message as any).model;
          if (served && served !== options.model) {
            log("chat", `model: requested ${options.model}, SDK resolved ${served}`);
          }
        }

        handleMessage(message, onStream, streaming, (text) => {
          assistantText = text;
        });
      }
    };

    try {
      await runStream(options);
    } catch (err: any) {
      // A resume can fail if the persisted session is stale, expired, or invalidated
      // (e.g. the companion server bridged an Agent SDK upgrade — the v0.3.0 regression).
      // If we were resuming and nothing has streamed yet, self-heal: drop the bad session
      // and retry once as a fresh session instead of dying with "exited code 1".
      const canRetryFresh =
        isResume &&
        err.name !== "AbortError" &&
        !abortController.signal.aborted &&
        assistantText === "" &&
        streaming.text === "";
      if (!canRetryFresh) throw err;
      log("chat", `resume failed (${err.message}); retrying with a fresh session`);
      conv.sessionId = null;
      applyFreshSession(options);
      await runStream(options);
    }

    log("chat", `done — ${assistantText.length} chars response`);
    conv.messages.push({ role: "assistant", content: assistantText });
    onStream({ type: "done", content: "" });
  } catch (err: any) {
    if (err.name === "AbortError" || abortController.signal.aborted) {
      log("chat", "interrupted");
      onStream({ type: "interrupted" as any, content: "" });
    } else {
      log("chat", `error: ${err.message}`);
      onStream({ type: "error", content: err.message });
    }
  } finally {
    conv.active = false;
    conv.abortController = null;
    await clearPin(cdpPort);
    log("chat", `cleared pin on port ${cdpPort}, turn complete`);
  }
}

function handleMessage(
  message: SDKMessage,
  onStream: StreamCallback,
  streaming: { text: string },
  setAssistantText: (text: string) => void,
): void {
  switch (message.type) {
    case "stream_event": {
      const event = (message as any).event;
      if (!event) break;

      if (event.type === "content_block_start") {
        if (event.content_block?.type === "text") {
          streaming.text = event.content_block.text || "";
          if (streaming.text) {
            onStream({ type: "text", content: streaming.text });
          }
        }
      }

      if (event.type === "content_block_delta") {
        if (event.delta?.type === "text_delta" && event.delta.text) {
          streaming.text += event.delta.text;
          onStream({ type: "text", content: streaming.text });
        }
      }
      break;
    }

    case "assistant": {
      const textBlocks = message.message.content.filter(
        (b: any) => b.type === "text",
      );
      const fullText = textBlocks.map((b: any) => b.text).join("\n");
      if (fullText) {
        setAssistantText(fullText);
        onStream({ type: "text", content: fullText });
        streaming.text = "";
      }

      const toolBlocks = message.message.content.filter(
        (b: any) => b.type === "tool_use",
      );
      for (const tool of toolBlocks as any[]) {
        const input =
          typeof tool.input === "string"
            ? tool.input
            : JSON.stringify(tool.input);
        log("sdk", `tool_use: ${tool.name} — ${input.slice(0, 150)}`);
        onStream({
          type: "tool_use",
          content: input.substring(0, 200),
          toolName: tool.name,
        });
      }
      break;
    }

    case "result": {
      log("sdk", `result: ${message.subtype}`);
      streaming.text = "";
      if (message.subtype === "error_during_execution") {
        const errors =
          "errors" in message
            ? (message.errors as string[])
            : ["Unknown error"];
        onStream({ type: "error", content: errors.join(", ") });
      } else if (message.subtype === "error_max_turns") {
        onStream({ type: "error", content: "Reached max turns" });
      }
      break;
    }
  }
}

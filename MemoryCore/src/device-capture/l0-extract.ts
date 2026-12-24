/**
 * COPY of the L0 text rules of MemoryProxy/src/tdai/recorder.ts (`stripAgentMessages`, `extractCurrentTurnUserMessage`,
 * `humanContentText`, `extractContentText`). The proxy path writes L0 from live traffic with these rules; the device
 * capture writes L0 from recorded traffic and must give the same rows. `l0-parity.test.ts` and the proxy's own test
 * read one golden file (`__fixtures__/l0-parity.json`), so a change on one side fails the other.
 *
 * Difference: `keepRecallTag`. The device path first removes the exact injected recall block, so a look-alike block
 * that the user typed stays in the row.
 */

import { extractUserQueryText } from "./user-query-extractor.js";

export interface L0Message {
  role: "user" | "assistant";
  content: string;
}

const AGENT_OPEN = "<paseo-system";
const AGENT_CLOSE = "</paseo-system>";

/** Removes every complete agent message block (see the proxy file for the rules). One linear pass. */
export function stripAgentMessages(text: string): string {
  if (!text.includes(AGENT_OPEN)) return text;
  let out = "";
  let pos = 0;
  let nextClose = text.indexOf(AGENT_CLOSE);
  let open = text.indexOf(AGENT_OPEN);
  while (open !== -1) {
    const next = text.indexOf(AGENT_OPEN, open + AGENT_OPEN.length);
    const segmentEnd = next === -1 ? text.length : next;
    while (nextClose !== -1 && nextClose < open) nextClose = text.indexOf(AGENT_CLOSE, nextClose + 1);
    let close = -1;
    while (nextClose !== -1 && nextClose + AGENT_CLOSE.length <= segmentEnd) {
      close = nextClose;
      nextClose = text.indexOf(AGENT_CLOSE, nextClose + AGENT_CLOSE.length);
    }
    if (close !== -1) {
      out += text.slice(pos, open);
      pos = close + AGENT_CLOSE.length;
    }
    open = next;
  }
  return out + text.slice(pos);
}

export const SKILL_BODY_PREFIX = "Base directory for this skill:";

export function extractContentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (!part || typeof part !== "object" || Array.isArray(part)) return "";
        const p = part as Record<string, unknown>;
        if (p.type !== "text" && p.type !== "input_text") return "";
        return typeof p.text === "string" ? p.text : "";
      })
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

/** Text of the user content without skill bodies: those are tool output, not typed by the human. */
function humanContentText(content: unknown): string {
  if (!Array.isArray(content)) return extractContentText(content);
  return extractContentText(
    content.filter((part) => {
      const p = part as { type?: unknown; text?: unknown } | null;
      return !(p && p.type === "text" && typeof p.text === "string" && p.text.trimStart().startsWith(SKILL_BODY_PREFIX));
    }),
  );
}

/**
 * The human query of the CURRENT turn step: the last `user` message, and only that one. Null when it holds no human text
 * (a tool-loop step that carries only `tool_result` blocks) or when an `assistant` message follows the last `user` one.
 * `exactInjected` is removed first, as typed in the log of the plugin.
 */
export function extractCurrentTurnUserMessage(messages: unknown[], exactInjected?: string | null): L0Message | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i] as Record<string, unknown>;
    if (msg?.role === "assistant") return null;
    if (msg?.role !== "user") continue;
    let text = stripAgentMessages(humanContentText(msg.content));
    if (exactInjected && text.includes(exactInjected)) text = text.split(exactInjected).join("");
    const content = extractUserQueryText(text, { keepRecallTag: true });
    return content.trim() ? { role: "user", content } : null;
  }
  return null;
}

// ── Codex and agy: the proxy's own rules for the user message of one request ──────────────────────

/**
 * Codex: the text of the last `message` item with role `user`, `input_text` blocks joined (MemoryProxy/src/agent-adapters/codex.ts),
 * then agent messages removed (`extractLatestCodexUserMessage`). The exact injected recall comes out first.
 */
export function codexUserMessage(input: unknown, exactInjected?: string | null): L0Message | null {
  if (!Array.isArray(input)) return null;
  for (let i = input.length - 1; i >= 0; i--) {
    const item = input[i] as Record<string, unknown> | null | undefined;
    if (!item || typeof item !== "object" || item.type !== "message" || item.role !== "user" || !Array.isArray(item.content)) continue;
    const texts = (item.content as Record<string, unknown>[]).filter((b) => b && b.type === "input_text" && typeof b.text === "string").map((b) => b.text as string);
    let text = texts.join("\n");
    if (exactInjected && text.includes(exactInjected)) text = text.split(exactInjected).join("");
    const trimmed = stripAgentMessages(text).trim();
    return trimmed ? { role: "user", content: trimmed } : null;
  }
  return null;
}

// agy wraps what the user typed in <USER_REQUEST> and adds blocks and turns of its own (MemoryProxy/src/session/antigravity/user-request.ts).
const USER_REQUEST_RE = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/;
const SYSTEM_NOTICE_RE = /^\s*The following is a <SYSTEM_MESSAGE>/;
export const userRequestText = (text: string): string => (USER_REQUEST_RE.exec(text)?.[1] ?? text).trim();
export function isAgySystemNotice(text: string): boolean {
  if (USER_REQUEST_RE.test(text)) return false;
  return SYSTEM_NOTICE_RE.test(text) || (text.includes("<SYSTEM_MESSAGE>") && !text.includes("<USER_REQUEST>"));
}

/** agy: the new human text of the request, or null for a tool-loop step (MemoryProxy/src/pipeline/runners/antigravity.ts `extractUserMessage`). */
export function agyUserMessage(contents: unknown[], exactInjected?: string | null): L0Message | null {
  for (let i = contents.length - 1; i >= 0; i--) {
    const turn = contents[i] as { role?: unknown; parts?: unknown } | undefined;
    if (turn?.role === "model") return null;
    if (!Array.isArray(turn?.parts)) continue;
    const parts = turn.parts as { text?: unknown; functionResponse?: unknown }[];
    if (parts.some((p) => p?.functionResponse !== undefined)) return null;
    let text = parts.map((p) => (typeof p?.text === "string" ? p.text : "")).join("\n");
    if (isAgySystemNotice(text)) continue;
    if (exactInjected && text.includes(exactInjected)) text = text.split(exactInjected).join("");
    const clean = stripAgentMessages(extractUserQueryText(userRequestText(text), { keepRecallTag: true })).trim();
    return clean ? { role: "user", content: clean } : null;
  }
  return null;
}

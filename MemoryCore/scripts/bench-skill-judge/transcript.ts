/**
 * A local Claude Code transcript as the items of the session export. It works in memory only: its items hold unmasked
 * text, so no caller writes them to disk before the masks of `own.ts`.
 */

import { extractCurrentTurnUserMessage, SKILL_BODY_PREFIX } from "../../src/device-capture/l0-extract.js";

export interface Item {
  id: string;
  turn: number;
  type: "user_message" | "assistant_message" | "reasoning" | "tool_call";
  ts: string;
  text?: string;
  call_id?: string;
  name?: string;
  /** The input object of a call; a text in an item of the export. */
  args?: unknown;
  status?: "completed" | "failed" | "pending";
  result?: string;
  error?: string;
}

export interface Transcript {
  items: Item[];
  /** Every session id that a record names. */
  ids: Set<string>;
  cwds: Set<string>;
  callIds: Set<string>;
  badLines: number;
}

type Block = Record<string, any>;

/** The export holds this marker as a user message; the rules of the capture for typed text would drop it. */
const INTERRUPT = /^\s*\[Request interrupted by user(?: for tool use)?\]\s*$/;

const blocksOf = (content: unknown): Block[] => (typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? (content as Block[]) : []);
const textOf = (content: unknown): string =>
  typeof content === "string" || content === undefined
    ? (content ?? "")
    : Array.isArray(content)
      ? (content as Block[]).map((b) => (b.type === "text" ? String(b.text ?? "") : "")).filter(Boolean).join("\n")
      : String((content as Block).text ?? JSON.stringify(content));

export function convertTranscript(source: string): Transcript {
  const out: Transcript = { items: [], ids: new Set(), cwds: new Set(), callIds: new Set(), badLines: 0 };
  const calls = new Map<string, Item>();
  let turn = 0;

  for (const [line, raw] of source.split("\n").entries()) {
    if (!raw) continue;
    let record: Block;
    try {
      record = JSON.parse(raw) as Block;
    } catch {
      out.badLines++;
      continue;
    }
    for (const id of [record.sessionId, record.session_id]) if (id) out.ids.add(String(id));
    if (record.cwd) out.cwds.add(String(record.cwd));
    // The requests of a subagent are not the conversation, as in the capture of the export.
    if (record.isSidechain) continue;

    let part = 0;
    const push = (item: Omit<Item, "id" | "turn" | "ts">) => {
      const made: Item = { id: `o${line}.${part++}`, turn, ts: String(record.timestamp ?? ""), ...item };
      out.items.push(made);
      return made;
    };
    /** The typed text of a user record or of a queued message, by the rules of the capture. */
    const typed = (content: unknown, startsTurn: boolean) => {
      const message = extractCurrentTurnUserMessage([{ role: "user", content }]);
      if (!message) return;
      if (startsTurn) turn++;
      push({ type: "user_message", text: message.content });
    };
    const finish = (callId: string, content: unknown, failed: boolean) => {
      const call = calls.get(callId);
      if (!call) return;
      call.status = failed ? "failed" : "completed";
      call[failed ? "error" : "result"] = textOf(content);
    };

    if (record.type === "attachment") {
      // A message that the person typed while the agent worked is stored only here.
      const { type, commandMode, prompt } = (record.attachment ?? {}) as Block;
      if (type === "queued_command" && commandMode === "prompt") typed(prompt, false);
    } else if (record.type === "user") {
      const blocks = blocksOf(record.message?.content);
      for (const b of blocks) if (b.type === "tool_result") finish(String(b.tool_use_id), b.content, b.is_error === true);
      const isBody = (b: Block) => b.type === "text" && String(b.text ?? "").trimStart().startsWith(SKILL_BODY_PREFIX);
      for (const b of blocks.filter(isBody)) push({ type: "user_message", text: String(b.text) });
      // Other texts that the program marks as its own were not typed.
      const rest = blocks.filter((b) => b.type !== "tool_result" && !isBody(b));
      const marker = rest.length === 1 && rest[0]!.type === "text" && INTERRUPT.test(String(rest[0]!.text));
      if (marker) push({ type: "user_message", text: String(rest[0]!.text).trim() });
      else if (!record.isMeta && rest.length) typed(rest, true);
    } else if (record.type === "assistant" && !record.isApiErrorMessage) {
      for (const b of blocksOf(record.message?.content)) {
        if (b.type === "text" && String(b.text ?? "").trim()) push({ type: "assistant_message", text: String(b.text) });
        else if (b.type === "thinking" && String(b.thinking ?? "").trim()) push({ type: "reasoning", text: String(b.thinking) });
        else if (b.type === "tool_use" || b.type === "server_tool_use") {
          out.callIds.add(String(b.id));
          calls.set(String(b.id), push({ type: "tool_call", call_id: String(b.id), name: String(b.name), args: b.input ?? {}, status: "pending" }));
        } else if (/_tool_result$/.test(String(b.type))) finish(String(b.tool_use_id), b.content, /_error$/.test(String(b.content?.type)));
      }
    }
  }
  return out;
}

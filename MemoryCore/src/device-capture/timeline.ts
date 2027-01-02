/**
 * The timeline of one captured turn: its user messages, assistant messages, reasoning, tool calls with their results and errors,
 * in the order they happened. One builder per provider format; each reads what the recorder kept of the turn's exchanges.
 * The text rules for the human message are the proxy's (`l0-extract.ts`). The L0 rows are made from this timeline.
 */

import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { agyUserMessage, codexUserMessage, extractContentText, extractCurrentTurnUserMessage, isAgySystemNotice } from "./l0-extract.js";
import { groupByExchange } from "./langfuse-trace.js";
import { asArray, asRecord, codexAuxiliary, jsonOf, parseJson, pathOf, readHttp, sseEvents, str, wsMessagesRaw, type HttpMessage } from "./parse.js";
import { findSkillLoads, skillBodyParts, type SkillBodyPart, type SkillLoad } from "./skill-loads.js";
import type { CaptureRow } from "./store.js";

export type TimelineTool = "claude" | "codex" | "agy";

interface ItemBase {
  /** `s<row seq>.<index>`: a rebuild of the same rows gives the same ids. */
  id: string;
  /** The time of the row the item came from, in epoch ms. */
  ts: number;
}
export interface TextItem extends ItemBase {
  type: "user_message" | "assistant_message" | "reasoning" | "system_message";
  text: string;
}
export interface ToolCallItem extends ItemBase {
  type: "tool_call";
  call_id: string;
  name: string;
  args: unknown;
  status: "ok" | "failed" | "pending";
  result?: string;
  error?: string;
}
export interface ErrorItem extends ItemBase {
  type: "error";
  /** The HTTP status, or the type of the event or the reason. */
  status: string | number;
  text: string;
}
export type TimelineItem = TextItem | ToolCallItem | ErrorItem;

export interface TimelineContext {
  /** The exact recall text that the plugin added to the prompt of this turn. */
  injected: string | null;
  /** Rows up to this queue number belong to an earlier turn: they feed the deflate context and add no item. */
  startSeq: number;
}

export interface TimelineResult {
  items: TimelineItem[];
  /** Sockets of this turn that cannot be read, once per socket and reason. */
  unreadable: { ex: string; reason: string }[];
  /** Exchanges that could not be read at all (each also gives an `unreadable request` item). */
  failed: number;
  /** The skills the turn loaded. */
  loads: SkillLoad[];
  /** Set when the loads could not be found; the items are still complete. */
  loadError?: string;
}

const REASON_BEFORE_HISTORY = "the socket opened before the stored history began";
const REASON_MISSING_FRAMES = "earlier frames of the socket are missing";
const REASON_NOT_INFLATED = "the recorder could not inflate this message";

const h8 = (v: unknown) => createHash("sha256").update(typeof v === "string" ? v : String(JSON.stringify(v))).digest("hex").slice(0, 8);
const bytes = (r: CaptureRow | undefined) => (r?.raw ? Buffer.from(r.raw, "base64") : undefined);
const lastOf = (group: CaptureRow[], kind: "req" | "res") => group.filter((r) => r.kind === kind && r.raw && (kind === "req" || !r.hidden)).at(-1);
const jsonValue = (v: unknown): unknown => {
  if (typeof v !== "string") return v ?? null;
  try {
    return JSON.parse(v) as unknown;
  } catch {
    return v;
  }
};
/** Text of a content value: a string, the text blocks of an array (an image shows as a marker), or the JSON of anything else. */
const textOf = (c: unknown): string =>
  typeof c === "string" ? c : Array.isArray(c) ? c.map((b) => (typeof b === "string" ? b : str(asRecord(b).text) || (asRecord(b).type === "image" ? "[image]" : ""))).join("\n") : c == null ? "" : JSON.stringify(c);
const statusOf = (res: { start: string }) => Number(res.start.split(" ")[1]);

/** True when the first byte of a recorded frame has the compression bit (RSV1) set. */
export const isCompressedFrame = (r: CaptureRow): boolean => !!r.raw && ((Buffer.from(r.raw.slice(0, 4), "base64")[0] ?? 0) & 0x40) !== 0;

/** One exchange of a large turn can take long to parse: a pause before the next one lets other work of the process run. */
const pause = () => new Promise<void>((r) => setImmediate(r));
/**
 * The start line and headers of a raw request that `readHttp` could not read, with no body: they stay readable when the body
 * does not, so the rules on headers can still leave the request out. A head that is not whole gives its whole lines only.
 */
const headOf = (raw: Buffer): HttpMessage => {
  const end = raw.indexOf("\r\n\r\n");
  const lines = raw.subarray(0, end < 0 ? Math.max(raw.lastIndexOf("\r\n"), 0) : end).toString("latin1").split("\r\n");
  const headers: Record<string, string> = {};
  for (const line of lines.slice(1)) {
    const i = line.indexOf(":");
    if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
  }
  return { start: lines[0] ?? "", headers, body: Buffer.alloc(0) };
};

class Collector {
  readonly items: TimelineItem[] = [];
  readonly bodies: SkillBodyPart[] = [];
  private readonly perSeq = new Map<number, number>();
  private readonly calls = new Map<string, ToolCallItem>();
  private readonly seen = new Set<string>();
  private lastUser = "";

  private id(seq: number): string {
    const n = this.perSeq.get(seq) ?? 0;
    this.perSeq.set(seq, n + 1);
    return `s${seq}.${n}`;
  }

  text(type: TextItem["type"], seq: number, ts: number, text: string): void {
    this.items.push({ id: this.id(seq), type, ts, text });
  }

  /** A human message that repeats the one before it (a tool loop sends the question again) is one item. */
  user(seq: number, ts: number, text: string): void {
    if (text === this.lastUser) return;
    this.lastUser = text;
    this.text("user_message", seq, ts, text);
  }

  /** For providers whose requests repeat the whole history: the same text is added once. */
  assistantOnce(seq: number, ts: number, text: string): void {
    if (!text.trim() || this.seen.has(`a:${h8(text)}`)) return;
    this.seen.add(`a:${h8(text)}`);
    this.text("assistant_message", seq, ts, text);
  }

  call(seq: number, ts: number, callId: string, name: string, args: unknown): void {
    if (this.calls.has(callId)) return;
    const item: ToolCallItem = { id: this.id(seq), type: "tool_call", ts, call_id: callId, name, args, status: "pending" };
    this.calls.set(callId, item);
    this.items.push(item);
  }

  /** A result belongs to its call by the call id. A call that this turn does not hold (it is in an earlier turn) takes none. */
  result(callId: string, output: string, failed: boolean): void {
    const call = this.calls.get(callId);
    if (!call || call.status !== "pending") return;
    call.status = failed ? "failed" : "ok";
    if (failed) call.error = output;
    else call.result = output;
  }

  error(seq: number, ts: number, status: string | number, text: string): void {
    this.items.push({ id: this.id(seq), type: "error", ts, status, text });
  }
}

// ── claude ───────────────────────────────────────────────────────────────────────────────────────

/**
 * Which chat a request of Claude Code is a call of: the one of a subagent (`agent`), the one of the main agent (`main`, with
 * what the timeline reads of it), or none, as for a title or a ping. A call that is marked `internal` is a prompt of the tool
 * itself and no part of the chat.
 */
export function claudeCall(req: HttpMessage, injected: string | null) {
  if (!/^POST /.test(req.start) || pathOf(req) !== "/v1/messages") return null;
  // A subagent has a chat of its own, and every call of it belongs there.
  const agent = req.headers["x-claude-code-agent-id"];
  if (agent) return { agent, main: undefined };
  const requestClass = req.headers["x-claude-code-request-class"];
  if (requestClass && requestClass !== "main") return null;
  const body = jsonOf(req);
  if (!body) throw new Error("unreadable request body");
  if (!Array.isArray(body.messages)) return null;
  // Without the class header, a ping or a small model call with no tools is not the conversation.
  if (!requestClass && (body.max_tokens === 1 || (/haiku/i.test(str(body.model)) && Array.isArray(body.tools) && body.tools.length === 0))) return null;
  // A thread-start request carries the earlier turns: only what follows its last assistant message is new.
  const all = body.messages as unknown[];
  const slice = all.slice(all.findLastIndex((m) => asRecord(m).role === "assistant") + 1);
  const results = slice.flatMap((m) => (asRecord(m).role === "user" ? asArray(asRecord(m).content) : [])).map(asRecord).filter((b) => b.type === "tool_result");
  const user = extractCurrentTurnUserMessage(slice, injected);
  // Without the class header, a prompt with no human text and no tool result is an internal one of the tool (suggestion mode).
  // A main request keeps its reply even then: an agent message or an attachment can be all the prompt holds.
  return { agent: "", main: { all, slice, results, user, internal: !user && results.length === 0 && !requestClass } };
}

async function claudeExchange(c: Collector, group: CaptureRow[], ctx: TimelineContext): Promise<void> {
  const reqRow = lastOf(group, "req");
  const raw = bytes(reqRow);
  const req = await readHttp(raw);
  if (!reqRow || !raw) return;
  // A model request whose framing or compression cannot be read is unreadable, not skipped.
  if (!req) {
    const head = headOf(raw);
    const requestClass = head.headers["x-claude-code-request-class"];
    // A subagent's request and a title or other side request are left out by their headers, as `claudeCall` does.
    const main = !head.headers["x-claude-code-agent-id"] && (!requestClass || requestClass === "main");
    if (/^POST /.test(head.start) && pathOf(head) === "/v1/messages" && main) throw new Error("unreadable request");
    return;
  }
  // A subagent's own requests are left out; its call and result in the main loop stay.
  const call = claudeCall(req, ctx.injected)?.main;
  if (!call) return;
  const { all, slice, results, user } = call;
  // The message rules drop a skill body, which the human did not type, so it is read here.
  for (const part of skillBodyParts(all)) c.bodies.push({ ...part, seq: reqRow.seq, ts: reqRow.t });
  if (call.internal) return;
  if (user) c.user(reqRow.seq, reqRow.t, user.content);
  for (const m of slice) {
    const msg = asRecord(m);
    if (msg.role === "system" && extractContentText(msg.content).trim()) c.text("system_message", reqRow.seq, reqRow.t, extractContentText(msg.content));
  }
  for (const r of results) c.result(str(r.tool_use_id), textOf(r.content), r.is_error === true);

  const resRow = lastOf(group, "res");
  const res = await readHttp(bytes(resRow));
  if (!resRow || !res) return;
  const status = statusOf(res);
  const text = res.body.toString("utf8");
  if (status >= 400) return c.error(resRow.seq, resRow.t, status, text);
  const blocks = new Map<number, { type: string; text: string; thinking: string; json: string; id: string; name: string; input: unknown; useId: string; content: unknown }>();
  const add = (index: number, b: Record<string, unknown>) =>
    blocks.set(index, { type: str(b.type), text: str(b.text), thinking: str(b.thinking), json: "", id: str(b.id), name: str(b.name), input: b.input, useId: str(b.tool_use_id), content: b.content });
  if (/event-stream/i.test(res.headers["content-type"] ?? "") || text.startsWith("event:") || text.startsWith("data:")) {
    for (const ev of sseEvents(text)) {
      if (ev.type === "content_block_start") add(Number(ev.index), asRecord(ev.content_block));
      else if (ev.type === "content_block_delta") {
        const b = blocks.get(Number(ev.index));
        const d = asRecord(ev.delta);
        if (!b) continue;
        if (d.type === "text_delta") b.text += str(d.text);
        else if (d.type === "thinking_delta") b.thinking += str(d.thinking);
        else if (d.type === "input_json_delta") b.json += str(d.partial_json);
      } else if (ev.type === "error") c.error(resRow.seq, resRow.t, "error", JSON.stringify(ev.error ?? ev));
    }
  } else {
    asArray(jsonOf(res)?.content).forEach((b, i) => add(i, asRecord(b)));
  }
  for (const [, b] of [...blocks].sort((x, y) => x[0] - y[0])) {
    if (b.type === "text" && b.text.trim()) c.text("assistant_message", resRow.seq, resRow.t, b.text);
    else if (b.type === "thinking" && b.thinking.trim()) c.text("reasoning", resRow.seq, resRow.t, b.thinking);
    // A server tool (advisor, web search) runs on the API side: its call and its result both arrive in this response.
    else if (b.type === "tool_use" || b.type === "server_tool_use") c.call(resRow.seq, resRow.t, b.id, b.name, b.json ? jsonValue(b.json) : (b.input ?? {}));
    else if (/_tool_result$/.test(b.type)) c.result(b.useId, textOf(b.content), /_error$/.test(str(asRecord(b.content).type)));
  }
}

// ── codex ────────────────────────────────────────────────────────────────────────────────────────

const codexFailed = (out: string) => /exit code:\s*[1-9]|"exit_code"\s*:\s*[1-9]|^\s*(error|failed)\b|^Script failed|verification failed|aborted/i.test(out);
const codexEnd = new Set(["response.completed", "response.failed", "response.incomplete", "response.cancelled", "response.canceled", "error"]);

/** Adds what one request brings. A request that is neither a human turn nor a step of a tool loop (an internal prompt) adds nothing. */
function codexInput(c: Collector, input: unknown[], seq: number, ts: number, ctx: TimelineContext): void {
  // A request on a new socket can carry the whole history: only what follows its last assistant message is new.
  const slice = input.slice(input.findLastIndex((i) => asRecord(i).type === "message" && asRecord(i).role === "assistant") + 1).map(asRecord);
  const outputs = slice.filter((i) => /_output$/.test(str(i.type)));
  const user = codexUserMessage(slice, ctx.injected);
  if (!user && outputs.length === 0) return;
  if (user) c.user(seq, ts, user.content);
  for (const i of slice) {
    if (/_call$/.test(str(i.type)) && str(i.call_id)) c.call(seq, ts, str(i.call_id), str(i.name) || str(i.type), jsonValue(i.arguments ?? i.input ?? i.action));
  }
  for (const o of outputs) {
    const out = typeof o.output === "string" ? o.output : textOf(o.output);
    c.result(str(o.call_id), out, codexFailed(out));
  }
}

function codexOutput(c: Collector, events: Record<string, unknown>[], seq: number, ts: number): void {
  let message = false;
  let deltas = "";
  for (const ev of events) {
    if (ev.type === "response.output_text.delta") deltas += str(ev.delta);
    else if (ev.type === "response.output_item.done") {
      const it = asRecord(ev.item);
      if (it.type === "message") {
        const text = asArray(it.content).map((b) => str(asRecord(b).text)).join("");
        if (text.trim()) {
          c.text("assistant_message", seq, ts, text);
          message = true;
        }
      } else if (it.type === "reasoning") {
        const text = asArray(it.summary).map((b) => str(asRecord(b).text)).join("\n");
        if (text.trim()) c.text("reasoning", seq, ts, text);
      } else if (str(it.call_id)) c.call(seq, ts, str(it.call_id), str(it.name) || str(it.type), jsonValue(it.arguments ?? it.input ?? it.action));
    } else if (ev.type === "error" || ev.type === "response.failed") c.error(seq, ts, str(ev.type), JSON.stringify(ev.error ?? asRecord(ev.response).error ?? ev));
  }
  // A reply that was cut before its message was complete keeps the text streamed so far.
  if (!message && deltas.trim()) c.text("assistant_message", seq, ts, deltas);
}

interface SocketMessage {
  dir: "c2s" | "s2c";
  text: string;
  /** The message as it came: `text` replaces every byte of it that is not UTF-8. */
  bytes: Buffer;
  seq: number;
  t: number;
  /** Set instead of `text` for a part of the socket that cannot be read. */
  unreadable?: string;
}

/** The messages of one socket in queue order, with the reasons for the parts that cannot be read. */
export async function socketMessages(group: CaptureRow[], ctx: TimelineContext): Promise<SocketMessage[]> {
  const open = group.find((r) => r.kind === "ws-open");
  const deflated = /permessage-deflate/i.test(open?.res ? Buffer.from(open.res, "base64").toString("latin1") : "");
  const out: SocketMessage[] = [];
  const unreadable = (r: CaptureRow, reason: string) => r.seq > ctx.startSeq && out.push({ dir: r.dir === "c2s" ? "c2s" : "s2c", text: "", bytes: Buffer.alloc(0), seq: r.seq, t: r.t, unreadable: reason });
  const frames: Record<"c2s" | "s2c", CaptureRow[]> = { c2s: [], s2c: [] };
  for (const r of group) {
    if (r.hidden || !r.raw) continue;
    const dir = r.dir === "c2s" ? "c2s" : "s2c";
    if (r.kind === "ws-msg" && (r.op === undefined || r.op === 1)) {
      const bytes = Buffer.from(r.raw, "base64");
      out.push({ dir, text: bytes.toString("utf8"), bytes, seq: r.seq, t: r.t });
    } else if (r.kind === "ws-frame") {
      const compressed = isCompressedFrame(r);
      // Messages before this one were stored decoded, so the context that this frame needs is not in any frame.
      if (compressed && r.undecoded) unreadable(r, REASON_NOT_INFLATED);
      // Without the stored upgrade there is no way to tell how the frame was packed.
      else if (compressed && !open) unreadable(r, REASON_BEFORE_HISTORY);
      else frames[dir].push(r);
    }
  }
  for (const dir of ["c2s", "s2c"] as const) {
    const rows = frames[dir];
    for (const m of await wsMessagesRaw(rows.map((r) => Buffer.from(r.raw!, "base64")), deflated, true)) {
      const row = rows[m.frame]!;
      if (m.failed) unreadable(row, REASON_MISSING_FRAMES);
      else out.push({ dir, text: m.bytes.toString("utf8"), bytes: m.bytes, seq: row.seq, t: row.t });
    }
  }
  return out.sort((a, b) => a.seq - b.seq);
}

async function codexSocket(c: Collector, group: CaptureRow[], ctx: TimelineContext, unreadable: (seq: number, t: number, reason: string) => void): Promise<void> {
  // One socket carries many requests; the n-th reply belongs to the n-th request. A request of an earlier turn keeps the pairing
  // right but adds nothing, and nor does its reply.
  const creates: { live: boolean; use: boolean }[] = [];
  let current: Record<string, unknown>[] = [];
  let at = { seq: 0, t: 0 };
  const flush = () => {
    const create = creates.shift();
    if (create?.live && create.use && current.length > 0) codexOutput(c, current, at.seq, at.t);
    current = [];
  };
  for (const m of await socketMessages(group, ctx)) {
    if (m.unreadable) {
      unreadable(m.seq, m.t, m.unreadable);
      continue;
    }
    const v = parseJson(m.text);
    if (!v) continue;
    if (m.dir === "c2s") {
      if (v.type !== "response.create") continue;
      // This message begins the next exchange of the socket.
      await pause();
      const use = v.generate !== false && !codexAuxiliary(undefined, v);
      creates.push({ live: m.seq > ctx.startSeq, use });
      if (use && m.seq > ctx.startSeq) codexInput(c, asArray(v.input), m.seq, m.t, ctx);
    } else {
      // A response that never sent its end event ends where the next one starts.
      if (v.type === "response.created" && current.some((e) => e.type === "response.created")) flush();
      if (current.length === 0) at = { seq: m.seq, t: m.t };
      current.push(v);
      if (codexEnd.has(str(v.type))) flush();
    }
  }
  if (current.length > 0) flush();
}

async function codexHttp(c: Collector, group: CaptureRow[], ctx: TimelineContext): Promise<void> {
  const reqRow = lastOf(group, "req");
  const raw = bytes(reqRow);
  const req = await readHttp(raw);
  if (!reqRow || !raw) return;
  // A model request whose framing or compression cannot be read is unreadable, not skipped.
  if (!req) {
    const head = headOf(raw);
    // A memory or other auxiliary request is left out by its headers, as a readable one is.
    if (/^POST /.test(head.start) && pathOf(head) === "/backend-api/codex/responses" && !codexAuxiliary(head.headers, {})) throw new Error("unreadable request");
    return;
  }
  if (!/^POST /.test(req.start) || pathOf(req) !== "/backend-api/codex/responses") return;
  const body = jsonOf(req);
  if (!body) throw new Error("unreadable request body");
  if (!Array.isArray(body.input) || codexAuxiliary(req.headers, body)) return;
  codexInput(c, body.input, reqRow.seq, reqRow.t, ctx);
  const resRow = lastOf(group, "res");
  const res = await readHttp(bytes(resRow));
  if (!resRow || !res) return;
  if (statusOf(res) >= 400) return c.error(resRow.seq, resRow.t, statusOf(res), res.body.toString("utf8"));
  codexOutput(c, sseEvents(res.body.toString("utf8")), resRow.seq, resRow.t);
}

// ── agy ──────────────────────────────────────────────────────────────────────────────────────────

export const GENERATE = /:(stream)?generateContent$/i;

interface AgyRequest {
  row: CaptureRow;
  group: CaptureRow[];
  contents: Record<string, unknown>[];
}

const partsOf = (content: Record<string, unknown>) => asArray(content.parts).map(asRecord);

/** The model requests of a run of exchanges, oldest first. An exchange that cannot be read is left out and given to `unreadable`. */
async function agyRequests(groups: CaptureRow[][], unreadable: (group: CaptureRow[]) => void = () => undefined): Promise<AgyRequest[]> {
  const out: AgyRequest[] = [];
  for (const [i, group] of groups.entries()) {
    if (i > 0) await pause();
    let row: CaptureRow | undefined;
    let req: HttpMessage | null;
    let body: Record<string, unknown> | null;
    try {
      row = lastOf(group, "req");
      const raw = bytes(row);
      req = await readHttp(raw);
      if (!row || !raw) continue;
      // A model request whose framing or compression cannot be read is unreadable, not skipped: its start line still names it.
      const start = req ? req.start : raw.subarray(0, Math.max(raw.indexOf("\r\n"), 0)).toString("latin1");
      if (!/^POST /.test(start) || !GENERATE.test((start.split(" ")[1] ?? "").split("?")[0] ?? "")) continue;
      body = req ? jsonOf(req) : null;
    } catch {
      body = null;
    }
    if (!row || !body) {
      unreadable(group);
      continue;
    }
    const contents = asArray(asRecord(body.request).contents ?? body.contents);
    if (contents.length > 0) out.push({ row, group, contents: contents.map(asRecord) });
  }
  return out;
}

/** Index of the last content that holds text the human typed. A system notice that agy adds is not the human's. */
function lastHuman(contents: Record<string, unknown>[]): number {
  return contents.findLastIndex((c) => {
    const parts = partsOf(c);
    return c.role === "user" && parts.some((p) => typeof p.text === "string" && !p.thought) && !isAgySystemNotice(parts.map((p) => str(p.text)).join("\n"));
  });
}

const callIdOf = (fc: Record<string, unknown>, key: unknown) => str(fc.id) || `${str(fc.name)}#${h8([key, fc.args])}`;

/** agy gives its final answer as a `send_message` call: the text is an assistant message and the call is not shown. */
function agyCall(c: Collector, seq: number, ts: number, callId: string, fc: Record<string, unknown>): void {
  const message = asRecord(fc.args).Message;
  if (fc.name === "send_message" && typeof message === "string") c.assistantOnce(seq, ts, message);
  else c.call(seq, ts, callId, str(fc.name), fc.args ?? null);
}

/** The text, the thought text and the function calls of the parts of one model answer. */
function agyAnswer(parts: Record<string, unknown>[]) {
  let answer = "";
  let thought = "";
  const calls: Record<string, unknown>[] = [];
  for (const part of parts) {
    if (part.functionCall) calls.push(asRecord(part.functionCall));
    else if (part.thought && typeof part.text === "string") thought += part.text;
    else if (typeof part.text === "string") answer += part.text;
  }
  return { answer, thought, calls };
}

/** The parts of the model answer in a response body, streamed or not. */
function agyReplyParts(body: Buffer): Record<string, unknown>[] {
  const text = body.toString("utf8");
  let chunks = text.trimStart().startsWith("data:") || text.includes("\ndata:") ? sseEvents(text) : [];
  if (chunks.length === 0) {
    const v = parseJsonAny(text);
    chunks = (Array.isArray(v) ? v : v ? [v] : []).map(asRecord);
  }
  return chunks.flatMap((chunk) => asArray(asRecord(chunk.response ?? chunk).candidates).slice(0, 1).flatMap((cand) => partsOf(asRecord(asRecord(cand).content))));
}

/** What identifies a model answer: its text and its calls. Null when it has neither. */
function agyAnswerKey(parts: Record<string, unknown>[]): unknown {
  const { answer, calls } = agyAnswer(parts);
  const made = calls.map((fc) => [fc.name, fc.args ?? null, str(fc.id)]);
  return made.length > 0 || answer.trim() ? [answer, made] : null;
}

/**
 * The response row of the request that produced the model content `history[n]`: a request with n contents and the same
 * first content, whose reply is that content. A side request, or a request from before the history was compacted, does not
 * pass. Undefined when no stored request passes, or more than one does (a retry of the same history): the row is never guessed.
 */
async function agyProducer(requests: AgyRequest[], history: Record<string, unknown>[], n: number): Promise<CaptureRow | undefined> {
  const want = agyAnswerKey(partsOf(history[n]!));
  if (want === null) return undefined;
  const found: CaptureRow[] = [];
  for (const r of requests) {
    if (r.contents.length !== n || !isDeepStrictEqual(r.contents[0], history[0])) continue;
    const resRow = lastOf(r.group, "res");
    if (!resRow) continue;
    await pause();
    const res = await readHttp(bytes(resRow));
    if (res && isDeepStrictEqual(agyAnswerKey(agyReplyParts(res.body)), want)) found.push(resRow);
  }
  return found.length === 1 ? found[0] : undefined;
}

async function agyTurn(c: Collector, groups: CaptureRow[][], ctx: TimelineContext, unreadable: (group: CaptureRow[]) => void): Promise<void> {
  const requests = await agyRequests(groups, unreadable);
  const newest = requests.at(-1);
  if (!newest) return;
  // Each request carries the whole history: the newest of the last 6 requests with the most contents is read, question, items
  // and reply alike. That also leaves out a small side request that follows the main loop.
  let best = newest;
  for (const r of requests.slice(-6).reverse()) if (r.contents.length > best.contents.length) best = r;
  // Items start at the last human message, which is kept: a history that was compacted still ends in the current question.
  const question = lastHuman(best.contents);
  const user = question < 0 ? null : agyUserMessage(best.contents.slice(0, question + 1), ctx.injected);
  if (user) c.user(best.row.seq, best.row.t, user.content);
  const from = question + 1;
  const { row } = best;
  let modelCalls: { id: string; name: string; id2: string; used: boolean }[] = [];
  for (const [i, content] of best.contents.entries()) {
    if (i < from) continue;
    const model = content.role === "model";
    // A model answer sits on the row of the response that gave it, so that each answer has its own row. Anything else, and
    // an answer whose request is not stored, stays on the row of the request that holds the history.
    const at = (model && (await agyProducer(requests, best.contents, i))) || row;
    const calls: typeof modelCalls = [];
    partsOf(content).forEach((p, pi) => {
      if (p.functionCall) {
        const fc = asRecord(p.functionCall);
        const id = callIdOf(fc, [i, pi]);
        calls.push({ id, name: str(fc.name), id2: str(fc.id), used: false });
        agyCall(c, at.seq, at.t, id, fc);
      } else if (p.functionResponse) {
        const fr = asRecord(p.functionResponse);
        // The results answer the calls of the model content before them, by call id when the wire has one, else by name in order.
        const target = modelCalls.find((k) => !k.used && (str(fr.id) ? k.id2 === str(fr.id) : k.name === str(fr.name)));
        if (!target) return;
        target.used = true;
        const v = asRecord(fr.response);
        c.result(target.id, textOf(v.error != null ? v.error : (v.output ?? v)), v.error != null);
      } else if (typeof p.text === "string" && p.thought) c.text("reasoning", at.seq, at.t, p.text);
      else if (typeof p.text === "string" && p.text.trim()) {
        if (model) c.assistantOnce(at.seq, at.t, p.text);
        else c.text("system_message", at.seq, at.t, p.text);
      }
    });
    if (model) modelCalls = calls;
  }

  const resRow = lastOf(best.group, "res");
  const res = await readHttp(bytes(resRow));
  if (!resRow || !res) return;
  const status = statusOf(res);
  if (status >= 400) return c.error(resRow.seq, resRow.t, status, res.body.toString("utf8"));
  const { answer, thought, calls } = agyAnswer(agyReplyParts(res.body));
  if (thought.trim()) c.text("reasoning", resRow.seq, resRow.t, thought);
  c.assistantOnce(resRow.seq, resRow.t, answer);
  calls.forEach((fc, k) => agyCall(c, resRow.seq, resRow.t, callIdOf(fc, ["res", k]), fc));
}

const parseJsonAny = (text: string): unknown => {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
};

/**
 * Calls from a turn's last reply get their results in the first model request of the next turn. Returns the earlier turn's
 * items with those results filled in, or null when nothing changed. Items are matched by call id when the wire has one,
 * else by name and arguments.
 */
export async function fillPendingFromNextTurn(previous: TimelineItem[], nextTurnRows: CaptureRow[]): Promise<TimelineItem[] | null> {
  const pending = previous.filter((i): i is ToolCallItem => i.type === "tool_call" && i.status === "pending");
  if (pending.length === 0) return null;
  const first = (await agyRequests(groupByExchange(nextTurnRows)))[0];
  if (!first) return null;
  const parts = first.contents.flatMap(partsOf);
  const copy = structuredClone(previous);
  let changed = false;
  // Each response answers one call: two calls of the same name without ids take the responses after them in order.
  const used = new Set<number>();
  for (const call of copy.filter((i): i is ToolCallItem => i.type === "tool_call" && i.status === "pending")) {
    const at = parts.findLastIndex((p) => {
      const fc = asRecord(p.functionCall);
      return !!p.functionCall && (str(fc.id) ? str(fc.id) === call.call_id : fc.name === call.name && JSON.stringify(fc.args ?? null) === JSON.stringify(call.args ?? null));
    });
    if (at < 0) continue;
    const k = parts.findIndex((p, i) => {
      if (i <= at || used.has(i) || !p.functionResponse) return false;
      const r = asRecord(p.functionResponse);
      return str(r.id) ? r.id === call.call_id : r.name === call.name;
    });
    if (k < 0) continue;
    used.add(k);
    const fr = asRecord(parts[k]!.functionResponse);
    const v = asRecord(fr.response);
    const failed = v.error != null;
    call.status = failed ? "failed" : "ok";
    if (failed) call.error = textOf(v.error);
    else call.result = textOf(v.output ?? v);
    changed = true;
  }
  return changed ? copy : null;
}

// ── entry ────────────────────────────────────────────────────────────────────────────────────────

/**
 * The timeline of a turn from its rows, in order. `rows` holds the turn's rows and, for a socket that began in an earlier
 * turn and needs its deflate context, the socket's earlier rows. Never throws: an exchange that cannot be read gives one
 * `unreadable request` error item and the rest of the turn is still built.
 */
export async function buildTimeline(tool: TimelineTool, rows: CaptureRow[], ctx: TimelineContext): Promise<TimelineResult> {
  const c = new Collector();
  const unreadable = new Map<string, { ex: string; reason: string }>();
  let failed = 0;
  const groups = groupByExchange(rows);
  const guard = async (group: CaptureRow[], run: () => void | Promise<void>) => {
    try {
      await run();
    } catch {
      failed += 1;
      c.error(group[0]?.seq ?? 0, group[0]?.t ?? 0, "unreadable", "unreadable request");
    }
  };
  if (tool === "agy") {
    // One unreadable model request is one error item on its own exchange; the rest of the turn is still built.
    await guard(groups[0] ?? [], () =>
      agyTurn(c, groups, ctx, (group) => {
        failed += 1;
        c.error(group[0]?.seq ?? 0, group[0]?.t ?? 0, "unreadable", "unreadable request");
      }),
    );
  }
  else {
    for (const [i, group] of groups.entries()) {
      if (i > 0) await pause();
      const socket = group.some((r) => r.kind.startsWith("ws-"));
      await guard(group, () => {
        if (tool === "claude") return claudeExchange(c, group, ctx);
        if (!socket) return codexHttp(c, group, ctx);
        return codexSocket(c, group, ctx, (seq, t, reason) => {
          // One item per socket and reason in a turn.
          const key = `${group[0]?.ex}\u0000${reason}`;
          if (unreadable.has(key)) return;
          unreadable.set(key, { ex: group[0]?.ex ?? "", reason });
          c.error(seq, t, "unreadable", reason);
        });
      });
    }
  }
  return { items: c.items, unreadable: [...unreadable.values()], failed, ...findSkillLoads(tool, c.items, c.bodies) };
}

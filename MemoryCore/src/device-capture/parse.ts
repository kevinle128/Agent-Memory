/**
 * One parser per provider format. Input: what the recorder kept of one exchange, byte for byte (the HTTP request and
 * reply, or the WebSocket frames). Output: the L0 pair of that exchange: the human question and the visible answer.
 * Never reasoning, tool calls or tool results. The text rules are the proxy's (`l0-extract.ts`).
 */

import { brotliDecompressSync, constants, createInflateRaw, gunzipSync, inflateSync } from "node:zlib";
import { agyUserMessage, codexUserMessage, extractCurrentTurnUserMessage, type L0Message } from "./l0-extract.js";
import type { CaptureRow } from "./store.js";

export type CaptureTool = "claude" | "codex" | "agy";

/** One exchange as the queue holds it. `c2s` and `s2c` are whole WebSocket frames in order. */
export interface ExchangeRaw {
  tool: CaptureTool;
  req?: Buffer;
  res?: Buffer;
  wsOpenRes?: Buffer;
  c2s: Buffer[];
  s2c: Buffer[];
  /** Queue number of each frame in `c2s` and `s2c`, when known. Frames of earlier turns come first and feed the deflate context. */
  c2sSeq?: number[];
  s2cSeq?: number[];
  /** Whole text messages the recorder already decoded (`ws-msg` rows), with their queue number. */
  c2sMsg?: { bytes: Buffer; seq: number }[];
  s2cMsg?: { bytes: Buffer; seq: number }[];
}

export interface ParsedExchange {
  /** The human question of this step, or null for a tool-loop step. */
  user: L0Message | null;
  /** The visible answer text, "" when there is none. */
  assistant: string;
  /** True for a step of a tool loop (the request ends with a tool result): its answer is kept without a new human question. */
  toolStep?: true;
}

// ── HTTP ─────────────────────────────────────────────────────────────────────────────────────────

interface HttpMessage {
  start: string;
  headers: Record<string, string>;
  body: Buffer;
}

function dechunk(raw: Buffer): Buffer {
  const parts: Buffer[] = [];
  let i = 0;
  while (i < raw.length) {
    const nl = raw.indexOf("\r\n", i);
    if (nl < 0) break;
    const token = raw.subarray(i, nl).toString("latin1").split(";")[0]!.trim();
    // Only a plain hex size that fits in what is left: a negative or malformed size would loop forever.
    if (!/^[0-9a-fA-F]{1,8}$/.test(token)) break;
    const size = parseInt(token, 16);
    if (size === 0 || nl + 2 + size > raw.length) break;
    parts.push(raw.subarray(nl + 2, nl + 2 + size));
    i = nl + 2 + size + 2;
  }
  return Buffer.concat(parts);
}

/** Largest body a compressed message may expand to: a small upload must not inflate to gigabytes. */
const MAX_DECOMPRESSED_BYTES = 64 * 1024 * 1024;

/** A raw HTTP/1.1 message with its body unchunked and uncompressed. Null when it cannot be read. */
function readHttp(raw: Buffer | undefined): HttpMessage | null {
  if (!raw) return null;
  const end = raw.indexOf("\r\n\r\n");
  if (end < 0) return null;
  const lines = raw.subarray(0, end).toString("latin1").split("\r\n");
  const headers: Record<string, string> = {};
  for (const line of lines.slice(1)) {
    const i = line.indexOf(":");
    if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
  }
  let body: Buffer = raw.subarray(end + 4);
  try {
    if (/chunked/i.test(headers["transfer-encoding"] ?? "")) body = dechunk(body);
    const enc = (headers["content-encoding"] ?? "").toLowerCase();
    if (enc === "gzip") body = gunzipSync(body, { maxOutputLength: MAX_DECOMPRESSED_BYTES });
    else if (enc === "br") body = brotliDecompressSync(body, { maxOutputLength: MAX_DECOMPRESSED_BYTES });
    else if (enc === "deflate") body = inflateSync(body, { maxOutputLength: MAX_DECOMPRESSED_BYTES });
  } catch {
    return null;
  }
  return { start: lines[0] ?? "", headers, body };
}

const pathOf = (m: HttpMessage) => (m.start.split(" ")[1] ?? "").split("?")[0] ?? "";

function jsonOf(m: HttpMessage | null): Record<string, unknown> | null {
  if (!m) return null;
  try {
    const v: unknown = JSON.parse(m.body.toString("utf8"));
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** The `data:` payloads of an event stream, parsed; lines that are not JSON are skipped. */
function sseEvents(text: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const line of text.split("\n")) {
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    if (!data || data === "[DONE]") continue;
    try {
      const v: unknown = JSON.parse(data);
      if (v && typeof v === "object") out.push(v as Record<string, unknown>);
    } catch {
      // not an event
    }
  }
  return out;
}

const asRecord = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const asArray = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (typeof v === "string" ? v : "");

// ── WebSocket ────────────────────────────────────────────────────────────────────────────────────

const TAIL = Buffer.from([0, 0, 0xff, 0xff]);

interface WsMessage {
  bytes: Buffer;
  /** Index of the first frame of the message. */
  frame: number;
  /** Set only when `keepAll` is on: the message could not be inflated, so `bytes` is the payload as sent. */
  failed?: true;
}

/**
 * The messages of a run of whole frames in order (unmasks, joins fragments, inflates with one context per direction).
 * By default only text messages that can be read come back (the L0 rule). With `keepAll` a binary message is kept too, and a
 * message that cannot be inflated comes back as its payload as sent, marked `failed`.
 */
async function wsMessagesRaw(frames: Buffer[], deflated: boolean, keepAll: boolean): Promise<WsMessage[]> {
  const inflater = deflated ? createInflateRaw({ maxOutputLength: MAX_DECOMPRESSED_BYTES }) : null;
  inflater?.on("error", () => undefined);
  const inflate = async (payload: Buffer): Promise<Buffer> => {
    // A stream that failed on an earlier frame is closed: nothing after it can be read.
    if (inflater!.destroyed) throw new Error("inflater closed");
    const out: Buffer[] = [];
    let size = 0;
    let onErr: (e: Error) => void = () => undefined;
    let onClose: () => void = () => undefined;
    const on = (d: Buffer) => {
      size += d.length;
      if (size > MAX_DECOMPRESSED_BYTES) inflater!.destroy(new Error("message too large"));
      else out.push(d);
    };
    inflater!.on("data", on);
    try {
      await new Promise<void>((ok, bad) => {
        // Bad deflate data errors and destroys the stream without calling the flush callback.
        onErr = (e: Error) => bad(e);
        onClose = () => bad(new Error("inflater closed"));
        inflater!.once("error", onErr);
        inflater!.once("close", onClose);
        inflater!.write(Buffer.concat([payload, TAIL]), (e) => e && bad(e));
        inflater!.flush(constants.Z_SYNC_FLUSH, () => ok());
      });
    } finally {
      inflater!.off("data", on);
      inflater!.off("error", onErr);
      inflater!.off("close", onClose);
    }
    return Buffer.concat(out);
  };
  const messages: WsMessage[] = [];
  let parts: Buffer[] = [];
  let compressed = false;
  let opcode = 0;
  let first = 0;
  for (const [index, f] of frames.entries()) {
    if (f.length < 2) continue;
    const fin = !!(f[0]! & 0x80);
    const rsv1 = !!(f[0]! & 0x40);
    const op = f[0]! & 0xf;
    if (op >= 8) continue;
    const masked = !!(f[1]! & 0x80);
    let len = f[1]! & 0x7f;
    let off = 2;
    // A frame too short for its own extended length is left out.
    if ((len === 126 && f.length < 4) || (len === 127 && f.length < 10)) continue;
    if (len === 126) (len = f.readUInt16BE(2), (off = 4));
    else if (len === 127) (len = Number(f.readBigUInt64BE(2)), (off = 10));
    let payload = f.subarray(off + (masked ? 4 : 0), off + (masked ? 4 : 0) + len);
    if (masked) {
      const mask = f.subarray(off, off + 4);
      payload = Buffer.from(payload.map((b, i) => b ^ mask[i % 4]!));
    }
    if (op !== 0) {
      parts = [];
      compressed = rsv1;
      opcode = op;
      first = index;
    }
    parts.push(payload);
    if (!fin) continue;
    const whole = Buffer.concat(parts);
    parts = [];
    if (opcode !== 1 && !keepAll) continue;
    try {
      messages.push({ bytes: compressed && inflater ? await inflate(whole) : whole, frame: first });
    } catch {
      // a message that cannot be read is left out of the L0; the export keeps it as it was sent
      if (keepAll) messages.push({ bytes: whole, frame: first, failed: true });
    }
  }
  return messages;
}


/** The text messages of a run of whole frames in order. `frame` is the index of the first frame of the message. */
async function wsMessages(frames: Buffer[], deflated: boolean): Promise<{ text: string; frame: number }[]> {
  return (await wsMessagesRaw(frames, deflated, false)).map((m) => ({ text: m.bytes.toString("utf8"), frame: m.frame }));
}

const parseJson = (text: string): Record<string, unknown> | null => {
  try {
    const v: unknown = JSON.parse(text);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
};

// ── per provider ─────────────────────────────────────────────────────────────────────────────────

function userFrom(messages: unknown[], injected: string | null | undefined): L0Message | null {
  return extractCurrentTurnUserMessage(messages, injected);
}

/** Anthropic messages. */
function parseClaude(x: ExchangeRaw, injected: string | null | undefined): ParsedExchange | null {
  const req = readHttp(x.req);
  if (!req || !/^POST /.test(req.start) || pathOf(req) !== "/v1/messages") return null;
  // A subagent's request (its task brief, its tool loop) is not the human's prompt: the proxy skips it too.
  if (req.headers["x-claude-code-agent-id"]) return null;
  const body = jsonOf(req);
  if (!body || !Array.isArray(body.messages)) return null;
  // The startup ping of Claude Code (one token): not a conversation.
  if (body.max_tokens === 1) return null;
  const user = userFrom(body.messages, injected);
  const last = asRecord(body.messages.at(-1));
  const toolStep = last.role === "user" && Array.isArray(last.content) && last.content.length > 0 && last.content.every((b) => asRecord(b).type === "tool_result");
  let assistant = "";
  const res = readHttp(x.res);
  if (res) {
    const text = res.body.toString("utf8");
    const events = /event-stream/i.test(res.headers["content-type"] ?? "") || text.startsWith("event:") || text.startsWith("data:") ? sseEvents(text) : [];
    if (events.length > 0) {
      // Only text blocks: a thinking block has its own `index` and delta type.
      const kinds = new Map<number, string>();
      for (const e of events) {
        if (e.type === "content_block_start") kinds.set(Number(e.index), str(asRecord(e.content_block).type));
        if (e.type === "content_block_delta" && asRecord(e.delta).type === "text_delta" && (kinds.get(Number(e.index)) ?? "text") === "text") assistant += str(asRecord(e.delta).text);
      }
    } else {
      const j = jsonOf(res);
      if (j) assistant = asArray(j.content).map((b) => (asRecord(b).type === "text" ? str(asRecord(b).text) : "")).join("");
    }
  }
  return { user, assistant, ...(toolStep && !user ? { toolStep: true as const } : {}) };
}

function codexAnswer(events: Record<string, unknown>[]): string {
  let done = "";
  let deltas = "";
  for (const e of events) {
    if (e.type === "response.output_text.delta") deltas += str(e.delta);
    if (e.type === "response.output_item.done") {
      const item = asRecord(e.item);
      if (item.type === "message" && item.role === "assistant") done += asArray(item.content).map((c) => (asRecord(c).type === "output_text" ? str(asRecord(c).text) : "")).join("");
    }
  }
  return done || deltas;
}

/**
 * The replies of one socket, cut where a response ends. A response that never sent its end event (a lost or hidden
 * frame) ends where the next one starts, so it cannot shift the pairing of every later request on the socket.
 */
function codexResponses(events: Record<string, unknown>[]): Record<string, unknown>[][] {
  const out: Record<string, unknown>[][] = [];
  let current: Record<string, unknown>[] = [];
  for (const e of events) {
    if (e.type === "response.created" && current.some((prev) => prev.type === "response.created")) {
      out.push(current);
      current = [];
    }
    current.push(e);
    if (e.type === "response.completed" || e.type === "response.failed" || e.type === "response.incomplete" || e.type === "response.cancelled" || e.type === "response.canceled" || e.type === "error") {
      out.push(current);
      current = [];
    }
  }
  if (current.length > 0) out.push(current);
  return out;
}

/** Codex thread sources of auxiliary calls (memory consolidation, titles): the proxy's list. */
const CODEX_AUX_THREAD_SOURCES = new Set(["memory_consolidation", "system", "thread_title"]);

/** True for a Codex auxiliary call, by the memgen header or the thread source (body or `x-codex-turn-metadata`). */
function codexAuxiliary(headers: Record<string, string> | undefined, body: Record<string, unknown>): boolean {
  if (headers?.["x-openai-memgen-request"] === "true") return true;
  const meta = asRecord(body.client_metadata);
  let source = str(meta.thread_source);
  if (!source) {
    const turnMeta = parseJson(headers?.["x-codex-turn-metadata"] ?? str(meta["x-codex-turn-metadata"]));
    source = str(turnMeta?.thread_source);
  }
  return CODEX_AUX_THREAD_SOURCES.has(source);
}

/** A Codex request that ends with a tool output is a step of a tool loop. */
function withToolStep(p: ParsedExchange, input: unknown[]): ParsedExchange {
  const last = asRecord(input.at(-1));
  return /_output$/.test(str(last.type)) && !p.user ? { ...p, toolStep: true } : p;
}

/** The text messages of one direction: decoded `ws-msg` rows and, for a socket recorded as raw frames, the frames read here. */
async function socketMessages(frames: Buffer[], seqs: number[] | undefined, msgs: { bytes: Buffer; seq: number }[] | undefined, deflated: boolean): Promise<{ text: string; seq: number | undefined }[]> {
  const out = (await wsMessages(frames, deflated)).map((m) => ({ text: m.text, seq: seqs?.[m.frame] }));
  for (const m of msgs ?? []) out.push({ text: m.bytes.toString("utf8"), seq: m.seq });
  return out.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
}

async function parseCodex(x: ExchangeRaw, injected: string | null | undefined, fromSeq: number): Promise<ParsedExchange[]> {
  if (x.c2s.length > 0 || x.c2sMsg?.length) {
    const deflated = /permessage-deflate/i.test(x.wsOpenRes?.toString("latin1") ?? "");
    const sent = (await socketMessages(x.c2s, x.c2sSeq, x.c2sMsg, deflated))
      .map((m) => ({ create: parseJson(m.text), seq: m.seq }))
      .filter((m): m is { create: Record<string, unknown>; seq: number | undefined } => !!m.create && m.create.type === "response.create");
    const got = codexResponses((await socketMessages(x.s2c, x.s2cSeq, x.s2cMsg, deflated)).map((m) => parseJson(m.text)).filter((m): m is Record<string, unknown> => !!m));
    // One socket carries many requests (the warm-up, then each step of a tool loop); the n-th reply belongs to the n-th request.
    // A request of an earlier turn is read (it keeps the count and the deflate context right) but not given back.
    const pairs: ParsedExchange[] = [];
    sent.forEach(({ create, seq }, i) => {
      if (seq !== undefined && seq <= fromSeq) return;
      if (create.generate === false || !Array.isArray(create.input) || create.input.length === 0) return;
      if (codexAuxiliary(undefined, create)) return;
      pairs.push(withToolStep({ user: codexUserMessage(create.input, injected), assistant: codexAnswer(got[i] ?? []) }, create.input as unknown[]));
    });
    return pairs;
  }
  const req = readHttp(x.req);
  if (!req || !/^POST /.test(req.start) || pathOf(req) !== "/backend-api/codex/responses") return [];
  const body = jsonOf(req);
  if (!body || !Array.isArray(body.input)) return [];
  if (codexAuxiliary(req.headers, body)) return [];
  const res = readHttp(x.res);
  return [withToolStep({ user: codexUserMessage(body.input, injected), assistant: res ? codexAnswer(sseEvents(res.body.toString("utf8"))) : "" }, body.input)];
}

/** Cloud Code `streamGenerateContent` (the envelope has `request.contents`; the Gemini shape has `contents` at the top). */
function parseAgy(x: ExchangeRaw, injected: string | null | undefined): ParsedExchange | null {
  const req = readHttp(x.req);
  if (!req || !/^POST /.test(req.start) || !/:(stream)?generateContent$/i.test(pathOf(req))) return null;
  const body = jsonOf(req);
  const contents = asArray(asRecord(body?.request).contents ?? body?.contents);
  if (!body || contents.length === 0) return null;
  const user = agyUserMessage(contents, injected);
  const lastParts = asArray(asRecord(contents.at(-1)).parts);
  const toolStep = lastParts.length > 0 && lastParts.some((p) => asRecord(p).functionResponse !== undefined);
  let assistant = "";
  const res = readHttp(x.res);
  if (res) {
    const text = res.body.toString("utf8");
    const chunks: Record<string, unknown>[] = text.trimStart().startsWith("data:") || text.includes("\ndata:") ? sseEvents(text) : [];
    if (chunks.length === 0) {
      try {
        const v: unknown = JSON.parse(text);
        for (const item of Array.isArray(v) ? v : [v]) chunks.push(asRecord(item));
      } catch {
        // not JSON either
      }
    }
    for (const chunk of chunks) {
      const response = asRecord(chunk.response ?? chunk);
      for (const cand of asArray(response.candidates).slice(0, 1)) {
        for (const part of asArray(asRecord(asRecord(cand).content).parts)) {
          const p = asRecord(part);
          if (p.thought !== true && typeof p.text === "string") assistant += p.text;
        }
      }
    }
  }
  return { user, assistant, ...(toolStep && !user ? { toolStep: true as const } : {}) };
}

/**
 * The L0 pair of one exchange, or null when the exchange is not a model call (a profile call, a ping, an unreadable body).
 * `injected` is the exact recall text the plugin added to the prompt: it comes out before any other cleaning.
 */
export async function parseExchanges(x: ExchangeRaw, opts: { injected?: string | null; fromSeq?: number } = {}): Promise<ParsedExchange[]> {
  if (x.tool === "codex") return parseCodex(x, opts.injected, opts.fromSeq ?? 0);
  const one = x.tool === "claude" ? parseClaude(x, opts.injected) : parseAgy(x, opts.injected);
  return one ? [one] : [];
}

/** The first pair of an exchange, or null when it is not a model call (a socket of one request is the usual case). */
export async function parseExchange(x: ExchangeRaw, opts: { injected?: string | null } = {}): Promise<ParsedExchange | null> {
  return (await parseExchanges(x, opts))[0] ?? null;
}

// ── raw export ───────────────────────────────────────────────────────────────────────────────────

/** One body or message as the export gives it: UTF-8 text as text, anything else as base64. */
export interface RawPart {
  text: string;
  base64?: true;
}

export interface RawExchange {
  /** What the tool sent: the request body, or the WebSocket messages to the server, in order. */
  input: RawPart[];
  /** What came back: the response body, or the WebSocket messages from the server, in order. */
  output: RawPart[];
  /** `hidden`, `retry`, `truncated` (set on rows), `inflate_failed` and `body_undecoded` (set while reading), sorted. */
  flags: string[];
}

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function partOf(b: Buffer): RawPart {
  try {
    return { text: utf8.decode(b) };
  } catch {
    return { text: b.toString("base64"), base64: true };
  }
}

/**
 * The bodies of one exchange for the history export: given as received, nothing cut and nothing dropped. The request line,
 * the headers and the upgrade of a socket are not given (they carry the user's credentials). Rows flagged hidden, retry or
 * truncated are kept and named in `flags`. WebSocket messages with a frame number up to `fromSeq` belong to an earlier turn:
 * they feed the inflate context and are not given back.
 */
export async function rawExchange(rows: CaptureRow[], fromSeq: number): Promise<RawExchange> {
  const flags = new Set<string>();
  const input: RawPart[] = [];
  const output: RawPart[] = [];
  const frames = { c2s: [] as Buffer[], s2c: [] as Buffer[] };
  const seqs = { c2s: [] as number[], s2c: [] as number[] };
  let deflated = false;
  const body = (raw: string): Buffer | null => {
    const buf = Buffer.from(raw, "base64");
    const msg = readHttp(buf);
    if (msg) return msg.body;
    // A body that cannot be unpacked is kept as it came. Without the end of the head there is no body to give.
    flags.add("body_undecoded");
    const end = buf.indexOf("\r\n\r\n");
    return end < 0 ? null : buf.subarray(end + 4);
  };
  for (const r of rows) {
    if (r.hidden) flags.add("hidden");
    if (r.retry) flags.add("retry");
    if (r.truncated) flags.add("truncated");
    if (r.kind === "req" && r.raw) {
      const b = body(r.raw);
      if (b) input.push(partOf(b));
    } else if (r.kind === "res" && r.raw) {
      const b = body(r.raw);
      if (b) output.push(partOf(b));
    } else if (r.kind === "ws-open") {
      deflated = /permessage-deflate/i.test(r.res ? Buffer.from(r.res, "base64").toString("latin1") : "");
    } else if (r.kind === "ws-frame" && r.raw) {
      const dir = r.dir === "c2s" ? "c2s" : "s2c";
      frames[dir].push(Buffer.from(r.raw, "base64"));
      seqs[dir].push(r.seq);
    } else if (r.kind === "ws-msg" && r.raw && r.op !== 8 && r.seq > fromSeq) {
      (r.dir === "c2s" ? input : output).push(partOf(Buffer.from(r.raw, "base64")));
    }
  }
  for (const dir of ["c2s", "s2c"] as const) {
    for (const m of await wsMessagesRaw(frames[dir], deflated, true)) {
      if ((seqs[dir][m.frame] ?? Infinity) <= fromSeq) continue;
      if (m.failed) flags.add("inflate_failed");
      (dir === "c2s" ? input : output).push(partOf(m.bytes));
    }
  }
  return { input, output, flags: [...flags].sort() };
}

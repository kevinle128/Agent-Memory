/**
 * One captured turn as one Langfuse trace, in OTLP/HTTP JSON: a root span `device-turn` and one generation per exchange.
 * Request and response bodies go up as they were received (the injected recall included). A large turn goes up in several
 * bodies of one trace, small turns can share a body, and a span that alone is over the limit of a body has its input and output cut. Ids come from the turn alone,
 * so a second send of the same turn names the same trace and observations. Langfuse keeps both copies of an observation until
 * it merges its tables in the background, so a reader takes each id once.
 * Attribute names: https://langfuse.com/integrations/native/opentelemetry
 */

import { createHash } from "node:crypto";
import { memberOf } from "./conversation.js";
import { exchangeReader, framesLast, type RawPart } from "./parse.js";
import type { CaptureRow, ConversationKey, ListedRow, TurnRecord } from "./store.js";

type Attr = { key: string; value: { stringValue: string } | { arrayValue: { values: { stringValue: string }[] } } };

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const str = (key: string, value: string): Attr => ({ key, value: { stringValue: value } });
const nano = (ms: number) => (BigInt(Math.max(0, Math.trunc(ms))) * 1_000_000n).toString();
const rec = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

export const turnTraceId = (turn: Pick<TurnRecord, "deviceId" | "streamId" | "sessionId" | "turnId">): string => sha(`${turn.deviceId}\u0000${turn.streamId}\u0000${turn.sessionId}\u0000${turn.turnId}`).slice(0, 32);
const spanIdOf = (traceId: string, name: string) => sha(`${traceId}:${name}`).slice(0, 16);

/** The largest body of one POST: bytes of UTF-8 JSON, before the gzip. A span that is never cut can make a larger one, alone. */
export const MAX_BODY_BYTES = 4 * 1024 * 1024;
/** Every other text of a span is cut after this many characters, so input and output are the only long ones. */
const MAX_ATTR_CHARS = 4096;

const SHELL = JSON.stringify({
  resourceSpans: [{ resource: { attributes: [str("service.name", "agent-memory-core")] }, scopeSpans: [{ scope: { name: "agent-memory-core.device-capture" }, spans: [] }] }],
});
const SPANS_AT = SHELL.indexOf("[]") + 1;
const bodyOf = (spans: string[]) => SHELL.slice(0, SPANS_AT) + spans.join(",") + SHELL.slice(SPANS_AT);
/** Between two bodies other work of the process runs. */
export const pause = () => new Promise<void>((r) => setImmediate(r));
/** The bytes of a body that its spans and the commas between them can take. */
const ROOM = MAX_BODY_BYTES - Buffer.byteLength(SHELL);

/** The first `MAX_ATTR_CHARS` characters; a character of two halves is not cut in two. */
function clip(s: string): string {
  if (s.length <= MAX_ATTR_CHARS) return s;
  const last = s.charCodeAt(MAX_ATTR_CHARS - 1);
  return s.slice(0, last >= 0xd800 && last <= 0xdbff ? MAX_ATTR_CHARS - 1 : MAX_ATTR_CHARS);
}

const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff;

/** The bytes that `JSON.stringify` writes for the character at `i`. */
function escapedBytes(s: string, i: number): number {
  const c = s.charCodeAt(i);
  if (c < 0x20) return c === 8 || c === 9 || c === 10 || c === 12 || c === 13 ? 2 : 6;
  if (c === 0x22 || c === 0x5c) return 2;
  if (c < 0x80) return 1;
  if (c < 0x800) return 2;
  if (isHigh(c)) return isLow(s.charCodeAt(i + 1)) ? 4 : 6;
  return isLow(c) ? 6 : 3;
}

/** The characters kept at each end of a long text: what fits in a body, and two more to see a character of two halves at a cut. */
const KEPT = ROOM + 2;
/** A string of its own: a slice of a long string keeps the whole of it in memory. */
const copy = (s: string) => Buffer.from(s, "utf16le").toString("utf16le");

/**
 * A text that is given piece by piece and may be too long to hold: its length, its bytes, its start and its end. A text of
 * at most `ROOM` characters is whole in `head`. A piece holds no half of a character that the next one completes.
 */
class LongText {
  chars = 0;
  bytes = 0;
  head = "";
  private end = "";

  add(piece: string): void {
    this.chars += piece.length;
    this.bytes += Buffer.byteLength(piece);
    const room = KEPT - this.head.length;
    if (room > 0) this.head += piece.length <= room ? piece : copy(piece.slice(0, room));
    if (piece.length >= KEPT) this.end = copy(piece.slice(-KEPT));
    // Cut back only now and then, so that many small pieces do not copy megabytes each.
    else if ((this.end += piece).length > KEPT * 1.5) this.end = copy(this.end.slice(-KEPT));
  }

  get tail(): string {
    return this.end.slice(-KEPT);
  }
}

/**
 * The text when its JSON takes at most `budget` bytes. If not: its start and its end with a note between them, no character
 * cut in two. The long text itself is never turned into JSON.
 */
function cutText(text: LongText, budget: number): string {
  // A character takes at least one byte, so only a text of at most `budget` characters can fit.
  if (text.chars <= budget && Buffer.byteLength(JSON.stringify(text.head)) - 2 <= budget) return text.head;
  const total = text.bytes;
  const note = (left: number) => `\n[... ${left} bytes left out of ${total} ...]\n`;
  const side = Math.floor((budget - (JSON.stringify(note(total)).length - 2)) / 2);
  const { head: first, tail: last } = text;
  let end = 0;
  for (let used = 0; end < first.length; ) {
    const bytes = escapedBytes(first, end);
    if ((used += bytes) > side) break;
    end += bytes === 4 ? 2 : 1;
  }
  let start = last.length;
  for (let used = 0; start > 0; ) {
    const at = isLow(last.charCodeAt(start - 1)) && isHigh(last.charCodeAt(start - 2)) ? start - 2 : start - 1;
    if ((used += escapedBytes(last, at)) > side) break;
    start = at;
  }
  const head = first.slice(0, end);
  const tail = last.slice(start);
  return head + note(total - Buffer.byteLength(head) - Buffer.byteLength(tail)) + tail;
}

/**
 * The JSON of one span, at most `ROOM` bytes. Its input and output attributes come in empty and get `texts` here. When the
 * span is over the limit they are cut: the output takes what it needs up to half of the space, the input takes the rest.
 */
function spanJson(span: Record<string, unknown> & { attributes: Attr[] }, level: "observation" | "trace", texts: { input?: LongText; output?: LongText }): string {
  const valueAt = (which: "input" | "output") => span.attributes.find((a) => a.key === `langfuse.${level}.${which}`)?.value as { stringValue: string } | undefined;
  const input = valueAt("input");
  const output = valueAt("output");
  const inText = texts.input;
  const outText = texts.output;
  if ((inText?.chars ?? 0) + (outText?.chars ?? 0) <= ROOM) {
    if (input) input.stringValue = inText!.head;
    if (output) output.stringValue = outText!.head;
    const json = JSON.stringify(span);
    if (Buffer.byteLength(json) <= ROOM) return json;
  }
  span.attributes.push(str(`langfuse.${level}.metadata.cut`, "true"));
  if (input) (span.attributes.push(str(`langfuse.${level}.metadata.input_bytes`, String(inText!.bytes))), (input.stringValue = ""));
  if (output) (span.attributes.push(str(`langfuse.${level}.metadata.output_bytes`, String(outText!.bytes))), (output.stringValue = ""));
  const space = ROOM - Buffer.byteLength(JSON.stringify(span));
  if (output) output.stringValue = cutText(outText!, Math.floor(space / 2));
  if (input) input.stringValue = cutText(inText!, space - (output ? Buffer.byteLength(JSON.stringify(output.stringValue)) - 2 : 0));
  return JSON.stringify(span);
}

function tryJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** A message in the array of a value. */
const element = (p: RawPart) => (!p.base64 && tryJson(p.text) !== undefined ? p.text : JSON.stringify(p.text));

/** The value of `valueBuilder`, whole, for a record that is never cut. */
const wholeValue = (parts: RawPart[]): string | undefined => (parts.length === 0 ? undefined : parts.length === 1 ? parts[0]!.text : `[${parts.map(element).join(",")}]`);

/**
 * The value of an input or output attribute, from the parts one at a time. One part goes up as it is (Langfuse shows it as
 * JSON when it is JSON). Several parts go up as a JSON array that holds each message as it was received; a message that is
 * not JSON is a string.
 */
function valueBuilder() {
  /** The first part, until a second one shows that the value is an array. */
  let first: RawPart | undefined;
  let many: LongText | undefined;
  return {
    add(p: RawPart): void {
      if (!first && !many) {
        first = p;
        return;
      }
      if (!many) {
        many = new LongText();
        many.add("[");
        many.add(element(first!));
        first = undefined;
      }
      many.add(",");
      many.add(element(p));
    },
    /** Called once, after the last part. Undefined when there was none. */
    value(): LongText | undefined {
      if (many) many.add("]");
      else if (first) (many = new LongText()).add(first.text);
      return many;
    },
  };
}

/**
 * Raw LLM usage to Langfuse usage details. `usage-parity.test.ts` holds the expected answers.
 */
export function normalizeUsageDetails(usage: Record<string, unknown>): Record<string, number> {
  const promptDetails = usage.prompt_tokens_details as Record<string, unknown> | undefined;
  const cacheRead = num(usage.prompt_cache_hit_tokens) || num(usage.cache_read_input_tokens) || num(promptDetails?.cached_tokens);
  const cacheWrite = num(usage.prompt_cache_write_tokens) || num(usage.cache_creation_input_tokens);
  // Anthropic counts input without cache; OpenAI and DeepSeek count prompt tokens with it.
  const inputTokens = num(usage.input_tokens);
  const promptTokens = num(usage.prompt_tokens) || inputTokens + cacheRead + cacheWrite;
  const outputTokens = num(usage.completion_tokens) || num(usage.output_tokens);
  const totalTokens = num(usage.total_tokens) || promptTokens + outputTokens;
  // The parts add up to the total, so the cache tokens are not counted twice.
  const out: Record<string, number> = { input: Math.max(promptTokens - cacheRead - cacheWrite, 0), output: outputTokens, total: totalTokens };
  if (cacheRead > 0) out.cache_read_input_tokens = cacheRead;
  if (cacheWrite > 0) out.cache_creation_input_tokens = cacheWrite;
  return out;
}

const num = (v: unknown): number => (typeof v === "number" ? v : 0);

/**
 * Best effort: Anthropic (message_start merged with message_delta, or a plain reply) and OpenAI Responses
 * (`response.completed`). It takes the parts of the output one at a time.
 */
function usageReader() {
  const total: Record<string, number> = {};
  let anthropic: Record<string, unknown> | null = null;
  const unit = (u: Record<string, unknown>) => {
    if (Object.keys(u).length === 0) return;
    for (const [k, v] of Object.entries(normalizeUsageDetails(u))) total[k] = (total[k] ?? 0) + v;
  };
  const see = (event: unknown) => {
    const ev = rec(event);
    const type = typeof ev.type === "string" ? ev.type : "";
    if (type === "message_start") {
      if (anthropic) unit(anthropic);
      anthropic = { ...rec(rec(ev.message).usage) };
    } else if (type === "message_delta" && anthropic) anthropic = { ...anthropic, ...rec(ev.usage) };
    else if (type === "response.completed" || type === "response.incomplete") unit(rec(rec(ev.response).usage));
    else if ((type === "" || type === "message") && ev.usage) unit(rec(ev.usage));
  };
  return {
    add(p: RawPart): void {
      if (p.base64) return;
      const whole = tryJson(p.text);
      if (whole !== undefined) see(whole);
      else for (const line of p.text.split("\n")) if (line.startsWith("data:")) see(tryJson(line.slice(5).trim()));
    },
    /** Called once, after the last part. */
    usage(): Record<string, number> | undefined {
      if (anthropic) unit(anthropic);
      return Object.keys(total).length > 0 ? total : undefined;
    },
  };
}

/** The `model` that a request (or WebSocket message) names, if it names one. */
function modelOf(p: RawPart): string | undefined {
  if (p.base64) return undefined;
  const model = rec(tryJson(p.text)).model;
  return typeof model === "string" && model ? model : undefined;
}

/** The rows of a turn per exchange, in the order the exchanges began. Rows without an exchange belong to none. */
export function groupByExchange<T extends { ex?: string | null; kind: string }>(rows: T[]): T[][] {
  const groups = new Map<string, T[]>();
  for (const r of rows) if (r.ex && r.kind !== "dropped") (groups.get(r.ex) ?? groups.set(r.ex, []).get(r.ex)!).push(r);
  return [...groups.values()];
}

/** The JSON of one span, at most `ROOM` bytes. The root is the last span of its turn. */
export interface TurnSpan {
  json: string;
  root: boolean;
}

/**
 * Fills bodies with the spans of one or more turns. A body holds one segment for each `owner` (a turn), in the order they
 * came; the root of a turn goes to the front of its segment.
 */
export function bodyPacker<T>() {
  let segments: { owner: T; spans: string[]; bytes: number; root: boolean }[] = [];
  /** The bytes of the spans in the body and of the commas between them. */
  const size = () => segments.reduce((n, s) => n + s.bytes + s.spans.length, segments.length > 0 ? -1 : 0);
  return {
    /** Whether the body has room for this span; an empty body has room for any. */
    fits: (span: TurnSpan) => segments.length === 0 || size() + 1 + Buffer.byteLength(span.json) <= ROOM,
    add(owner: T, span: TurnSpan): void {
      let last = segments.at(-1);
      if (last?.owner !== owner) segments.push((last = { owner, spans: [], bytes: 0, root: false }));
      if (span.root) (last.spans.unshift(span.json), (last.root = true));
      else last.spans.push(span.json);
      last.bytes += Buffer.byteLength(span.json);
    },
    /** Takes the spans of an owner out of the body. */
    drop(owner: T): void {
      segments = segments.filter((s) => s.owner !== owner);
    },
    owners: () => segments.map((s) => s.owner),
    /** The bytes of the body as it is now, or 0 when it holds no span. */
    bytes: () => (segments.length > 0 ? SHELL.length + size() : 0),
    /** The body, and the owners in it with whether their root is in it. The packer is empty afterwards. */
    take(): { body: string; owners: { owner: T; root: boolean }[] } {
      const out = { body: bodyOf(segments.flatMap((s) => s.spans)), owners: segments.map((s) => ({ owner: s.owner, root: s.root })) };
      segments = [];
      return out;
    },
  };
}

/** What one exchange, or a part of one, said: what a generation is made of. */
interface Said {
  input?: LongText;
  output?: LongText;
  model?: string;
  usage?: Record<string, number>;
  flags: string[];
  base64: boolean;
}

/** Takes the parts of an exchange one at a time. */
function collector() {
  const inputs = valueBuilder();
  const outputs = valueBuilder();
  const usages = usageReader();
  let parts = 0;
  let model: string | undefined;
  let base64 = false;
  return {
    add(to: "input" | "output", part: RawPart): void {
      parts += 1;
      base64 ||= part.base64 === true;
      if (to === "input") {
        inputs.add(part);
        model ??= modelOf(part);
      } else {
        outputs.add(part);
        usages.add(part);
      }
    },
    /** Called once, after the last part. Nothing when there was none. */
    done(flags: string[]): Said | undefined {
      return parts === 0 ? undefined : { input: inputs.value(), output: outputs.value(), model, usage: usages.usage(), flags, base64 };
    },
  };
}

/** The rows of one exchange of a turn as one generation is made of them; nothing when the exchange said nothing in this turn. */
async function readExchange(turn: TurnRecord, group: CaptureRow[] | AsyncIterable<CaptureRow>): Promise<{ ex: string | undefined; said: Said; from: number; to: number } | undefined> {
  const reader = exchangeReader(turn.startSeq);
  const collected = collector();
  let ex: string | undefined;
  let from = Infinity;
  let to = 0;
  for await (const row of Array.isArray(group) ? framesLast(group) : group) {
    ex ??= row.ex;
    // Earlier rows of a socket are read for its deflate context only: the call did not run then.
    if (row.seq > turn.startSeq) {
      from = Math.min(from, row.t);
      to = Math.max(to, row.t);
    }
    const found = await reader.read(row);
    if (found) collected.add(found.to, found.part);
  }
  // A socket from an earlier turn that said nothing in this one has nothing to show.
  const said = collected.done(reader.flags());
  return said && { ex, said, from, to };
}

const traceAttrs = (turn: TurnRecord, sessionId: string) => [str("user.id", clip(turn.userId)), str("session.id", clip(sessionId))];

/** A generation with its bodies as they were received; a text that is too large for one body is cut. */
function generationJson(turn: TurnRecord, trace: Attr[], id: string, said: Said, from: number, to: number): string {
  const traceId = turnTraceId(turn);
  const { input, output, usage } = said;
  const model = said.model === undefined ? undefined : clip(said.model);
  const attrs: Attr[] = [
    ...trace,
    str("langfuse.observation.type", "generation"),
    ...(input ? [str("langfuse.observation.input", "")] : []),
    ...(output ? [str("langfuse.observation.output", "")] : []),
    ...(model ? [str("langfuse.observation.model.name", model)] : []),
    ...(usage ? [str("langfuse.observation.usage_details", JSON.stringify(usage))] : []),
    ...said.flags.map((f) => str(`langfuse.observation.metadata.${f}`, "true")),
    ...(said.base64 ? [str("langfuse.observation.metadata.encoding", "base64")] : []),
  ];
  return spanJson(
    {
      traceId,
      // From the exchange, not from the position: rows only ever join a turn, so a resend names the spans it sent before and leaves none behind.
      spanId: spanIdOf(traceId, id),
      parentSpanId: spanIdOf(traceId, "root"),
      name: model ?? clip(turn.tool),
      kind: 1,
      startTimeUnixNano: nano(from),
      endTimeUnixNano: nano(to),
      attributes: attrs,
      status: { code: 1 },
    },
    "observation",
    { input, output },
  );
}

/** The turn record. Without `first` and `last` it holds no request and no answer. */
function rootSpan(turn: TurnRecord, trace: Attr[], startMs: number, endMs: number, first?: LongText, last?: LongText): TurnSpan {
  const traceId = turnTraceId(turn);
  const tool = clip(turn.tool);
  const attrs: Attr[] = [
    str("langfuse.trace.name", "device-turn"),
    ...trace,
    { key: "langfuse.trace.tags", value: { arrayValue: { values: [{ stringValue: tool }] } } },
    str("langfuse.trace.metadata.deviceId", clip(turn.deviceId)),
    str("langfuse.trace.metadata.turnId", clip(turn.turnId)),
    str("langfuse.trace.metadata.tool", tool),
    ...(turn.project ? [str("langfuse.trace.metadata.project", clip(turn.project.name ?? turn.project.key))] : []),
    ...(first ? [str("langfuse.trace.input", "")] : []),
    ...(last ? [str("langfuse.trace.output", "")] : []),
  ];
  const json = spanJson(
    {
      traceId,
      spanId: spanIdOf(traceId, "root"),
      name: "device-turn",
      kind: 1,
      startTimeUnixNano: nano(Number.isFinite(startMs) ? startMs : turn.endedAt),
      endTimeUnixNano: nano(endMs),
      attributes: attrs,
      status: { code: 1 },
    },
    "trace",
    { input: first, output: last },
  );
  return { json, root: true };
}

/**
 * The trace of one turn from its exchanges (`groupByExchange` of the rows of the turn and its earlier sockets), one span at a
 * time: a generation for each exchange, then the root. A group can be read from the store while the trace is built, so that
 * no row of it is held; it then comes in the order of `framesLast`.
 */
export async function* turnSpans(turn: TurnRecord, groups: (CaptureRow[] | AsyncIterable<CaptureRow>)[]): AsyncGenerator<TurnSpan, void, void> {
  const trace = traceAttrs(turn, turn.sessionId);
  let first: LongText | undefined;
  let last: LongText | undefined;
  let startMs = Infinity;
  let endMs = turn.endedAt;
  for (const group of groups) {
    const exchange = await readExchange(turn, group);
    if (!exchange) continue;
    const { said } = exchange;
    if (first === undefined) first = said.input;
    if (said.output !== undefined) last = said.output;
    startMs = Math.min(startMs, exchange.from);
    endMs = Math.max(endMs, exchange.to);
    yield { json: generationJson(turn, trace, `ex:${exchange.ex}`, said, exchange.from, exchange.to), root: false };
  }
  yield rootSpan(turn, trace, startMs, endMs, first, last);
}

// ── the form with one conversation per session ───────────────────────────────────────────────────

/** The trace of a conversation, from all that names it. */
export const conversationTraceId = (k: ConversationKey): string => sha([k.userId, k.teamId, k.tool, k.sessionId, k.subagentId].join("\u0000")).slice(0, 32);
export const conversationRecordId = (traceId: string): string => spanIdOf(traceId, "conversation");
/** The record of a call is named by the row of its request, so it never takes the place of a record of the old form. */
export const callRecordId = (traceId: string, seq: number): string => spanIdOf(traceId, `call:${seq}`);

/** What the record of a call says of its place in a conversation. */
export interface CallRef {
  n: number;
  /** The trace of the conversation. */
  conversation: string;
  /** The JSON of the ranges that give the request back from the text of the conversation. */
  ranges: string;
  /** Of the request. */
  sha256: string;
}

/** One exchange of a turn for the new form. */
export interface TurnExchange {
  /** The rows as the old way reads them. */
  rows: () => CaptureRow[] | AsyncIterable<CaptureRow>;
  /**
   * Every row of the exchange, also before and after the turn. Set when a request of the turn here is in a conversation of
   * its team, and for a socket when a reply in the turn can be of a request of an earlier one that has such a record.
   */
  all?: () => CaptureRow[] | AsyncIterable<CaptureRow>;
  /** Names the socket and the agent of `all`. The turns of one build with the same name share one read of it. */
  key?: string;
}

/** One exchange with all its rows, read. It is the same for each turn that shows a part of it. */
interface ExchangeRead {
  ex: string | undefined;
  /** In the order of the rows. */
  messages: Message[];
  /** Each request with the replies to it. */
  replies: Map<Message, Message[]>;
  /** The number and the time of each row, and whether it is a reply over HTTP. */
  rows: { seq: number; t: number; res: boolean }[];
  flags: string[];
  /** The first frame of a reply over a socket that has no last frame yet: no message shows it. */
  open?: number;
}

/** What a build holds of the socket that it read last: the list of its rows and what they say. */
export interface LastSocket {
  key?: string;
  list?: ListedRow[];
  read?: ExchangeRead;
  /** Whether the socket has a later row than it had when `list` began. */
  grew?: () => boolean;
  /** How often this build read a socket again because it had grown. */
  again?: number;
}

/** `last` for the socket `key`. What it holds of another socket is dropped first: a build holds one socket at a time. */
export const socketOf = (last: LastSocket, key: string): LastSocket => (last.key === key ? last : Object.assign(last, { key, list: undefined, read: undefined }));

/** A span of the new form; `call` says which call a record is of, and what it holds as its answer. */
export type ConversationSpan = TurnSpan & { call?: { seq: number; answer?: string; answerSha256: string; endedAt: number } };

/** A part of an exchange with the time of its row. A request is what a reply answers. */
interface Message {
  to: "input" | "output";
  part: RawPart;
  seq: number;
  t: number;
  request: boolean;
}

async function readWhole(rows: CaptureRow[] | AsyncIterable<CaptureRow>): Promise<ExchangeRead> {
  const reader = exchangeReader(0);
  const messages: Message[] = [];
  const times: ExchangeRead["rows"] = [];
  let ex: string | undefined;
  let open: number | undefined;
  for await (const row of Array.isArray(rows) ? framesLast(rows) : rows) {
    ex ??= row.ex;
    times.push({ seq: row.seq, t: row.t, res: row.kind === "res" });
    if (row.kind === "ws-frame" && row.dir !== "c2s" && row.raw) {
      // The first byte holds the last-frame bit and the opcode; a control frame does not end or start a message.
      const head = Buffer.from(row.raw.slice(0, 4), "base64")[0] ?? 0;
      if ((head & 0xf) < 8) open = head & 0x80 ? undefined : (head & 0xf) !== 0 ? row.seq : (open ?? row.seq);
    }
    const found = await reader.read(row);
    if (!found) continue;
    const request = found.to === "input" && (row.kind === "req" || rec(tryJson(found.part.text)).type === "response.create");
    messages.push({ ...found, t: row.t, request });
  }
  messages.sort((a, b) => a.seq - b.seq);
  const requests = messages.filter((m) => m.request);
  // A reply is of the last request before it; what came before the first request is of the first one.
  const replies = new Map(requests.map((r) => [r, [] as Message[]]));
  let current = requests[0];
  for (const m of messages) {
    if (m.request) current = m;
    else if (m.to === "output" && current) replies.get(current)!.push(m);
  }
  return { ex, messages, replies, rows: times, flags: reader.flags(), open };
}

/**
 * As `modelOf`, read with the scan of the conversation and not by a parse of the whole request: the scan gives way to other
 * work, and a request of a long chat is tens of megabytes.
 */
async function modelByScan(p: RawPart): Promise<string | undefined> {
  if (p.base64) return undefined;
  let model: unknown;
  try {
    const value = await memberOf(Buffer.from(p.text), "model");
    model = value && JSON.parse(value.toString("utf8"));
  } catch {
    return undefined;
  }
  return typeof model === "string" && model ? model : undefined;
}

/** A long text is made a JSON string in parts of this many characters, with other work between them. */
const PART_CHARS = 2 * 1024 * 1024;

/** The same string as `JSON.stringify` gives, without one long step for a long text. */
async function jsonString(text: string): Promise<string> {
  const parts: string[] = [];
  for (let from = 0; from < text.length; ) {
    let to = Math.min(text.length, from + PART_CHARS);
    // The two halves of a character stay together: alone, each would be written as an escape.
    if (to < text.length && isHigh(text.charCodeAt(to - 1))) to -= 1;
    parts.push(JSON.stringify(text.slice(from, to)).slice(1, -1));
    from = to;
    await pause();
  }
  return `"${parts.join("")}"`;
}

/** The small record of a call: its ranges as input, and its own answer. Nothing of it is cut. */
async function callSpan(turn: TurnRecord, trace: Attr[], call: CallRef, ex: string | undefined, request: Message, replies: Message[], flags: string[]): Promise<ConversationSpan> {
  const traceId = turnTraceId(turn);
  const named = await modelByScan(request.part);
  const model = named === undefined ? undefined : clip(named);
  const usages = usageReader();
  for (const r of replies) usages.add(r.part);
  const usage = usages.usage();
  const output = wholeValue(replies.map((r) => r.part));
  const answerSha256 = sha(output ?? "");
  const meta = (key: string, value: string) => str(`langfuse.observation.metadata.${key}`, value);
  const endedAt = replies.reduce((t, r) => Math.max(t, r.t), request.t);
  const json = JSON.stringify({
    traceId,
    spanId: callRecordId(traceId, request.seq),
    parentSpanId: spanIdOf(traceId, "root"),
    name: model ?? clip(turn.tool),
    kind: 1,
    startTimeUnixNano: nano(request.t),
    endTimeUnixNano: nano(endedAt),
    attributes: [
      ...trace,
      str("langfuse.observation.type", "generation"),
      str("langfuse.observation.input", call.ranges),
      ...(output === undefined ? [] : [str("langfuse.observation.output", output)]),
      ...(model ? [str("langfuse.observation.model.name", model)] : []),
      ...(usage ? [str("langfuse.observation.usage_details", JSON.stringify(usage))] : []),
      ...flags.map((f) => meta(f, "true")),
      ...(replies.some((r) => r.part.base64) ? [meta("encoding", "base64")] : []),
      meta("call", String(call.n)),
      meta("conversation", call.conversation),
      meta("sha256", call.sha256),
      meta("answer_sha256", answerSha256),
      // The id that the old form gives this exchange, so that a reader that has both records shows the call once.
      meta("exchange", spanIdOf(traceId, `ex:${ex}`)),
    ],
    status: { code: 1 },
  });
  return { json, root: false, call: { seq: request.seq, answer: output, answerSha256, endedAt } };
}

/**
 * What goes up of one turn in the new form. Each request that `call` names gets a small record with its own answer. With
 * `rest` the turn also gets all that is in no conversation of its team, whole as the old way sends it, and then its turn
 * record without a request and an answer. `call` gives null for a request of a conversation whose record is not sent now.
 *
 * A reply over a socket goes up once. `inCall` says that the reply to a request of an earlier turn, `answerSha256` for the
 * whole of it, goes with the record of that call; else it goes with the turn that holds its rows. A row after `heldTo` is
 * in no complete turn, so the turn of its request sends it. `lost` takes the proof of the call of a request away, and is
 * false when there is none to take.
 */
export async function* conversationTurnSpans(
  turn: TurnRecord,
  exchanges: TurnExchange[],
  o: { sessionId: string; call: (seq: number) => CallRef | null | undefined; rest: boolean; inCall: (seq: number, answerSha256: string) => boolean; heldTo: number; lost: (seq: number) => boolean; last?: LastSocket },
): AsyncGenerator<ConversationSpan, void, void> {
  const trace = traceAttrs(turn, o.sessionId);
  const ofTurn = (seq: number) => seq > turn.startSeq && seq <= turn.endSeq;
  let startMs = Infinity;
  let endMs = turn.endedAt;
  const ran = (from: number, to: number) => {
    startMs = Math.min(startMs, from);
    endMs = Math.max(endMs, to);
  };
  for (const exchange of exchanges) {
    if (!exchange.all) {
      if (!o.rest) continue;
      const whole = await readExchange(turn, exchange.rows());
      if (!whole) continue;
      ran(whole.from, whole.to);
      yield { json: generationJson(turn, trace, `ex:${whole.ex}`, whole.said, whole.from, whole.to), root: false };
      continue;
    }
    const held = exchange.key !== undefined && o.last ? socketOf(o.last, exchange.key) : undefined;
    // While a build runs, only the newest request of a socket can still get a reply. A grown socket is listed again for a
    // turn that holds that request or a row of its reply, and also when nothing was read from its list. No wait may come
    // between this and the use.
    const newest = held?.read && [...held.read.replies].at(-1);
    // Of that request and its reply rows, the last one up to the end of the turn.
    const row = newest && newest[0].seq <= turn.endSeq ? (newest[1].findLast((m) => m.seq <= turn.endSeq) ?? newest[0]) : undefined;
    // The first frame of a reply that had no last frame when the socket was read: its end can be among the rows that came
    // since. It is of the request before it, which need not be the newest one; undefined when the socket holds no request.
    const open = held?.read?.open;
    const asked = held?.read ? [...held.read.replies.keys()] : [];
    const opener = open === undefined ? undefined : (asked.findLast((r) => r.seq < open) ?? asked[0]);
    // The requests whose replies this turn may hold unfinished.
    const due = [...new Set([...(row && ofTurn(row.seq) ? [newest![0].seq] : []), ...(open !== undefined && ofTurn(open) ? [opener?.seq] : [])])];
    if (held?.list && (!held.read || due.length > 0) && held.grew?.()) {
      // Such a read takes the whole socket, so a build makes two at most. After them each such call loses its proof without a
      // read, and the next version makes it new. With no proof to take, nothing would send the rows: the socket is read.
      const kept = () => due.map((seq) => seq === undefined || !o.lost(seq)).some(Boolean);
      if (!held.read || (held.again = (held.again ?? 0) + 1) <= 2 || kept()) held.list = held.read = undefined;
      else held.grew = undefined;
    }
    const read = held?.read ?? (await readWhole(exchange.all()));
    if (held) held.read = read;
    const { ex, messages, replies, flags } = read;
    let from = Infinity;
    let to = 0;
    // The times of the turn as the old way takes them: its rows, and a reply over HTTP that came after them.
    for (const row of read.rows) {
      if (row.seq <= turn.startSeq || (row.seq > turn.endSeq && !row.res)) continue;
      from = Math.min(from, row.t);
      to = Math.max(to, row.t);
    }
    const requests = [...replies.keys()];
    const mine = requests.filter((r) => ofTurn(r.seq));
    for (const request of mine) {
      const call = o.call(request.seq);
      if (call) yield await callSpan(turn, trace, call, ex, request, replies.get(request)!, flags);
    }
    if (!o.rest) continue;
    ran(from, to);
    const own = mine.some((r) => o.call(r.seq) !== undefined);
    // Left: what the tool sent that no record of a call holds, and the replies that go with this turn.
    const left = [
      // A reply without any stored request is of the turn that holds it.
      ...messages.filter((m) => ofTurn(m.seq) && (m.to === "input" ? !m.request || o.call(m.seq) === undefined : requests.length === 0)),
      ...[...replies].flatMap(([request, list]) => {
        const asked = ofTurn(request.seq);
        const here = list.filter((m) => ofTurn(m.seq) || (own && asked && m.seq > o.heldTo));
        if (here.length === 0) return [];
        const taken = asked ? o.call(request.seq) !== undefined : o.inCall(request.seq, sha(wholeValue(list.map((m) => m.part)) ?? ""));
        return taken ? [] : here;
      }),
    ].sort((a, b) => a.seq - b.seq);
    const collected = collector();
    for (const m of left) collected.add(m.to, m.part);
    const said = collected.done(flags);
    // With a call in the turn, an id of its own: a part of the exchange must not take the place of a record that holds all of it.
    const times = own ? left.map((m) => m.t) : [from, to];
    if (said) yield { json: generationJson(turn, trace, `${own ? "rest" : "ex"}:${ex}`, said, Math.min(...times), Math.max(...times)), root: false };
  }
  if (o.rest) yield rootSpan(turn, trace, startMs, endMs);
}

/** The record of a whole conversation: the text with its end, and the last answer. Nothing of it is cut. `proof` covers all its calls up to `cursor`. */
export async function conversationSpan(c: { traceId: string; userId: string; sessionId: string; text: Buffer; answer?: string; cursor: number; proof?: string; startedAt: number; endedAt: number }): Promise<TurnSpan> {
  // The text is put into the finished span, where an empty one stands: no other place can hold these quotes.
  const empty = JSON.stringify(str("langfuse.observation.input", ""));
  const json = JSON.stringify({
    traceId: c.traceId,
    spanId: conversationRecordId(c.traceId),
    name: "conversation",
    kind: 1,
    startTimeUnixNano: nano(c.startedAt),
    endTimeUnixNano: nano(c.endedAt),
    attributes: [
      str("user.id", clip(c.userId)),
      str("session.id", clip(c.sessionId)),
      str("langfuse.observation.type", "span"),
      str("langfuse.observation.input", ""),
      ...(c.answer === undefined ? [] : [str("langfuse.observation.output", c.answer)]),
      str("langfuse.observation.metadata.cursor", String(c.cursor)),
      ...(c.proof === undefined ? [] : [str("langfuse.observation.metadata.proof", c.proof)]),
    ],
    status: { code: 1 },
  });
  const at = json.indexOf(empty) + empty.length - `""}}`.length;
  return { json: json.slice(0, at) + (await jsonString(`${c.text.toString("utf8")}]}`)) + json.slice(at + 2), root: false };
}

/** The bodies of one turn alone, one at a time and each at most `MAX_BODY_BYTES`. The root comes in the last body, or alone after it. */
export async function* buildTurnPayload(turn: TurnRecord, groups: (CaptureRow[] | AsyncIterable<CaptureRow>)[]): AsyncGenerator<string, void, void> {
  const packer = bodyPacker<TurnRecord>();
  for await (const span of turnSpans(turn, groups)) {
    if (!packer.fits(span)) {
      yield packer.take().body;
      await pause();
    }
    packer.add(turn, span);
  }
  yield packer.take().body;
}

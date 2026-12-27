/**
 * One captured turn as one Langfuse trace, in OTLP/HTTP JSON: a root span `device-turn` and one generation per exchange.
 * Request and response bodies go up as they were received (the injected recall included). A large turn goes up in several
 * bodies of one trace, small turns can share a body, and a span that alone is over the limit of a body has its input and output cut. Ids come from the turn alone,
 * so a second send of the same turn names the same trace and observations. Langfuse keeps both copies of an observation until
 * it merges its tables in the background, so a reader takes each id once.
 * Attribute names: https://langfuse.com/integrations/native/opentelemetry
 */

import { createHash } from "node:crypto";
import { exchangeReader, framesLast, type RawPart } from "./parse.js";
import type { CaptureRow, TurnRecord } from "./store.js";

type Attr = { key: string; value: { stringValue: string } | { arrayValue: { values: { stringValue: string }[] } } };

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const str = (key: string, value: string): Attr => ({ key, value: { stringValue: value } });
const nano = (ms: number) => (BigInt(Math.max(0, Math.trunc(ms))) * 1_000_000n).toString();
const rec = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

export const turnTraceId = (turn: Pick<TurnRecord, "deviceId" | "streamId" | "sessionId" | "turnId">): string => sha(`${turn.deviceId}\u0000${turn.streamId}\u0000${turn.sessionId}\u0000${turn.turnId}`).slice(0, 32);
const spanIdOf = (traceId: string, name: string) => sha(`${traceId}:${name}`).slice(0, 16);

/** The largest body of one POST: bytes of UTF-8 JSON, before the gzip. */
const MAX_BODY_BYTES = 4 * 1024 * 1024;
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

/**
 * The value of an input or output attribute, from the parts one at a time. One part goes up as it is (Langfuse shows it as
 * JSON when it is JSON). Several parts go up as a JSON array that holds each message as it was received; a message that is
 * not JSON is a string.
 */
function valueBuilder() {
  /** The first part, until a second one shows that the value is an array. */
  let first: RawPart | undefined;
  let many: LongText | undefined;
  const element = (p: RawPart) => (!p.base64 && tryJson(p.text) !== undefined ? p.text : JSON.stringify(p.text));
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

/**
 * The trace of one turn from its exchanges (`groupByExchange` of the rows of the turn and its earlier sockets), one span at a
 * time: a generation for each exchange, then the root. A group can be read from the store while the trace is built, so that
 * no row of it is held; it then comes in the order of `framesLast`.
 */
export async function* turnSpans(turn: TurnRecord, groups: (CaptureRow[] | AsyncIterable<CaptureRow>)[]): AsyncGenerator<TurnSpan, void, void> {
  const traceId = turnTraceId(turn);
  const tool = clip(turn.tool);
  const trace = [str("user.id", clip(turn.userId)), str("session.id", clip(turn.sessionId))];
  let first: LongText | undefined;
  let last: LongText | undefined;
  let startMs = Infinity;
  let endMs = turn.endedAt;
  for (const group of groups) {
    const reader = exchangeReader(turn.startSeq);
    const inputs = valueBuilder();
    const outputs = valueBuilder();
    const usages = usageReader();
    let parts = 0;
    let named: string | undefined;
    let base64 = false;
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
      if (!found) continue;
      parts += 1;
      base64 ||= found.part.base64 === true;
      if (found.to === "input") {
        inputs.add(found.part);
        named ??= modelOf(found.part);
      } else {
        outputs.add(found.part);
        usages.add(found.part);
      }
    }
    // A socket from an earlier turn that said nothing in this one has nothing to show.
    if (parts === 0) continue;
    const input = inputs.value();
    const output = outputs.value();
    if (first === undefined) first = input;
    if (output !== undefined) last = output;
    startMs = Math.min(startMs, from);
    endMs = Math.max(endMs, to);
    const model = named === undefined ? undefined : clip(named);
    const usage = usages.usage();
    const attrs: Attr[] = [
      ...trace,
      str("langfuse.observation.type", "generation"),
      ...(input ? [str("langfuse.observation.input", "")] : []),
      ...(output ? [str("langfuse.observation.output", "")] : []),
      ...(model ? [str("langfuse.observation.model.name", model)] : []),
      ...(usage ? [str("langfuse.observation.usage_details", JSON.stringify(usage))] : []),
      ...reader.flags().map((f) => str(`langfuse.observation.metadata.${f}`, "true")),
      ...(base64 ? [str("langfuse.observation.metadata.encoding", "base64")] : []),
    ];
    const json = spanJson(
      {
        traceId,
        // From the exchange, not from the position: rows only ever join a turn, so a resend names the spans it sent before and leaves none behind.
        spanId: spanIdOf(traceId, `ex:${ex}`),
        parentSpanId: spanIdOf(traceId, "root"),
        name: model ?? tool,
        kind: 1,
        startTimeUnixNano: nano(from),
        endTimeUnixNano: nano(to),
        attributes: attrs,
        status: { code: 1 },
      },
      "observation",
      { input, output },
    );
    yield { json, root: false };
  }
  const rootAttrs: Attr[] = [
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
  const root = spanJson(
    {
      traceId,
      spanId: spanIdOf(traceId, "root"),
      name: "device-turn",
      kind: 1,
      startTimeUnixNano: nano(Number.isFinite(startMs) ? startMs : turn.endedAt),
      endTimeUnixNano: nano(endMs),
      attributes: rootAttrs,
      status: { code: 1 },
    },
    "trace",
    { input: first, output: last },
  );
  yield { json: root, root: true };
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

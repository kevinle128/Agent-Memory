/**
 * One captured turn as one Langfuse trace, in OTLP/HTTP JSON: a root span `device-turn` and one generation per exchange.
 * Request and response bodies go up as they were received (the injected recall included). A large turn goes up in several
 * bodies of one trace, and a span that alone is over the limit of a body has its input and output cut. Ids come from the turn alone,
 * so a second send of the same turn writes the same trace and observations and Langfuse upserts them.
 * Attribute names: https://langfuse.com/integrations/native/opentelemetry
 */

import { createHash } from "node:crypto";
import { rawExchange, type RawPart } from "./parse.js";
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

/**
 * `s` when its JSON takes at most `budget` bytes. If not: its start and its end with a note between them, no character cut in two.
 * The long text itself is never turned into JSON.
 */
function cutText(s: string, budget: number): string {
  // A character takes at least one byte, so only a text of at most `budget` characters can fit.
  if (s.length <= budget && Buffer.byteLength(JSON.stringify(s)) - 2 <= budget) return s;
  const total = Buffer.byteLength(s);
  const note = (left: number) => `\n[... ${left} bytes left out of ${total} ...]\n`;
  const side = Math.floor((budget - (JSON.stringify(note(total)).length - 2)) / 2);
  let end = 0;
  for (let used = 0; end < s.length; ) {
    const bytes = escapedBytes(s, end);
    if ((used += bytes) > side) break;
    end += bytes === 4 ? 2 : 1;
  }
  let start = s.length;
  for (let used = 0; start > 0; ) {
    const at = isLow(s.charCodeAt(start - 1)) && isHigh(s.charCodeAt(start - 2)) ? start - 2 : start - 1;
    if ((used += escapedBytes(s, at)) > side) break;
    start = at;
  }
  const head = s.slice(0, end);
  const tail = s.slice(start);
  return head + note(total - Buffer.byteLength(head) - Buffer.byteLength(tail)) + tail;
}

/**
 * The JSON of one span, at most `ROOM` bytes. When the span is over it, its input and output are cut: the output takes what it
 * needs up to half of the space, the input takes the rest.
 */
function spanJson(span: Record<string, unknown> & { attributes: Attr[] }, level: "observation" | "trace"): string {
  const valueAt = (which: "input" | "output") => span.attributes.find((a) => a.key === `langfuse.${level}.${which}`)?.value as { stringValue: string } | undefined;
  const input = valueAt("input");
  const output = valueAt("output");
  const inText = input?.stringValue ?? "";
  const outText = output?.stringValue ?? "";
  if (inText.length + outText.length <= ROOM) {
    const json = JSON.stringify(span);
    if (Buffer.byteLength(json) <= ROOM) return json;
  }
  span.attributes.push(str(`langfuse.${level}.metadata.cut`, "true"));
  if (input) (span.attributes.push(str(`langfuse.${level}.metadata.input_bytes`, String(Buffer.byteLength(inText)))), (input.stringValue = ""));
  if (output) (span.attributes.push(str(`langfuse.${level}.metadata.output_bytes`, String(Buffer.byteLength(outText)))), (output.stringValue = ""));
  const space = ROOM - Buffer.byteLength(JSON.stringify(span));
  if (output) output.stringValue = cutText(outText, Math.floor(space / 2));
  if (input) input.stringValue = cutText(inText, space - (output ? Buffer.byteLength(JSON.stringify(output.stringValue)) - 2 : 0));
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
 * The value of an input or output attribute. One part goes up as it is (Langfuse shows it as JSON when it is JSON). Several
 * parts go up as a JSON array that holds each message as it was received; a message that is not JSON is a string.
 */
function valueOf(parts: RawPart[]): string | undefined {
  if (parts.length === 0) return undefined;
  if (parts.length === 1) return parts[0]!.text;
  return `[${parts.map((p) => (!p.base64 && tryJson(p.text) !== undefined ? p.text : JSON.stringify(p.text))).join(",")}]`;
}

/**
 * Raw LLM usage to Langfuse usage details. A copy of `normalizeUsageDetails` of MemoryProxy/src/langfuse.ts (the two packages
 * share no module); `usage-parity.test.ts` holds both to the same answers.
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

/** Best effort: Anthropic (message_start merged with message_delta, or a plain reply) and OpenAI Responses (`response.completed`). */
function usageOf(output: RawPart[]): Record<string, number> | undefined {
  const units: Record<string, unknown>[] = [];
  let anthropic: Record<string, unknown> | null = null;
  const see = (event: unknown) => {
    const ev = rec(event);
    const type = typeof ev.type === "string" ? ev.type : "";
    if (type === "message_start") {
      if (anthropic) units.push(anthropic);
      anthropic = { ...rec(rec(ev.message).usage) };
    } else if (type === "message_delta" && anthropic) anthropic = { ...anthropic, ...rec(ev.usage) };
    else if (type === "response.completed" || type === "response.incomplete") units.push(rec(rec(ev.response).usage));
    else if ((type === "" || type === "message") && ev.usage) units.push(rec(ev.usage));
  };
  for (const p of output) {
    if (p.base64) continue;
    const whole = tryJson(p.text);
    if (whole !== undefined) see(whole);
    else for (const line of p.text.split("\n")) if (line.startsWith("data:")) see(tryJson(line.slice(5).trim()));
  }
  if (anthropic) units.push(anthropic);
  const total: Record<string, number> = {};
  for (const u of units) {
    if (Object.keys(u).length === 0) continue;
    for (const [k, v] of Object.entries(normalizeUsageDetails(u))) total[k] = (total[k] ?? 0) + v;
  }
  return Object.keys(total).length > 0 ? total : undefined;
}

/** The `model` of the first request (or first WebSocket message) that names one. */
function modelOf(input: RawPart[]): string | undefined {
  for (const p of input) {
    if (p.base64) continue;
    const model = rec(tryJson(p.text)).model;
    if (typeof model === "string" && model) return model;
  }
  return undefined;
}

/** The rows of a turn per exchange, in the order the exchanges began. Rows without an exchange belong to none. */
export function groupByExchange(rows: CaptureRow[]): CaptureRow[][] {
  const groups = new Map<string, CaptureRow[]>();
  for (const r of rows) if (r.ex && r.kind !== "dropped") (groups.get(r.ex) ?? groups.set(r.ex, []).get(r.ex)!).push(r);
  return [...groups.values()];
}

/**
 * Builds the trace of one turn from its exchanges (`groupByExchange` of the rows of the turn and its earlier sockets) as the
 * bodies to POST, one at a time and each at most `MAX_BODY_BYTES`. The root span comes in the last body, or alone after it.
 */
export async function* buildTurnPayload(turn: TurnRecord, groups: CaptureRow[][]): AsyncGenerator<string, void, void> {
  const traceId = turnTraceId(turn);
  const tool = clip(turn.tool);
  const trace = [str("user.id", clip(turn.userId)), str("session.id", clip(turn.sessionId))];
  let spans: string[] = [];
  let size = 0;
  let first: string | undefined;
  let last: string | undefined;
  let startMs = Infinity;
  let endMs = turn.endedAt;
  /** Between two bodies other work of the process runs. */
  const pause = () => new Promise<void>((r) => setImmediate(r));
  for (const group of groups) {
    const x = await rawExchange(group, turn.startSeq);
    // A socket from an earlier turn that said nothing in this one has nothing to show.
    if (x.input.length === 0 && x.output.length === 0) continue;
    const input = valueOf(x.input);
    const output = valueOf(x.output);
    if (first === undefined) first = input;
    if (output !== undefined) last = output;
    // A reduce, not Math.min(...rows): a socket can hold more rows than a call takes arguments.
    const from = group.reduce((m, r) => Math.min(m, r.t), Infinity);
    const to = group.reduce((m, r) => Math.max(m, r.t), 0);
    startMs = Math.min(startMs, from);
    endMs = Math.max(endMs, to);
    const named = modelOf(x.input);
    const model = named === undefined ? undefined : clip(named);
    const usage = usageOf(x.output);
    const base64 = [...x.input, ...x.output].some((p) => p.base64);
    const attrs: Attr[] = [
      ...trace,
      str("langfuse.observation.type", "generation"),
      ...(input !== undefined ? [str("langfuse.observation.input", input)] : []),
      ...(output !== undefined ? [str("langfuse.observation.output", output)] : []),
      ...(model ? [str("langfuse.observation.model.name", model)] : []),
      ...(usage ? [str("langfuse.observation.usage_details", JSON.stringify(usage))] : []),
      ...x.flags.map((f) => str(`langfuse.observation.metadata.${f}`, "true")),
      ...(base64 ? [str("langfuse.observation.metadata.encoding", "base64")] : []),
    ];
    const json = spanJson(
      {
        traceId,
        // From the exchange, not from the position: rows only ever join a turn, so a resend names the spans it sent before and leaves none behind.
        spanId: spanIdOf(traceId, `ex:${group[0]!.ex}`),
        parentSpanId: spanIdOf(traceId, "root"),
        name: model ?? tool,
        kind: 1,
        startTimeUnixNano: nano(from),
        endTimeUnixNano: nano(to),
        attributes: attrs,
        status: { code: 1 },
      },
      "observation",
    );
    const bytes = Buffer.byteLength(json);
    if (spans.length > 0 && size + 1 + bytes > ROOM) {
      const full = spans;
      spans = [];
      size = 0;
      yield bodyOf(full);
      await pause();
    }
    size += (spans.length > 0 ? 1 : 0) + bytes;
    spans.push(json);
  }
  const rootAttrs: Attr[] = [
    str("langfuse.trace.name", "device-turn"),
    ...trace,
    { key: "langfuse.trace.tags", value: { arrayValue: { values: [{ stringValue: tool }] } } },
    str("langfuse.trace.metadata.deviceId", clip(turn.deviceId)),
    str("langfuse.trace.metadata.turnId", clip(turn.turnId)),
    str("langfuse.trace.metadata.tool", tool),
    ...(turn.project ? [str("langfuse.trace.metadata.project", clip(turn.project.name ?? turn.project.key))] : []),
    ...(first !== undefined ? [str("langfuse.trace.input", first)] : []),
    ...(last !== undefined ? [str("langfuse.trace.output", last)] : []),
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
  );
  if (spans.length > 0 && size + 1 + Buffer.byteLength(root) > ROOM) {
    const full = spans;
    spans = [];
    yield bodyOf(full);
    await pause();
  }
  yield bodyOf([root, ...spans]);
}

/**
 * One captured turn as one Langfuse trace, in OTLP/HTTP JSON: a root span `device-turn` and one generation per exchange.
 * Request and response bodies go up as they were received (the injected recall included). Ids come from the turn alone,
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
  for (const r of rows) if (r.ex) (groups.get(r.ex) ?? groups.set(r.ex, []).get(r.ex)!).push(r);
  return [...groups.values()];
}

export interface TurnPayload {
  /** The OTLP/HTTP JSON body. */
  json: string;
  /** Exchanges that became generations. */
  generations: number;
}

/** Builds the trace of one turn from its exchanges (`groupByExchange` of the rows of the turn and its earlier sockets). */
export async function buildTurnPayload(turn: TurnRecord, groups: CaptureRow[][]): Promise<TurnPayload> {
  const traceId = turnTraceId(turn);
  const trace = [str("user.id", turn.userId), str("session.id", turn.sessionId)];
  const spans: Record<string, unknown>[] = [];
  let first: string | undefined;
  let last: string | undefined;
  let startMs = Infinity;
  let endMs = turn.endedAt;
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
    const model = modelOf(x.input);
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
    spans.push({
      traceId,
      // From the exchange, not from the position: rows only ever join a turn, so a resend names the spans it sent before and leaves none behind.
      spanId: spanIdOf(traceId, `ex:${group[0]!.ex}`),
      parentSpanId: spanIdOf(traceId, "root"),
      name: model ?? turn.tool,
      kind: 1,
      startTimeUnixNano: nano(from),
      endTimeUnixNano: nano(to),
      attributes: attrs,
      status: { code: 1 },
    });
  }
  const rootAttrs: Attr[] = [
    str("langfuse.trace.name", "device-turn"),
    ...trace,
    { key: "langfuse.trace.tags", value: { arrayValue: { values: [{ stringValue: turn.tool }] } } },
    str("langfuse.trace.metadata.deviceId", turn.deviceId),
    str("langfuse.trace.metadata.turnId", turn.turnId),
    str("langfuse.trace.metadata.tool", turn.tool),
    ...(turn.project ? [str("langfuse.trace.metadata.project", turn.project.name ?? turn.project.key)] : []),
    ...(first !== undefined ? [str("langfuse.trace.input", first)] : []),
    ...(last !== undefined ? [str("langfuse.trace.output", last)] : []),
  ];
  const root = {
    traceId,
    spanId: spanIdOf(traceId, "root"),
    name: "device-turn",
    kind: 1,
    startTimeUnixNano: nano(Number.isFinite(startMs) ? startMs : turn.endedAt),
    endTimeUnixNano: nano(endMs),
    attributes: rootAttrs,
    status: { code: 1 },
  };
  const body = {
    resourceSpans: [
      {
        resource: { attributes: [str("service.name", "agent-memory-core")] },
        scopeSpans: [{ scope: { name: "agent-memory-core.device-capture" }, spans: [root, ...spans] }],
      },
    ],
  };
  return { json: JSON.stringify(body), generations: spans.length };
}

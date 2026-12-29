import { inspect } from "node:util";
import { beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { callSource, SourceCallError } from "./source-call.js";

const KEY = "invented-key-4821";
const SYSTEM = "system words of the invented guide";
const USER = "user words of the invented packet";
const ANSWER = "answer words of the invented model";
const BASE = "https://models.example.com/api";

const source = (formats: string[], base = BASE) => ({ base_url: base, api_key: KEY, source_provider: "other", source_formats: formats });
const call = (formats: string[], fetchImpl: typeof fetch, options: { level?: string; base?: string } = {}) =>
  callSource({ source: source(formats, options.base), model: "model-a", level: options.level ?? "default", system: SYSTEM, user: USER }, fetchImpl);

const REPLIES = {
  "anthropic-messages": { stop_reason: "end_turn", content: [{ type: "thinking", thinking: "hidden" }, { type: "text", text: ANSWER }] },
  "openai-chat": { choices: [{ finish_reason: "stop", message: { role: "assistant", content: ANSWER } }] },
  "openai-responses": { status: "completed", output: [{ type: "reasoning" }, { type: "message", content: [{ type: "output_text", text: ANSWER }] }] },
};
type Format = keyof typeof REPLIES;

/** A fetch that gives one reply and keeps the request. */
function replying(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers }));
}

function sent(fetchImpl: ReturnType<typeof replying>) {
  const [url, init] = fetchImpl.mock.calls[0]!;
  return { url: String(url), headers: init!.headers, body: JSON.parse(init!.body as string), init: init! };
}

const anthropicHeaders = { "x-api-key": KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" };
const openaiHeaders = { authorization: `Bearer ${KEY}`, "content-type": "application/json" };

const REQUESTS: Record<Format, { url: string; headers: Record<string, string>; body: Record<string, unknown>; level: Record<string, unknown> }> = {
  "anthropic-messages": {
    url: `${BASE}/v1/messages`,
    headers: anthropicHeaders,
    body: { model: "model-a", max_tokens: 16_000, system: SYSTEM, messages: [{ role: "user", content: USER }], stream: true },
    level: { output_config: { effort: "high" } },
  },
  "openai-chat": {
    url: `${BASE}/chat/completions`,
    headers: openaiHeaders,
    body: { model: "model-a", max_completion_tokens: 16_000, messages: [{ role: "system", content: SYSTEM }, { role: "user", content: USER }], stream: true, stream_options: { include_usage: true } },
    level: { reasoning_effort: "high" },
  },
  "openai-responses": {
    url: `${BASE}/responses`,
    headers: openaiHeaders,
    body: { model: "model-a", max_output_tokens: 16_000, instructions: SYSTEM, input: USER, store: false, stream: true },
    level: { reasoning: { effort: "high" } },
  },
};
const formats = Object.keys(REQUESTS) as Format[];

describe("the request to a model source", () => {
  it.each(formats)("is exact for %s and gives the text of the answer", async (format) => {
    const fetchImpl = replying(REPLIES[format]);
    await expect(call([format], fetchImpl)).resolves.toMatchObject({ text: ANSWER });
    const { url, headers, body, init } = sent(fetchImpl);
    expect([url, headers, body]).toStrictEqual([REQUESTS[format].url, REQUESTS[format].headers, REQUESTS[format].body]);
    expect([init.method, init.redirect]).toEqual(["POST", "error"]);
    expect(init.body).toBe(JSON.stringify(REQUESTS[format].body));
  });

  it.each(formats)("adds the level field of %s", async (format) => {
    const fetchImpl = replying(REPLIES[format]);
    await call([format], fetchImpl, { level: "high" });
    expect(sent(fetchImpl).body).toStrictEqual({ ...REQUESTS[format].body, ...REQUESTS[format].level });
  });

  it.each([
    [["openai-responses", "gemini", "openai-chat", "anthropic-messages"], "anthropic-messages"],
    [["openai-responses", "openai-chat"], "openai-chat"],
  ] as const)("takes the first format of the fixed list from %j", async (served, format) => {
    const fetchImpl = replying(REPLIES[format]);
    await call([...served], fetchImpl);
    expect(sent(fetchImpl).url).toBe(REQUESTS[format].url);
  });

  it.each([
    ["anthropic-messages", "https://models.example.com/v2/", "https://models.example.com/v2/messages"],
    ["anthropic-messages", "https://models.example.com", "https://models.example.com/v1/messages"],
    ["openai-chat", "https://models.example.com/v1/?x=1#y", "https://models.example.com/v1/chat/completions"],
    ["openai-chat", "https://models.example.com", "https://models.example.com/chat/completions"],
    ["openai-responses", "https://models.example.com", "https://models.example.com/responses"],
  ] as const)("builds the address of %s from %s", async (format, base, url) => {
    const fetchImpl = replying(REPLIES[format]);
    await call([format], fetchImpl, { base });
    expect(sent(fetchImpl).url).toBe(url);
  });

  it("stops after 300 seconds", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    await call(["openai-chat"], replying(REPLIES["openai-chat"]));
    expect(timeout).toHaveBeenCalledWith(300_000);
  });

  it("stops after the limit that the caller gives", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    await callSource({ source: source(["openai-chat"]), model: "model-a", level: "default", system: SYSTEM, user: USER, timeoutMs: 45_000 }, replying(REPLIES["openai-chat"]));
    expect(timeout).toHaveBeenCalledWith(45_000);
    timeout.mockRestore();
  });

  it.each(formats)("accepts the end line that a gateway adds after the JSON of %s", async (format) => {
    const raw = `${JSON.stringify(REPLIES[format])}\ndata: [DONE]\n\n`;
    await expect(call([format], replying(raw))).resolves.toMatchObject({ text: ANSWER });
    await expect(call([format], replying(raw, 200, { "content-type": "text/event-stream" }))).resolves.toMatchObject({ text: ANSWER });
  });

  it.each([
    ["anthropic-messages", "max_tokens"],
    ["openai-chat", "max_completion_tokens"],
    ["openai-responses", "max_output_tokens"],
  ] as const)("sends the output limit of the caller to %s", async (format, field) => {
    const fetchImpl = replying(REPLIES[format]);
    await callSource({ source: source([format]), model: "model-a", level: "default", system: SYSTEM, user: USER, maxOutputTokens: 1234 }, fetchImpl);
    expect(sent(fetchImpl).body).toStrictEqual({ ...REQUESTS[format].body, [field]: 1234 });
  });

  /** The usage of each format with all counts, and with what a reply can leave out. */
  const USAGE = {
    "anthropic-messages": { input_tokens: 100, cache_creation_input_tokens: 20, cache_read_input_tokens: 3, output_tokens: 50, output_tokens_details: { thinking_tokens: 40 } },
    "openai-chat": { prompt_tokens: 123, prompt_tokens_details: { cached_tokens: 3 }, completion_tokens: 50, completion_tokens_details: { reasoning_tokens: 40 } },
    "openai-responses": { input_tokens: 123, input_tokens_details: { cached_tokens: 3 }, output_tokens: 50, output_tokens_details: { reasoning_tokens: 40 } },
  };

  it.each(formats)("gives the token counts of %s", async (format) => {
    await expect(call([format], replying({ ...REPLIES[format], usage: USAGE[format] }))).resolves.toStrictEqual({ text: ANSWER, tokens: { in: 123, out: 50, thinking: 40 } });
  });

  it.each([
    ["anthropic-messages", undefined, {}],
    ["anthropic-messages", { input_tokens: 7, cache_creation_input_tokens: null, output_tokens: "many" }, { in: 7 }],
    ["anthropic-messages", { input_tokens: 7, cache_read_input_tokens: "many", output_tokens: 2 }, { out: 2 }],
    ["openai-chat", null, {}],
    ["openai-chat", { prompt_tokens: null, completion_tokens: 2, completion_tokens_details: null }, { out: 2 }],
    ["openai-responses", "none", {}],
    ["openai-responses", { input_tokens: 0, output_tokens: -1 }, { in: 0 }],
  ] as const)("leaves out what %s does not report: %j", async (format, usage, tokens) => {
    await expect(call([format], replying({ ...REPLIES[format], usage }))).resolves.toStrictEqual({ text: ANSWER, tokens });
  });

  it.each([
    ["anthropic-messages", { stop_reason: "max_tokens", content: [] }],
    ["openai-chat", { choices: [{ finish_reason: "length", message: { content: "" } }] }],
    ["openai-responses", { status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output: [] }],
  ] as const)("keeps the token counts of a cut answer of %s", async (format, reply) => {
    await expect(call([format], replying({ ...reply, usage: USAGE[format] }))).rejects.toMatchObject({ kind: "cut", tokens: { in: 123, out: 50, thinking: 40 } });
  });

  it("keeps no token counts for another failure", async () => {
    const reply = { stop_reason: "refusal", content: [], usage: USAGE["anthropic-messages"] };
    await expect(call(["anthropic-messages"], replying(reply))).rejects.toMatchObject({ kind: "refusal", tokens: undefined });
  });
});

/** Set before each call starts: a call runs up to its first wait before anything that gets its promise. */
let logged: MockInstance[];
beforeEach(() => {
  logged = (["log", "info", "warn", "error", "debug"] as const).map((m) => vi.spyOn(console, m));
});

/** The error of a call that fails, checked to hold nothing of the request, the answer, the address or the key. */
async function failure(promise: Promise<unknown>) {
  const error = await promise.then(() => expect.unreachable("the call did not fail"), (e: unknown) => e as SourceCallError);
  expect(error).toBeInstanceOf(SourceCallError);
  const seen = `${error.message}\n${error.stack}\n${inspect(error, { depth: 9, showHidden: true })}\n${JSON.stringify(error)}`;
  for (const secret of [KEY, SYSTEM, USER, ANSWER, "models.example.com", "internal.example", "169.254", "127.0.0.1"]) expect(seen).not.toContain(secret);
  expect(error.cause).toBeUndefined();
  for (const spy of logged) expect(spy).not.toHaveBeenCalled();
  return [error.kind, error.status, error.waitMs];
}

/** An error text that quotes all that was sent, as a provider can. */
const quoting = (message: string, type = "invalid_request_error") => ({ error: { type, message: `${message}: ${KEY} ${SYSTEM} ${USER} ${ANSWER} ${BASE}` } });
const throwing = (error: Error) => vi.fn(async () => Promise.reject(error)) as unknown as typeof fetch;

describe("a failed call", () => {
  it.each([
    ["a used-up credit", 400, quoting("Your credit balance is too low"), {}, "quota_exhausted", 0],
    ["a bad request", 400, quoting("bad field"), { "anthropic-ratelimit-requests-reset": "2999-01-01T00:00:00Z" }, "bad_request", 0],
    ["a refused key", 401, quoting("invalid key", "authentication_error"), {}, "auth", 0],
    ["an unknown model", 404, quoting("no such model"), {}, "bad_request", 0],
    ["a rate limit with a wait", 429, quoting("slow down", "rate_limit_error"), { "retry-after": "7" }, "rate_limit", 7_000],
    ["a busy provider with a reset text", 503, "Unavailable (reset after 2m 5s)", {}, "overloaded", 125_000],
    ["a redirect that fetch gives back", 302, "", { location: "http://127.0.0.1/" }, "unknown", 0],
  ] as const)("names %s", async (_, status, body, headers, kind, waitMs) => {
    await expect(failure(call(["anthropic-messages"], replying(body, status, headers)))).resolves.toEqual([kind, status, waitMs]);
  });

  it.each([
    ["a used-up credit", '{"error":{"message":"Your credit balance is too low"}}', "quota_exhausted"],
    ["a refused key", '{"error":{"type":"authentication_error","message":"x"}}', "auth"],
    ["an invalid x-api-key", '{"error":{"message":"invalid x-api-key"}}', "auth"],
    ["an invalid api key", "Invalid API key", "auth"],
    ["the status of the provider behind a router", "[fake-router/model] [401]: Unauthorized", "auth"],
    ["no such text", '{"error":{"message":"no capacity"}}', "overloaded"],
  ])("names a 503 with %s", async (_name, body, kind) => {
    await expect(call(["anthropic-messages"], replying(body, 503))).rejects.toMatchObject({ kind, status: 503 });
  });

  it.each([
    [529, '{"error":{"message":"Your credit balance is too low"}}', "quota_exhausted"],
    [529, '{"error":{"type":"authentication_error"}}', "auth"],
    [529, '{"error":{"message":"busy"}}', "overloaded"],
    [502, "insufficient_quota", "quota_exhausted"],
    [502, "invalid api key", "auth"],
    [502, "bad gateway", "server_error"],
  ])("names a %i by its text %s", async (status, body, kind) => {
    await expect(call(["openai-chat"], replying(body, status))).rejects.toMatchObject({ kind, status });
  });

  const REFUSED = `{"error":{"message":"output_config.effort: Input should be 'low', 'medium', 'high', 'xhigh' or 'max'"}}`;

  it.each([
    ["anthropic-messages", REFUSED],
    ["openai-chat", '{"error":{"message":"Unsupported value for reasoning_effort"}}'],
    ["openai-responses", '{"error":{"message":"Unsupported value","param":"reasoning.effort"}}'],
  ])("names a refused level of %s", async (format, body) => {
    await expect(call([format], replying(body, 400), { level: "max" })).rejects.toMatchObject({ kind: "level_refused", status: 400 });
  });

  it.each([
    ["that names no level field", '{"error":{"message":"bad model"}}', "max"],
    ["for a call without a level", REFUSED, "default"],
  ])("keeps a 400 %s a bad request", async (_name, body, level) => {
    await expect(call(["anthropic-messages"], replying(body, 400), { level })).rejects.toMatchObject({ kind: "bad_request" });
  });

  it("names a time limit", async () => {
    const error = new DOMException(`aborted ${BASE}`, "TimeoutError");
    await expect(failure(call(["openai-chat"], throwing(error)))).resolves.toEqual(["timeout", 0, 0]);
  });

  it("names a connection that does not open", async () => {
    const error = new TypeError("fetch failed", { cause: new Error(`connect ECONNREFUSED models.example.com ${KEY}`) });
    await expect(failure(call(["openai-chat"], throwing(error)))).resolves.toEqual(["network", 0, 0]);
  });

  it("names a redirect, which it does not follow", async () => {
    const error = new TypeError("fetch failed", { cause: new Error("unexpected redirect") });
    await expect(failure(call(["openai-chat"], throwing(error)))).resolves.toEqual(["network", 0, 0]);
  });

  it("does not repeat a header that fetch refuses", async () => {
    const error = new TypeError(`Headers.append: "Bearer ${KEY}" is an invalid header value.`);
    await expect(failure(call(["openai-chat"], throwing(error)))).resolves.toEqual(["unknown", 0, 0]);
  });

  it.each(["http://127.0.0.1:8080/v1", "http://169.254.169.254/", "http://localhost/v1", "file:///etc/internal.example", "not a url internal.example"])("refuses the address %s without a request", async (base) => {
    const fetchImpl = replying(REPLIES["openai-chat"]);
    await expect(failure(call(["openai-chat"], fetchImpl, { base }))).resolves.toEqual(["unknown", 0, 0]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("refuses a source with none of the three formats without a request", async () => {
    const fetchImpl = replying(REPLIES["openai-chat"]);
    await expect(failure(call(["gemini"], fetchImpl))).resolves.toEqual(["unknown", 0, 0]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  const text = (t: string) => [{ type: "text", text: t }];
  it.each([
    ["anthropic-messages", "cut", { stop_reason: "max_tokens", content: text(ANSWER) }],
    ["anthropic-messages", "cut", { stop_reason: "max_tokens", content: [] }],
    ["anthropic-messages", "cut", { stop_reason: "model_context_window_exceeded", content: text(ANSWER) }],
    ["anthropic-messages", "refusal", { stop_reason: "refusal", content: text(ANSWER) }],
    ["anthropic-messages", "empty_reply", { stop_reason: "end_turn", content: text(" \n ") }],
    ["openai-chat", "cut", { choices: [{ finish_reason: "length", message: { content: ANSWER } }] }],
    ["openai-chat", "refusal", { choices: [{ finish_reason: "content_filter", message: { content: "" } }] }],
    ["openai-chat", "refusal", { choices: [{ finish_reason: "stop", message: { content: null, refusal: ANSWER } }] }],
    ["openai-chat", "empty_reply", { choices: [] }],
    ["openai-responses", "cut", { status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output: [] }],
    ["openai-responses", "refusal", { status: "incomplete", incomplete_details: { reason: "content_filter" }, output: [] }],
    ["openai-responses", "refusal", { status: "completed", output: [{ type: "message", content: [{ type: "refusal", refusal: ANSWER }] }] }],
    ["openai-responses", "unknown", { status: "failed", error: { message: ANSWER }, output: [] }],
    ["openai-responses", "empty_reply", { status: "completed", output: [] }],
  ] as const)("gives %s the kind %s", async (format, kind, reply) => {
    await expect(failure(call([format], replying(reply)))).resolves.toEqual([kind, 200, 0]);
  });

  it.each(formats)("finds no answer in an error body of %s with status 200", async (format) => {
    await expect(failure(call([format], replying(quoting("upstream failed"))))).resolves.toEqual(["empty_reply", 200, 0]);
  });

  it.each([
    ["anthropic-messages", { content: ANSWER }],
    ["openai-responses", { output: ANSWER }],
  ] as const)("gives no kind of its own to a reply of %s with a wrong shape", async (format, reply) => {
    await expect(failure(call([format], replying(reply)))).resolves.toEqual(["unknown", 200, 0]);
  });

  const PARTS = {
    "anthropic-messages": { type: "text", of: (parts: object[]) => ({ stop_reason: "end_turn", content: parts }) },
    "openai-responses": { type: "output_text", of: (parts: object[]) => ({ status: "completed", output: [{ type: "message", content: parts }] }) },
  };
  const bad = [["a number", [{ text: 7 }]], ["an object", [{ text: { x: ANSWER } }]], ["null", [{ text: null }]], ["no text", [{}]], ["a good part and a bad one", [{ text: ANSWER }, { text: 7 }]]] as const;
  it.each((["anthropic-messages", "openai-responses"] as const).flatMap((format) => bad.map(([name, parts]) => [format, name, parts] as const)))("takes no answer from %s with %s as a text", async (format, _, parts) => {
    const { type, of } = PARTS[format];
    await expect(failure(call([format], replying(of(parts.map((p) => ({ type, ...p }))))))).resolves.toEqual(["unknown", 200, 0]);
  });

  it.each([
    ["anthropic-messages", "cut", { stop_reason: "max_tokens", content: [{ type: "text", text: 7 }] }],
    ["anthropic-messages", "refusal", { stop_reason: "refusal", content: [{ type: "text" }] }],
    ["openai-responses", "cut", { status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output: [{ type: "message", content: [{ type: "output_text", text: 7 }] }] }],
    ["openai-responses", "refusal", { status: "completed", output: [{ type: "message", content: [{ type: "output_text" }, { type: "refusal", refusal: ANSWER }] }] }],
  ] as const)("keeps the kind of a reply of %s that is %s and has a bad text", async (format, kind, reply) => {
    await expect(failure(call([format], replying(reply)))).resolves.toEqual([kind, 200, 0]);
  });

  it("names a time limit that ends the read of the answer", async () => {
    const body = new ReadableStream({ pull: (stream) => stream.error(new DOMException(`aborted ${BASE} ${ANSWER}`, "TimeoutError")) });
    const fetchImpl = vi.fn(async () => new Response(body)) as unknown as typeof fetch;
    await expect(failure(call(["openai-chat"], fetchImpl))).resolves.toEqual(["timeout", 200, 0]);
  });

  it.each([`<html>${ANSWER}</html>`, "null"])("says that an answer which is not the JSON object is unparseable", async (body) => {
    await expect(failure(call(["anthropic-messages"], replying(body)))).resolves.toEqual(["unparseable", 200, 0]);
  });
});

// ── The stream of the Anthropic format ──────────────────────────────────────────────────────────

/** One event as the server writes it. */
const sse = (event: Record<string, unknown>) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`;
const started = (usage?: unknown) => sse({ type: "message_start", message: { id: "m", role: "assistant", content: [], stop_reason: null, usage } });
const delta = (index: number, part: Record<string, unknown>) => sse({ type: "content_block_delta", index, delta: part });
const opened = (index: number, block: Record<string, unknown>) => sse({ type: "content_block_start", index, content_block: block });
const closing = (stop: unknown, usage?: unknown) => sse({ type: "message_delta", delta: { stop_reason: stop, stop_sequence: null }, usage });
const STOP = sse({ type: "message_stop" });

/** A reply without a stream as the events of a stream: each text in two parts. */
function stream(reply: { content?: any[]; stop_reason?: unknown; usage?: unknown }): string {
  const blocks = (reply.content ?? []).map((block, index) => {
    const split = block.type === "text" && typeof block.text === "string";
    const half = split ? Math.ceil(block.text.length / 2) : 0;
    const parts = split
      ? [{ type: "text_delta", text: block.text.slice(0, half) }, { type: "text_delta", text: block.text.slice(half) }]
      : block.type === "thinking" ? [{ type: "thinking_delta", thinking: "hidden" }, { type: "signature_delta", signature: "s" }] : [];
    const start = split ? { ...block, text: "" } : block.type === "thinking" ? { type: "thinking", thinking: "" } : block;
    return `${opened(index, start)}${parts.map((part) => delta(index, part)).join("")}${sse({ type: "content_block_stop", index })}`;
  });
  return `${started(reply.usage)}${blocks.join("")}${closing(reply.stop_reason)}${STOP}`;
}

const anthropic = (fetchImpl: typeof fetch, options: { level?: string; timeoutMs?: number } = {}) =>
  callSource({ source: source(["anthropic-messages"]), model: "model-a", level: options.level ?? "default", system: SYSTEM, user: USER, timeoutMs: options.timeoutMs }, fetchImpl);

/** A reply of status 200 whose body arrives in these chunks and then breaks off, when an error is given. */
const arriving = (chunks: string[], end?: Error) =>
  vi.fn(async () => {
    let next = 0;
    return new Response(new ReadableStream({
      pull: (body) => {
        if (next < chunks.length) return body.enqueue(new TextEncoder().encode(chunks[next++]));
        if (end) return body.error(end);
        body.close();
      },
    }));
  }) as unknown as typeof fetch;

describe("the stream of an answer", () => {
  it("gives the text of all blocks and the token counts of both events, and leaves the rest out", async () => {
    const events = [
      started({ input_tokens: 100, cache_creation_input_tokens: 20, cache_read_input_tokens: 3, output_tokens: 1 }),
      opened(0, { type: "thinking", thinking: "" }),
      delta(0, { type: "thinking_delta", thinking: "hidden" }),
      delta(0, { type: "signature_delta", signature: "s" }),
      sse({ type: "ping" }),
      opened(1, { type: "text", text: "" }),
      delta(1, { type: "text_delta", text: "answer " }),
      sse({ type: "a_new_event", anything: 1 }),
      delta(1, { type: "text_delta", text: "words\nwith a second line, " }),
      opened(2, { type: "text", text: "and " }),
      delta(2, { type: "text_delta", text: "a second block é😀" }),
      closing("end_turn", { input_tokens: null, cache_read_input_tokens: null, output_tokens: 50, output_tokens_details: { thinking_tokens: 40 } }),
      STOP,
      "data: [DONE]\n\n",
    ].join("").replace(/\n/g, "\r\n");
    await expect(anthropic(replying(events))).resolves.toStrictEqual({
      text: "answer words\nwith a second line, and a second block é😀",
      tokens: { in: 123, out: 50, thinking: 40 },
    });
  });

  const text = (t: unknown) => [{ type: "text", text: t }];
  const usage = { input_tokens: 100, cache_creation_input_tokens: 20, cache_read_input_tokens: 3, output_tokens: 50, output_tokens_details: { thinking_tokens: 40 } };
  it.each<[string, Parameters<typeof stream>[0]]>([
    ["an answer", REPLIES["anthropic-messages"] as Parameters<typeof stream>[0]],
    ["an answer with all counts", { stop_reason: "end_turn", content: text(ANSWER), usage }],
    ["counts that cannot be read", { stop_reason: "end_turn", content: text(ANSWER), usage: { input_tokens: 7, cache_creation_input_tokens: null, output_tokens: "many" } }],
    ["a cached part that cannot be read", { stop_reason: "end_turn", content: text(ANSWER), usage: { input_tokens: 7, cache_read_input_tokens: "many", output_tokens: 2 } }],
    ["a cut answer", { stop_reason: "max_tokens", content: text(ANSWER), usage }],
    ["a cut answer without text", { stop_reason: "max_tokens", content: [], usage }],
    ["a full context", { stop_reason: "model_context_window_exceeded", content: text(ANSWER) }],
    ["a refusal", { stop_reason: "refusal", content: text(ANSWER), usage }],
    ["an empty reply", { stop_reason: "end_turn", content: text(" \n ") }],
    ["a text that is a number", { stop_reason: "end_turn", content: text(7) }],
    ["a text that is an object", { stop_reason: "end_turn", content: text({ x: ANSWER }) }],
    ["a text that is null", { stop_reason: "end_turn", content: text(null) }],
    ["a block without text", { stop_reason: "end_turn", content: [{ type: "text" }] }],
    ["a good block and a bad one", { stop_reason: "end_turn", content: [...text(ANSWER), ...text(7)] }],
    ["a cut answer with a bad text", { stop_reason: "max_tokens", content: text(7) }],
    ["a refusal without text", { stop_reason: "refusal", content: [{ type: "text" }] }],
  ])("gives the same result as the reply without a stream for %s", async (_name, reply) => {
    const outcome = (body: unknown) =>
      anthropic(replying(body)).then((answer) => answer, (e: SourceCallError) => [e.kind, e.status, e.waitMs, e.tokens]);
    const plain = await outcome(reply);
    await expect(outcome(stream(reply))).resolves.toStrictEqual(plain);
  });

  it("takes no answer from a later part that is not a string", async () => {
    const events = `${started()}${opened(0, { type: "text", text: ANSWER })}${delta(0, { type: "text_delta", text: 7 })}${closing("end_turn")}${STOP}`;
    await expect(failure(anthropic(replying(events)))).resolves.toEqual(["unknown", 200, 0]);
  });
});

/** Half an answer and then the event that ends it with an error. */
const HALF = `${started()}${opened(0, { type: "text", text: "" })}${delta(0, { type: "text_delta", text: ANSWER })}`;
const failing = (event: unknown) => `${HALF}event: error\ndata: ${JSON.stringify(event)}\n\n`;
/** The reset time of a rate limit, which a good reply names too. */
const RESET_HEADERS = { "anthropic-ratelimit-requests-reset": "2999-01-01T00:00:00Z", "anthropic-ratelimit-tokens-reset": "2999-01-01T00:00:00Z" };

describe("an error event in a stream", () => {
  const event = (type: string | undefined, message: string) => ({ type: "error", error: { type, message: `${message}: ${KEY} ${SYSTEM} ${USER} ${ANSWER} ${BASE}` } });
  const REFUSED_LEVEL = "output_config.effort: Input should be 'low', 'medium' or 'high'";

  it.each<[string, number, string, string, string, number]>([
    ["overloaded", 529, "overloaded_error", "Overloaded", "overloaded", 0],
    ["an overload that says when it resets", 529, "overloaded_error", "Overloaded (reset after 30s)", "overloaded", 30_000],
    ["an api error", 500, "api_error", "Internal server error", "server_error", 0],
    ["a used-up credit", 400, "invalid_request_error", "Your credit balance is too low", "quota_exhausted", 0],
    ["a refused key", 401, "authentication_error", "invalid x-api-key", "auth", 0],
    ["a billing fault", 402, "billing_error", "payment is needed", "quota_exhausted", 0],
    ["no permission", 403, "permission_error", "not allowed", "auth", 0],
    ["an unknown model", 404, "not_found_error", "no such model", "bad_request", 0],
    ["a request that is too large", 413, "request_too_large", "request exceeds the size", "bad_request", 0],
    ["a rate limit", 429, "rate_limit_error", "slow down", "rate_limit", 0],
    ["a rate limit that says when it resets", 429, "rate_limit_error", "slow down (reset after 30s)", "rate_limit", 30_000],
    ["a time limit of the provider", 504, "timeout_error", "timed out", "server_error", 0],
  ])("is %s, as the reply with that status", async (_name, status, type, message, kind, waitMs) => {
    const body = event(type, message);
    const same = await failure(anthropic(replying(body, status)));
    expect(same).toEqual([kind, status, waitMs]);
    await expect(failure(anthropic(replying(failing(body), 200, RESET_HEADERS)))).resolves.toEqual(same);
  });

  it("names a refused level as the reply with that status does", async () => {
    const body = event("invalid_request_error", REFUSED_LEVEL);
    await expect(failure(anthropic(replying(failing(body), 200), { level: "max" }))).resolves.toEqual(["level_refused", 400, 0]);
  });

  it.each([
    ["a router text and no type", undefined, "[fake-router/model] [401]: Unauthorized", "auth"],
    ["a type that is not known and a used-up credit", "a_new_error", "Your credit balance is too low", "quota_exhausted"],
    ["a type that is not known", "a_new_error", "something broke", "server_error"],
  ])("is a 500 for %s", async (_name, type, message, kind) => {
    await expect(failure(anthropic(replying(failing(event(type, message)))))).resolves.toEqual([kind, 500, 0]);
  });

  it("is read also when nothing came before it", async () => {
    await expect(failure(anthropic(replying(`event: error\ndata: ${JSON.stringify(event("overloaded_error", "Overloaded"))}\n\n`)))).resolves.toEqual(["overloaded", 529, 0]);
  });
});

describe("a stream that ends too early", () => {
  const whole = stream({ stop_reason: "end_turn", content: [{ type: "text", text: ANSWER }] });

  it.each([
    ["after half a text", HALF],
    ["in the middle of a data line", `${HALF}data: {"type":"content_block_delta","index":0,"delta":{"type":"text_del`],
    ["after the stop reason", `${HALF}${closing("end_turn")}`],
  ])("is a network fault %s, never an answer", async (_name, events) => {
    await expect(failure(anthropic(replying(events)))).resolves.toEqual(["network", 200, 0]);
  });

  it("is a whole answer when only the last newlines are missing", async () => {
    await expect(anthropic(replying(whole.trimEnd()))).resolves.toMatchObject({ text: ANSWER });
  });

  it.each([
    ["a bad line in the middle", `${HALF}data: {"type":\n\n${closing("end_turn")}${STOP}`],
    ["a bad line that ends with a newline", `${HALF}data: {"type":\n`],
    ["no start event", `${opened(0, { type: "text", text: ANSWER })}${closing("end_turn")}${STOP}`],
    ["data lines that are no stream", `data: ${JSON.stringify(REPLIES["anthropic-messages"])}\ndata: {}\ndata: [DONE]\n\n`],
  ])("is unparseable with %s", async (_name, events) => {
    await expect(failure(anthropic(replying(events)))).resolves.toEqual(["unparseable", 200, 0]);
  });

  it("is a network fault when the connection breaks in the middle", async () => {
    const broken = new TypeError("terminated", { cause: Object.assign(new Error(`other side closed ${BASE} ${ANSWER}`), { code: "UND_ERR_SOCKET" }) });
    await expect(failure(anthropic(arriving([HALF], broken)))).resolves.toEqual(["network", 200, 0]);
  });

  it("is a time limit when the headers came and then nothing more does", async () => {
    const silent = vi.fn(async (_url: unknown, init?: RequestInit) =>
      new Response(new ReadableStream({
        start: (body) => {
          body.enqueue(new TextEncoder().encode(HALF));
          init!.signal!.addEventListener("abort", () => body.error(init!.signal!.reason));
        },
      }))) as unknown as typeof fetch;
    await expect(failure(anthropic(silent, { timeoutMs: 100 }))).resolves.toEqual(["timeout", 200, 0]);
  });
});

// ── The streams of the two OpenAI formats ───────────────────────────────────────────────────────

const OPENAI = ["openai-chat", "openai-responses"] as const;
type OpenAi = (typeof OPENAI)[number];

const chunk = (delta: Record<string, unknown>, finish_reason: unknown = null) => `data: ${JSON.stringify({ object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }], usage: null })}\n\n`;
const counted = (usage: unknown) => `data: ${JSON.stringify({ object: "chat.completion.chunk", choices: [], usage })}\n\n`;
const DONE = "data: [DONE]\n\n";
const CREATED = sse({ type: "response.created", response: { status: "in_progress", output: [] } });
const textDelta = (t: string) => sse({ type: "response.output_text.delta", output_index: 1, content_index: 0, delta: t });
const last = (type: "completed" | "incomplete", response: unknown) => sse({ type: `response.${type}`, response });

/** A reply without a stream as the events of its format: each chat text in two parts. */
function openaiStream(format: OpenAi, reply: any): string {
  if (format === "openai-responses") return `${CREATED}${textDelta("a part that the last event replaces")}${last(reply.status === "incomplete" ? "incomplete" : "completed", reply)}`;
  const [{ finish_reason, message }] = reply.choices;
  const parts = (key: "content" | "refusal") => {
    const value = message[key];
    if (value == null) return [];
    if (typeof value !== "string") return [chunk({ [key]: value })];
    const half = Math.ceil(value.length / 2);
    return [chunk({ [key]: value.slice(0, half) }), chunk({ [key]: value.slice(half) })];
  };
  const usage = reply.usage === undefined ? "" : counted(reply.usage);
  return `${chunk({ role: "assistant" })}${parts("content").join("")}${parts("refusal").join("")}${chunk({}, finish_reason)}${usage}${DONE}`;
}

/** Half an answer of the format, without an end. */
const HALVES: Record<OpenAi, string> = {
  "openai-chat": `${chunk({ role: "assistant" })}${chunk({ content: ANSWER })}`,
  "openai-responses": `${CREATED}${textDelta(ANSWER)}`,
};

describe("the stream of an answer of an OpenAI format", () => {
  const chat = (content: unknown, finish_reason = "stop", refusal?: unknown) => ({ choices: [{ finish_reason, message: { content, refusal } }] });
  const parts = (...content: object[]) => ({ status: "completed", output: [{ type: "message", content }] });
  const said = (t: unknown) => ({ type: "output_text", text: t });
  const cut = (reason: string, output: object[] = []) => ({ status: "incomplete", incomplete_details: { reason }, output });
  const chatUsage = { prompt_tokens: 123, completion_tokens: 50, completion_tokens_details: { reasoning_tokens: 40 } };
  const responsesUsage = { input_tokens: 123, output_tokens: 50, output_tokens_details: { reasoning_tokens: 40 } };

  it.each<[OpenAi, string, object]>([
    ["openai-chat", "an answer", REPLIES["openai-chat"]],
    ["openai-chat", "an answer with all counts", { ...chat(ANSWER), usage: chatUsage }],
    ["openai-chat", "counts that are not there", { ...chat(ANSWER), usage: null }],
    ["openai-chat", "counts that cannot be read", { ...chat(ANSWER), usage: { prompt_tokens: null, completion_tokens: 2, completion_tokens_details: null } }],
    ["openai-chat", "a cut answer", { ...chat(ANSWER, "length"), usage: chatUsage }],
    ["openai-chat", "a cut answer without text", { ...chat("", "length"), usage: chatUsage }],
    ["openai-chat", "a filtered answer", { ...chat("", "content_filter"), usage: chatUsage }],
    ["openai-chat", "a refusal", chat(null, "stop", ANSWER)],
    ["openai-chat", "an empty reply", chat(" \n ")],
    ["openai-chat", "a reply without content", chat(null)],
    ["openai-chat", "a text that is a number", chat(7)],
    ["openai-chat", "a text that is an object", chat({ x: ANSWER })],
    ["openai-chat", "a cut answer with a bad text", chat(7, "length")],
    ["openai-responses", "an answer", REPLIES["openai-responses"]],
    ["openai-responses", "an answer with all counts", { ...parts(said(ANSWER)), usage: responsesUsage }],
    ["openai-responses", "counts that cannot be read", { ...parts(said(ANSWER)), usage: { input_tokens: 0, output_tokens: -1 } }],
    ["openai-responses", "a cut answer", { ...cut("max_output_tokens", parts(said(ANSWER)).output), usage: responsesUsage }],
    ["openai-responses", "a filtered answer", cut("content_filter")],
    ["openai-responses", "a refusal", parts({ type: "refusal", refusal: ANSWER })],
    ["openai-responses", "an empty reply", { status: "completed", output: [] }],
    ["openai-responses", "a wrong shape", { output: ANSWER }],
    ["openai-responses", "a failed status", { status: "failed", error: { message: ANSWER }, output: [] }],
    ["openai-responses", "counts that are no object", { ...parts(said(ANSWER)), usage: "none" }],
    ["openai-responses", "a text that is a number", parts(said(7))],
    ["openai-responses", "a text that is an object", parts(said({ x: ANSWER }))],
    ["openai-responses", "a text that is null", parts(said(null))],
    ["openai-responses", "a part without text", parts({ type: "output_text" })],
    ["openai-responses", "a cut answer with a bad text", cut("max_output_tokens", parts(said(7)).output)],
    ["openai-responses", "a good part and a bad one", parts(said(ANSWER), said(7))],
    ["openai-responses", "a refusal with a bad text", parts({ type: "output_text" }, { type: "refusal", refusal: ANSWER })],
  ])("of %s gives the same result as the reply without a stream for %s", async (format, _name, reply) => {
    const outcome = (body: unknown) =>
      call([format], replying(body)).then((answer) => answer, (e: SourceCallError) => [e.kind, e.status, e.waitMs, e.tokens]);
    const plain = await outcome(reply);
    await expect(outcome(openaiStream(format, reply))).resolves.toStrictEqual(plain);
  });

  it("takes no answer from a later chat part that is not a string", async () => {
    const events = `${HALVES["openai-chat"]}${chunk({ content: 7 })}${chunk({ content: "more" })}${chunk({}, "stop")}`;
    await expect(failure(call(["openai-chat"], replying(events)))).resolves.toEqual(["empty_reply", 200, 0]);
  });

  it("reads lines that end with CR LF and comment lines", async () => {
    const events = `: keep-alive\n\n${HALVES["openai-chat"]}${chunk({}, "stop")}${counted(chatUsage)}${DONE}`.replace(/\n/g, "\r\n");
    await expect(call(["openai-chat"], replying(events))).resolves.toStrictEqual({ text: ANSWER, tokens: { in: 123, out: 50, thinking: 40 } });
  });
});

describe("the end of a stream of an OpenAI format", () => {
  const whole = `${HALVES["openai-chat"]}${chunk({}, "stop")}`;
  const usage = { prompt_tokens: 7, completion_tokens: 2 };

  it.each([
    ["with the counts after the finish reason", `${whole}${counted(usage)}${DONE}`, { in: 7, out: 2 }],
    ["without counts", `${whole}${DONE}`, {}],
    ["without the end line", `${whole}${counted(usage)}`, { in: 7, out: 2 }],
    ["with a chunk after the counts", `${whole}${counted(usage)}${chunk({})}${DONE}`, { in: 7, out: 2 }],
    ["that breaks off before the counts", `${whole}data: {"choices":[],"usa`, {}],
  ])("is a whole chat answer %s", async (_name, events, tokens) => {
    await expect(call(["openai-chat"], replying(events))).resolves.toStrictEqual({ text: ANSWER, tokens });
  });

  it.each<[OpenAi, string, string]>([
    ["openai-chat", "after half a text", HALVES["openai-chat"]],
    ["openai-chat", "in the middle of a data line", `${HALVES["openai-chat"]}data: {"choices":[{"index":0,"delta":{},"finish_rea`],
    ["openai-chat", "with the end line and no finish reason", `${HALVES["openai-chat"]}${counted(usage)}${DONE}`],
    ["openai-chat", "with the counts only", `${counted(usage)}${DONE}`],
    ["openai-responses", "after half a text", HALVES["openai-responses"]],
    ["openai-responses", "in the middle of a data line", `${HALVES["openai-responses"]}data: {"type":"response.completed","resp`],
    ["openai-responses", "after the end of the text", `${HALVES["openai-responses"]}${sse({ type: "response.output_text.done", text: ANSWER })}${DONE}`],
  ])("of %s is a network fault %s, never an answer", async (format, _name, events) => {
    await expect(failure(call([format], replying(events)))).resolves.toEqual(["network", 200, 0]);
  });

  it.each(OPENAI)("is a network fault when the connection of %s breaks in the middle", async (format) => {
    const broken = new TypeError("terminated", { cause: Object.assign(new Error(`other side closed ${BASE} ${ANSWER}`), { code: "UND_ERR_SOCKET" }) });
    await expect(failure(call([format], arriving([HALVES[format]], broken)))).resolves.toEqual(["network", 200, 0]);
  });

  it.each<[OpenAi, string, string]>([
    ["openai-chat", "a bad line in the middle", `${HALVES["openai-chat"]}data: {"choices":\n\n${chunk({}, "stop")}`],
    ["openai-chat", "data lines that are no stream", `data: {}\n${DONE}`],
    ["openai-chat", "the end line only", DONE],
    ["openai-responses", "a bad line in the middle", `${HALVES["openai-responses"]}data: {"type":\n\n${last("completed", REPLIES["openai-responses"])}`],
    ["openai-responses", "data lines that are no stream", `data: ${JSON.stringify(REPLIES["openai-responses"])}\ndata: {}\n${DONE}`],
  ])("of %s is unparseable with %s", async (format, _name, events) => {
    await expect(failure(call([format], replying(events)))).resolves.toEqual(["unparseable", 200, 0]);
  });

  const output = [{ type: "message", content: [{ type: "output_text", text: ANSWER }] }];
  const counts = { input_tokens: 123, output_tokens: 50, output_tokens_details: { reasoning_tokens: 40 } };
  it.each<[string, object, string]>([
    ["the output limit", { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } }, "cut"],
    ["a filter", { status: "incomplete", incomplete_details: { reason: "content_filter" } }, "refusal"],
    ["another reason", { status: "incomplete", incomplete_details: { reason: "a_new_reason" } }, "unknown"],
    ["no reason", { status: "incomplete" }, "unknown"],
    ["no status and no reason", {}, "unknown"],
    ["a status that says completed", { status: "completed" }, "unknown"],
    ["no status and the output limit", { incomplete_details: { reason: "max_output_tokens" } }, "cut"],
  ])("is never an answer for response.incomplete with %s", async (_name, response, kind) => {
    const events = `${HALVES["openai-responses"]}${last("incomplete", { ...response, output, usage: counts })}`;
    const error = await call(["openai-responses"], replying(events)).then(() => expect.unreachable("the call did not fail"), (e: SourceCallError) => e);
    expect([error.kind, error.status, error.tokens]).toStrictEqual([kind, 200, kind === "cut" ? { in: 123, out: 50, thinking: 40 } : undefined]);
  });

  it.each([
    ["length", "cut"],
    ["content_filter", "refusal"],
  ])("is never an answer for a chat text that ends with %s", async (finish, kind) => {
    await expect(failure(call(["openai-chat"], replying(`${HALVES["openai-chat"]}${chunk({}, finish)}${DONE}`)))).resolves.toEqual([kind, 200, 0]);
  });
});

describe("an error in a stream of an OpenAI format", () => {
  const quoted = (message: string) => `${message}: ${KEY} ${SYSTEM} ${USER} ${ANSWER} ${BASE}`;
  type Fault = { type?: string; code?: string; param?: string; message: string };
  /** The three events of an error; only the chat one can carry the type. */
  const EVENTS: [OpenAi, string, (fault: Fault) => string][] = [
    ["openai-chat", "a data object", (error) => `data: ${JSON.stringify({ error })}\n\n`],
    ["openai-responses", "the event error", ({ type: _, ...flat }) => sse({ ...flat, type: "error", sequence_number: 3 })],
    ["openai-responses", "response.failed", ({ type: _, ...error }) => sse({ type: "response.failed", response: { status: "failed", error, output: [] } })],
  ];
  /** Reset times, which a good reply names too. */
  const RESETS = { "retry-after": "7", "x-ratelimit-reset-requests": "6m0s" };

  it.each<[string, number, Fault, string, number]>([
    ["a spent quota", 429, { type: "insufficient_quota", code: "insufficient_quota", message: "You exceeded your current quota" }, "quota_exhausted", 0],
    ["a spent credit", 429, { code: "credit_balance_exhausted", message: "Your credit balance is depleted" }, "quota_exhausted", 0],
    ["a rate limit", 429, { type: "rate_limit_error", code: "rate_limit_exceeded", message: "slow down" }, "rate_limit", 0],
    ["a rate limit that says when it resets", 429, { code: "slow_down", message: "slow down (reset after 30s)" }, "rate_limit", 30_000],
    ["a refused key", 401, { type: "invalid_request_error", code: "invalid_api_key", message: "Incorrect API key provided" }, "auth", 0],
    ["a server error", 500, { type: "server_error", code: "server_error", message: "The server had an error" }, "server_error", 0],
    ["a busy model", 503, { type: "service_unavailable_error", code: "server_is_overloaded", message: "The model is overloaded" }, "overloaded", 0],
    ["a text that is too long", 400, { type: "invalid_request_error", code: "context_length_exceeded", message: "too long" }, "context_too_long", 0],
    ["a code that is not known", 500, { code: "a_new_code", message: "something broke" }, "server_error", 0],
    ["a code that is not known and a used-up credit", 500, { code: "a_new_code", message: "Your credit balance is too low" }, "quota_exhausted", 0],
  ])("is %s, as the reply with that status", async (_name, status, fault, kind, waitMs) => {
    const error = { ...fault, message: quoted(fault.message) };
    for (const [format, _event, of] of EVENTS) {
      const { type: _, ...untyped } = error;
      const same = await failure(call([format], replying({ error: format === "openai-chat" ? error : untyped }, status)));
      expect(same).toEqual([kind, status, waitMs]);
      await expect(failure(call([format], replying(`${HALVES[format]}${of(error)}`, 200, RESETS)))).resolves.toEqual(same);
    }
  });

  it.each(EVENTS)("of %s is read from %s also when nothing came before it", async (format, _event, of) => {
    await expect(failure(call([format], replying(of({ code: "server_is_overloaded", message: quoted("busy") }))))).resolves.toEqual(["overloaded", 503, 0]);
  });

  it.each([
    ["invalid_request_error", 400],
    ["authentication_error", 401],
    ["permission_error", 403],
    ["rate_limit_error", 429],
    ["invalid_prompt", 400],
    ["unsupported_parameter", 400],
    ["misalignment_policy_violation", 403],
    ["model_not_found", 404],
    ["organization_spend_limit_exceeded", 429],
    ["project_spend_limit_exceeded", 429],
    ["api_key_spend_limit_exceeded", 429],
    ["organization_usage_limit_exceeded", 429],
  ])("gives the code or type %s the status %i", async (name, status) => {
    for (const fault of [{ code: name }, { type: name }]) {
      await expect(call(["openai-chat"], replying(EVENTS[0]![2]({ ...fault, message: "no" })))).rejects.toMatchObject({ status });
    }
  });

  it("reads an error that the event error nests", async () => {
    const events = sse({ type: "error", error: { type: "rate_limit_error", message: quoted("slow down") } });
    await expect(failure(call(["openai-responses"], replying(events)))).resolves.toEqual(["rate_limit", 429, 0]);
  });

  it("takes the status of the type when the code is not known", async () => {
    const events = EVENTS[0]![2]({ type: "invalid_request_error", code: "a_new_code", message: quoted("bad field") });
    await expect(failure(call(["openai-chat"], replying(events)))).resolves.toEqual(["bad_request", 400, 0]);
  });

  it.each([
    ["openai-chat", "reasoning_effort"],
    ["openai-responses", "reasoning.effort"],
  ] as const)("names a refused level of %s", async (format, param) => {
    const of = EVENTS.find(([f]) => f === format)![2];
    const events = of({ type: "invalid_request_error", code: "unsupported_parameter", param, message: quoted("Unsupported value") });
    await expect(failure(call([format], replying(events), { level: "max" }))).resolves.toEqual(["level_refused", 400, 0]);
  });

  it("is a server error for response.failed without an error", async () => {
    const events = `${HALVES["openai-responses"]}${sse({ type: "response.failed", response: { status: "failed", output: [] } })}`;
    await expect(failure(call(["openai-responses"], replying(events)))).resolves.toEqual(["server_error", 500, 0]);
  });
});

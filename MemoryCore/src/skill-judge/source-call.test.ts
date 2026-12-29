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

const anthropicHeaders = { "x-api-key": KEY, "anthropic-version": "2023-06-01", "content-type": "application/json", accept: "application/json" };
const openaiHeaders = { authorization: `Bearer ${KEY}`, "content-type": "application/json", accept: "application/json" };

const REQUESTS: Record<Format, { url: string; headers: Record<string, string>; body: Record<string, unknown>; level: Record<string, unknown> }> = {
  "anthropic-messages": {
    url: `${BASE}/v1/messages`,
    headers: anthropicHeaders,
    body: { model: "model-a", max_tokens: 16_000, system: SYSTEM, messages: [{ role: "user", content: USER }] },
    level: { output_config: { effort: "high" } },
  },
  "openai-chat": {
    url: `${BASE}/chat/completions`,
    headers: openaiHeaders,
    body: { model: "model-a", max_tokens: 16_000, messages: [{ role: "system", content: SYSTEM }, { role: "user", content: USER }] },
    level: { reasoning_effort: "high" },
  },
  "openai-responses": {
    url: `${BASE}/responses`,
    headers: openaiHeaders,
    body: { model: "model-a", max_output_tokens: 16_000, instructions: SYSTEM, input: USER, store: false },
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

  it.each(formats)("does not read a stream of %s", async (format) => {
    const stream = `data: ${JSON.stringify(REPLIES[format])}\ndata: {}\ndata: [DONE]\n\n`;
    await expect(call([format], replying(stream))).rejects.toMatchObject({ kind: "unparseable" });
  });

  it.each([
    ["anthropic-messages", "max_tokens"],
    ["openai-chat", "max_tokens"],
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

import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { parseExchange, parseExchanges, type ExchangeRaw } from "./parse.js";
import { RECALL, claudeSse, httpRequest, httpResponse, sse, wsFrames, wsFramesShared } from "./test-support.js";


describe("Claude", () => {
  const messagesRequest = (messages: unknown[], extra: Record<string, unknown> = {}) => httpRequest("/v1/messages?beta=true", { model: "m", max_tokens: 4096, stream: true, messages, ...extra });

  it("takes the human question and the visible answer, never the reasoning", async () => {
    const x: ExchangeRaw = { tool: "claude", c2s: [], s2c: [], req: messagesRequest([{ role: "user", content: [{ type: "text", text: "what is a monad?" }] }]), res: httpResponse(200, claudeSse("A monad is a burrito."), { encoding: "br", chunk: true }) };
    expect(await parseExchange(x)).toEqual({ user: { role: "user", content: "what is a monad?" }, assistant: "A monad is a burrito." });
  });

  it("a tool-loop step has no new human text: only the answer text is kept", async () => {
    const x: ExchangeRaw = {
      tool: "claude", c2s: [], s2c: [],
      req: messagesRequest([{ role: "user", content: "run ls" }, { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }] }, { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "a.txt" }] }]),
      res: httpResponse(200, claudeSse("There is a.txt."), { chunk: true }),
    };
    expect(await parseExchange(x)).toEqual({ user: null, assistant: "There is a.txt.", toolStep: true });
  });

  it("removes exactly the injected recall block and keeps a look-alike that the user typed", async () => {
    const typed = "<tdai_recalled_l1_memories>\n- I wrote this myself\n</tdai_recalled_l1_memories>";
    const x = (text: string): ExchangeRaw => ({ tool: "claude", c2s: [], s2c: [], req: messagesRequest([{ role: "user", content: [{ type: "text", text }] }]), res: httpResponse(200, claudeSse("ok")) });
    const injectedOnly = await parseExchange(x(`what next?\n${RECALL}`), { injected: RECALL });
    expect(injectedOnly?.user?.content).toBe("what next?");
    const lookAlike = await parseExchange(x(`what next?\n${typed}`), { injected: RECALL });
    expect(lookAlike?.user?.content).toContain("I wrote this myself");
    // The injected block as the user also typed it elsewhere in the text: both go (the text is the same).
    const both = await parseExchange(x(`${RECALL} and ${typed}`), { injected: RECALL });
    expect(both?.user?.content).toContain("I wrote this myself");
    expect(both?.user?.content).not.toContain("the user likes tea");
  });

  it("an attachment adds no text and does not break the row", async () => {
    const x: ExchangeRaw = {
      tool: "claude", c2s: [], s2c: [],
      req: messagesRequest([{ role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA".repeat(500) } }, { type: "text", text: "what is in this picture?" }, { type: "document", source: { type: "base64", media_type: "application/pdf", data: "QUJD" } }] }]),
      res: httpResponse(200, claudeSse("A cat.")),
    };
    const parsed = await parseExchange(x);
    expect(parsed?.user?.content).toBe("what is in this picture?");
    expect(JSON.stringify(parsed)).not.toContain("AAAA");
  });

  it("is not a model call: other paths, a ping with max_tokens 1, and an unreadable body give nothing", async () => {
    expect(await parseExchange({ tool: "claude", c2s: [], s2c: [], req: httpRequest("/api/event_logging/v2/batch", { events: [] }), res: httpResponse(200, "{}", { type: "application/json" }) })).toBeNull();
    expect(await parseExchange({ tool: "claude", c2s: [], s2c: [], req: messagesRequest([{ role: "user", content: "quota" }], { max_tokens: 1 }), res: httpResponse(200, claudeSse("x")) })).toBeNull();
    expect(await parseExchange({ tool: "claude", c2s: [], s2c: [], req: httpRequest("/v1/messages", null, {}, Buffer.from("not json")), res: httpResponse(200, "{}") })).toBeNull();
  });

  it("an internal prompt of the tool (suggestion mode) has no human text and is not a tool step: its answer is not for L0", async () => {
    const x: ExchangeRaw = { tool: "claude", c2s: [], s2c: [], req: messagesRequest([{ role: "user", content: [{ type: "text", text: "[SUGGESTION MODE: predict what the user types next]" }] }]), res: httpResponse(200, claudeSse("run the tests")) };
    expect(await parseExchange(x)).toEqual({ user: null, assistant: "run the tests" });
  });

  it("an exchange with no reply keeps the human question and has no answer", async () => {
    const x: ExchangeRaw = { tool: "claude", c2s: [], s2c: [], req: messagesRequest([{ role: "user", content: "hello" }]) };
    expect(await parseExchange(x)).toEqual({ user: { role: "user", content: "hello" }, assistant: "" });
  });

  it("a non-streaming JSON answer works too", async () => {
    const x: ExchangeRaw = { tool: "claude", c2s: [], s2c: [], req: messagesRequest([{ role: "user", content: "hi" }], { stream: false }), res: httpResponse(200, JSON.stringify({ content: [{ type: "thinking", thinking: "x" }, { type: "text", text: "hello!" }] }), { type: "application/json", encoding: "gzip" }) };
    expect(await parseExchange(x)).toEqual({ user: { role: "user", content: "hi" }, assistant: "hello!" });
  });
});

describe("Codex", () => {
  const create = (input: unknown[], extra: Record<string, unknown> = {}) => JSON.stringify({ type: "response.create", model: "gpt", input, ...extra });
  const userItem = (text: string) => ({ type: "message", role: "user", content: [{ type: "input_text", text }] });
  const answer = (text: string) => [
    { type: "response.created", response: { id: "r1" } },
    { type: "response.output_text.delta", delta: text.slice(0, 3) },
    { type: "response.output_item.done", item: { type: "reasoning", summary: [{ text: "private" }] } },
    { type: "response.output_item.done", item: { type: "message", role: "assistant", content: [{ type: "output_text", text }] } },
    { type: "response.completed", response: { id: "r1" } },
  ];

  const warmupAnswer = [{ type: "response.created", response: { id: "w" } }, { type: "response.completed", response: { id: "w" } }];

  it("WebSocket: the warm-up frame is skipped, the real frame gives the question, its own reply gives the answer", async () => {
    const c2s = wsFrames([create([], { generate: false }), create([userItem("<environment_context>cwd</environment_context>"), userItem("list my files")])], { masked: true, deflate: true });
    const s2c = wsFrames([...warmupAnswer, ...answer("Here are your files.")].map((e) => JSON.stringify(e)), { masked: false, deflate: true });
    const x: ExchangeRaw = { tool: "codex", req: undefined, c2s, s2c, wsOpenRes: Buffer.from("HTTP/1.1 101 Switching Protocols\r\nsec-websocket-extensions: permessage-deflate\r\n\r\n") };
    expect(await parseExchange(x)).toEqual({ user: { role: "user", content: "list my files" }, assistant: "Here are your files." });
  });

  it("WebSocket: a tool loop on one socket is one pair for each request, with the reply that belongs to it", async () => {
    const c2s = wsFrames(
      [create([userItem("run ls")]), create([userItem("run ls"), { type: "function_call", name: "ls", call_id: "c1" }, { type: "function_call_output", call_id: "c1", output: "a" }])],
      { masked: true, deflate: false },
    );
    const first = [{ type: "response.output_item.done", item: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Running it." }] } }, { type: "response.completed", response: { id: "1" } }];
    const second = [{ type: "response.output_item.done", item: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Found a." }] } }, { type: "response.completed", response: { id: "2" } }];
    const s2c = wsFrames([...first, ...second].map((e) => JSON.stringify(e)), { masked: false, deflate: false });
    const pairs = await parseExchanges({ tool: "codex", c2s, s2c, wsOpenRes: Buffer.from("HTTP/1.1 101 x\r\n\r\n") });
    expect(pairs.map((p) => [p.user?.content ?? null, p.assistant])).toEqual([["run ls", "Running it."], ["run ls", "Found a."]]);
  });

  it("WebSocket: a response that was cancelled ends there, so the next reply is paired with the next request", async () => {
    const c2s = wsFrames([create([userItem("first question")]), create([userItem("second question")])], { masked: true, deflate: false });
    const cancelled = [{ type: "response.created", response: { id: "1" } }, { type: "response.output_text.delta", delta: "Par" }, { type: "response.cancelled", response: { id: "1" } }];
    const s2c = wsFrames([...cancelled, ...answer("Done.")].map((e) => JSON.stringify(e)), { masked: false, deflate: false });
    const pairs = await parseExchanges({ tool: "codex", c2s, s2c, wsOpenRes: Buffer.from("HTTP/1.1 101 x\r\n\r\n") });
    expect(pairs.map((p) => [p.user?.content ?? null, p.assistant])).toEqual([["first question", "Par"], ["second question", "Done."]]);
  });

  it("WebSocket: a response without an end event ends where the next one starts, so later requests keep their own replies", async () => {
    const c2s = wsFrames([create([userItem("first question")]), create([userItem("second question")]), create([userItem("third question")])], { masked: true, deflate: false });
    const cut = [{ type: "response.created", response: { id: "1" } }, { type: "response.output_text.delta", delta: "Par" }];
    const s2c = wsFrames([...cut, ...answer("Two."), ...answer("Three.")].map((e) => JSON.stringify(e)), { masked: false, deflate: false });
    const pairs = await parseExchanges({ tool: "codex", c2s, s2c, wsOpenRes: Buffer.from("HTTP/1.1 101 x\r\n\r\n") });
    expect(pairs.map((p) => [p.user?.content ?? null, p.assistant])).toEqual([["first question", "Par"], ["second question", "Two."], ["third question", "Three."]]);
  });

  it("WebSocket: only the requests after `fromSeq` come out, but all frames before it still feed the deflate context", async () => {
    const q1 = create([userItem("what is the plan for the quarterly report of the northern region?")]);
    const q2 = create([userItem("what is the plan for the quarterly report of the northern region?"), userItem("and the southern region?")]);
    const a1 = answer("The plan is a long document about the northern region quarterly report.");
    const a2 = answer("The southern region quarterly report plan is similar to the northern region plan.");
    const c2s = await wsFramesShared([q1, q2], { masked: true });
    const s2c = await wsFramesShared([...a1, ...a2].map((e) => JSON.stringify(e)), { masked: false });
    const open = Buffer.from("HTTP/1.1 101 x\r\nsec-websocket-extensions: permessage-deflate\r\n\r\n");
    const all = await parseExchanges({ tool: "codex", c2s, s2c, wsOpenRes: open });
    expect(all.map((p) => p.assistant)).toEqual(["The plan is a long document about the northern region quarterly report.", "The southern region quarterly report plan is similar to the northern region plan."]);
    // The first request is frame 0 of c2s (queue number 10); the second is frame 1 (queue number 20).
    const late = await parseExchanges({ tool: "codex", c2s, s2c, wsOpenRes: open, c2sSeq: [10, 20], s2cSeq: s2c.map((_, i) => 11 + i) }, { fromSeq: 15 });
    expect(late.map((p) => [p.user?.content, p.assistant])).toEqual([["and the southern region?", "The southern region quarterly report plan is similar to the northern region plan."]]);
  });

  it("WebSocket without compression", async () => {
    const x: ExchangeRaw = {
      tool: "codex", c2s: wsFrames([create([userItem("hello")])], { masked: true, deflate: false }),
      s2c: wsFrames(answer("Hi.").map((e) => JSON.stringify(e)), { masked: false, deflate: false }), wsOpenRes: Buffer.from("HTTP/1.1 101 Switching Protocols\r\n\r\n"),
    };
    expect(await parseExchange(x)).toEqual({ user: { role: "user", content: "hello" }, assistant: "Hi." });
  });

  it("HTTP fallback: a JSON body and an SSE answer", async () => {
    const x: ExchangeRaw = { tool: "codex", c2s: [], s2c: [], req: httpRequest("/backend-api/codex/responses", { model: "gpt", input: [userItem("hello over http")] }), res: httpResponse(200, sse(...answer("Hi there."))) };
    expect(await parseExchange(x)).toEqual({ user: { role: "user", content: "hello over http" }, assistant: "Hi there." });
  });

  it("an attachment item adds no text, and the injected block comes out", async () => {
    const x: ExchangeRaw = {
      tool: "codex", c2s: [], s2c: [],
      req: httpRequest("/backend-api/codex/responses", { input: [{ type: "message", role: "user", content: [{ type: "input_image", image_url: `data:image/png;base64,${"B".repeat(400)}` }, { type: "input_text", text: `look at this\n${RECALL}` }] }] }),
      res: httpResponse(200, sse(...answer("Nice."))),
    };
    const parsed = await parseExchange(x, { injected: RECALL });
    expect(parsed?.user?.content).toBe("look at this");
    expect(JSON.stringify(parsed)).not.toContain("BBBB");
  });

  it("takes the text of the last user message as the proxy does: it is not cleaned like a Claude message", async () => {
    const x: ExchangeRaw = { tool: "codex", c2s: [], s2c: [], req: httpRequest("/backend-api/codex/responses", { input: [userItem("first"), { type: "message", role: "assistant", content: [{ type: "output_text", text: "a" }] }, userItem("<system-reminder>kept as sent</system-reminder> second")] }), res: httpResponse(200, sse(...answer("ok"))) };
    expect((await parseExchange(x))?.user?.content).toBe("<system-reminder>kept as sent</system-reminder> second");
  });

  it("other calls of the tool give nothing", async () => {
    expect(await parseExchange({ tool: "codex", c2s: [], s2c: [], req: httpRequest("/backend-api/wham/accounts/check", {}), res: httpResponse(200, "{}", { type: "application/json" }) })).toBeNull();
  });
});

describe("agy", () => {
  const body = (contents: unknown[]) => ({ project: "p", model: "m", request: { contents } });
  const chunkEvent = (parts: unknown[]) => ({ response: { candidates: [{ content: { role: "model", parts } }] } });

  it("a gzip body gives the question and the answer without the thought", async () => {
    const x: ExchangeRaw = {
      tool: "agy", c2s: [], s2c: [],
      req: httpRequest("/v1internal:streamGenerateContent?alt=sse", null, { "content-encoding": "gzip" }, gzipSync(Buffer.from(JSON.stringify(body([{ role: "user", parts: [{ text: "explain pelicans" }] }]))))),
      res: httpResponse(200, sse(chunkEvent([{ text: "thinking about it", thought: true }]), chunkEvent([{ text: "Pelicans are " }]), chunkEvent([{ text: "big birds." }])), { chunk: true }),
    };
    expect(await parseExchange(x)).toEqual({ user: { role: "user", content: "explain pelicans" }, assistant: "Pelicans are big birds." });
  });

  it("a function result step has no human text", async () => {
    const x: ExchangeRaw = {
      tool: "agy", c2s: [], s2c: [],
      req: httpRequest("/v1internal:streamGenerateContent", body([{ role: "user", parts: [{ text: "list files" }] }, { role: "model", parts: [{ functionCall: { name: "ls", args: {} } }] }, { role: "user", parts: [{ functionResponse: { name: "ls", response: { out: "a" } } }] }])),
      res: httpResponse(200, sse(chunkEvent([{ text: "Found a." }]))),
    };
    expect(await parseExchange(x)).toEqual({ user: null, assistant: "Found a.", toolStep: true });
  });

  it("an attachment adds no text, and the injected block comes out", async () => {
    const x: ExchangeRaw = {
      tool: "agy", c2s: [], s2c: [],
      req: httpRequest("/v1internal:streamGenerateContent", body([{ role: "user", parts: [{ inlineData: { mimeType: "image/png", data: "Q".repeat(300) } }, { text: `what is this?\n${RECALL}` }] }])),
      res: httpResponse(200, sse(chunkEvent([{ text: "A pelican." }]))),
    };
    const parsed = await parseExchange(x, { injected: RECALL });
    expect(parsed?.user?.content).toBe("what is this?");
    expect(JSON.stringify(parsed)).not.toContain("QQQQ");
  });

  it("reads the typed text out of the USER_REQUEST block and looks past a system notice that agy adds after it", async () => {
    const turn = (text: string) => ({ role: "user", parts: [{ text }] });
    const x: ExchangeRaw = {
      tool: "agy", c2s: [], s2c: [],
      req: httpRequest("/v1internal:streamGenerateContent", body([turn("<USER_REQUEST>\nreal question\n</USER_REQUEST>\n<ADDITIONAL_METADATA>cwd</ADDITIONAL_METADATA>"), turn("The following is a <SYSTEM_MESSAGE> your background tasks were stopped")])),
      res: httpResponse(200, sse(chunkEvent([{ text: "answer" }]))),
    };
    expect(await parseExchange(x)).toEqual({ user: { role: "user", content: "real question" }, assistant: "answer" });
  });

  it("accepts the Gemini shape (contents at the top) as well as the Cloud Code envelope", async () => {
    const x: ExchangeRaw = { tool: "agy", c2s: [], s2c: [], req: httpRequest("/v1beta/models/x:streamGenerateContent", { contents: [{ role: "user", parts: [{ text: "plain question" }] }] }), res: httpResponse(200, sse(chunkEvent([{ text: "ok" }]))) };
    expect(await parseExchange(x)).toEqual({ user: { role: "user", content: "plain question" }, assistant: "ok" });
  });

  it("other calls of the tool give nothing", async () => {
    expect(await parseExchange({ tool: "agy", c2s: [], s2c: [], req: httpRequest("/v1internal:loadCodeAssist", {}), res: httpResponse(200, "{}", { type: "application/json" }) })).toBeNull();
  });
});

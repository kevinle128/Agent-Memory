import { gzipSync, zstdCompressSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import type { CaptureRow } from "./store.js";
import { buildTimeline, fillPendingFromNextTurn, type TimelineItem, type ToolCallItem } from "./timeline.js";
import { RECALL, httpRequest, httpResponse, sse, wsFrames, wsFramesShared, wsFrameRow, wsMsgRow, wsOpenRow } from "./test-support.js";

const T = 1_700_000_000_000;
const ctx = { injected: null, startSeq: 0 };

/** Type and text (or call) of each item: what a reader of the timeline sees, without ids and times. */
const shape = (items: TimelineItem[]) => items.map((i) => (i.type === "tool_call" ? `${i.type}:${i.name}:${i.status}` : i.type === "error" ? `${i.type}:${i.status}:${i.text}` : `${i.type}:${i.text}`));
const calls = (items: TimelineItem[]) => items.filter((i): i is ToolCallItem => i.type === "tool_call");

// ── claude ───────────────────────────────────────────────────────────────────────────────────────

type Block = { type: "text"; text: string } | { type: "thinking"; thinking: string } | { type: "tool_use"; id: string; name: string; input: unknown };
const claudeReply = (blocks: Block[]) =>
  sse(
    ...blocks.flatMap((b, index) => [
      { type: "content_block_start", index, content_block: b.type === "tool_use" ? { type: "tool_use", id: b.id, name: b.name, input: {} } : b.type === "text" ? { type: "text", text: "" } : { type: "thinking", thinking: "" } },
      { type: "content_block_delta", index, delta: b.type === "tool_use" ? { type: "input_json_delta", partial_json: JSON.stringify(b.input) } : b.type === "text" ? { type: "text_delta", text: b.text } : { type: "thinking_delta", thinking: b.thinking } },
    ]),
  );

function claudeRows(seq: number, ex: string, messages: unknown[], blocks: Block[], o: { headers?: Record<string, string>; body?: Record<string, unknown>; status?: number; reply?: string; type?: string } = {}): CaptureRow[] {
  const req = httpRequest("/v1/messages?beta=true", { model: "m", max_tokens: 4096, stream: true, messages, ...o.body }, o.headers);
  const res = httpResponse(o.status ?? 200, o.reply ?? claudeReply(blocks), { type: o.type });
  return [
    { seq, t: T + seq, kind: "req", ex, tool: "claude", raw: req.toString("base64") },
    { seq: seq + 1, t: T + seq + 1, kind: "res", ex, tool: "claude", status: o.status ?? 200, raw: res.toString("base64") },
  ];
}
const userText = (text: string) => ({ role: "user", content: [{ type: "text", text }] });
const toolUse = (id: string, name: string, input: unknown) => ({ role: "assistant", content: [{ type: "tool_use", id, name, input }] });
const toolResult = (id: string, content: string, isError = false) => ({ role: "user", content: [{ type: "tool_result", tool_use_id: id, content, is_error: isError }] });

describe("claude", () => {
  it("a tool loop gives user, reasoning, tool call with its result, and assistant items in wire order", async () => {
    const rows = [
      ...claudeRows(1, "e1", [userText("list the files")], [{ type: "thinking", thinking: "I will run ls" }, { type: "tool_use", id: "tu1", name: "Bash", input: { command: "ls" } }]),
      ...claudeRows(3, "e2", [userText("list the files"), toolUse("tu1", "Bash", { command: "ls" }), toolResult("tu1", "a.txt")], [{ type: "text", text: "There is a.txt." }]),
    ];
    const { items } = await buildTimeline("claude", rows, ctx);
    expect(shape(items)).toEqual(["user_message:list the files", "reasoning:I will run ls", "tool_call:Bash:ok", "assistant_message:There is a.txt."]);
    expect(calls(items)[0]).toMatchObject({ call_id: "tu1", args: { command: "ls" }, result: "a.txt" });
    expect(items.map((i) => i.id)).toEqual(["s1.0", "s2.0", "s2.1", "s4.0"]);
  });

  it("a server tool call and its result in one response give a tool call with its result, in wire order", async () => {
    const start = (index: number, content_block: unknown) => ({ type: "content_block_start", index, content_block });
    const reply = sse(
      start(0, { type: "server_tool_use", id: "srv1", name: "advisor", input: {} }),
      { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"q":"plan"}' } },
      start(1, { type: "advisor_tool_result", tool_use_id: "srv1", content: { type: "advisor_result", text: "go ahead" } }),
      start(2, { type: "server_tool_use", id: "srv2", name: "advisor", input: { q: "again" } }),
      start(3, { type: "advisor_tool_result", tool_use_id: "srv2", content: { type: "advisor_tool_result_error", error_code: "overloaded" } }),
      start(4, { type: "text", text: "" }),
      { type: "content_block_delta", index: 4, delta: { type: "text_delta", text: "done" } },
    );
    const { items } = await buildTimeline("claude", claudeRows(1, "e1", [userText("ask the advisor")], [], { reply }), ctx);
    expect(shape(items)).toEqual(["user_message:ask the advisor", "tool_call:advisor:ok", "tool_call:advisor:failed", "assistant_message:done"]);
    expect(calls(items)[0]).toMatchObject({ call_id: "srv1", args: { q: "plan" }, result: expect.stringContaining("go ahead") });
    expect(calls(items)[1]).toMatchObject({ call_id: "srv2", error: expect.stringContaining("overloaded") });
  });

  it("the Tool loaded notice of the client after a tool call is not a user message", async () => {
    const rows = [
      ...claudeRows(1, "e1", [userText("find a tool")], [{ type: "tool_use", id: "ts1", name: "ToolSearch", input: { query: "x" } }]),
      ...claudeRows(3, "e2", [userText("find a tool"), toolUse("ts1", "ToolSearch", { query: "x" }), { role: "user", content: [{ type: "tool_result", tool_use_id: "ts1", content: "ok" }, { type: "text", text: "Tool loaded." }] }], [{ type: "text", text: "found" }]),
    ];
    expect(shape((await buildTimeline("claude", rows, ctx)).items)).toEqual(["user_message:find a tool", "tool_call:ToolSearch:ok", "assistant_message:found"]);
  });

  it("a tool_result with is_error marks its call failed and keeps the error text", async () => {
    const rows = [
      ...claudeRows(1, "e1", [userText("read it")], [{ type: "tool_use", id: "tu1", name: "Read", input: { file: "x" } }]),
      ...claudeRows(3, "e2", [userText("read it"), toolUse("tu1", "Read", { file: "x" }), toolResult("tu1", "ENOENT: no such file", true)], [{ type: "text", text: "It is missing." }]),
    ];
    const [call] = calls((await buildTimeline("claude", rows, ctx)).items);
    expect(call).toMatchObject({ status: "failed", error: "ENOENT: no such file" });
    expect(call!.result).toBeUndefined();
  });

  it("a result is matched by its call id, not by tool name and text", async () => {
    const rows = [
      ...claudeRows(1, "e1", [userText("two reads")], [{ type: "tool_use", id: "a", name: "Read", input: { f: 1 } }, { type: "tool_use", id: "b", name: "Read", input: { f: 2 } }]),
      ...claudeRows(3, "e2", [userText("two reads"), { role: "assistant", content: [] }, { role: "user", content: [{ type: "tool_result", tool_use_id: "b", content: "same" }, { type: "tool_result", tool_use_id: "a", content: "same", is_error: true }] }], [{ type: "text", text: "done" }]),
    ];
    const items = calls((await buildTimeline("claude", rows, ctx)).items);
    expect(items.map((c) => [c.call_id, c.status])).toEqual([["a", "failed"], ["b", "ok"]]);
  });

  it("an auxiliary request and a subagent request add no item", async () => {
    const rows = [
      ...claudeRows(1, "e1", [userText("title this chat")], [{ type: "text", text: "A title" }], { headers: { "x-claude-code-request-class": "title" } }),
      ...claudeRows(3, "e2", [userText("subagent brief")], [{ type: "text", text: "sub answer" }], { headers: { "x-claude-code-agent-id": "sub1" } }),
      ...claudeRows(5, "e3", [userText("ping")], [{ type: "text", text: "pong" }], { body: { max_tokens: 1 } }),
    ];
    expect((await buildTimeline("claude", rows, ctx)).items).toEqual([]);
  });

  it("a compaction call adds no item to its turn", async () => {
    const main = claudeRows(1, "e1", [userText("list the files")], [{ type: "text", text: "a.txt" }]);
    const compaction = claudeRows(3, "e2", [userText("list the files"), userText("write a summary")], [{ type: "text", text: "a summary" }], { headers: { "x-claude-code-request-class": "compaction" } });
    const without = (await buildTimeline("claude", main, ctx)).items;
    expect((await buildTimeline("claude", [...main, ...compaction], ctx)).items).toEqual(without);
  });

  it("a compaction request that cannot be read gives no item, also no error item", async () => {
    const headers = { "x-claude-code-request-class": "compaction" };
    const [req, res] = claudeRows(1, "e1", [], [{ type: "text", text: "a summary" }], { headers });
    const unreadable = { ...req!, raw: httpRequest("/v1/messages?beta=true", null, headers, Buffer.from("{not json")).toString("base64") };
    expect((await buildTimeline("claude", [unreadable, res!], ctx)).items).toEqual([]);
  });

  it("a main request with no human text still keeps its tool loop, reply and later results", async () => {
    const agentPrompt = { role: "user", content: [{ type: "text", text: "<paseo-system>wake up</paseo-system>" }] };
    const main = { "x-claude-code-request-class": "main" };
    const rows = [
      ...claudeRows(1, "e1", [agentPrompt], [{ type: "tool_use", id: "tu1", name: "Bash", input: {} }], { headers: main }),
      ...claudeRows(3, "e2", [agentPrompt, toolUse("tu1", "Bash", {}), toolResult("tu1", "ok")], [{ type: "text", text: "Done." }], { headers: main }),
    ];
    const { items } = await buildTimeline("claude", rows, ctx);
    expect(shape(items)).toEqual(["tool_call:Bash:ok", "assistant_message:Done."]);
  });

  it("a thread-start request does not repeat the earlier turns", async () => {
    const rows = claudeRows(1, "e1", [userText("first question"), { role: "assistant", content: [{ type: "text", text: "first answer" }] }, userText("second question")], [{ type: "text", text: "second answer" }]);
    expect(shape((await buildTimeline("claude", rows, ctx)).items)).toEqual(["user_message:second question", "assistant_message:second answer"]);
  });

  it("an HTTP error and a stream error each give an error item", async () => {
    const http = claudeRows(1, "e1", [userText("hi")], [], { status: 529, reply: JSON.stringify({ error: { type: "overloaded_error" } }) });
    expect(shape((await buildTimeline("claude", http, ctx)).items)).toEqual(["user_message:hi", `error:529:{"error":{"type":"overloaded_error"}}`]);
    const stream = claudeRows(1, "e1", [userText("hi")], [], { reply: sse({ type: "error", error: { type: "api_error", message: "boom" } }) });
    expect((await buildTimeline("claude", stream, ctx)).items.at(-1)).toMatchObject({ type: "error", status: "error" });
  });

  it("the injected recall comes out of the user message, and a look-alike that the user typed stays", async () => {
    const typed = "<tdai_recalled_l1_memories>\n- I wrote this myself\n</tdai_recalled_l1_memories>";
    const make = (text: string) => claudeRows(1, "e1", [userText(text)], [{ type: "text", text: "ok" }]);
    expect((await buildTimeline("claude", make(`what next?\n${RECALL}`), { injected: RECALL, startSeq: 0 })).items[0]).toMatchObject({ text: "what next?" });
    expect(((await buildTimeline("claude", make(`what next?\n${typed}`), { injected: RECALL, startSeq: 0 })).items[0] as { text: string }).text).toContain("I wrote this myself");
  });

  it("the answer to an internal prompt of the tool gives no item", async () => {
    const rows = claudeRows(1, "e1", [userText("[SUGGESTION MODE: predict what the user types next]")], [{ type: "text", text: "run the tests" }]);
    expect((await buildTimeline("claude", rows, ctx)).items).toEqual([]);
  });

  it("a non-streaming JSON answer is read too", async () => {
    const rows = claudeRows(1, "e1", [userText("hi")], [], { reply: JSON.stringify({ content: [{ type: "thinking", thinking: "x" }, { type: "text", text: "hello!" }] }), type: "application/json" });
    expect(shape((await buildTimeline("claude", rows, ctx)).items)).toEqual(["user_message:hi", "reasoning:x", "assistant_message:hello!"]);
  });

  it("an exchange that cannot be read gives one unreadable item and the rest of the turn is built", async () => {
    const bad: CaptureRow = { seq: 1, t: T, kind: "req", ex: "bad", tool: "claude", raw: httpRequest("/v1/messages", null, {}, Buffer.from("not json")).toString("base64") };
    const good = claudeRows(2, "e2", [userText("hi")], [{ type: "text", text: "hello" }]);
    const out = await buildTimeline("claude", [bad, ...good], ctx);
    expect(shape(out.items)).toEqual(["error:unreadable:unreadable request", "user_message:hi", "assistant_message:hello"]);
    expect(out.failed).toBe(1);
  });

  it("a model request with a corrupt zstd body gives one unreadable item, and a corrupt non-model request is skipped", async () => {
    const corrupt = (path: string) => httpRequest(path, null, { "content-encoding": "zstd" }, zstdCompressSync(Buffer.from("{}")).subarray(0, 8));
    const rows: CaptureRow[] = [
      { seq: 1, t: T, kind: "req", ex: "bad", tool: "claude", raw: corrupt("/v1/messages?beta=true").toString("base64") },
      { seq: 2, t: T, kind: "req", ex: "other", tool: "claude", raw: corrupt("/api/event_logging/batch").toString("base64") },
      ...claudeRows(3, "e3", [userText("hi")], [{ type: "text", text: "hello" }]),
    ];
    const out = await buildTimeline("claude", rows, ctx);
    expect(shape(out.items)).toEqual(["error:unreadable:unreadable request", "user_message:hi", "assistant_message:hello"]);
    expect(out.failed).toBe(1);
  });

  it("a corrupt zstd request of a subagent or of a title is left out by its headers, not reported", async () => {
    const corrupt = (headers: Record<string, string>) =>
      httpRequest("/v1/messages", null, { ...headers, "content-encoding": "zstd" }, zstdCompressSync(Buffer.from("{}")).subarray(0, 8));
    const rows: CaptureRow[] = [
      { seq: 1, t: T, kind: "req", ex: "agent", tool: "claude", raw: corrupt({ "x-claude-code-agent-id": "a1" }).toString("base64") },
      { seq: 2, t: T, kind: "req", ex: "title", tool: "claude", raw: corrupt({ "x-claude-code-request-class": "title" }).toString("base64") },
      ...claudeRows(3, "e3", [userText("hi")], [{ type: "text", text: "hello" }]),
    ];
    const out = await buildTimeline("claude", rows, ctx);
    expect([shape(out.items), out.failed]).toEqual([["user_message:hi", "assistant_message:hello"], 0]);
  });
});

// ── codex ────────────────────────────────────────────────────────────────────────────────────────

const userItem = (text: string) => ({ type: "message", role: "user", content: [{ type: "input_text", text }] });
const create = (...input: unknown[]) => ({ type: "response.create", model: "gpt", input });
const answerEvents = (text: string) => [
  { type: "response.created", response: { id: "r" } },
  { type: "response.output_item.done", item: { type: "message", role: "assistant", content: [{ type: "output_text", text }] } },
  { type: "response.completed", response: { id: "r" } },
];
const callEvents = (callId: string, name: string, args: string) => [
  { type: "response.created", response: { id: "r" } },
  { type: "response.output_item.done", item: { type: "function_call", call_id: callId, name, arguments: args } },
  { type: "response.completed", response: { id: "r" } },
];

/** One socket of decoded messages: requests and replies in the order given. */
function socketRows(from: number, steps: { c2s: unknown; s2c: unknown[] }[], ex = "sock"): CaptureRow[] {
  const rows: CaptureRow[] = [];
  let seq = from;
  for (const s of steps) {
    rows.push(wsMsgRow(seq++, "c2s", s.c2s, { ex }));
    for (const e of s.s2c) rows.push(wsMsgRow(seq++, "s2c", e, { ex }));
  }
  return rows;
}

describe("codex", () => {
  it("a socket with two turns gives each turn only its own items", async () => {
    const rows = [
      wsOpenRow(1, { deflate: true }),
      ...socketRows(2, [
        { c2s: create(userItem("first question")), s2c: answerEvents("first answer") },
        { c2s: create(userItem("first question"), userItem("second question")), s2c: answerEvents("second answer") },
      ]),
    ];
    // Turn 2 starts after the first reply (rows 2 to 5).
    expect(shape((await buildTimeline("codex", rows, { injected: null, startSeq: 5 })).items)).toEqual(["user_message:second question", "assistant_message:second answer"]);
    expect(shape((await buildTimeline("codex", rows.slice(0, 5), ctx)).items)).toEqual(["user_message:first question", "assistant_message:first answer"]);
  });

  it("a request on a new socket that carries the whole history adds only the new items", async () => {
    const input = [userItem("old question"), { type: "message", role: "assistant", content: [{ type: "output_text", text: "old answer" }] }, userItem("new question")];
    const rows = [wsOpenRow(1), ...socketRows(2, [{ c2s: create(...input), s2c: answerEvents("new answer") }])];
    expect(shape((await buildTimeline("codex", rows, ctx)).items)).toEqual(["user_message:new question", "assistant_message:new answer"]);
  });

  it("a call and its result that the turn holds already are not added twice", async () => {
    const withCall = [userItem("run ls"), { type: "function_call", call_id: "c1", name: "shell", arguments: '{"cmd":"ls"}' }, { type: "function_call_output", call_id: "c1", output: "a.txt" }];
    const rows = socketRows(1, [
      { c2s: create(userItem("run ls")), s2c: callEvents("c1", "shell", '{"cmd":"ls"}') },
      { c2s: create(...withCall), s2c: answerEvents("Found a.txt.") },
    ]);
    const { items } = await buildTimeline("codex", rows, ctx);
    expect(shape(items)).toEqual(["user_message:run ls", "tool_call:shell:ok", "assistant_message:Found a.txt."]);
    expect(calls(items)[0]).toMatchObject({ args: { cmd: "ls" }, result: "a.txt" });
  });

  it("Script failed marks the call failed", async () => {
    const rows = socketRows(1, [
      { c2s: create(userItem("read it")), s2c: callEvents("c1", "js", "{}") },
      { c2s: create(userItem("read it"), { type: "function_call_output", call_id: "c1", output: "Script failed\nENOENT" }), s2c: answerEvents("It failed.") },
    ]);
    expect(calls((await buildTimeline("codex", rows, ctx)).items)[0]).toMatchObject({ status: "failed", error: "Script failed\nENOENT" });
  });

  it("a usage_limit_reached event is an error item", async () => {
    const rows = socketRows(1, [{ c2s: create(userItem("hi")), s2c: [{ type: "response.created", response: { id: "r" } }, { type: "error", error: { code: "usage_limit_reached", message: "limit" } }] }]);
    const items = (await buildTimeline("codex", rows, ctx)).items;
    expect(items.at(-1)).toMatchObject({ type: "error", status: "error" });
    expect((items.at(-1) as { text: string }).text).toContain("usage_limit_reached");
  });

  it("a reply cut before its message was complete keeps the text streamed so far, and the next reply keeps its own request", async () => {
    const cut = [{ type: "response.created", response: { id: "1" } }, { type: "response.output_text.delta", delta: "Par" }, { type: "response.cancelled", response: { id: "1" } }];
    const rows = socketRows(1, [
      { c2s: create(userItem("first question")), s2c: cut },
      { c2s: create(userItem("second question")), s2c: answerEvents("Done.") },
    ]);
    expect(shape((await buildTimeline("codex", rows, ctx)).items)).toEqual(["user_message:first question", "assistant_message:Par", "user_message:second question", "assistant_message:Done."]);
  });

  it("a warm-up request and an auxiliary request add no item", async () => {
    const rows = socketRows(1, [
      { c2s: { ...create(), generate: false }, s2c: answerEvents("") },
      { c2s: { ...create(userItem("name this thread")), client_metadata: { thread_source: "thread_title" } }, s2c: answerEvents("A name") },
      { c2s: create(userItem("real question")), s2c: answerEvents("real answer") },
    ]);
    expect(shape((await buildTimeline("codex", rows, ctx)).items)).toEqual(["user_message:real question", "assistant_message:real answer"]);
  });

  it("an uncompressed socket is read from the turn's own frames", async () => {
    const c2s = wsFrames([JSON.stringify(create(userItem("hello")))], { masked: true, deflate: false });
    const s2c = wsFrames(answerEvents("Hi.").map((e) => JSON.stringify(e)), { masked: false, deflate: false });
    const rows = [wsOpenRow(1), wsFrameRow(2, "c2s", c2s[0]!), ...s2c.map((f, i) => wsFrameRow(3 + i, "s2c", f))] as CaptureRow[];
    expect(shape((await buildTimeline("codex", rows, ctx)).items)).toEqual(["user_message:hello", "assistant_message:Hi."]);
  });

  it("a deflated socket is read from its first frame, and only the turn's own items come out", async () => {
    const first = "what is the plan for the quarterly report of the northern region?";
    const c2s = await wsFramesShared([JSON.stringify(create(userItem(first))), JSON.stringify(create(userItem(first), userItem("and the southern region?")))], { masked: true });
    const s2c = await wsFramesShared([...answerEvents("The northern region quarterly report plan is long."), ...answerEvents("The southern region quarterly report plan is similar.")].map((e) => JSON.stringify(e)), { masked: false });
    const rows = [wsOpenRow(1, { deflate: true }), wsFrameRow(2, "c2s", c2s[0]!), ...s2c.slice(0, 3).map((f, i) => wsFrameRow(3 + i, "s2c", f)), wsFrameRow(6, "c2s", c2s[1]!), ...s2c.slice(3).map((f, i) => wsFrameRow(7 + i, "s2c", f))] as CaptureRow[];
    expect(shape((await buildTimeline("codex", rows, { injected: null, startSeq: 5 })).items)).toEqual(["user_message:and the southern region?", "assistant_message:The southern region quarterly report plan is similar."]);
  });

  it("decoded message rows are read without earlier rows", async () => {
    // The socket's upgrade and first messages are not in the rows: the turn's own messages are enough.
    const rows = socketRows(40, [{ c2s: create(userItem("what is a pelican?")), s2c: answerEvents("A big bird.") }]);
    expect(shape((await buildTimeline("codex", rows, { injected: null, startSeq: 39 })).items)).toEqual(["user_message:what is a pelican?", "assistant_message:A big bird."]);
  });

  it("an undecoded compressed message after decoded messages gives an unreadable item, and uncompressed frames after it are read", async () => {
    const shared = await wsFramesShared([JSON.stringify(create(userItem("lost question")))], { masked: true });
    const plain = wsFrames([JSON.stringify(create(userItem("kept question")))], { masked: true, deflate: false });
    const rows = [
      wsOpenRow(1, { deflate: true }),
      ...socketRows(2, [{ c2s: create(userItem("decoded question")), s2c: answerEvents("decoded answer") }]),
      wsFrameRow(5, "c2s", shared[0]!, { undecoded: true }),
      wsFrameRow(6, "c2s", plain[0]!, { undecoded: true }),
      ...answerEvents("kept answer").map((e, i) => wsMsgRow(7 + i, "s2c", e)),
    ] as CaptureRow[];
    const out = await buildTimeline("codex", rows, ctx);
    expect(shape(out.items)).toEqual([
      "user_message:decoded question", "assistant_message:decoded answer",
      "error:unreadable:the recorder could not inflate this message",
      "user_message:kept question", "assistant_message:kept answer",
    ]);
    expect(out.unreadable).toEqual([{ ex: "sock", reason: "the recorder could not inflate this message" }]);
  });

  it("a deflated socket without its stored upgrade gives one unreadable item, and the next socket reads normally", async () => {
    const c2s = await wsFramesShared([JSON.stringify(create(userItem("old socket question"))), JSON.stringify(create(userItem("old socket again")))], { masked: true });
    const rows = [
      wsFrameRow(10, "c2s", c2s[0]!, { ex: "old" }), wsFrameRow(11, "c2s", c2s[1]!, { ex: "old" }),
      wsOpenRow(20, { ex: "new" }),
      ...socketRows(21, [{ c2s: create(userItem("new socket question")), s2c: answerEvents("new answer") }], "new"),
    ] as CaptureRow[];
    const out = await buildTimeline("codex", rows, ctx);
    expect(shape(out.items)).toEqual(["error:unreadable:the socket opened before the stored history began", "user_message:new socket question", "assistant_message:new answer"]);
    expect(out.unreadable).toEqual([{ ex: "old", reason: "the socket opened before the stored history began" }]);
  });

  it("a deflated socket with missing earlier frames gives an unreadable item", async () => {
    const q = "what is the plan for the quarterly report of the northern region?";
    const c2s = await wsFramesShared([JSON.stringify(create(userItem(q))), JSON.stringify(create(userItem(q), userItem(`${q} again`)))], { masked: true });
    // The upgrade is stored but the first frame is not.
    const rows = [wsOpenRow(1, { deflate: true }), wsFrameRow(6, "c2s", c2s[1]!)] as CaptureRow[];
    const out = await buildTimeline("codex", rows, { injected: null, startSeq: 5 });
    expect(shape(out.items)).toEqual(["error:unreadable:earlier frames of the socket are missing"]);
  });

  it("the HTTP path gives the same items as the socket path", async () => {
    const req = httpRequest("/backend-api/codex/responses", { model: "gpt", input: [userItem("hello over http")] });
    const res = httpResponse(200, sse(...answerEvents("Hi there.")));
    const rows: CaptureRow[] = [
      { seq: 1, t: T, kind: "req", ex: "h1", tool: "codex", raw: req.toString("base64") },
      { seq: 2, t: T, kind: "res", ex: "h1", tool: "codex", raw: res.toString("base64") },
    ];
    expect(shape((await buildTimeline("codex", rows, ctx)).items)).toEqual(["user_message:hello over http", "assistant_message:Hi there."]);
  });

  it("the HTTP path reads a request that is packed with zstd", async () => {
    const body = Buffer.from(JSON.stringify({ model: "gpt", input: [userItem("hello packed")] }));
    const req = httpRequest("/backend-api/codex/responses", null, { "content-encoding": "zstd" }, zstdCompressSync(body));
    const rows: CaptureRow[] = [
      { seq: 1, t: T, kind: "req", ex: "z1", tool: "codex", raw: req.toString("base64") },
      { seq: 2, t: T, kind: "res", ex: "z1", tool: "codex", raw: httpResponse(200, sse(...answerEvents("Hi there."))).toString("base64") },
    ];
    const out = await buildTimeline("codex", rows, ctx);
    expect([shape(out.items), out.failed, out.unreadable]).toEqual([["user_message:hello packed", "assistant_message:Hi there."], 0, []]);
  });

  it("the HTTP path gives one unreadable item for a model request with a corrupt zstd body, and reads the next one", async () => {
    const corrupt = (path: string) => httpRequest(path, null, { "content-encoding": "zstd" }, zstdCompressSync(Buffer.from("{}")).subarray(0, 8));
    const good = httpRequest("/backend-api/codex/responses", { model: "gpt", input: [userItem("hello after")] });
    const rows: CaptureRow[] = [
      { seq: 1, t: T, kind: "req", ex: "z1", tool: "codex", raw: corrupt("/backend-api/codex/responses").toString("base64") },
      { seq: 2, t: T, kind: "req", ex: "z2", tool: "codex", raw: corrupt("/backend-api/other").toString("base64") },
      { seq: 3, t: T, kind: "req", ex: "z3", tool: "codex", raw: good.toString("base64") },
      { seq: 4, t: T, kind: "res", ex: "z3", tool: "codex", raw: httpResponse(200, sse(...answerEvents("Hi there."))).toString("base64") },
    ];
    const out = await buildTimeline("codex", rows, ctx);
    expect([shape(out.items), out.failed]).toEqual([["error:unreadable:unreadable request", "user_message:hello after", "assistant_message:Hi there."], 1]);
  });

  it("the HTTP path leaves out a corrupt zstd request that its headers mark as auxiliary", async () => {
    const corrupt = (headers: Record<string, string>) =>
      httpRequest("/backend-api/codex/responses", null, { ...headers, "content-encoding": "zstd" }, zstdCompressSync(Buffer.from("{}")).subarray(0, 8));
    const rows: CaptureRow[] = [
      { seq: 1, t: T, kind: "req", ex: "z1", tool: "codex", raw: corrupt({ "x-openai-memgen-request": "true" }).toString("base64") },
      { seq: 2, t: T, kind: "req", ex: "z2", tool: "codex", raw: corrupt({ "x-codex-turn-metadata": JSON.stringify({ thread_source: "thread_title" }) }).toString("base64") },
    ];
    const out = await buildTimeline("codex", rows, ctx);
    expect([shape(out.items), out.failed]).toEqual([[], 0]);
  });
});

// ── agy ──────────────────────────────────────────────────────────────────────────────────────────

const agyContent = (role: "user" | "model", ...parts: unknown[]) => ({ role, parts });
const human = (text: string) => agyContent("user", { text: `<USER_REQUEST>\n${text}\n</USER_REQUEST>` });
const fcall = (name: string, args: unknown, id?: string) => ({ functionCall: { name, args, ...(id ? { id } : {}) } });
const fresp = (name: string, response: unknown, id?: string) => ({ functionResponse: { name, response, ...(id ? { id } : {}) } });
const chunk = (...parts: unknown[]) => ({ response: { candidates: [{ content: { role: "model", parts } }] } });

function agyRows(seq: number, ex: string, contents: unknown[], reply: unknown[]): CaptureRow[] {
  const req = httpRequest("/v1internal:streamGenerateContent?alt=sse", null, { "content-encoding": "gzip" }, gzipSync(Buffer.from(JSON.stringify({ project: "p", request: { contents } }))));
  const res = httpResponse(200, sse(...reply));
  return [
    { seq, t: T + seq, kind: "req", ex, tool: "agy", raw: req.toString("base64") },
    { seq: seq + 1, t: T + seq + 1, kind: "res", ex, tool: "agy", raw: res.toString("base64") },
  ];
}

describe("agy", () => {
  it("send_message becomes an assistant message and no tool call", async () => {
    const rows = agyRows(1, "e1", [human("say hello")], [chunk({ text: "thinking", thought: true }), chunk(fcall("send_message", { Message: "Hello there" }))]);
    const { items } = await buildTimeline("agy", rows, ctx);
    expect(shape(items)).toEqual(["user_message:say hello", "reasoning:thinking", "assistant_message:Hello there"]);
  });

  /** The items as `id type:content`, so a test shows the row of each item. */
  const placed = (items: TimelineItem[]) => shape(items).map((text, i) => `${items[i]!.id} ${text}`);

  it("each model answer of a tool loop is on the row and time of its own response", async () => {
    const first = [human("list and read")];
    const second = [...first, agyContent("model", { text: "I will list the files." }, fcall("ls", {})), agyContent("user", fresp("ls", { output: "a" }))];
    const third = [...second, agyContent("model", fcall("cat", { path: "a" })), agyContent("user", fresp("cat", { output: "text" }))];
    const rows = [
      // The reply text comes in two chunks and the history holds it as one part.
      ...agyRows(1, "e1", first, [chunk({ text: "I will list " }), chunk({ text: "the files." }, fcall("ls", {}))]),
      ...agyRows(3, "e2", second, [chunk(fcall("cat", { path: "a" }))]),
      ...agyRows(5, "e3", third, [chunk({ text: "Done." })]),
    ];
    const { items } = await buildTimeline("agy", rows, ctx);
    expect(placed(items)).toEqual(["s5.0 user_message:list and read", "s2.0 assistant_message:I will list the files.", "s2.1 tool_call:ls:ok", "s4.0 tool_call:cat:ok", "s6.0 assistant_message:Done."]);
    expect(items.map((i) => i.ts - T)).toEqual([5, 2, 2, 4, 6]);
  });

  it("two calls in one model answer share one row", async () => {
    const first = [human("two")];
    const reply = [fcall("read", { n: 1 }), fcall("read", { n: 2 })];
    const second = [...first, agyContent("model", ...reply), agyContent("user", fresp("read", { output: "one" }), fresp("read", { output: "two" }))];
    const rows = [...agyRows(1, "e1", first, [chunk(...reply)]), ...agyRows(3, "e2", second, [chunk({ text: "ok" })])];
    expect(placed((await buildTimeline("agy", rows, ctx)).items)).toEqual(["s3.0 user_message:two", "s2.0 tool_call:read:ok", "s2.1 tool_call:read:ok", "s4.0 assistant_message:ok"]);
  });

  it("a request from before the history was compacted gives its row to no answer", async () => {
    // It has the same count of contents and the same reply as the producer of the call, but another first content.
    const before = [human("old question"), agyContent("model", { text: "old answer" }), human("current question")];
    const compacted = [agyContent("user", { text: "summary of the conversation so far" }), agyContent("model", { text: "understood" }), human("current question"), agyContent("model", fcall("ls", {})), agyContent("user", fresp("ls", { output: "a" }))];
    const rows = [...agyRows(1, "e1", before, [chunk(fcall("ls", {}))]), ...agyRows(3, "e2", compacted, [chunk({ text: "Done." })])];
    expect(placed((await buildTimeline("agy", rows, ctx)).items)).toEqual(["s3.0 user_message:current question", "s3.1 tool_call:ls:ok", "s4.0 assistant_message:Done."]);
  });

  it("a side request gives its row to no answer, and an answer with no stored request stays on the row of the user message", async () => {
    const main = [human("list files"), agyContent("model", fcall("ls", {})), agyContent("user", fresp("ls", { output: "a" }))];
    const rows = [
      // Both have the count of contents of the request that is not stored: one has another first content, one another reply.
      ...agyRows(1, "e1", [agyContent("user", { text: "write a title for this chat" })], [chunk(fcall("ls", {}))]),
      ...agyRows(3, "e2", [human("list files")], [chunk({ text: "Listing files" })]),
      ...agyRows(5, "e3", main, [chunk({ text: "Found a." })]),
    ];
    expect(placed((await buildTimeline("agy", rows, ctx)).items)).toEqual(["s5.0 user_message:list files", "s5.1 tool_call:ls:ok", "s6.0 assistant_message:Found a."]);
  });

  it("an answer that two stored requests can have produced stays on the row of the user message", async () => {
    const first = [human("list")];
    const second = [...first, agyContent("model", fcall("ls", {})), agyContent("user", fresp("ls", { output: "a" }))];
    // The same history was sent twice and both replies made the same call, so the producer is not known.
    const rows = [...agyRows(1, "e1", first, [chunk(fcall("ls", {}))]), ...agyRows(3, "e2", first, [chunk(fcall("ls", {}))]), ...agyRows(5, "e3", second, [chunk({ text: "Done." })])];
    expect(placed((await buildTimeline("agy", rows, ctx)).items)).toEqual(["s5.0 user_message:list", "s5.1 tool_call:ls:ok", "s6.0 assistant_message:Done."]);
  });

  it("a reply with the same calls and another text gives its row to no answer", async () => {
    const first = [human("list")];
    const second = [...first, agyContent("model", { text: "I will list." }, fcall("ls", {})), agyContent("user", fresp("ls", { output: "a" }))];
    const rows = [...agyRows(1, "e1", first, [chunk({ text: "Let me look." }, fcall("ls", {}))]), ...agyRows(3, "e2", second, [chunk({ text: "Done." })])];
    expect(placed((await buildTimeline("agy", rows, ctx)).items)).toEqual(["s3.0 user_message:list", "s3.1 assistant_message:I will list.", "s3.2 tool_call:ls:ok", "s4.0 assistant_message:Done."]);
  });

  it("a later retry of an earlier history does not take the row of an answer from its producer", async () => {
    const first = [human("list twice")];
    const second = [...first, agyContent("model", fcall("ls", {}, "1")), agyContent("user", fresp("ls", { output: "a" }, "1"))];
    const third = [...second, agyContent("model", fcall("ls", {}, "2")), agyContent("user", fresp("ls", { output: "a" }, "2"))];
    const rows = [
      ...agyRows(1, "e1", first, [chunk(fcall("ls", {}, "1"))]),
      ...agyRows(3, "e2", second, [chunk(fcall("ls", {}, "2"))]),
      ...agyRows(5, "e3", third, [chunk({ text: "Done." })]),
      // The second history is sent again and its reply makes the same call: two requests can have produced that answer.
      ...agyRows(7, "e4", second, [chunk(fcall("ls", {}, "2"))]),
    ];
    expect(placed((await buildTimeline("agy", rows, ctx)).items)).toEqual(["s5.0 user_message:list twice", "s2.0 tool_call:ls:ok", "s5.1 tool_call:ls:ok", "s6.0 assistant_message:Done."]);
  });

  it("the current question is kept after a compacted history", async () => {
    const compacted = [agyContent("user", { text: "summary of the conversation so far" }), agyContent("model", { text: "understood" }), human("current question"), agyContent("model", fcall("ls", {})), agyContent("user", fresp("ls", { output: "a.txt" }))];
    const { items } = await buildTimeline("agy", agyRows(1, "e1", compacted, [chunk({ text: "Found a.txt." })]), ctx);
    expect(shape(items)).toEqual(["user_message:current question", "tool_call:ls:ok", "assistant_message:Found a.txt."]);
  });

  it("a small side request after the main loop does not replace the main request", async () => {
    const main = [human("list files"), agyContent("model", fcall("ls", {})), agyContent("user", fresp("ls", { output: "a.txt" }))];
    const rows = [...agyRows(1, "e1", main, [chunk({ text: "Found a.txt." })]), ...agyRows(3, "e2", [agyContent("user", { text: "write a title for this chat" })], [chunk({ text: "Listing files" })])];
    expect(shape((await buildTimeline("agy", rows, ctx)).items)).toEqual(["user_message:list files", "tool_call:ls:ok", "assistant_message:Found a.txt."]);
  });

  it("a system notice that agy adds after the question does not replace it", async () => {
    const contents = [human("real question"), agyContent("user", { text: "The following is a <SYSTEM_MESSAGE> your background tasks were stopped" })];
    expect(shape((await buildTimeline("agy", agyRows(1, "e1", contents, [chunk({ text: "answer" })]), ctx)).items)[0]).toBe("user_message:real question");
  });

  it("items start at the last human message, so earlier turns of the history are left out", async () => {
    const contents = [human("old question"), agyContent("model", { text: "old answer" }), human("new question")];
    expect(shape((await buildTimeline("agy", agyRows(1, "e1", contents, [chunk({ text: "new answer" })]), ctx)).items)).toEqual(["user_message:new question", "assistant_message:new answer"]);
  });

  it("a functionResponse with an error marks its call failed", async () => {
    const contents = [human("read it"), agyContent("model", fcall("read", { path: "x" })), agyContent("user", fresp("read", { error: "no such file" }))];
    const { items } = await buildTimeline("agy", agyRows(1, "e1", contents, [chunk({ text: "It is missing." })]), ctx);
    expect(calls(items)[0]).toMatchObject({ name: "read", status: "failed", error: "no such file" });
  });

  it("two calls with the same name take their results in order", async () => {
    const contents = [human("two"), agyContent("model", fcall("read", { n: 1 }), fcall("read", { n: 2 })), agyContent("user", fresp("read", { output: "one" }), fresp("read", { error: "two failed" }))];
    const { items } = await buildTimeline("agy", agyRows(1, "e1", contents, [chunk({ text: "ok" })]), ctx);
    expect(calls(items).map((c) => [c.status, c.result ?? c.error])).toEqual([["ok", "one"], ["failed", "two failed"]]);
  });

  it("a call whose failed result arrives in the next turn is marked failed in its own turn", async () => {
    const first = (await buildTimeline("agy", agyRows(1, "e1", [human("read it")], [chunk(fcall("read", { path: "x" }))]), ctx)).items;
    expect(calls(first)[0]!.status).toBe("pending");
    const next = agyRows(10, "e2", [human("read it"), agyContent("model", fcall("read", { path: "x" })), agyContent("user", fresp("read", { error: "no such file" })), agyContent("model", { text: "It failed." }), human("thanks")], [chunk({ text: "welcome" })]);
    const filled = (await fillPendingFromNextTurn(first, next))!;
    expect(calls(filled)[0]).toMatchObject({ status: "failed", error: "no such file" });
    // The items that were passed in are not changed.
    expect(calls(first)[0]!.status).toBe("pending");
    expect(await fillPendingFromNextTurn(filled, next)).toBeNull();
  });

  const brokenAgy = (seq: number, ex: string): CaptureRow[] => {
    const req = httpRequest("/v1internal:streamGenerateContent?alt=sse", null, { "content-encoding": "gzip" }, gzipSync(Buffer.from("{not json")));
    return [{ seq, t: T + seq, kind: "req", ex, tool: "agy", raw: req.toString("base64") }];
  };

  it("an unreadable request gives one error item and the valid main request of the turn is still read", async () => {
    const main = [human("list files"), agyContent("model", fcall("ls", {})), agyContent("user", fresp("ls", { output: "a.txt" }))];
    const rows = [...agyRows(1, "e1", main, [chunk({ text: "Found a.txt." })]), ...brokenAgy(3, "e2")];
    const out = await buildTimeline("agy", rows, ctx);
    expect(shape(out.items)).toEqual(["error:unreadable:unreadable request", "user_message:list files", "tool_call:ls:ok", "assistant_message:Found a.txt."]);
    expect(out.items[0]!.id.startsWith("s3.")).toBe(true);
    expect(out.failed).toBe(1);
  });

  it("a model request with corrupt gzip gives one error item, and a corrupt non-model request is skipped", async () => {
    const corrupt = (path: string) => httpRequest(path, null, { "content-encoding": "gzip" }, gzipSync(Buffer.from("{}")).subarray(0, 8));
    const main = [human("list files"), agyContent("model", fcall("ls", {})), agyContent("user", fresp("ls", { output: "a.txt" }))];
    const rows: CaptureRow[] = [
      ...agyRows(1, "e1", main, [chunk({ text: "Found a.txt." })]),
      { seq: 3, t: T + 3, kind: "req", ex: "e2", tool: "agy", raw: corrupt("/v1internal:streamGenerateContent?alt=sse").toString("base64") },
      { seq: 4, t: T + 4, kind: "req", ex: "e3", tool: "agy", raw: corrupt("/v1internal:loadCodeAssist").toString("base64") },
    ];
    const out = await buildTimeline("agy", rows, ctx);
    expect(shape(out.items)).toEqual(["error:unreadable:unreadable request", "user_message:list files", "tool_call:ls:ok", "assistant_message:Found a.txt."]);
    expect(out.items[0]!.id.startsWith("s3.")).toBe(true);
    expect(out.failed).toBe(1);
  });

  it("an unreadable request in the next turn does not stop the results of the turn before from being filled", async () => {
    const first = (await buildTimeline("agy", agyRows(1, "e1", [human("read it")], [chunk(fcall("read", { path: "x" }))]), ctx)).items;
    const next = [...brokenAgy(10, "e2"), ...agyRows(11, "e3", [human("read it"), agyContent("model", fcall("read", { path: "x" })), agyContent("user", fresp("read", { output: "content" })), human("thanks")], [chunk({ text: "welcome" })])];
    expect(calls((await fillPendingFromNextTurn(first, next))!)[0]).toMatchObject({ status: "ok", result: "content" });
  });

  it("two pending calls of the same name take the results of the next turn in order", async () => {
    const first = (await buildTimeline("agy", agyRows(1, "e1", [human("two")], [chunk(fcall("read", { n: 1 }), fcall("read", { n: 2 }))]), ctx)).items;
    const history = [human("two"), agyContent("model", fcall("read", { n: 1 }), fcall("read", { n: 2 })), agyContent("user", fresp("read", { output: "one" }), fresp("read", { error: "two failed" })), human("next")];
    const filled = (await fillPendingFromNextTurn(first, agyRows(10, "e2", history, [chunk({ text: "ok" })])))!;
    expect(calls(filled).map((c) => [c.status, c.result ?? c.error])).toEqual([["ok", "one"], ["failed", "two failed"]]);
  });
});

describe("what the human typed", () => {
  const pixels = "A".repeat(400);

  it("an attachment adds no text to a claude message, and the row stays whole", async () => {
    const content = [{ type: "image", source: { type: "base64", media_type: "image/png", data: pixels } }, { type: "text", text: "what is in this picture?" }, { type: "document", source: { type: "base64", media_type: "application/pdf", data: "QUJD" } }];
    const { items } = await buildTimeline("claude", claudeRows(1, "e1", [{ role: "user", content }], [{ type: "text", text: "A cat." }]), ctx);
    expect(shape(items)).toEqual(["user_message:what is in this picture?", "assistant_message:A cat."]);
    expect(JSON.stringify(items)).not.toContain(pixels);
  });

  it("an attachment adds no text to a codex message, and the injected block comes out", async () => {
    const input = { type: "message", role: "user", content: [{ type: "input_image", image_url: `data:image/png;base64,${pixels}` }, { type: "input_text", text: `look at this\n${RECALL}` }] };
    const { items } = await buildTimeline("codex", socketRows(1, [{ c2s: create(input), s2c: answerEvents("Nice.") }]), { injected: RECALL, startSeq: 0 });
    expect(shape(items)).toEqual(["user_message:look at this", "assistant_message:Nice."]);
    expect(JSON.stringify(items)).not.toContain(pixels);
  });

  it("an attachment adds no text to an agy message, and the injected block comes out", async () => {
    const contents = [agyContent("user", { inlineData: { mimeType: "image/png", data: pixels } }, { text: `what is this?\n${RECALL}` })];
    const { items } = await buildTimeline("agy", agyRows(1, "e1", contents, [chunk({ text: "A pelican." })]), { injected: RECALL, startSeq: 0 });
    expect(shape(items)).toEqual(["user_message:what is this?", "assistant_message:A pelican."]);
    expect(JSON.stringify(items)).not.toContain(pixels);
  });

  it("codex text is taken as sent, not cleaned like a claude message", async () => {
    const input = [userItem("first"), { type: "message", role: "assistant", content: [{ type: "output_text", text: "a" }] }, userItem("<system-reminder>kept as sent</system-reminder> second")];
    const { items } = await buildTimeline("codex", socketRows(1, [{ c2s: create(...input), s2c: answerEvents("ok") }]), ctx);
    expect(items[0]).toMatchObject({ type: "user_message", text: "<system-reminder>kept as sent</system-reminder> second" });
  });

  it("agy accepts the Gemini shape, with contents at the top of the body", async () => {
    const req = httpRequest("/v1beta/models/x:streamGenerateContent", { contents: [{ role: "user", parts: [{ text: "plain question" }] }] });
    const rows: CaptureRow[] = [
      { seq: 1, t: T, kind: "req", ex: "g1", tool: "agy", raw: req.toString("base64") },
      { seq: 2, t: T, kind: "res", ex: "g1", tool: "agy", raw: httpResponse(200, sse(chunk({ text: "ok" }))).toString("base64") },
    ];
    expect(shape((await buildTimeline("agy", rows, ctx)).items)).toEqual(["user_message:plain question", "assistant_message:ok"]);
  });

  it("other calls of each tool give nothing", async () => {
    const other = (path: string, tool: "claude" | "codex" | "agy"): CaptureRow[] => [
      { seq: 1, t: T, kind: "req", ex: "o1", tool, raw: httpRequest(path, { events: [] }).toString("base64") },
      { seq: 2, t: T, kind: "res", ex: "o1", tool, raw: httpResponse(200, "{}", { type: "application/json" }).toString("base64") },
    ];
    expect((await buildTimeline("claude", other("/api/event_logging/v2/batch", "claude"), ctx)).items).toEqual([]);
    expect((await buildTimeline("codex", other("/backend-api/wham/accounts/check", "codex"), ctx)).items).toEqual([]);
    expect((await buildTimeline("agy", other("/v1internal:loadCodeAssist", "agy"), ctx)).items).toEqual([]);
  });
});

describe("building a timeline", () => {
  it("rebuilding a timeline gives the same ids", async () => {
    const rows = [
      ...claudeRows(1, "e1", [userText("list the files")], [{ type: "thinking", thinking: "hm" }, { type: "tool_use", id: "tu1", name: "Bash", input: {} }]),
      ...claudeRows(3, "e2", [userText("list the files"), toolUse("tu1", "Bash", {}), toolResult("tu1", "a")], [{ type: "text", text: "done" }]),
    ];
    const a = (await buildTimeline("claude", rows, ctx)).items;
    expect((await buildTimeline("claude", rows, ctx)).items).toEqual(a);
    expect(new Set(a.map((i) => i.id)).size).toBe(a.length);
  });
});

// A large turn has many large exchanges. Without a pause between them, nothing else of the process runs until the whole turn is read.
describe("other work during a build", () => {
  /** How many turns of the event loop other work gets while `run` is in progress. */
  async function turnsOfOtherWork(run: () => unknown): Promise<number> {
    let turns = 0;
    let running = true;
    const tick = () => void (running && (turns++, setImmediate(tick)));
    setImmediate(tick);
    await run();
    running = false;
    return turns;
  }
  const codexHttpRows = (seq: number, ex: string, question: string): CaptureRow[] => [
    { seq, t: T, kind: "req", ex, tool: "codex", raw: httpRequest("/backend-api/codex/responses", { model: "gpt", input: [userItem(question)] }).toString("base64") },
    { seq: seq + 1, t: T, kind: "res", ex, tool: "codex", raw: httpResponse(200, sse(...answerEvents("ok"))).toString("base64") },
  ];
  const agyExchanges = (from: number) => [0, 2, 4].flatMap((n) => agyRows(from + n, `e${from + n}`, [human("read it")], [chunk(fcall("read", { path: "x" }))]));

  it.each([
    ["claude", "claude", () => [1, 3, 5].flatMap((n) => claudeRows(n, `e${n}`, [userText(`q${n}`)], [{ type: "text", text: "ok" }]))],
    ["codex over HTTP", "codex", () => [1, 3, 5].flatMap((n) => codexHttpRows(n, `h${n}`, `q${n}`))],
    ["one codex socket with decoded messages", "codex", () => socketRows(1, [1, 2, 3].map((n) => ({ c2s: create(userItem(`q${n}`)), s2c: answerEvents("ok") })))],
    ["agy", "agy", () => agyExchanges(1)],
  ] as const)("runs between two exchanges: %s", async (_what, tool, rows) => {
    const input = rows();
    expect(await turnsOfOtherWork(() => buildTimeline(tool, input, ctx))).toBeGreaterThanOrEqual(2);
  });

  it("runs before each stored response that the search for the producer of an answer reads: agy", async () => {
    const contents: unknown[] = [human("list")];
    const rows: CaptureRow[] = [];
    for (const n of [1, 3, 5]) {
      rows.push(...agyRows(n, `e${n}`, [...contents], [chunk(fcall("ls", { n }))]));
      contents.push(agyContent("model", fcall("ls", { n })), agyContent("user", fresp("ls", { output: "a" })));
    }
    rows.push(...agyRows(7, "e7", contents, [chunk({ text: "Done." })]));
    let items: TimelineItem[] = [];
    const turns = await turnsOfOtherWork(async () => ({ items } = await buildTimeline("agy", rows, ctx)));
    // Each answer is on the row of its own response, so the search read all three of them.
    expect(calls(items).map((i) => i.id)).toEqual(["s2.0", "s4.0", "s6.0"]);
    // Three pauses between the four requests and one before each of the three responses.
    expect(turns).toBeGreaterThanOrEqual(6);
  });

  it("runs between two requests of the turn that fills the pending calls", async () => {
    const first = (await buildTimeline("agy", agyRows(1, "e1", [human("read it")], [chunk(fcall("read", { path: "x" }))]), ctx)).items;
    const next = agyExchanges(10);
    expect(await turnsOfOtherWork(() => fillPendingFromNextTurn(first, next))).toBeGreaterThanOrEqual(2);
  });
});

// ── requests whose body cannot be read ───────────────────────────────────────────────────────────

describe.each([
  ["zstd", zstdCompressSync],
  ["gzip", gzipSync],
])("a %s request whose body cannot be read", (encoding, pack) => {
  const request = (path: string, headers: Record<string, string>, body: Buffer) => httpRequest(path, null, { ...headers, "content-encoding": encoding }, body);
  const cutBody = (path: string, headers: Record<string, string> = {}) => request(path, headers, pack(Buffer.from("{}")).subarray(0, 8));
  /** The start line and the headers are there, the blank line that ends them is not. */
  const cutHead = (path: string) => cutBody(path).subarray(0, cutBody(path).indexOf("\r\n\r\n"));
  const bad = (tool: "claude" | "codex", raw: Buffer): CaptureRow => ({ seq: 1, t: T, kind: "req", ex: "bad", tool, raw: raw.toString("base64") });
  const items = (failed: number, question: string, answer: string) => [...(failed ? ["error:unreadable:unreadable request"] : []), `user_message:${question}`, `assistant_message:${answer}`];

  const messages = "/v1/messages?beta=true";
  it.each([
    ["a main call", cutBody(messages, { "x-claude-code-request-class": "main" }), 1],
    ["a call with no class header", cutBody(messages), 1],
    ["a call of a subagent", cutBody(messages, { "x-claude-code-agent-id": "a1" }), 0],
    ["a title call", cutBody(messages, { "x-claude-code-request-class": "title" }), 0],
    ["a compaction call", cutBody(messages, { "x-claude-code-request-class": "compaction" }), 0],
    ["a request whose header block is cut", cutHead(messages), 0],
    ["a main call whose bytes are plain text under a packing header", request(messages, {}, Buffer.from(JSON.stringify({ messages: [userText("never read")] }))), 1],
  ])("of Claude Code: %s", async (_case, raw, failed) => {
    const out = await buildTimeline("claude", [bad("claude", raw), ...claudeRows(2, "ok", [userText("hi")], [{ type: "text", text: "hello" }])], ctx);
    expect([shape(out.items), out.failed]).toEqual([items(failed, "hi", "hello"), failed]);
  });

  const responses = "/backend-api/codex/responses";
  it.each([
    ["a model call", cutBody(responses), 1],
    ["a memory call, by its header", cutBody(responses, { "x-openai-memgen-request": "true" }), 0],
    ["a title thread, by its header", cutBody(responses, { "x-codex-turn-metadata": JSON.stringify({ thread_source: "thread_title" }) }), 0],
    ["a memory call whose text is not JSON", request(responses, { "x-openai-memgen-request": "true" }, pack(Buffer.from("{"))), 0],
    ["a request whose header block is cut", cutHead(responses), 0],
  ])("of Codex: %s", async (_case, raw, failed) => {
    const good: CaptureRow[] = [
      { seq: 2, t: T, kind: "req", ex: "ok", tool: "codex", raw: httpRequest(responses, { model: "gpt", input: [userItem("hello after")] }).toString("base64") },
      { seq: 3, t: T, kind: "res", ex: "ok", tool: "codex", raw: httpResponse(200, sse(...answerEvents("Hi there."))).toString("base64") },
    ];
    const out = await buildTimeline("codex", [bad("codex", raw), ...good], ctx);
    expect([shape(out.items), out.failed]).toEqual([items(failed, "hello after", "Hi there."), failed]);
  });
});

/**
 * One captured turn of each tool, with a history that repeats earlier answers, a helper call of the tool, a tool loop, a system
 * message, a failed request and a last answer whose stream is cut. Each turn holds three model calls: a system message and an
 * error are no answer of the model. Antigravity turns are counted too low today; see its test.
 */

import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import type { CaptureRow } from "../device-capture/service.js";
import { httpRequest, httpResponse, sse } from "../device-capture/test-support.js";
import { IDLE_MS, T0, assistantText, batch, claudeCall, mark, setup, toolResult, toolUse, userText } from "./test-support.js";
import { modelCalls, type SessionItem } from "./worker.js";

const open: (() => void)[] = [];
afterEach(() => {
  for (const close of open.splice(0)) close();
});

/** The items that a run of the turn gets. */
async function itemsOf(tool: "claude" | "codex" | "agy", rows: CaptureRow[]): Promise<SessionItem[]> {
  const h = setup();
  const worker = h.start();
  open.push(() => (worker.stop(), h.cleanup()));
  await h.ingest(batch("b1", 1, rows.length, rows, [mark("t1", "ag1", rows.length, { tool })]));
  h.clock.now = T0 + 1000 + IDLE_MS;
  await worker.runDue();
  return h.runs[0]!.teams[0]!.items;
}

const kinds = (items: SessionItem[]) => items.map((i) => i.type);
/** The rows of everything but the human's messages: what the count would be with system messages and errors in it. */
const rowsWithNotices = (items: SessionItem[]) => new Set(items.filter((i) => i.type !== "user_message").map((i) => i.call)).size;

/** A request and its reply as three rows from `seq`. */
function exchange(tool: "codex" | "agy", seq: number, req: Buffer, reply: string, status = 200): CaptureRow[] {
  const ex = `${tool}-${seq}`;
  return [
    { seq, t: T0, kind: "open", ex, tool, agent: "ag1" },
    { seq: seq + 1, t: T0, kind: "req", ex, tool, agent: "ag1", pid: null, raw: req.toString("base64") },
    { seq: seq + 2, t: T0 + 5, kind: "res", ex, tool, agent: "ag1", pid: null, status, raw: httpResponse(status, reply).toString("base64") },
  ];
}

describe("the number of model calls of a captured turn", () => {
  it("counts a Claude turn without the requests of its subagents and helper calls", async () => {
    const history = [userText("an earlier question"), assistantText("an earlier answer"), userText("now fix the build")];
    const first = [...history, toolUse("c1"), toolResult("c1"), { role: "system", content: "the tool list changed" }];
    const second = [...history, toolUse("c1"), toolResult("c1"), toolUse("c2"), toolResult("c2")];
    const rows = [
      ...claudeCall(1, "ag1", history, { thinking: "plan the fix", tool: { id: "c1", name: "Bash", input: { command: "ls" } } }),
      ...claudeCall(4, "ag1", first, { status: 529 }),
      ...claudeCall(7, "ag1", first, { tool: { id: "c2", name: "Bash", input: { command: "make" } } }),
      ...claudeCall(10, "ag1", [userText("look at the logs")], { text: "The logs are clean.", tool: { id: "s1", name: "Bash", input: {} } }, { "x-claude-code-agent-id": "sub-1" }),
      ...claudeCall(13, "ag1", [userText("name this session")], { text: "Build fix" }, { "x-claude-code-request-class": "auxiliary" }),
      ...claudeCall(16, "ag1", second, { text: "The build passes now", cut: true }),
    ];
    const items = await itemsOf("claude", rows);
    expect(kinds(items)).toEqual(["user_message", "reasoning", "tool_call", "system_message", "error", "system_message", "tool_call", "assistant_message"]);
    expect(modelCalls(items)).toBe(3);
    expect(rowsWithNotices(items)).toBeGreaterThan(3);
  });

  it("counts a Codex turn without its memory helper call", async () => {
    const user = (text: string) => ({ type: "message", role: "user", content: [{ type: "input_text", text }] });
    const assistant = (text: string) => ({ type: "message", role: "assistant", content: [{ type: "output_text", text }] });
    const call = (id: string) => ({ type: "function_call", call_id: id, name: "shell", arguments: '{"cmd":"ls"}' });
    const output = (id: string) => ({ type: "function_call_output", call_id: id, output: "ok" });
    const done = (item: unknown) => ({ type: "response.output_item.done", item });
    const created = { type: "response.created", response: { id: "r" } };
    const completed = { type: "response.completed", response: { id: "r" } };
    const request = (input: unknown[], headers: Record<string, string> = {}) => httpRequest("/backend-api/codex/responses", { model: "gpt", input }, headers);
    const system = { type: "message", role: "developer", content: [{ type: "input_text", text: "the sandbox mode changed" }] };
    const history = [system, user("an earlier question"), assistant("an earlier answer"), user("now fix the build")];
    const first = [...history, call("c1"), output("c1"), system];
    const second = [...first, call("c2"), output("c2")];
    const rows = [
      ...exchange("codex", 1, request(history), sse(created, done(call("c1")), completed)),
      ...exchange("codex", 4, request(first), '{"error":{"message":"overloaded"}}', 529),
      ...exchange("codex", 7, request(first), sse(created, done({ type: "reasoning", summary: [{ type: "summary_text", text: "check again" }] }), done(call("c2")), completed)),
      ...exchange("codex", 10, request([user("what should be remembered?")], { "x-openai-memgen-request": "true" }), sse(created, done(assistant("Nothing.")), completed)),
      ...exchange("codex", 13, request(second), sse(created, done(assistant("The build passes now")))),
    ];
    const items = await itemsOf("codex", rows);
    expect(kinds(items)).toEqual(["user_message", "tool_call", "error", "reasoning", "tool_call", "assistant_message"]);
    expect(modelCalls(items)).toBe(3);
    expect(rowsWithNotices(items)).toBeGreaterThan(3);
  });

  // The Antigravity timeline gives every history item of a turn the row of one request, so this turn counts 1 of its 3 model
  // calls, and an Antigravity session rarely reaches the size that gives a suggestion. When the timeline keeps the row of
  // each answer, this turn counts 3.
  it("counts the model calls of an Antigravity turn as master builds them today", async () => {
    const human = (text: string) => ({ role: "user", parts: [{ text: `<USER_REQUEST>\n${text}\n</USER_REQUEST>` }] });
    const model = (...parts: unknown[]) => ({ role: "model", parts });
    const call = (id: string) => ({ functionCall: { name: "run_command", args: { CommandLine: "ls" }, id } });
    const result = (id: string) => ({ role: "user", parts: [{ functionResponse: { name: "run_command", response: { output: "ok" }, id } }] });
    const reply = (...parts: unknown[]) => sse({ response: { candidates: [{ content: { role: "model", parts } }] } });
    const request = (contents: unknown[]) =>
      httpRequest("/v1internal:streamGenerateContent?alt=sse", null, { "content-encoding": "gzip" }, gzipSync(Buffer.from(JSON.stringify({ project: "p", request: { contents } }))));
    const history = [human("an earlier question"), model({ text: "an earlier answer" }), human("now fix the build")];
    const first = [...history, model(call("c1")), result("c1")];
    const second = [...first, model({ text: "check again", thought: true }, call("c2")), result("c2")];
    const notice = { role: "user", parts: [{ text: "The following is a <SYSTEM_MESSAGE> your background tasks were stopped" }] };
    const third = [...second, model({ text: "The build passes now" }), notice];
    const rows = [
      ...exchange("agy", 1, request(history), reply(call("c1"))),
      ...exchange("agy", 4, request(first), reply({ text: "check again", thought: true }, call("c2"))),
      ...exchange("agy", 7, request([human("name this session")]), reply({ text: "Build fix" })),
      ...exchange("agy", 10, request(second), `${reply({ text: "The build passes now" })}data: {"response":{"candid`),
      ...exchange("agy", 13, request(third), '{"error":{"code":500}}', 500),
    ];
    const items = await itemsOf("agy", rows);
    expect(kinds(items)).toEqual(["user_message", "tool_call", "reasoning", "tool_call", "assistant_message", "system_message", "error"]);
    expect(modelCalls(items)).toBe(1);
    // The failed request has a row of its own and adds nothing to the count.
    expect(rowsWithNotices(items)).toBe(2);
  });
});

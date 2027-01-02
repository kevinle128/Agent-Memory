/** The packet of a use over the calls of a turn that stand in a conversation: the new records of Langfuse. */
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { langfuseStandIn, storedOf, type Stored } from "../device-capture/conversation-test-support.js";
import { callRecordId, turnSpans, turnTraceId } from "../device-capture/langfuse-trace.js";
import { AGENT, batch, DEV, mark, rig, T0 } from "../device-capture/sessions-test-support.js";
import type { CaptureRow, StoredSkillLoad } from "../device-capture/store.js";
import { httpRequest, httpResponse, sessionTurnsOfTeam, sse } from "../device-capture/test-support.js";
import type { SessionItem } from "../skill-suggestions/worker.js";
import { judging, skillCall, teamLangfuse } from "./test-support.js";
import { buildUsePacket, type UsePacket } from "./use-packet.js";

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanup.splice(0).reverse()) await c();
});

const MINUTE = 60_000;
type Block = Record<string, unknown>;
type Tool = "claude" | "codex" | "agy";
interface Call {
  t?: number;
  headers?: Record<string, string>;
  messages?: unknown[];
  reply?: unknown[];
  input?: unknown;
  output?: unknown[];
  contents?: unknown;
}
/** The session id of the harness, which is not the one of the turn mark. */
const SESSION: Record<Tool, Record<string, string>> = { claude: { "x-claude-code-session-id": "s-1" }, codex: { "session-id": "s-1" }, agy: {} };

function rowsOf(tool: Tool, calls: Call[]): CaptureRow[] {
  return calls.flatMap((x, i) => {
    const headers = { ...SESSION[tool], ...x.headers };
    let req: Buffer;
    let res: Buffer;
    if (tool === "claude") {
      req = httpRequest("/v1/messages?beta=true", { model: "m", max_tokens: 4096, messages: x.messages }, headers);
      res = httpResponse(200, JSON.stringify({ content: x.reply }), { type: "application/json" });
    } else if (tool === "codex") {
      req = httpRequest("/backend-api/codex/responses", { model: "gpt", input: x.input }, headers);
      res = httpResponse(200, sse(...x.output!.map((item) => ({ type: "response.output_item.done", item })), { type: "response.completed", response: { id: "r" } }));
    } else {
      req = httpRequest("/v1internal:streamGenerateContent?alt=sse", { request: { contents: x.contents } });
      res = httpResponse(200, sse({ response: { candidates: [{ content: { role: "model", parts: x.reply } }] } }));
    }
    const t = x.t ?? T0 + i * 10;
    const row = { ex: `e${i}`, tool, agent: AGENT, pid: null };
    return [
      { ...row, seq: i * 2 + 1, t, kind: "req", raw: req.toString("base64") },
      { ...row, seq: i * 2 + 2, t: t + 5, kind: "res", status: 200, raw: res.toString("base64") },
    ] as CaptureRow[];
  });
}

/** One captured turn, with the conversations and their export on unless said, and the Langfuse that took what was sent. */
async function captured(calls: Call[], o: { tool?: Tool; conversations?: boolean; exported?: boolean } = {}) {
  const { tool = "claude", conversations = true, exported = true } = o;
  const { records, state, server, sender, connection } = await langfuseStandIn();
  const h = rig();
  cleanup.push(() => server.close(), () => h.remove());
  h.sender = sender;
  h.connection = connection;
  h.open(true, conversations ? { conversations: true, conversationExport: exported } : {});
  h.store.enableSkillLoads(T0 - 1000);
  const rows = rowsOf(tool, calls);
  const last = Math.max(...rows.map((r) => r.t));
  h.now = last + 1000;
  await h.send(batch(rows, [{ ...mark("t1", rows.length), tool, ended_at: last + 100 }]));
  h.now = last + 31 * MINUTE;
  await h.service.exportPass();

  const turn = h.store.turnsOf(DEV.userId, 1, 0, { turnId: "t1" })[0]!;
  const loads = h.store.skillLoadsOfSession(DEV.userId, "team-1", "session-1", await sessionTurnsOfTeam(h.store, DEV.userId, "team-1", "session-1"));
  const stream = `${turn.deviceId}/${turn.streamId}`;
  const items: SessionItem[] = h.store.itemsOf(turn).map((item) => ({ ...item, call: `${stream}/${item.id.split(".")[0]}`, key: `${stream}/${item.id}`, turn: turn.turnId }));
  return { h, turn, loads, items, rows: await h.store.rowsOfTurn(turn, turn.startSeq), records, state, server, connection };
}
type Captured = Awaited<ReturnType<typeof captured>>;

const build = (c: Captured, use: StoredSkillLoad, over: Partial<Parameters<typeof buildUsePacket>[0]> = {}) =>
  buildUsePacket({ use, items: c.items, loads: c.loads, rowsForTurn: async () => c.rows, turnCalls: (t) => c.h.store.turnCalls(t), langfuse: null, ...over });
const fromLangfuse = (c: Captured, use: StoredSkillLoad, over: Partial<Parameters<typeof buildUsePacket>[0]> = {}) =>
  build(c, use, { rowsForTurn: async () => [], langfuse: c.connection, ...over });

function made(p: UsePacket) {
  if (p.state !== "packet") throw new Error(`no packet: ${p.state} ${p.reason}`);
  return p;
}

const bodyText = (name: string, text = "- one") => `Base directory for this skill: /work/skills/${name}\n\n${text}`;

/** One turn of `count` tool calls; the request of call `n` carries the body of the skill that `skills` names at `n`. */
function chat(count: number, skills: Record<number, string>, compactAfter = 0): Call[] {
  let messages: unknown[] = [{ role: "user", content: [{ type: "text", text: "go" }] }];
  const calls: Call[] = [];
  for (let n = 1; n <= count; n++) {
    const id = `c${n}`;
    const skill = skills[n + 1];
    const block: Block = skill ? { type: "tool_use", id, name: "Skill", input: { skill } } : { type: "tool_use", id, name: "Bash", input: { command: `echo ${n}` } };
    const reply = n === count ? [{ type: "text", text: "done" }] : [block];
    calls.push({ messages: [...messages], reply });
    messages.push({ role: "assistant", content: reply });
    messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: id, content: `out ${n}` }, ...(skill ? [{ type: "text", text: bodyText(skill) }] : [])] });
    if (n === compactAfter) messages = [{ role: "user", content: [{ type: "text", text: "a summary of the work so far" }] }];
  }
  return calls;
}

const sample = (name: string) => JSON.parse(readFileSync(new URL(`../device-capture/__fixtures__/skill-loads-${name}.json`, import.meta.url), "utf8")) as { tool: Tool; exchanges: Call[] };

describe("the packet of a use is the same from the rows, from the pieces and from Langfuse", () => {
  it.each(["claude", "claude-bash", "claude-body", "codex", "agy", "fork", "resume", "subagent"])("the recorded sample %s", async (name) => {
    const { tool, exchanges } = sample(name);
    const old = await captured(exchanges, { tool, conversations: false });
    const now = await captured(exchanges, { tool });
    // A sample with a session id and a main agent stands in a conversation, so the new form is what is read.
    if (tool !== "agy" && name !== "subagent") expect(now.h.store.turnCalls(now.turn).length).toBe(exchanges.length);
    // The calls of a subagent stand in a conversation too, and are taken out of the list of the judge.
    if (name === "subagent") expect([now.h.store.anyInConversations([turnTraceId(now.turn)]), now.h.store.turnCalls(now.turn)]).toEqual([true, []]);
    expect(now.loads.map((l) => l.load.itemKey)).toEqual(old.loads.map((l) => l.load.itemKey));
    for (const [i, use] of old.loads.entries()) {
      const want = await build(old, use);
      expect(await build(now, now.loads[i]!)).toEqual(want);
      expect(await fromLangfuse(now, now.loads[i]!)).toEqual(want);
    }
  });

  it("call 40 of a turn of 92 calls, whose chat is compacted later", async () => {
    const calls = chat(92, { 40: "notes" }, 60);
    const old = await captured(calls, { conversations: false });
    const now = await captured(calls);
    expect(now.h.store.turnCalls(now.turn)).toHaveLength(92);
    expect(made(await fromLangfuse(now, now.loads[0]!))).toEqual(await build(old, old.loads[0]!));
  });

  it("a skill that is loaded 28 hours after the first call of its turn, asked from the start of the conversation", async () => {
    const calls = chat(2, { 2: "notes" });
    calls[1]!.t = T0 + 28 * 60 * MINUTE;
    const c = await captured(calls);
    c.server.requests.length = 0;
    expect(made(await fromLangfuse(c, c.loads[0]!))).toEqual(await build(c, c.loads[0]!));
    const lists = c.server.requests.filter((r) => !r.query.has("filter"));
    expect(lists.map((r) => r.query.get("fromStartTime"))).toEqual([new Date(T0).toISOString()]);
    // The list is asked by the trace of the turn alone.
    for (const r of c.server.requests) expect([r.query.get("sessionId"), r.query.get("userId")]).toEqual([null, null]);
  });

  it("reads the conversation once for five loads", async () => {
    const c = await captured(chat(7, { 2: "a", 3: "b", 4: "c", 5: "d", 6: "e" }));
    expect(c.loads).toHaveLength(5);
    c.server.requests.length = 0;
    made(await fromLangfuse(c, c.loads[4]!));
    const spans = new Set([...c.records.values()].filter((r) => r.type === "span" && r.metadata.cursor).map((r) => r.id));
    const reads = c.server.requests.filter((r) => r.query.has("filter") && spans.has(JSON.parse(r.query.get("filter")!)[0].value));
    expect(reads).toHaveLength(1);
  });

  it("keeps a call of another team out of the list", async () => {
    const c = await captured(chat(2, { 2: "notes" }));
    expect(c.h.store.turnCalls(c.turn)).toHaveLength(2);
    expect(c.h.store.turnCalls({ ...c.turn, teamId: "team-2" })).toEqual([]);
  });
});

/** A turn of three calls, the second of which carries the body; the records of its calls and of its conversation. */
async function three() {
  const c = await captured(chat(3, { 2: "notes" }));
  const calls = [...c.records.values()].filter((r) => r.metadata.call !== undefined).sort((a, b) => Number(a.metadata.call) - Number(b.metadata.call));
  const conversation = [...c.records.values()].find((r) => r.metadata.cursor !== undefined)!;
  expect(calls).toHaveLength(3);
  const change = (record: Stored, to: Partial<Stored>) => c.records.set(record.id, { ...record, ...to });
  return { c, use: c.loads[0]!, calls, conversation, change };
}

const NOT_READY = { state: "wait", reason: "conversation_not_ready" };
const NO_TEXT = { state: "unjudgeable", reason: "no_skill_text" };

describe("a turn whose records are not all there", () => {
  it("gives its packet when the call with the body is whole and another one is gone", async () => {
    const { c, use, calls } = await three();
    const want = await build(c, use);
    c.records.delete(calls[0]!.id);
    expect(await fromLangfuse(c, use)).toEqual(want);
  });

  it.each<[string, (t: Awaited<ReturnType<typeof three>>) => unknown]>([
    ["the call with the body is gone", (t) => t.c.records.delete(t.calls[1]!.id)],
    ["the conversation is gone", (t) => t.c.records.delete(t.conversation.id)],
    ["the conversation does not reach the call", (t) => t.change(t.conversation, { metadata: { cursor: "1" } })],
    ["the text of the conversation is another one", (t) => t.change(t.conversation, { input: t.conversation.input!.replace("- one", "- two") })],
    ["the list of ranges is cut", (t) => t.change(t.calls[1]!, { input: t.calls[1]!.input!.slice(0, -3) })],
  ])("waits, and says nothing final, when %s", async (_name, damage) => {
    const t = await three();
    damage(t);
    expect(await fromLangfuse(t.c, t.use)).toEqual(NOT_READY);
  });

  it("has no text only when every call is read and none holds it", async () => {
    const { c, use, calls } = await three();
    const other = { ...use, load: { ...use.load, sha256: "0".repeat(64) } };
    expect(await fromLangfuse(c, other, { loads: [other] })).toEqual(NO_TEXT);
    c.records.delete(calls[0]!.id);
    expect(await fromLangfuse(c, other, { loads: [other] })).toEqual(NOT_READY);
  });
});

describe("a turn with a compaction call of Claude Code", () => {
  it("waits for the record of that call before it says that no call holds the text", async () => {
    const calls = chat(2, { 2: "notes" });
    const before = calls[1]!;
    const messages = [...before.messages!, { role: "assistant", content: before.reply }, { role: "user", content: "write a summary" }];
    calls.push({ headers: { "x-claude-code-request-class": "compaction" }, messages, reply: [{ type: "text", text: "a summary of the work" }] });
    const c = await captured(calls);
    const use = c.loads[0]!;
    const other = { ...use, load: { ...use.load, sha256: "0".repeat(64) } };
    expect(await fromLangfuse(c, other, { loads: [other] })).toEqual(NO_TEXT);
    const record = [...c.records.values()].find((r) => r.type === "generation" && r.output?.includes("a summary of the work"))!;
    c.records.delete(record.id);
    expect(await fromLangfuse(c, other, { loads: [other] })).toEqual(NOT_READY);
  });
});

/** The second call of the turn of `three`, as the export of the old form sends it. */
async function oldForm(c: Captured, ex: string): Promise<Stored> {
  const groups = new Map<string, CaptureRow[]>();
  for (const r of c.rows) (groups.get(r.ex!) ?? groups.set(r.ex!, []).get(r.ex!)!).push(r);
  for await (const { json, root } of turnSpans(c.turn, [...groups.values()])) {
    const record = storedOf(JSON.parse(json));
    if (!root && record.input!.includes(ex)) return record;
  }
  throw new Error("no such call");
}

describe("a turn with records of both forms", () => {
  it("gives the text that only its old record holds", async () => {
    const { c, use, calls } = await three();
    const want = await build(c, use);
    const old = await oldForm(c, "Base directory");
    c.records.delete(calls[1]!.id);
    c.records.set(old.id, old);
    expect(await fromLangfuse(c, use)).toEqual(want);
  });

  it("reads the new record of a call that has both", async () => {
    const { c, use, calls } = await three();
    const want = await build(c, use);
    const old = await oldForm(c, "Base directory");
    // Two texts that both fit the load give no text: so a packet shows that one record was read.
    c.records.set(old.id, { ...old, input: old.input!.replace("- one", "- one\\n\\nARGUMENTS: other") });
    expect(old.id).toBe(calls[1]!.metadata.exchange);
    expect(await fromLangfuse(c, use)).toEqual(want);
  });
});

/** As after a proof that reached call `proved`, then a start with the export off: the turn goes up whole once. */
async function exportOffAgain(c: Captured, proved: number) {
  c.h.close();
  const db = new DatabaseSync(c.h.sessions);
  db.exec(`UPDATE device_capture_conversations SET langfuse_cursor = ${proved}`);
  db.close();
  c.h.open(true, { conversations: true });
  await c.h.service.exportPass();
  // Of the conversation, Langfuse holds no more than the proved version.
  const conversation = [...c.records.values()].find((r) => r.metadata.cursor !== undefined)!;
  if (proved) c.records.set(conversation.id, { ...conversation, metadata: { cursor: String(proved) } });
  else c.records.delete(conversation.id);
}

describe("the conversations with their export off", () => {
  const noText = (use: StoredSkillLoad) => ({ ...use, load: { ...use.load, sha256: "0".repeat(64) } });
  const alone = (c: Captured, use: StoredSkillLoad) => fromLangfuse(c, use, { loads: [use] });

  it("reads a turn that never went up in the new form as before, also to say that it has no text", async () => {
    const c = await captured(chat(3, { 2: "notes" }), { exported: false });
    expect([c.h.store.callsOfTurn(turnTraceId(c.turn)).length, c.h.store.turnCalls(c.turn)]).toEqual([3, []]);
    expect(await alone(c, c.loads[0]!)).toEqual(await build(c, c.loads[0]!));
    expect(await alone(c, noText(c.loads[0]!))).toEqual(NO_TEXT);
  });

  it("reads the proved calls of a turn in the new form and its later calls in the old form", async () => {
    const c = await captured(chat(3, { 2: "first", 3: "second" }));
    const [first, second] = c.loads as [StoredSkillLoad, StoredSkillLoad];
    const want = await Promise.all([first, second].map((use) => build(c, use, { loads: [use] })));
    await exportOffAgain(c, 2);
    expect(c.h.store.turnCalls(c.turn).map((x) => x.n)).toEqual([2, 1]);
    // The record of the new form of a call names its record of the old form.
    const oldId = c.records.get(callRecordId(turnTraceId(c.turn), 3))!.metadata.exchange!;
    expect(c.records.has(oldId)).toBe(true);

    expect(await alone(c, second)).toEqual(want[1]);
    expect(await alone(c, noText(first))).toEqual(NO_TEXT);
    c.records.delete(oldId);
    expect(await alone(c, first)).toEqual(want[0]);
  });

  it("reads a turn that was sent in the new form and never proved by its old records", async () => {
    const c = await captured(chat(3, { 2: "notes" }));
    const want = await build(c, c.loads[0]!);
    await exportOffAgain(c, 0);
    expect(c.h.store.turnCalls(c.turn)).toEqual([]);
    expect(await alone(c, c.loads[0]!)).toEqual(want);
    expect(await alone(c, noText(c.loads[0]!))).toEqual(NO_TEXT);
  });

  it("gives the same packet with the sessions file off too, when the request rows are gone", async () => {
    const c = await captured(chat(3, { 2: "notes" }));
    const want = await build(c, c.loads[0]!);
    c.h.now += 31 * MINUTE;
    // The pass that proves what was sent.
    await c.h.service.exportPass();
    c.h.open(true, { conversations: true });
    await c.h.service.exportPass();
    c.h.close();
    const db = new DatabaseSync(c.h.sessions);
    db.exec("DELETE FROM device_capture_rows WHERE kind = 'req'");
    db.close();
    c.h.open(false);
    const turn = c.h.store.turnsOf(DEV.userId, 1, 0, { turnId: "t1" })[0]!;
    const loads = c.h.store.skillLoadsOfSession(DEV.userId, "team-1", "session-1", await sessionTurnsOfTeam(c.h.store, DEV.userId, "team-1", "session-1"));
    expect(await build(c, loads[0]!, { loads, rowsForTurn: (t) => c.h.store.rowsOfTurn(t, t.startSeq), turnCalls: (t) => c.h.store.turnCalls(t), langfuse: c.connection })).toEqual(want);
  });
});

describe("a list of Langfuse that holds a record of another trace", () => {
  it("is not read by the judge for that record, though it holds the same skill text", async () => {
    const c = await captured(chat(3, { 2: "notes" }), { conversations: false });
    const want = await build(c, c.loads[0]!);
    // Two texts that both fit the load give no text: so a packet shows that the other record was not read.
    for (const r of [...c.records.values()].filter((x) => x.type === "generation"))
      c.records.set(`x${r.id}`, { ...r, id: `x${r.id}`, traceId: "0".repeat(32), input: r.input!.replace("- one", "- one\\n\\nARGUMENTS: other") });
    c.state.anyRecord = true;
    expect(await fromLangfuse(c, c.loads[0]!)).toEqual(want);
  });
});

describe("the judge", () => {
  it("makes only the use whose conversation is not complete wait, and stores no judgement for it", async () => {
    const h = judging();
    const lost = await h.turn("write the notes", [skillCall("c1", "notes")]);
    const whole = await h.turn("tune a slow database query", [skillCall("c2", "pages")]);
    await h.due();
    // Both uses need Langfuse, so the second one shows that the team is still asked.
    h.config.rowsGone.add(lost).add(whole);
    const langfuse = await teamLangfuse(h);
    await langfuse.serve([whole]);
    h.config.langfuse.set("team-1", langfuse.connection);
    // The harness of the judge has no conversations: the list of calls stands in for the one that the store keeps.
    vi.spyOn(h.store, "turnCalls").mockImplementation((t) => (t.turnId === lost ? [{ n: 1, seq: 1, startedAt: T0 }] : []));
    await h.pass(0);
    expect(h.rows().map((r) => [r.status, r.reason, r.goal])).toEqual([
      ["waiting", "conversation_not_ready", null],
      ["judged", "", "yes"],
    ]);
    expect(h.source.asked()).toHaveLength(1);
  });
});

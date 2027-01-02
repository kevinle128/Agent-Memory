import assert from "node:assert/strict";
import { ARCHIVE, back, cleanUp, conversations, DAY, MIN, prove, SESSION, standInLangfuse, type Copy } from "./archive-test-support.js";
import { diskObjects, files, type Point } from "./archive-stops-disk.js";
import { rebuild, type Range } from "./conversation.js";
import { callRecordId, turnTraceId } from "./langfuse-trace.js";
import { AGENT, batch, DEV, mark, rig, STREAM } from "./sessions-test-support.js";
import type { CaptureRow } from "./store.js";
import { claudeSse, httpRequest, httpResponse, wsMsgRow, wsOpenRow } from "./test-support.js";

type Call = { rows: CaptureRow[]; seq: number; request: string; answer?: string; lateAfterMove?: { previous?: string }; text: string };
export type Chat = { session?: string; socket: boolean; calls: Call[]; now: number };
export type Core = ReturnType<typeof start>;
export type Remote = Awaited<ReturnType<typeof standInLangfuse>>;
export { back, cleanUp, DAY, standInLangfuse };

export function start(dir: string, chat: Chat, lf: Remote) {
  const h = rig(dir);
  const events = { point: (() => {}) as Point };
  const disk = diskObjects(dir, (...args) => events.point(...args));
  const records = files(dir, "records", new Map<string, Copy>());
  lf.records = records.data;
  lf.bodies.length = lf.requests.length = 0;
  lf.before = undefined;
  lf.down = false;
  const messages = files(dir, "messages", new Map<string, string>());
  h.l0 = messages.data;
  h.connection = lf.connection;
  h.sender = {
    async send(json) {
      const result = await lf.sender.send(json);
      records.save();
      events.point("accepted body");
      return result;
    },
  };
  h.archive = { objects: disk.objects, prefix: "area", move: true, expiry: true };
  h.now = chat.now;
  h.open(true, ARCHIVE);
  const warnings: string[] = [];
  h.service["d"].log.warn = (message) => warnings.push(message);
  return { h, chat, disk, lf, events, records, messages, warnings };
}

function nextCall({ h, chat }: Core, fresh: boolean): Call {
  const first = (h.store.throughSeq(DEV.deviceId, STREAM) ?? 0) + 1;
  const text = ("question " + first + " / ").repeat(80);
  const reply = "reply " + first;
  if (!chat.socket) {
    const body = { model: "m", max_tokens: 100, messages: [{ role: "user", content: text }] };
    const raw = httpRequest("/v1/messages", body, chat.session ? { "x-claude-code-session-id": chat.session } : SESSION).toString("base64");
    const rows: CaptureRow[] = [{ seq: first, t: h.now, kind: "req", ex: "e" + first, tool: "claude", agent: AGENT, pid: null, raw }];
    const answer = chat.calls.length ? claudeSse(reply) : undefined;
    if (answer) rows.push(httpReply(first + 1, rows[0]!, answer));
    return { rows, seq: first, request: JSON.stringify(body), answer, text };
  }
  const ex = fresh ? "socket" + first : chat.calls[0]!.rows[0]!.ex!;
  const rows: CaptureRow[] = [];
  if (fresh) rows.push({ ...wsOpenRow(first, { ex }), t: h.now, agent: AGENT, req: Buffer.from("GET /backend-api/codex/responses HTTP/1.1\r\nsession-id: s-1\r\n\r\n").toString("base64") });
  const seq = first + rows.length;
  const request = JSON.stringify({ type: "response.create", model: "m", input: [{ type: "message", role: "user", content: [{ type: "input_text", text }] }] });
  const answer = JSON.stringify({ type: "response.output_item.done", item: { type: "message", role: "assistant", content: [{ type: "output_text", text: reply }] } });
  rows.push({ ...wsMsgRow(seq, "c2s", request, { ex, t: h.now }), agent: AGENT }, { ...wsMsgRow(seq + 1, "s2c", answer, { ex, t: h.now + 1 }), agent: AGENT });
  return { rows, seq, request, answer, text };
}

function httpReply(seq: number, row: CaptureRow, answer: string): CaptureRow {
  return { ...row, seq, kind: "res", status: 200, raw: httpResponse(200, answer).toString("base64") };
}

export async function late({ h, chat }: Core, afterMove: boolean) {
  const call = chat.calls.at(-1)!;
  const seq = h.store.throughSeq(DEV.deviceId, STREAM)! + 1;
  if (afterMove) call.lateAfterMove = { previous: call.answer };
  const end = { type: "response.completed", response: { id: "end-" + seq } };
  call.answer = chat.socket ? "[" + call.answer + "," + JSON.stringify(end) + "]" : claudeSse("late " + seq);
  const row = chat.socket ? { ...wsMsgRow(seq, "s2c", end, { ex: call.rows[0]!.ex!, t: h.now }), agent: AGENT } : httpReply(seq, call.rows[0]!, call.answer);
  row.t = afterMove ? h.now : call.rows[0]!.t + 500;
  call.rows.push(row);
  assert.equal((await h.send(batch([row]))).status, 200);
}

export async function send(core: Core, fresh = true, marked = true, markOnly = false) {
  const { h, chat } = core;
  if (!markOnly) chat.calls.push(nextCall(core, fresh));
  const call = chat.calls.at(-1)!;
  const end = call.rows.at(-1)!.seq;
  const turn = mark("turn" + call.seq, end);
  if (chat.session) turn.session_id = chat.session;
  turn.ended_at = call.rows.at(-1)!.t;
  if (chat.socket) turn.tool = "codex";
  const rows = markOnly ? [] : call.rows;
  const result = await h.send(batch(rows, marked ? [turn] : [], { from: rows[0]?.seq ?? end + 1, to: end }));
  assert.equal(result.status, 200);
  await back(h);
  core.messages.save();
}

export async function laterRow({ h, chat }: Core) {
  const seq = h.store.throughSeq(DEV.deviceId, STREAM)! + 1;
  const t = chat.calls.at(-1)!.rows.at(-1)!.t + 60 * MIN;
  const row = { ...wsOpenRow(seq, { ex: "other" + seq }), t, agent: AGENT };
  assert.equal((await h.send(batch([row]))).status, 200);
}

export async function seed(core: Core, later = true) {
  await send(core);
  await prove(core.h);
  checkExport(core);
  core.h.now += 9 * DAY;
  if (later) await laterRow(core);
}

export async function userDeletes({ h }: Core) {
  await h.service.deleteSessionObjects(["session-1"], { userId: DEV.userId, teamId: h.team, agentId: "agent-1" }, () =>
    [...h.l0.keys()].map((record_id) => ({ record_id, user_id: DEV.userId, team_id: h.team, agent_id: "agent-1", task_id: "default" }) as never));
  await back(h);
}

function record(lf: Remote, seq: number, sessionId = "session-1") {
  const trace = turnTraceId({ deviceId: DEV.deviceId, streamId: STREAM, sessionId, turnId: "turn" + seq });
  return lf.records.get(callRecordId(trace, seq));
}

export function checkExport({ h, lf, chat }: Core) {
  const [conversation] = lf.conversations();
  assert.equal(lf.conversations().length, 1, "conversation count");
  const bytes = Buffer.from(conversation!.input!);
  for (const call of chat.calls) {
    const own = record(lf, call.seq, chat.session);
    assert.ok(own?.metadata.call, "missing call " + call.seq);
    assert.equal(own.metadata.conversation, conversation!.traceId);
    const request = rebuild(JSON.parse(own.input!) as Range[], (at, length) => bytes.subarray(at, at + length));
    assert.equal(request.toString(), call.request, "request " + call.seq);
    if (!call.lateAfterMove || own.output !== call.lateAfterMove.previous) assert.equal(own.output, call.answer, "answer " + call.seq);
    assert.ok(bytes.includes(call.text), "conversation lacks question " + call.seq);
  }
  assert.equal(conversation!.output, chat.calls.at(-1)!.answer, "last answer");
  assert.equal(lf.calls().length, chat.calls.length);
  const cursors = chat.session ? h.query<{ current_cursor: number; langfuse_cursor: number }>(h.sessions, "SELECT current_cursor, langfuse_cursor FROM device_capture_conversations WHERE session_id = ?", chat.session) : conversations(h);
  assert.deepEqual(cursors.map((c) => [c.current_cursor, c.langfuse_cursor]), [[chat.calls.length, chat.calls.length]], "unproved chat");
}

async function exportUntilProved(core: Core) {
  const { h } = core;
  for (let pass = 0; pass < 10; pass++) {
    h.now += 61 * MIN;
    await h.drain();
    await back(h);
    await h.service.exportPass();
    if (conversations(h)[0]?.langfuse_cursor === core.chat.calls.length) break;
  }
  assert.equal(h.query(h.sessions, "SELECT * FROM device_capture_conversation_due").length, 0, "chat still waiting after ten passes: " + core.warnings.at(-1));
}

export async function finish(core: Core) {
  await exportUntilProved(core);
  if (core.lf.conversations().length && !record(core.lf, core.chat.calls[0]!.seq)) {
    await laterRow(core);
    core.h.now += 9 * DAY;
    await core.h.service.runRetention();
    assert.equal(core.h.store.conversationPlace(1), "core", "moved before the missing call was sent again");
    await exportUntilProved(core);
  }
  checkExport(core);
}

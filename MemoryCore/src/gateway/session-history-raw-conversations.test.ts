/** The raw-call routes for a session whose calls stand in a conversation, over records that the real export sent. */
import { afterEach, describe, expect, it } from "vitest";

import { langfuseStandIn, storedOf } from "../device-capture/conversation-test-support.js";
import { callRecordId, turnSpans, turnTraceId } from "../device-capture/langfuse-trace.js";
import { batch, DEV, exchanges, mark, rig, STREAM, T0, AGENT } from "../device-capture/sessions-test-support.js";
import type { CaptureRow } from "../device-capture/store.js";
import { claudeSse, httpRequest, httpResponse } from "../device-capture/test-support.js";
import { makeSessionHistoryRouteTable } from "./session-history-handlers.js";

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanup.splice(0).reverse()) await c();
});

const chat = (messages: number) => Array.from({ length: messages }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `invented message ${i} `.repeat(30) }));
const requestOf = (messages: number) => ({ model: "m", max_tokens: 100, messages: chat(messages) });

/** One call of the chat, with the session id of its harness, which is not the one of the turn mark. */
function call(seq: number, messages: number): CaptureRow[] {
  const request = httpRequest("/v1/messages", requestOf(messages), { "x-claude-code-session-id": "s-1" });
  const row = { ex: `e${seq}`, tool: "claude" as const, agent: AGENT, pid: null };
  return [
    { ...row, seq, t: T0 + seq, kind: "req", raw: request.toString("base64") },
    { ...row, seq: seq + 1, t: T0 + seq + 1, kind: "res", status: 200, raw: httpResponse(200, claudeSse(`answer ${seq}`)).toString("base64") },
  ];
}

const turnOf = (turnId: string) => ({ deviceId: DEV.deviceId, streamId: STREAM, sessionId: "session-1", turnId });
const traceOf = (turnId: string) => turnTraceId(turnOf(turnId));

/** Without `sends` the capture has no Langfuse to send to, and the test writes the records itself. */
async function routes(conversations = true, sends = true, exported = true) {
  const lf = await langfuseStandIn();
  const h = rig();
  cleanup.push(() => lf.server.close(), () => h.remove());
  if (sends) {
    h.sender = lf.sender;
    h.connection = lf.connection;
  }
  h.open(true, conversations ? { conversations: true, conversationExport: exported } : {});
  const deps = {
    getCaptureStore: () => h.store,
    getTeamLangfuse: async (_instance: string, teamId: string) => ({
      team_id: teamId, enabled: true, host: lf.connection.host, public_key: "pk", secret_key: "sk", project_name: "A", version: 1, updated_at: "2026-01-01T00:00:00.000Z",
    }),
  };
  const ask = async (route: "raw-calls" | "raw-call", over: Record<string, unknown> = {}) => {
    const body = { team_id: "team-1", user_id: DEV.userId, session_id: "session-1", ...over };
    return (await makeSessionHistoryRouteTable()[`/v3/session-history/${route}`]!(body, { serviceId: "default", apiKey: "key" }, "req-1", deps)) as { code: number; message: string; data: any };
  };
  /** The query of each question to Langfuse since the last time. */
  const asked = () => lf.server.requests.splice(0).map((r) => r.query);
  return { h, lf, ask, asked };
}

/** Two turns of one chat, sent to Langfuse. */
async function session(conversations = true, exported = true) {
  const s = await routes(conversations, true, exported);
  await s.h.send(batch(call(1, 1), [mark("t1", 2)]));
  await s.h.send(batch(call(3, 3), [mark("t2", 4)]));
  s.h.now += 31 * 60_000;
  await s.h.service.exportPass();
  s.asked();
  const first = { trace_id: traceOf("t1"), id: callRecordId(traceOf("t1"), 1) };
  const second = { trace_id: traceOf("t2"), id: callRecordId(traceOf("t2"), 3) };
  const conversation = [...s.lf.records.values()].find((r) => r.metadata.cursor !== undefined);
  return { ...s, first, second, conversation: conversation! };
}

const ids = (reply: { data: any }) => (reply.data.calls as { id: string }[]).map((c) => c.id);
const filterOf = (query: URLSearchParams) => JSON.parse(query.get("filter")!) as unknown;

describe("the list of the raw calls of a session in conversations", () => {
  it("asks by the traces of the turns, newest first, and lists each call without the conversation", async () => {
    const s = await session();
    const reply = await s.ask("raw-calls");
    expect(ids(reply)).toEqual([s.second.id, s.first.id]);
    expect(Object.keys(reply.data.calls[0]).sort()).toEqual(["ended_at", "id", "input_tokens", "model", "output_tokens", "started_at", "trace_id"]);
    expect(reply.data.next_cursor).toBeNull();
    const [query, ...more] = s.asked();
    expect(more).toEqual([]);
    expect([query!.get("sessionId"), query!.get("userId"), query!.get("type")]).toEqual([null, null, "GENERATION"]);
    expect(filterOf(query!)).toEqual([{ type: "stringOptions", column: "traceId", operator: "any of", value: [traceOf("t2"), traceOf("t1")] }]);
  });

  it("shows a call that has a record of each form once", async () => {
    const s = await session();
    const turn = s.h.store.turnsOf(DEV.userId, 1, 0, { turnId: "t2" })[0]!;
    for await (const { json, root } of turnSpans(turn, [await s.h.store.rowsOfTurn(turn, turn.startSeq)])) {
      if (!root) s.lf.records.set(JSON.parse(json).spanId, storedOf(JSON.parse(json)));
    }
    expect([...s.lf.records.values()].filter((r) => r.traceId === traceOf("t2") && r.type === "generation")).toHaveLength(2);
    expect(ids(await s.ask("raw-calls"))).toEqual([s.second.id, s.first.id]);
  });

  it("lists and opens each call of a chat in a conversation with the sessions file off", async () => {
    const s = await session();
    s.h.now += 31 * 60_000;
    // The pass that proves what was sent.
    await s.h.service.exportPass();
    s.h.open(true, { conversations: true });
    await s.h.service.exportPass();
    s.h.open(false);
    expect(ids(await s.ask("raw-calls"))).toEqual([s.second.id, s.first.id]);
    expect((await s.ask("raw-call", s.first)).data.request).toBe(JSON.stringify(requestOf(1)));
    expect((await s.ask("raw-call", s.second)).data.request).toBe(JSON.stringify(requestOf(3)));
  });

  it("drops a record of another trace, whatever Langfuse answers", async () => {
    const s = await session();
    s.lf.records.set("foreign", { ...s.lf.records.get(s.first.id)!, id: "foreign", traceId: "0".repeat(32) });
    s.lf.state.anyRecord = true;
    expect(ids(await s.ask("raw-calls"))).not.toContain("foreign");
  });

  it("begins at the first page for a cursor of the other way, which it never sends to Langfuse", async () => {
    const s = await session();
    for (const cursor of ["3", "damaged", Buffer.from("[2,0,\"t1\",null]").toString("base64url")]) {
      expect(ids(await s.ask("raw-calls", { cursor }))).toHaveLength(2);
      expect(s.asked()[0]!.get("cursor")).toBeNull();
    }
  });

  it("asks a session with no call in a conversation as before, also with a cursor of the other way", async () => {
    const s = await session(false);
    const cursor = Buffer.from(JSON.stringify([1, T0, "t2", "7"])).toString("base64url");
    expect((await s.ask("raw-calls", { cursor })).data.calls).toHaveLength(2);
    const [query] = s.asked();
    expect([query!.get("sessionId"), query!.get("userId"), query!.get("cursor"), query!.get("filter")]).toEqual(["session-1", DEV.userId, null, null]);
  });

  it("asks as before while the export is off and Langfuse is proved to hold no call in the new form", async () => {
    const s = await session(true, false);
    expect((await s.ask("raw-calls")).data.calls).toHaveLength(2);
    const [query] = s.asked();
    expect([query!.get("sessionId"), query!.get("userId"), query!.get("filter")]).toEqual(["session-1", DEV.userId, null]);
  });

  it("lists the proved calls in the new form and a later call in the old form, after the export is off again", async () => {
    const s = await session();
    // The question that proves what was sent.
    s.h.now += 60_000;
    await s.h.service.exportPass();
    expect(s.h.query(s.h.sessions, "SELECT current_cursor, langfuse_cursor FROM device_capture_conversations")).toEqual([{ current_cursor: 2, langfuse_cursor: 2 }]);
    s.h.open(true, { conversations: true });
    await s.h.send(batch(call(5, 5), [mark("t3", 6)]));
    await s.h.service.exportPass();
    s.asked();

    const later = [...s.lf.records.values()].find((r) => r.traceId === traceOf("t3") && r.type === "generation")!;
    expect(ids(await s.ask("raw-calls"))).toEqual([later.id, s.second.id, s.first.id]);
    expect(filterOf(s.asked()[0]!)).toMatchObject([{ column: "traceId" }]);
    expect((await s.ask("raw-call", s.first)).data.request).toBe(JSON.stringify(requestOf(1)));
    expect((await s.ask("raw-call", s.second)).data.request).toBe(JSON.stringify(requestOf(3)));
    expect((await s.ask("raw-call", { trace_id: later.traceId, id: later.id })).data.request).toBe(JSON.stringify(requestOf(5)));
  });

  it("shows the old record of a call while the export is off, when the conversation of its new one did not arrive", async () => {
    const s = await routes();
    const pass = async () => {
      s.h.now += 31 * 60_000;
      await s.h.service.exportPass();
    };
    await s.h.send(batch(call(1, 1), [mark("t1", 2)]));
    await pass();
    // The question that proves what was sent.
    await pass();
    const proved = [...s.lf.records.values()].find((r) => r.metadata.cursor !== undefined)!;
    await s.h.send(batch(call(3, 3), [mark("t2", 4)]));
    await pass();
    // The conversation that reaches the second call never arrived.
    s.lf.records.set(proved.id, proved);
    expect(s.h.query(s.h.sessions, "SELECT current_cursor, langfuse_cursor FROM device_capture_conversations")).toEqual([{ current_cursor: 2, langfuse_cursor: 1 }]);
    s.h.open(true, { conversations: true });
    await pass();

    const first = callRecordId(traceOf("t1"), 1);
    const newId = callRecordId(traceOf("t2"), 3);
    const oldId = s.lf.records.get(newId)!.metadata.exchange!;
    expect(ids(await s.ask("raw-calls"))).toEqual([oldId, first]);
    expect((await s.ask("raw-call", { trace_id: traceOf("t2"), id: oldId })).data.request).toBe(JSON.stringify(requestOf(3)));
    s.h.open(true, { conversations: true, conversationExport: true });
    expect(ids(await s.ask("raw-calls"))).toEqual([newId, first]);
  });
});

describe("one raw call of the new form", () => {
  it("is the request as it was sent, and its answer", async () => {
    const s = await session();
    expect((await s.ask("raw-call", s.first)).data).toEqual({ request: JSON.stringify(requestOf(1)), response: claudeSse("answer 1"), cut: false });
  });

  it("asks to try again while the conversation is not there, and gives no empty request", async () => {
    const s = await session();
    s.lf.records.delete(s.conversation.id);
    expect(await s.ask("raw-call", s.second)).toMatchObject({ code: 503, message: "LANGFUSE_UNREACHABLE" });
    s.lf.records.set(s.conversation.id, { ...s.conversation, metadata: { cursor: "1" } });
    expect(await s.ask("raw-call", s.second)).toMatchObject({ code: 503, message: "LANGFUSE_UNREACHABLE" });
  });

  it("is not found for the id of the root record of a turn", async () => {
    const s = await session();
    const root = [...s.lf.records.values()].find((r) => r.traceId === s.first.trace_id && r.type !== "generation")!;
    expect(await s.ask("raw-call", { trace_id: root.traceId, id: root.id })).toMatchObject({ code: 404, message: "RAW_CALL_NOT_FOUND" });
  });

  it("is not found when Langfuse does not have the record", async () => {
    const s = await session();
    s.lf.records.delete(s.first.id);
    expect(await s.ask("raw-call", s.first)).toMatchObject({ code: 404, message: "RAW_CALL_NOT_FOUND" });
  });
});

describe("a session of 250 turns", () => {
  it("has each call on exactly one page, also when a turn arrives between two pages", async () => {
    const s = await routes(true, false);
    const record = (turnId: string, n: number, t: number) => {
      const id = `${turnId}-${n}`;
      const time = new Date(t).toISOString();
      s.lf.records.set(id, { id, traceId: traceOf(turnId), type: "generation", startTime: time, endTime: time, metadata: {} });
      return id;
    };
    const want: string[] = [];
    // The first turn stands in a conversation. Ten turns end at one time, so the turn id orders them.
    const endedAt = (i: number) => T0 + 1000 + Math.floor(i / 10) * 1000;
    const newestFirst = Array.from({ length: 250 }, (_, k) => k + 1).sort((a, b) => endedAt(b) - endedAt(a) || (`t${a}` < `t${b}` ? 1 : -1));
    // The second hundred has no call in Langfuse yet, and one turn after it has more calls than one page of Langfuse.
    const silent = new Set(newestFirst.slice(100, 200));
    const long = newestFirst[220]!;
    let seq = 1;
    for (let i = 1; i <= 250; i++) {
      const rows = i === 1 ? call(seq, 1) : exchanges(seq);
      await s.h.send(batch(rows, [{ ...mark(`t${i}`, seq + rows.length - 1), ended_at: endedAt(i) }]));
      seq += rows.length;
      if (silent.has(i)) continue;
      for (let n = 0; n < (i === long ? 150 : 1); n++) want.push(record(`t${i}`, n, endedAt(i) - 500));
    }

    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const reply = await s.ask("raw-calls", cursor ? { cursor } : {});
      expect(reply.code).toBe(0);
      seen.push(...ids(reply));
      cursor = reply.data.next_cursor ?? undefined;
      if (++pages === 1) {
        const rows = exchanges(seq);
        await s.h.send(batch(rows, [{ ...mark("late", seq + rows.length - 1), ended_at: endedAt(400) }]));
        record("late", 0, endedAt(400) - 500);
      }
    } while (cursor && pages < 20);

    expect([...seen].sort()).toEqual([...want].sort());
    // Each question names at most 100 traces.
    for (const query of s.asked()) expect((filterOf(query) as { value: string[] }[])[0]!.value.length).toBeLessThanOrEqual(100);
  }, 60_000);
});

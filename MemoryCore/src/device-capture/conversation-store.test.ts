/** One conversation per session in the capture files: what the setting changes and what it leaves. */

import { gunzipSync, gzipSync } from "node:zlib";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { turnTraceId } from "./langfuse-trace.js";
import { AGENT, batch, exchanges, mark, rig, STREAM, T0, type Rig } from "./sessions-test-support.js";
import { DeviceCaptureStore, type CaptureRow } from "./store.js";
import { claudeSse, httpRequest, httpResponse, sse, wsFrameRow, wsFrames, wsMsgRow, wsOpenRow } from "./test-support.js";

const rigs: Rig[] = [];
const make = () => (rigs.push(rig()), rigs.at(-1)!);
afterEach(() => {
  for (const r of rigs.splice(0)) r.remove();
});

const schema = (h: Rig, file: string) => h.query<{ sql: string | null }>(file, "SELECT sql FROM sqlite_master ORDER BY type, name").map((r) => r.sql);

describe("one conversation per session: the setting off", () => {
  for (const sessionsFile of [false, true]) {
    it(`leaves the schema as it was, sessions file ${sessionsFile ? "on" : "off"}`, async () => {
      const h = make();
      h.open(sessionsFile);
      await h.send(batch(exchanges(1, 2), [mark("t1", 6)]));
      await h.drain();
      expect(schema(h, h.old)).toMatchSnapshot();
      expect(schema(h, h.sessions)).toMatchSnapshot();
    });
  }
});

/** The bytes of the ranges as stored: small when the request is in the conversation, else the size of the request. */
const rangeSizes = (h: Rig) => h.query<{ ranges: Uint8Array }>(h.sessions, "SELECT ranges FROM device_capture_conversation_pieces ORDER BY n").map((r) => gunzipSync(r.ranges).length);

const KEY = { userId: "user-a", teamId: "team-1", tool: "claude", sessionId: "s-1", subagentId: "" };
const words = (word: string) => `${word} `.repeat(3000);
const chat = (turns: number) => Array.from({ length: turns }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: words(`turn ${i}`) }));

/** One exchange whose request holds the first `turns` messages of one chat. */
function call(seq: number, turns: number, headers: Record<string, string> = { "x-claude-code-session-id": "s-1" }, body?: unknown) {
  const request = httpRequest("/v1/messages", body ?? { model: "m", max_tokens: 100, messages: chat(turns) }, headers);
  const res = httpResponse(200, claudeSse("yes"));
  return [
    { seq, t: T0 + seq, kind: "req", ex: `e${seq}`, tool: "claude" as const, agent: AGENT, pid: null, raw: request.toString("base64") },
    { seq: seq + 1, t: T0 + seq, kind: "res", ex: `e${seq}`, tool: "claude" as const, agent: AGENT, pid: null, status: 200, raw: res.toString("base64") },
  ];
}

/** Two turns of one chat: the second request holds the first one and more. */
async function twoTurns(h: Rig) {
  await h.send(batch(call(1, 3), [mark("t1", 2)]));
  await h.send(batch(call(3, 5), [mark("t2", 4)]));
  await h.drain();
}

const reads = async (h: Rig) => ({ rows: await h.rows(), ...(await h.read()), raw: [(await h.store.rawOf("dev-a", STREAM, 1))!.toString(), (await h.store.rawOf("dev-a", STREAM, 3))!.toString()] });
const forms = (h: Rig, file: string) => h.query<{ seq: number; mark: number }>(file, "SELECT seq, unicode(substr(body, 1, 1)) AS mark, hex(substr(body, 1, 1)) AS hex FROM device_capture_rows WHERE kind = 'req' ORDER BY seq").map((r) => (r as unknown as { hex: string }).hex);

describe("one conversation per session: a row whose request is ranges", () => {
  for (const rowPieces of [false, true]) {
    it(`reads back as it was, from a row ${rowPieces ? "in pieces" : "stored whole"}`, async () => {
      const off = make();
      off.open(true, { rowPieces });
      await twoTurns(off);
      const before = await reads(off);
      const h = make();
      h.open(true, { conversations: true, rowPieces });
      await twoTurns(h);
      expect(forms(h, h.sessions)).toEqual(["03", "03"]);
      expect(rangeSizes(h).every((bytes) => bytes < 100)).toBe(true);
      expect(await reads(h)).toEqual(before);
      // The pieces of the rows that went are gone.
      expect(h.query(h.sessions, "SELECT refs FROM device_capture_row_pieces")).toEqual([]);
      // The second call adds only the two messages that are new.
      const pieces = h.query<{ at: number; length: number }>(h.sessions, "SELECT at, length FROM device_capture_conversation_pieces ORDER BY n");
      expect(pieces[1]!.length).toBeLessThan(words("turn 3").length * 2 + 100);
      expect(h.query(h.sessions, "SELECT current_cursor, langfuse_cursor, delete_day FROM device_capture_conversations")).toEqual([{ current_cursor: 2, langfuse_cursor: 0, delete_day: 20260108 }]);
      // With the setting off again the rows are read all the same, and a new row has the old form.
      h.open(true);
      await h.send(batch(call(5, 7), [mark("t3", 6)]));
      await h.drain();
      expect(forms(h, h.sessions)).toEqual(["03", "03", "1F"]);
      expect(h.store.keepsConversations).toBe(false);
      expect((await h.store.rawOf("dev-a", STREAM, 3))!.toString()).toBe(before.raw[1]);
      h.open(false);
      expect((await h.store.rawOf("dev-a", STREAM, 3))!.toString()).toBe(before.raw[1]);
    });
  }

  it("is refused when a piece that it needs is gone or damaged", async () => {
    const h = make();
    h.open(true, { conversations: true });
    await twoTurns(h);
    h.close();
    const db = new DatabaseSync(h.sessions);
    db.prepare("UPDATE device_capture_conversation_pieces SET text = ? WHERE n = 1").run(gzipSync("another text"));
    db.close();
    h.open(true, { conversations: true });
    await expect(h.store.rawOf("dev-a", STREAM, 1)).rejects.toThrow("does not match its conversation");
    await expect(h.store.rawOf("dev-a", STREAM, 3)).rejects.toThrow("does not match its conversation");
  });

  it("is not stored when the conversation moved on since it was made", async () => {
    const h = make();
    h.open(true, { conversations: true });
    await twoTurns(h);
    const late = { key: KEY, cursor: 1, traceId: "t", seq: 9, t: T0, deleteDay: 20260108, at: 0, length: 0, text: Buffer.alloc(0), ranges: gzipSync("[]"), sha256: "", deviceId: "dev-a", streamId: STREAM, form: null };
    expect(h.store.addCall(late)).toBe(false);
    expect(h.query(h.sessions, "SELECT n FROM device_capture_conversation_pieces ORDER BY n")).toEqual([{ n: 1 }, { n: 2 }]);
  });

  it("gets a day again with the next call when its delete day is empty", async () => {
    const h = make();
    h.open(true, { conversations: true });
    await h.send(batch(call(1, 1), [mark("t1", 2)]));
    h.close();
    const db = new DatabaseSync(h.sessions);
    db.exec("UPDATE device_capture_conversations SET delete_day = NULL");
    db.close();
    h.open(true, { conversations: true });
    await h.send(batch(call(3, 3), [mark("t2", 4)]));
    expect(h.query(h.sessions, "SELECT current_cursor, delete_day FROM device_capture_conversations")).toEqual([{ current_cursor: 2, delete_day: 20260108 }]);
  });

  it("needs the sessions file", () => {
    const h = make();
    const store = new DeviceCaptureStore(h.old, { conversations: true });
    expect(() => store.init()).toThrow("CAPTURE_CONVERSATIONS=on needs CAPTURE_SESSIONS_FILE=on");
  });
});

const records = (h: Rig) => h.query<{ user_id: string; team_id: string; session_id: string; subagent_id: string; current_cursor: number; started_at: number }>(h.sessions, "SELECT user_id, team_id, session_id, subagent_id, current_cursor, started_at FROM device_capture_conversations ORDER BY id");
const calls = (h: Rig) => h.query<{ n: number; seq: number }>(h.sessions, "SELECT n, seq FROM device_capture_turn_calls ORDER BY conversation, n");
const waiting = (h: Rig) => h.query(h.sessions, "SELECT turn_id FROM device_capture_conversation_due ORDER BY turn_id");
const textOf = async (h: Rig, key = KEY) => (await h.store.conversationText(key, h.store.conversationCursor(key))).toString();
const count = (text: string, part: string) => text.split(part).length - 1;
const on = { conversations: true };
const SESSION = { "x-claude-code-session-id": "s-1" };

describe("one conversation per session: the step", () => {
  it("adds each chat call of each turn and only its new messages, and every row and read stays as it is with the setting off", async () => {
    const upload = async (h: Rig) => {
      await h.send(batch([...call(1, 1), ...call(3, 3)], [mark("t1", 4)]));
      await h.send(batch(call(5, 5), [mark("t2", 6)]));
      await h.drain();
      return reads(h);
    };
    const off = make();
    off.open(true);
    const h = make();
    h.open(true, on);
    expect(await upload(h)).toEqual(await upload(off));
    expect(forms(h, h.sessions)).toEqual(["03", "03", "03"]);
    expect(rangeSizes(h).every((bytes) => bytes < 100)).toBe(true);
    expect(records(h)).toEqual([{ user_id: "user-a", team_id: "team-1", session_id: "s-1", subagent_id: "", current_cursor: 3, started_at: T0 + 1 }]);
    expect(calls(h)).toEqual([{ n: 1, seq: 1 }, { n: 2, seq: 3 }, { n: 3, seq: 5 }]);
    expect(waiting(h)).toEqual([]);
    const text = await textOf(h);
    chat(5).forEach((m) => expect(count(text, m.content)).toBe(1));
    expect(h.logs).toContain("device-capture: conversation calls added=2 kept_whole=0 left_as_they_are=0");
    expect(h.query(h.sessions, "SELECT delete_day FROM device_capture_conversations")).toEqual([{ delete_day: 20260108 }]);
  });

  it("leaves a side call, a call without a session and a request without messages as they are", async () => {
    const h = make();
    h.open(true, on);
    const title = call(1, 1, { ...SESSION, "x-claude-code-request-class": "title" });
    const nameless = call(3, 1, {});
    const other = call(5, 0, SESSION, { model: "m", prompt: "x" });
    await h.send(batch([...title, ...nameless, ...other], [mark("t1", 6)]));
    expect(records(h)).toEqual([]);
    expect(forms(h, h.sessions)).toEqual(["1F", "1F", "1F"]);
    expect(waiting(h)).toEqual([]);
  });

  it("keeps one record for each user, team and subagent of one session id", async () => {
    const h = make();
    h.open(true, on);
    await h.send(batch(call(1, 1), [mark("t1", 2)]));
    await h.send(batch(call(3, 1, { ...SESSION, "x-claude-code-agent-id": "sub-1" }), [mark("t2", 4)]));
    h.team = "team-2";
    await h.send(batch(call(5, 3), [mark("t3", 6)]));
    h.team = "team-1";
    await h.send(batch(call(1, 1), [mark("u1", 2)], { id: "of-user-b" }), { deviceId: "dev-b", userId: "user-b" });
    expect(records(h).map((r) => [r.user_id, r.team_id, r.subagent_id, r.current_cursor])).toEqual([
      ["user-a", "team-1", "", 1],
      ["user-a", "team-1", "sub-1", 1],
      ["user-a", "team-2", "", 1],
      ["user-b", "team-1", "", 1],
    ]);
  });

  it("runs a turn again that Core stopped in, and stores no call twice", async () => {
    const h = make();
    h.open(true, on);
    const add = h.store.addCall.bind(h.store);
    vi.spyOn(h.store, "addCall").mockImplementationOnce(add).mockImplementationOnce(() => {
      throw new Error("stopped");
    });
    await h.send(batch([...call(1, 1), ...call(3, 3)], [mark("t1", 4)]));
    expect(calls(h)).toEqual([{ n: 1, seq: 1 }]);
    expect(waiting(h)).toEqual([{ turn_id: "t1" }]);
    expect(forms(h, h.sessions)).toEqual(["03", "1F"]);
    // Nothing else waits for this step: the turn has its L0.
    expect(h.l0.size).toBeGreaterThan(0);
    h.open(true, on);
    await h.drain();
    expect(calls(h)).toEqual([{ n: 1, seq: 1 }, { n: 2, seq: 3 }]);
    expect(waiting(h)).toEqual([]);
    expect(forms(h, h.sessions)).toEqual(["03", "03"]);
  });

  it("adds the waiting turns of several streams in one pass, those of one stream in their order", async () => {
    const h = make();
    h.open(true, on);
    const add = h.store.addCall.bind(h.store);
    const stopped = vi.spyOn(h.store, "addCall").mockImplementation(() => {
      throw new Error("stopped");
    });
    await h.send(batch(call(1, 1), [mark("t1", 2)]));
    await h.send(batch(call(3, 3), [mark("t2", 4)]));
    await h.send(batch(call(1, 5), [mark("u1", 2)], { id: "of-stream-2", stream: "stream-2" }));
    expect(waiting(h)).toEqual([{ turn_id: "t1" }, { turn_id: "t2" }, { turn_id: "u1" }]);
    stopped.mockImplementation(add);
    await h.drain();
    expect(waiting(h)).toEqual([]);
    expect(calls(h).map((c) => c.seq)).toEqual([1, 3, 1]);
    expect(records(h)).toMatchObject([{ current_cursor: 3 }]);
  });

  it("adds nothing again when a late reply opens a turn again and its timeline and send run again", async () => {
    const h = make();
    let sends = 0;
    h.sender = { send: async () => (sends++, { outcome: "sent" }) };
    h.open(true, on);
    const [request, reply] = call(1, 1);
    await h.send(batch([request!], [mark("t1", 1)]));
    const before = await textOf(h);
    const sent = sends;
    await h.send(batch([reply!]));
    expect(sends).toBeGreaterThan(sent);
    expect(h.query(h.sessions, "SELECT rev FROM device_capture_turns")).toEqual([{ rev: 1 }]);
    expect(calls(h)).toEqual([{ n: 1, seq: 1 }]);
    expect(await textOf(h)).toBe(before);
    expect(waiting(h)).toEqual([]);
  });

  it("does not touch a turn that was complete before the switch, and begins the conversation with the next request", async () => {
    const h = make();
    h.open(true);
    await h.send(batch(call(1, 3), [mark("t1", 2)]));
    h.open(true, on);
    await h.drain();
    expect(records(h)).toEqual([]);
    await h.send(batch(call(3, 5), [mark("t2", 4)]));
    expect(forms(h, h.sessions)).toEqual(["1F", "03"]);
    expect(records(h)).toMatchObject([{ current_cursor: 1, started_at: T0 + 3 }]);
    const text = await textOf(h);
    chat(5).forEach((m) => expect(count(text, m.content)).toBe(1));
  });

  it("gives a turn of the old file its conversation when a late reply opens it again, and keeps a turn of both files readable", async () => {
    const h = make();
    h.open(false);
    const [first, firstReply] = call(1, 1);
    const [second, secondReply] = call(3, 3);
    await h.send(batch([first!], [mark("t1", 1)]));
    // The second turn has its request in the old file and its end in the sessions file.
    await h.send(batch([{ ...firstReply!, seq: 2, kind: "open" }, second!]));
    const before = forms(h, h.old);
    h.open(true, on);
    await h.send(batch([secondReply!], [mark("t2", 4)]));
    await h.send(batch([{ ...firstReply!, seq: 5 }]));
    await h.drain();
    expect(forms(h, h.old)).toEqual(before);
    expect(calls(h).map((c) => c.seq).sort()).toEqual([1, 3]);
    expect(waiting(h)).toEqual([]);
    for (const seq of [1, 3]) expect((await h.store.rawOf("dev-a", STREAM, seq))!.toString("base64")).toBe((seq === 1 ? first : second)!.raw);
    const text = await textOf(h);
    chat(3).forEach((m) => expect(count(text, m.content)).toBe(1));
  });
});

const item = (text: string, role = "user") => ({ type: "message", role, content: [{ type: "input_text", text }] });
const long = (word: string) => `${word} `.repeat(100);
const ANSWER = { type: "message", role: "assistant", content: [{ type: "output_text", text: long("answer") }] };
const create = (input: unknown[], more: Record<string, unknown> = {}) => ({ type: "response.create", model: "m", ...more, input });
const inputOf = async (h: Rig, tool: string) => JSON.parse(`${await textOf(h, { ...KEY, tool })}]}`) as { input?: unknown[]; contents?: unknown[] };
const codexMark = (turnId: string, endSeq: number) => ({ ...mark(turnId, endSeq), tool: "codex" as const });

/** One Codex exchange over HTTP. */
function codexCall(seq: number, input: unknown[], headers: Record<string, string> = { "session-id": "s-1" }) {
  const request = httpRequest("/backend-api/codex/responses", { model: "m", input }, headers);
  return [
    { seq, t: T0 + seq, kind: "req", ex: `c${seq}`, tool: "codex" as const, agent: AGENT, pid: null, raw: request.toString("base64") },
    { seq: seq + 1, t: T0 + seq, kind: "res", ex: `c${seq}`, tool: "codex" as const, agent: AGENT, pid: null, status: 200, raw: httpResponse(200, sse({ type: "response.completed" })).toString("base64") },
  ];
}

const upgrade = (headers: Record<string, string>) => ({
  ...wsOpenRow(1, { deflate: true }),
  agent: AGENT,
  req: Buffer.from(`GET /backend-api/codex/responses HTTP/1.1\r\n${Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join("")}\r\n`).toString("base64"),
});
const reply = (id: string) => [{ type: "response.created", response: { id } }, { type: "response.output_item.done", item: ANSWER }, { type: "response.completed", response: { id } }];
/** One socket: a whole request, one that goes on from its answer, and one that goes on from an answer that is not stored. */
const SOCKET: ["c2s" | "s2c", unknown][] = [
  ["c2s", create([item(long("first"))])],
  ...reply("r1").map((m) => ["s2c", m] as ["s2c", unknown]),
  ["c2s", create([item(long("second"))], { previous_response_id: "r1" })],
  ...reply("r2").map((m) => ["s2c", m] as ["s2c", unknown]),
  ["c2s", create([item(long("third"))], { previous_response_id: "gone" })],
];
const ADDED = [item(long("first")), ANSWER, item(long("second")), { role: "system", name: "earlier part not received at call 3", content: [] }, item(long("third"))];

describe("one conversation per session: Codex and agy", () => {
  it("adds the calls of Codex over HTTP, and leaves a side call and a child agent", async () => {
    const h = make();
    h.open(true, on);
    const one = codexCall(1, [item(long("first"))]);
    const two = codexCall(3, [item(long("first")), ANSWER, item(long("second"))]);
    const side = codexCall(5, [item("title")], { "session-id": "s-1", "x-codex-turn-metadata": JSON.stringify({ thread_source: "thread_title" }) });
    const child = codexCall(7, [item("child")], { "session-id": "s-1", "x-openai-subagent": "collab_spawn" });
    await h.send(batch([...one, ...two, ...side, ...child], [codexMark("t1", 8)]));
    expect(records(h)).toMatchObject([{ session_id: "s-1", subagent_id: "", current_cursor: 2 }]);
    expect((await inputOf(h, "codex")).input).toEqual([item(long("first")), ANSWER, item(long("second"))]);
    expect(forms(h, h.sessions)).toEqual(["03", "03", "1F", "1F"]);
    expect(h.logs).toContain("device-capture: conversation calls added=2 kept_whole=0 left_as_they_are=1");
    for (const [request] of [one, two]) expect((await h.store.rawOf("dev-a", STREAM, request!.seq))!.toString("base64")).toBe(request!.raw);
  });

  it("adds the messages of a socket, each partial one after the answer it goes on from", async () => {
    const h = make();
    h.open(true, on);
    const rows: CaptureRow[] = [upgrade({ "session-id": "s-1" }), ...SOCKET.map(([dir, message], i) => ({ ...wsMsgRow(i + 2, dir, message), agent: AGENT }))];
    await h.send(batch(rows, [codexMark("t1", rows.length)]));
    expect((await inputOf(h, "codex")).input).toEqual(ADDED);
    expect(records(h)).toMatchObject([{ current_cursor: 3 }]);
    expect(calls(h)).toEqual([{ n: 1, seq: 2 }, { n: 2, seq: 6 }, { n: 3, seq: 10 }]);
    // A message is the whole of its row, so the row becomes ranges.
    for (const i of [2, 6, 10]) expect((await h.store.rawOf("dev-a", STREAM, i))!.toString("base64")).toBe(rows[i - 1]!.raw);
    expect(h.query(h.sessions, "SELECT COUNT(*) AS n FROM device_capture_rows WHERE hex(substr(body, 1, 1)) = '03'")).toEqual([{ n: 3 }]);
  });

  it("adds the text of compressed socket frames and keeps their rows", async () => {
    const h = make();
    h.open(true, on);
    const frames = { c2s: wsFrames(SOCKET.filter(([dir]) => dir === "c2s").map(([, m]) => JSON.stringify(m)), { masked: true, deflate: true }), s2c: wsFrames(SOCKET.filter(([dir]) => dir === "s2c").map(([, m]) => JSON.stringify(m)), { masked: false, deflate: true }) };
    const rows = [upgrade({ "session-id": "s-1" }), ...SOCKET.map(([dir], i) => ({ ...wsFrameRow(i + 2, dir, frames[dir].shift()!), agent: AGENT }))];
    await h.send(batch(rows, [codexMark("t1", rows.length)]));
    expect((await inputOf(h, "codex")).input).toEqual(ADDED);
    expect(h.query(h.sessions, "SELECT COUNT(*) AS n FROM device_capture_rows WHERE hex(substr(body, 1, 1)) = '03'")).toEqual([{ n: 0 }]);
    expect(calls(h)).toEqual([{ n: 1, seq: 2 }, { n: 2, seq: 6 }, { n: 3, seq: 10 }]);
  });

  it("adds the calls of agy by their cascade id, also from a compressed body whose row stays", async () => {
    const h = make();
    h.open(true, on);
    const content = (text: string) => ({ role: "user", parts: [{ text }] });
    const body = (contents: unknown[], labels: Record<string, string> | undefined) => ({ contents, labels });
    const path = "/v1beta/models/m:streamGenerateContent?alt=sse";
    const row = (seq: number, raw: Buffer) => ({ seq, t: T0 + seq, kind: "req", ex: `a${seq}`, tool: "agy" as const, agent: AGENT, pid: null, raw: raw.toString("base64") });
    const packed = gzipSync(JSON.stringify(body([content(long("first")), content(long("second"))], { cascade_id: "s-1" })));
    const rows = [
      row(1, httpRequest(path, body([content(long("first"))], { cascade_id: "s-1" }))),
      row(2, httpRequest(path, null, { "content-encoding": "gzip" }, packed)),
      row(3, httpRequest(path, body([content("nameless")], undefined))),
    ];
    await h.send(batch(rows, [{ ...mark("t1", 3), tool: "agy" as const }]));
    expect((await inputOf(h, "agy")).contents).toEqual([content(long("first")), content(long("second"))]);
    expect(forms(h, h.sessions)).toEqual(["03", "1F", "1F"]);
    expect(records(h)).toMatchObject([{ session_id: "s-1", current_cursor: 2 }]);
  });
});

describe("one conversation per session: two passes at once", () => {
  it("stores each call once", async () => {
    const h = make();
    h.open(true, on);
    const add = h.store.addCall.bind(h.store);
    const stopped = vi.spyOn(h.store, "addCall").mockImplementation(() => {
      throw new Error("stopped");
    });
    await h.send(batch([...call(1, 1), ...call(3, 3)], [mark("t1", 4)]));
    expect(calls(h)).toEqual([]);
    stopped.mockImplementation(add);
    await Promise.all([h.service.retryPending(), h.service.retryPending()]);
    expect(calls(h)).toEqual([{ n: 1, seq: 1 }, { n: 2, seq: 3 }]);
    expect(h.query(h.sessions, "SELECT COUNT(*) AS n FROM device_capture_blocks")).toEqual([{ n: 0 }]);
  });
});

/** Which turn each stored call counts for, by the row of its request. */
const counted = (h: Rig) => h.query(h.sessions, "SELECT seq, n, trace_id FROM device_capture_turn_calls ORDER BY seq");
const traceOf = (turnId: string) => turnTraceId({ deviceId: "dev-a", streamId: STREAM, sessionId: "session-1", turnId });

describe("one conversation per session: the mark of an earlier turn that arrives late", () => {
  for (const compressed of [false, true]) {
    it(`keeps one number for a request that moves to that turn, ${compressed ? "from a compressed row that keeps its form" : "from a row stored as ranges"}`, async () => {
      const h = make();
      h.open(true, on);
      const [request, reply] = call(1, 1);
      const packed = httpRequest("/v1/messages", null, { ...SESSION, "content-encoding": "gzip" }, gzipSync(JSON.stringify({ model: "m", max_tokens: 100, messages: chat(1) })));
      const first = compressed ? { ...request!, raw: packed.toString("base64") } : request!;
      // The later turn comes first and holds the rows of both until the earlier mark is here.
      await h.send(batch([first, reply!, ...call(3, 3)], [mark("later", 4)]));
      expect(counted(h)).toEqual([{ seq: 1, n: 1, trace_id: traceOf("later") }, { seq: 3, n: 2, trace_id: traceOf("later") }]);
      await h.send(batch([], [mark("earlier", 2)], { id: "late", from: 5, to: 4 }));
      await h.drain();
      expect(counted(h)).toEqual([{ seq: 1, n: 1, trace_id: traceOf("earlier") }, { seq: 3, n: 2, trace_id: traceOf("later") }]);
      expect(records(h)).toMatchObject([{ current_cursor: 2 }]);
      expect(waiting(h)).toEqual([]);
      expect(forms(h, h.sessions)).toEqual([compressed ? "1F" : "03", "03"]);
      expect((await h.store.rawOf("dev-a", STREAM, 1))!.toString("base64")).toBe(first.raw);
    });
  }
});

describe("one conversation per session: a write that fails", () => {
  it("stores nothing of the call, keeps the turn waiting and adds it once in a later pass", async () => {
    const h = make();
    h.open(true, { ...on, rowPieces: true });
    // It fails at the last write of the transaction, after the conversation, the piece and the call were written.
    h.store.connection().exec("CREATE TRIGGER stop_the_write BEFORE UPDATE OF body ON device_capture_rows BEGIN SELECT RAISE(ABORT, 'stopped'); END");
    const rows = call(1, 3);
    await h.send(batch(rows, [mark("t1", 2)]));
    expect(records(h)).toEqual([]);
    expect(h.query(h.sessions, "SELECT n FROM device_capture_conversation_pieces")).toEqual([]);
    expect(calls(h)).toEqual([]);
    expect(waiting(h)).toEqual([{ turn_id: "t1" }]);
    expect(forms(h, h.sessions)).toEqual(["02"]);
    expect((await h.store.rawOf("dev-a", STREAM, 1))!.toString("base64")).toBe(rows[0]!.raw);
    h.store.connection().exec("DROP TRIGGER stop_the_write");
    await h.drain();
    await h.drain();
    expect(calls(h)).toEqual([{ n: 1, seq: 1 }]);
    expect(records(h)).toMatchObject([{ current_cursor: 1 }]);
    expect(waiting(h)).toEqual([]);
    expect(forms(h, h.sessions)).toEqual(["03"]);
    expect((await h.store.rawOf("dev-a", STREAM, 1))!.toString("base64")).toBe(rows[0]!.raw);
  });
});

/** One conversation per session in the capture files: what the setting changes and what it leaves. */

import { constants, gunzipSync, gzipSync, zstdCompressSync } from "node:zlib";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { langfuseStandIn } from "./conversation-test-support.js";
import { turnTraceId } from "./langfuse-trace.js";
import { AGENT, batch, DEV, exchanges, mark, rig, STREAM, T0, type Rig } from "./sessions-test-support.js";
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

/** One Codex exchange over HTTP. With `pack`, the request body is sent as zstd. */
function codexCall(seq: number, input: unknown[], headers: Record<string, string> = { "session-id": "s-1" }, pack?: (body: Buffer) => Buffer) {
  const path = "/backend-api/codex/responses";
  const request = pack
    ? httpRequest(path, null, { ...headers, "content-encoding": "zstd" }, pack(Buffer.from(JSON.stringify({ model: "m", input }))))
    : httpRequest(path, { model: "m", input }, headers);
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

  /** At this level the encoder leaves a small text as it is, so the packed body ends with the text itself. */
  const packedUnchanged = (body: Buffer) => {
    const packed = zstdCompressSync(body, { params: { [constants.ZSTD_c_compressionLevel]: -1000 } });
    expect(packed.subarray(-body.length).equals(body)).toBe(true);
    return packed;
  };
  for (const [what, pack, form] of [
    // The packed bytes do not end with the text, so each row keeps its own form.
    ["packed with zstd", (body: Buffer) => zstdCompressSync(body), "1F"],
    ["in zstd that ends with the text itself", packedUnchanged, "03"],
  ] as const) {
    it(`adds the calls of Codex whose requests are ${what}, the text once, and gives their rows back`, async () => {
      const h = make();
      h.open(true, on);
      const one = codexCall(1, [item(long("first"))], { "session-id": "s-1" }, pack);
      const two = codexCall(3, [item(long("first")), ANSWER, item(long("second"))], { "session-id": "s-1" }, pack);
      await h.send(batch([...one, ...two], [codexMark("t1", 4)]));
      expect(records(h)).toMatchObject([{ session_id: "s-1", current_cursor: 2 }]);
      expect((await inputOf(h, "codex")).input).toEqual([item(long("first")), ANSWER, item(long("second"))]);
      expect(forms(h, h.sessions)).toEqual([form, form]);
      for (const [request] of [one, two]) expect((await h.store.rawOf("dev-a", STREAM, request!.seq))!.toString("base64")).toBe(request!.raw);
    });
  }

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

const TEAM_2 = { ...KEY, teamId: "team-2" };
const cursors = (h: Rig) => records(h).map((r) => [r.team_id, r.current_cursor]);
const readsBack = async (h: Rig, rows: CaptureRow[], stream = STREAM) => {
  for (const row of rows) if (row.raw) expect((await h.store.rawOf("dev-a", stream, row.seq))!.toString("base64")).toBe(row.raw);
};
const inputText = async (h: Rig, teamId: string) => textOf(h, { ...KEY, teamId, tool: "codex" });
const notReceived = (n: number) => ({ role: "system", name: `earlier part not received at call ${n}`, content: [] });
/** A socket: a whole request, its answer, and a request of only the new message that goes on from it. */
const twoRequests = (): CaptureRow[] => [
  upgrade({ "session-id": "s-1" }),
  ...[["c2s", create([item(long("first"))])], ...reply("r1").map((m) => ["s2c", m]), ["c2s", create([item(long("second"))], { previous_response_id: "r1" })], ...reply("r2").map((m) => ["s2c", m])].map(
    ([dir, message], i) => ({ ...wsMsgRow(i + 2, dir as "c2s" | "s2c", message), agent: AGENT }),
  ),
];

describe("one conversation per session: no text of one team in the conversation of another", () => {
  /** Two requests that each repeat the whole chat, cut for team 1; then the mark of a turn of team 2 takes the first one. */
  async function lateMarkOfTeam2(h: Rig) {
    h.open(true, on);
    const rows = [...call(1, 1), ...call(3, 3)];
    await h.send(batch(rows, [mark("later", 4)]));
    h.store.connection().exec("UPDATE device_capture_conversations SET langfuse_cursor = 2");
    h.team = "team-2";
    return { rows, late: () => h.send(batch([], [mark("earlier", 2)], { id: "late", from: 5, to: 4 })) };
  }

  /** The state after both conversations were built again: the old one keeps its row and goes on with its numbers. */
  async function expectBuiltAgain(h: Rig, rows: CaptureRow[]) {
    expect(cursors(h)).toEqual([["team-1", 3], ["team-2", 1]]);
    expect(counted(h)).toEqual([{ seq: 1, n: 1, trace_id: traceOf("earlier") }, { seq: 3, n: 3, trace_id: traceOf("later") }]);
    expect(h.query(h.sessions, "SELECT conversation, n, at FROM device_capture_conversation_pieces ORDER BY conversation")).toEqual([{ conversation: 1, n: 3, at: 0 }, { conversation: 2, n: 1, at: 0 }]);
    expect(h.query(h.sessions, "SELECT langfuse_cursor FROM device_capture_conversations ORDER BY id")).toEqual([{ langfuse_cursor: 0 }, { langfuse_cursor: 0 }]);
    // Nothing of the text of the first team is lost: its request repeats the whole chat.
    const own = await textOf(h);
    chat(3).forEach((m) => expect(count(own, m.content)).toBe(1));
    expect(count(await textOf(h, TEAM_2), chat(1)[0]!.content)).toBe(1);
    expect(forms(h, h.sessions)).toEqual(["03", "03"]);
    expect(waiting(h)).toEqual([]);
    await readsBack(h, rows);
  }

  it("builds a conversation again when a late mark gives one of its calls to another team", async () => {
    const h = make();
    const { rows, late } = await lateMarkOfTeam2(h);
    await late();
    await h.drain();
    await expectBuiltAgain(h, rows);
    await h.send(batch(call(5, 5), [mark("next", 6)]));
    expect(cursors(h)).toEqual([["team-1", 3], ["team-2", 2]]);
  });

  for (const [when, trigger, plain] of [
    ["after some rows are plain again", "BEFORE UPDATE OF body ON device_capture_rows WHEN old.seq = 3", ["1F", "03"]],
    ["before the last transaction", "BEFORE DELETE ON device_capture_conversation_pieces", ["1F", "1F"]],
  ] as const) {
    it(`finishes in a later pass when it stops ${when}`, async () => {
      const h = make();
      const { rows, late } = await lateMarkOfTeam2(h);
      h.store.connection().exec(`CREATE TRIGGER stop_the_write ${trigger} BEGIN SELECT RAISE(ABORT, 'stopped'); END`);
      await late();
      expect(forms(h, h.sessions)).toEqual(plain);
      // Nothing of the conversation went, and both turns wait.
      expect(h.query(h.sessions, "SELECT n FROM device_capture_conversation_pieces ORDER BY n")).toEqual([{ n: 1 }, { n: 2 }]);
      expect(cursors(h)).toEqual([["team-1", 2]]);
      expect(waiting(h)).toEqual([{ turn_id: "earlier" }, { turn_id: "later" }]);
      await readsBack(h, rows);
      h.store.connection().exec("DROP TRIGGER stop_the_write");
      h.open(true, on);
      await h.drain();
      await expectBuiltAgain(h, rows);
    });
  }

  it("builds a conversation again whose only call has its row in the old file", async () => {
    const h = make();
    h.open(false);
    const rows = [...call(1, 1), ...call(3, 1, { ...SESSION, "x-claude-code-request-class": "title" })];
    await h.send(batch(rows, []));
    h.open(true, on);
    await h.send(batch([], [mark("later", 4)], { id: "mark", from: 5, to: 4 }));
    expect(counted(h)).toEqual([{ seq: 1, n: 1, trace_id: traceOf("later") }]);
    h.team = "team-2";
    await h.send(batch([], [mark("earlier", 2)], { id: "late", from: 5, to: 4 }));
    await h.drain();
    expect(counted(h)).toEqual([{ seq: 1, n: 1, trace_id: traceOf("earlier") }]);
    expect(cursors(h)).toEqual([["team-1", 1], ["team-2", 1]]);
    expect(h.query(h.sessions, "SELECT conversation FROM device_capture_conversation_pieces")).toEqual([{ conversation: 2 }]);
    expect(forms(h, h.old)).toEqual(["1F", "1F"]);
    expect(waiting(h)).toEqual([]);
    await readsBack(h, rows);
    // The emptied conversation begins a new text and goes on with its numbers.
    h.team = "team-1";
    await h.send(batch(call(5, 3), [mark("next", 6)]));
    expect(cursors(h)).toEqual([["team-1", 2], ["team-2", 1]]);
    expect(h.query(h.sessions, "SELECT conversation, n, at FROM device_capture_conversation_pieces ORDER BY conversation")).toEqual([{ conversation: 1, n: 2, at: 0 }, { conversation: 2, n: 1, at: 0 }]);
  });

  it("changes nothing when a request row of the conversation is gone", async () => {
    const h = make();
    const { late } = await lateMarkOfTeam2(h);
    h.store.connection().exec("DELETE FROM device_capture_rows WHERE seq = 3");
    await late();
    await h.drain();
    expect(cursors(h)).toEqual([["team-1", 2]]);
    expect(counted(h)).toMatchObject([{ seq: 1, n: 1, trace_id: traceOf("earlier") }, { seq: 3, n: 2 }]);
    expect(waiting(h)).toEqual([]);
  });

  it("leaves to their own turn the calls of another agent that lie between the rows of a turn", async () => {
    const h = make();
    h.open(true, on);
    const other = call(3, 3).map((row) => ({ ...row, agent: "agent-b" }));
    await h.send(batch([...call(1, 1), ...other], [mark("a", 2), mark("b", 4, "agent-b")]));
    expect(counted(h)).toEqual([{ seq: 1, n: 1, trace_id: traceOf("a") }, { seq: 3, n: 2, trace_id: traceOf("b") }]);
  });

  it("builds again the calls that other streams have in the conversation", async () => {
    const h = make();
    h.open(true, on);
    const one = [...call(1, 1), ...call(3, 3)];
    const two = call(1, 5);
    await h.send(batch(one, [mark("later", 4)]));
    await h.send(batch(two, [mark("u1", 2)], { id: "of-stream-2", stream: "stream-2" }));
    expect(cursors(h)).toEqual([["team-1", 3]]);
    h.team = "team-2";
    await h.send(batch([], [mark("earlier", 2)], { id: "late", from: 5, to: 4 }));
    await h.drain();
    expect(cursors(h)).toEqual([["team-1", 5], ["team-2", 1]]);
    expect(h.query(h.sessions, "SELECT stream_id, seq, n, conversation FROM device_capture_turn_calls ORDER BY stream_id, seq")).toEqual([
      { stream_id: STREAM, seq: 1, n: 1, conversation: 2 },
      { stream_id: STREAM, seq: 3, n: 4, conversation: 1 },
      { stream_id: "stream-2", seq: 1, n: 5, conversation: 1 },
    ]);
    const own = await textOf(h);
    chat(5).forEach((m) => expect(count(own, m.content)).toBe(1));
    expect(waiting(h)).toEqual([]);
    await readsBack(h, one);
    await readsBack(h, two, "stream-2");
  });

  for (const [other, user, team] of [["team", "user-a", "team-2"], ["user of the same team", "user-b", "team-1"]] as const) {
    it(`keeps nothing of a request and its answer that a late mark of another ${other} moved, when the next request goes on from them`, async () => {
      const h = make();
      h.open(true, on);
      const rows = twoRequests();
      await h.send(batch(rows, [codexMark("later", rows.length)]));
      expect((JSON.parse(`${await inputText(h, "team-1")}]}`) as { input: unknown[] }).input).toEqual([item(long("first")), ANSWER, item(long("second"))]);
      h.team = team;
      await h.send(batch([], [codexMark("earlier", 5)], { id: "late", from: rows.length + 1, to: rows.length }), { deviceId: "dev-a", userId: user });
      await h.drain();
      const own = await inputText(h, "team-1");
      expect(own).not.toContain(long("first"));
      expect(own).not.toContain(long("answer"));
      expect((JSON.parse(`${own}]}`) as { input: unknown[] }).input).toEqual([notReceived(3), item(long("second"))]);
      const taken = await textOf(h, { ...KEY, userId: user, teamId: team, tool: "codex" });
      expect((JSON.parse(`${taken}]}`) as { input: unknown[] }).input).toEqual([item(long("first"))]);
      expect(counted(h)).toEqual([{ seq: 2, n: 1, trace_id: traceOf("earlier") }, { seq: 6, n: 3, trace_id: traceOf("later") }]);
      expect(records(h).map((r) => [r.user_id, r.team_id, r.current_cursor])).toEqual([["user-a", "team-1", 3], [user, team, 1]]);
      expect(waiting(h)).toEqual([]);
      await readsBack(h, rows.slice(1));
    });
  }

  it("takes no answer to a request of another team, when a session changes its team on one socket", async () => {
    const h = make();
    h.open(true, on);
    const rows = twoRequests();
    h.team = "team-2";
    await h.send(batch(rows.slice(0, 5), [codexMark("t1", 5)]));
    h.team = "team-1";
    await h.send(batch(rows.slice(5), [codexMark("t2", rows.length)]));
    const own = await inputText(h, "team-1");
    expect(own).not.toContain(long("answer"));
    expect((JSON.parse(`${own}]}`) as { input: unknown[] }).input).toEqual([notReceived(1), item(long("second"))]);
    expect((JSON.parse(`${await inputText(h, "team-2")}]}`) as { input: unknown[] }).input).toEqual([item(long("first"))]);
    await readsBack(h, rows.slice(1));
  });
});

/** The bytes of a JSON value with the byte 0xff, which no UTF-8 text holds, at every "~". */
function notText(value: unknown): Buffer {
  const bytes = Buffer.from(JSON.stringify(value));
  for (let at = bytes.indexOf("~"); at >= 0; at = bytes.indexOf("~")) bytes[at] = 0xff;
  return bytes;
}

describe("one conversation per session: a request that is not text", () => {
  it("keeps its row, makes no piece, lets no turn wait, and the next good request goes into the conversation", async () => {
    const h = make();
    h.open(true, on);
    const request = (seq: number, tag: string, messages: unknown[]) => {
      const [row, reply] = call(seq, 1);
      return [{ ...row!, raw: httpRequest("/v1/messages", null, SESSION, notText({ model: "m", max_tokens: 100, tag, messages })).toString("base64") }, reply!];
    };
    // The byte stands in a message, then in a short field.
    const rows = [...request(1, "a", [{ role: "user", content: `${words("turn 0")}~` }]), ...request(3, "~", [{ role: "user", content: words("turn 0") }])];
    await h.send(batch(rows, [mark("t1", 4)]));
    for (const i of [0, 2]) expect((await h.store.rawOf("dev-a", STREAM, rows[i]!.seq))!.toString("base64")).toBe(rows[i]!.raw);
    expect(forms(h, h.sessions)).toEqual(["1F", "1F"]);
    expect(records(h)).toEqual([]);
    expect(h.query(h.sessions, "SELECT n FROM device_capture_conversation_pieces")).toEqual([]);
    expect(waiting(h)).toEqual([]);
    expect(h.query(h.sessions, "SELECT COUNT(*) AS n FROM device_capture_blocks")).toEqual([{ n: 0 }]);
    expect(h.logs).toContain("device-capture: conversation calls added=0 kept_whole=0 left_as_they_are=2");
    await h.send(batch(call(5, 3), [mark("t2", 6)]));
    expect(forms(h, h.sessions)).toEqual(["1F", "1F", "03"]);
    expect(calls(h)).toEqual([{ n: 1, seq: 5 }]);
    expect(records(h)).toMatchObject([{ current_cursor: 1 }]);
  });

  it("is kept out as a socket message, and neither its answer nor an answer that is not text counts as received", async () => {
    const h = make();
    h.open(true, on);
    const answer = (id: string, text: string) => [{ type: "response.created", response: { id } }, { type: "response.output_item.done", item: { type: "message", role: "assistant", content: [{ type: "output_text", text }] } }, { type: "response.completed", response: { id } }];
    const messages: ["c2s" | "s2c", unknown][] = [
      ["c2s", create([item(`${long("first")}~`)])],
      ...answer("r1", long("good answer")).map((m) => ["s2c", m] as ["s2c", unknown]),
      ["c2s", create([item(long("second"))], { previous_response_id: "r1" })],
      ...answer("r2", `${long("bad answer")}~`).map((m) => ["s2c", m] as ["s2c", unknown]),
      ["c2s", create([item(long("third"))], { previous_response_id: "r2" })],
    ];
    const rows: CaptureRow[] = [upgrade({ "session-id": "s-1" }), ...messages.map(([dir, message], i) => ({ ...wsMsgRow(i + 2, dir, message), raw: notText(message).toString("base64"), agent: AGENT }))];
    // The request that goes on from the one that is kept out comes in a later turn.
    await h.send(batch(rows.slice(0, 5), [codexMark("t1", 5)]));
    await h.send(batch(rows.slice(5), [codexMark("t2", rows.length)]));
    const text = await textOf(h, { ...KEY, tool: "codex" });
    expect(text).not.toContain("\ufffd");
    expect(text).not.toContain("good answer");
    expect(text).not.toContain("bad answer");
    expect((JSON.parse(`${text}]}`) as { input: unknown[] }).input).toEqual([
      { role: "system", name: "earlier part not received at call 1", content: [] },
      item(long("second")),
      { role: "system", name: "earlier part not received at call 2", content: [] },
      item(long("third")),
    ]);
    expect(calls(h)).toEqual([{ n: 1, seq: 6 }, { n: 2, seq: 10 }]);
    for (const row of rows.slice(1)) expect((await h.store.rawOf("dev-a", STREAM, row.seq))!.toString("base64")).toBe(row.raw);
    expect(waiting(h)).toEqual([]);
    expect(h.logs).toContain("device-capture: conversation calls added=0 kept_whole=0 left_as_they_are=1");
    expect(h.logs).toContain("device-capture: conversation calls added=2 kept_whole=0 left_as_they_are=0");
  });
});

describe("one conversation per session: a second answer for the team of a turn", () => {
  /** A second upload arrives while the first is processed, so the job of its turn asks for the team again after the step. */
  async function askedAgain(h: Rig, rows: CaptureRow[]) {
    const deps = (h.service as unknown as { d: { resolveIdentity: (...a: unknown[]) => Promise<unknown>; afterL0: (n: unknown) => Promise<void>; provisioner?: { run(): Promise<void> } } }).d;
    const resolve = deps.resolveIdentity;
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let first = true;
    deps.resolveIdentity = async (...a) => {
      if (first) ((first = false), await held);
      return resolve(...a);
    };
    // The answer changes after the first pass has given both turns their team, and before the job asks.
    const notice = deps.afterL0;
    deps.afterL0 = async (n) => {
      h.team = "team-2";
      return notice(n);
    };
    await h.service.ingest(DEV, batch(rows.slice(0, 2), [mark("t1", 2)]));
    await vi.waitFor(() => expect(first).toBe(false));
    deps.provisioner = { run: async () => {} };
    await h.service.ingest(DEV, batch(rows.slice(2), [mark("t2", 4)]), { userKey: "k", serviceId: "default" });
    release();
    await h.service.settle();
  }
  const teams = (h: Rig) => h.query(h.sessions, "SELECT turn_id, team_id, resolved, rev FROM device_capture_turns ORDER BY end_seq");
  const moved = [{ turn_id: "t1", team_id: "team-1", resolved: 1, rev: 0 }, { turn_id: "t2", team_id: "team-2", resolved: 1, rev: 0 }];

  it("takes the call to the conversation of the new team, and the old one keeps none of its text", async () => {
    const h = make();
    h.open(true, on);
    const rows = [...call(1, 1), ...call(3, 3)];
    await askedAgain(h, rows);
    expect(teams(h)).toEqual(moved);
    expect(cursors(h)).toEqual([["team-1", 3], ["team-2", 1]]);
    expect(h.query(h.sessions, "SELECT seq, conversation FROM device_capture_turn_calls ORDER BY seq")).toEqual([{ seq: 1, conversation: 1 }, { seq: 3, conversation: 2 }]);
    const own = await textOf(h);
    expect(count(own, chat(1)[0]!.content)).toBe(1);
    chat(3).slice(1).forEach((m) => expect(own).not.toContain(m.content));
    const other = await textOf(h, TEAM_2);
    chat(3).forEach((m) => expect(count(other, m.content)).toBe(1));
    expect(waiting(h)).toEqual([]);
    await readsBack(h, rows);
    // The same team once more adds nothing.
    h.store.setTaskAndTeam(h.store.turnsOf("user-a", 10, 0, { turnId: "t2" })[0]!, null, "team-2");
    expect(waiting(h)).toEqual([]);
  });

  it("writes only the turn with the setting off", async () => {
    const h = make();
    h.open(true);
    const rows = [...call(1, 1), ...call(3, 3)];
    await askedAgain(h, rows);
    expect(teams(h)).toEqual(moved);
    expect(h.query(h.sessions, "SELECT name FROM sqlite_master WHERE name LIKE 'device_capture_conversation%'")).toEqual([]);
    await readsBack(h, rows);
  });
});

describe("one conversation per session: very many calls that are not proved", () => {
  const on = { conversations: true };

  it("gives the state of the chat, with the earliest time of its request rows, and 0 when one of them is gone", async () => {
    const h = make();
    h.open(true, on);
    await h.send(batch(call(1, 1), [mark("t1", 2)]));
    await h.drain();
    h.close();
    const db = new DatabaseSync(h.sessions);
    // 150,000 more calls of the chat, each with its request row. One of the rows is older than the chat.
    const more = "WITH RECURSIVE c(i) AS (SELECT 2 UNION ALL SELECT i + 1 FROM c WHERE i <= 150000)";
    db.exec(`${more} INSERT INTO device_capture_turn_calls (device_id, stream_id, seq, trace_id, conversation, n) SELECT 'dev-a', '${STREAM}', 10 + i, 't', 1, i FROM c`);
    db.exec(`${more} INSERT INTO device_capture_conversation_pieces (conversation, n, at, length, text, ranges, sha256) SELECT 1, i, 0, 0, x'', x'', '' FROM c`);
    db.exec(`${more} INSERT INTO device_capture_rows (device_id, stream_id, seq, user_id, kind, t, body) SELECT 'dev-a', '${STREAM}', 10 + i, 'user-a', 'req', CASE WHEN i = 70000 THEN ${T0 - 5} ELSE ${T0} + i END, x'' FROM c`);
    db.exec("UPDATE device_capture_conversations SET current_cursor = 150001");
    db.close();
    h.open(true, on);
    const state = () => {
      const { n, calls, earliest } = h.store.conversationVersion(1)!;
      return [n, calls.length, earliest];
    };
    expect(state()).toEqual([150_001, 150_001, T0 - 5]);
    const again = new DatabaseSync(h.sessions);
    again.exec("DELETE FROM device_capture_rows WHERE seq = 80010");
    again.close();
    expect(state()).toEqual([150_001, 150_001, 0]);
  });
});

describe("one conversation per session: the compaction calls of Claude Code", () => {
  const COMPACTION = { ...SESSION, "x-claude-code-request-class": "compaction" };
  const INSTRUCTION = words("write a summary of this chat");
  const SUMMARY = { role: "user", content: words("summary of the chat") };
  const body = (messages: unknown[]) => ({ model: "m", max_tokens: 100, messages });
  /** One exchange with a request of these messages. */
  const ask = (seq: number, messages: unknown[], headers: Record<string, string> = SESSION) => call(seq, 0, headers, body(messages));
  const toolUse = (id: string) => ({ role: "assistant", content: [{ type: "tool_use", id, name: "Bash", input: { command: "ls" } }] });
  const result = (id: string) => ({ type: "tool_result", tool_use_id: id, content: words(`result ${id}`) });

  it("takes the call as a call of the chat, in the order of the rows, and holds each message once", async () => {
    const h = make();
    h.open(true, on);
    const instruction = { role: "user", content: INSTRUCTION };
    const after = [SUMMARY, { role: "assistant", content: words("turn after") }, { role: "user", content: words("go on") }];
    const rows = [...call(1, 1), ...call(3, 3), ...ask(5, [...chat(4), instruction], COMPACTION), ...ask(7, after.slice(0, 1)), ...ask(9, after)];
    await h.send(batch(rows.slice(0, 6), [mark("t1", 6)]));
    await h.send(batch(rows.slice(6), [mark("t2", 10)]));
    await h.drain();
    expect(records(h)).toMatchObject([{ session_id: "s-1", subagent_id: "", current_cursor: 5 }]);
    expect(calls(h)).toEqual([1, 3, 5, 7, 9].map((seq, i) => ({ n: i + 1, seq })));
    const text = await textOf(h);
    for (const m of [...chat(4), instruction, ...after]) expect(count(text, m.content)).toBe(1);
    await readsBack(h, rows);
  });

  it("adds no more than the last message for a second compaction with words that are in the text", async () => {
    const h = make();
    h.open(true, on);
    const instruction = { type: "text", text: INSTRUCTION };
    const go = { role: "user", content: words("go") };
    const first = [go, toolUse("u1"), { role: "user", content: [result("u1")] }];
    const second = [SUMMARY, toolUse("u2"), { role: "user", content: [result("u2")] }];
    const last = { role: "user", content: [result("u2"), instruction] };
    const rows = [
      ...ask(1, first),
      ...ask(3, [...first.slice(0, 2), { role: "user", content: [result("u1"), instruction] }], COMPACTION),
      ...ask(5, second),
      ...ask(7, [...second.slice(0, 2), last], COMPACTION),
    ];
    await h.send(batch(rows.slice(0, 6), [mark("t1", 6)]));
    await h.drain();
    const before = Buffer.byteLength(await textOf(h));
    await h.send(batch(rows.slice(6), [mark("t2", 8)]));
    await h.drain();
    expect(calls(h)).toEqual([1, 3, 5, 7].map((seq, i) => ({ n: i + 1, seq })));
    // The last result and the instruction are both in the text already: at most the whole message comes again.
    expect(Buffer.byteLength(await textOf(h)) - before).toBeLessThanOrEqual(Buffer.byteLength(JSON.stringify(last)) + 1);
    await readsBack(h, rows);
  });

  it("gives a call whose row arrives after a later call the next number, and the new version is proved", async () => {
    const lf = await langfuseStandIn();
    try {
      const h = make();
      h.sender = lf.sender;
      h.connection = lf.connection;
      h.open(true, { ...on, conversationExport: true });
      const first = call(1, 1);
      const late = ask(3, [...chat(2), { role: "user", content: INSTRUCTION }], COMPACTION);
      const next = call(5, 3);
      await h.send(batch([...first, { seq: 3, t: T0, kind: "gap", gap_to: 4, reason: "damaged_line" }, ...next], [mark("t1", 6)]));
      await h.drain();
      expect(calls(h)).toEqual([{ n: 1, seq: 1 }, { n: 2, seq: 5 }]);
      await h.send(batch(late, [], { from: 3, to: 4 }));
      await h.drain();
      expect(calls(h)).toEqual([{ n: 1, seq: 1 }, { n: 2, seq: 5 }, { n: 3, seq: 3 }]);
      await readsBack(h, [...first, ...late, ...next]);
      h.now += 31 * 60_000;
      await h.service.exportPass();
      h.now += 60_000;
      await h.service.exportPass();
      expect(h.query(h.sessions, "SELECT current_cursor, langfuse_cursor FROM device_capture_conversations")).toEqual([{ current_cursor: 3, langfuse_cursor: 3 }]);
    } finally {
      await lf.server.close();
    }
  });

  it("keeps the call of a subagent in the chat of that subagent", async () => {
    const h = make();
    h.open(true, on);
    await h.send(batch(call(1, 3, { ...COMPACTION, "x-claude-code-agent-id": "sub-1" }), [mark("t1", 2)]));
    expect(records(h).map((r) => [r.subagent_id, r.current_cursor])).toEqual([["sub-1", 1]]);
  });

  it("leaves a call without a session or without messages, and a class that only looks alike, as they are", async () => {
    const h = make();
    h.open(true, on);
    const nameless = call(1, 1, { "x-claude-code-request-class": "compaction" });
    const input = call(3, 0, COMPACTION, { model: "m", input: [] });
    const contents = call(5, 0, COMPACTION, { model: "m", contents: [] });
    const alike = call(7, 1, { ...SESSION, "x-claude-code-request-class": "compaction_summary" });
    await h.send(batch([...nameless, ...input, ...contents, ...alike], [mark("t1", 8)]));
    expect(records(h)).toEqual([]);
    expect(forms(h, h.sessions)).toEqual(["1F", "1F", "1F", "1F"]);
    expect(waiting(h)).toEqual([]);
  });
});

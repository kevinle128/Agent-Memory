/** The export with one conversation per session: which way a turn goes, what is sent and when, and the proof. */

import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ARCHIVE, back, fakeObjects, weekLater } from "./archive-test-support.js";
import { conversationProof, type ProvedCall } from "./conversation-proof.js";
import { rebuild, type Range } from "./conversation.js";
import { readCallRecord, readConversation } from "./langfuse-client.js";
import type { LangfuseSender, SendOutcome } from "./langfuse-export.js";
import { callRecordId, conversationRecordId, conversationTraceId, turnTraceId } from "./langfuse-trace.js";
import { AGENT, batch, DEV, mark, rig, STREAM, T0, type Rig } from "./sessions-test-support.js";
import type { CaptureBatch } from "./service.js";
import { DeviceCaptureStore, type CaptureRow, type CaptureStoreOptions, type TurnRecord } from "./store.js";
import { claudeSse, fakeLangfuse, httpRequest, httpResponse, sendJson, sse, wsFrameRow, wsFrames, wsFramesShared, wsMsgRow, wsOpenRow, type FakeRequest } from "./test-support.js";

const rigs: Rig[] = [];
const servers: { close(): Promise<void> }[] = [];
const make = () => (rigs.push(rig()), rigs.at(-1)!);
afterEach(async () => {
  vi.restoreAllMocks();
  for (const r of rigs.splice(0)) r.remove();
  await Promise.all(servers.splice(0).map((s) => s.close()));
});

type Options = Omit<CaptureStoreOptions, "sessionsFile" | "log">;
const OFF: Options = { conversations: true };
const ON: Options = { conversations: true, conversationExport: true };

interface Span {
  traceId: string;
  spanId: string;
  name: string;
  attributes: { key: string; value: { stringValue?: string } }[];
}
const attr = (s: Span, key: string) => s.attributes.find((a) => a.key === key)?.value.stringValue;

/** A sender that keeps the spans of each body, and answers what the test says. */
function stand(h: Rig) {
  const lf = {
    answer: (): SendOutcome => ({ outcome: "sent" }),
    bodies: [] as Span[][],
    /** The turns that went up in the old form, whose turn record holds the first request. */
    whole: (): string[] => lf.bodies.flat().filter((s) => s.name === "device-turn" && attr(s, "langfuse.trace.input") !== undefined).map((s) => attr(s, "langfuse.trace.metadata.turnId")!),
  };
  h.sender = {
    send: async (json) => {
      const out = lf.answer();
      if (out.outcome === "sent") lf.bodies.push((JSON.parse(json) as { resourceSpans: { scopeSpans: { spans: Span[] }[] }[] }).resourceSpans[0]!.scopeSpans[0]!.spans);
      return out;
    },
  } satisfies LangfuseSender;
  return lf;
}

const chat = (turns: number) => Array.from({ length: turns }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `invented message ${i} `.repeat(30) }));
const SESSION = { "x-claude-code-session-id": "s-1" };

/** One exchange whose request holds the first `turns` messages of one chat. Without a session id it is in no conversation. */
function call(seq: number, turns: number, headers: Record<string, string> = SESSION, messages: unknown[] = chat(turns)): CaptureRow[] {
  const request = httpRequest("/v1/messages", { model: "m", max_tokens: 100, messages }, headers);
  return [
    { seq, t: T0 + seq, kind: "req", ex: `e${seq}`, tool: "claude", agent: AGENT, pid: null, raw: request.toString("base64") },
    { seq: seq + 1, t: T0 + seq + 1, kind: "res", ex: `e${seq}`, tool: "claude", agent: AGENT, pid: null, status: 200, raw: httpResponse(200, claudeSse(`answer ${seq}`)).toString("base64") },
  ];
}

const sql = (h: Rig, statement: string) => {
  const db = new DatabaseSync(h.sessions);
  db.exec(statement);
  db.close();
};
const marks = (h: Rig) => h.query<{ turn_id: string; langfuse_done: number }>(h.sessions, "SELECT turn_id, langfuse_done FROM device_capture_turns ORDER BY turn_id").map((r) => `${r.turn_id}:${r.langfuse_done}`);
const cursors = (h: Rig) => h.query<{ current_cursor: number; langfuse_cursor: number }>(h.sessions, "SELECT current_cursor, langfuse_cursor FROM device_capture_conversations ORDER BY id").map((r) => [r.current_cursor, r.langfuse_cursor]);
const answers = (h: Rig) => h.query<{ answer_sha256: string | null }>(h.sessions, "SELECT answer_sha256 FROM device_capture_conversation_pieces ORDER BY conversation, n").map((r) => r.answer_sha256);
/** As after a proof of everything: the cursors are equal and each call has the hash of its answer. */
const proved = (h: Rig) => sql(h, "UPDATE device_capture_conversations SET langfuse_cursor = current_cursor; UPDATE device_capture_conversation_pieces SET answer_sha256 = 'sent'");

/** A turn with a chat call, then a turn whose only call is in no conversation. */
async function twoTurns(h: Rig) {
  await h.send(batch(call(1, 1), [mark("t1", 2)]));
  await h.send(batch(call(3, 3, {}), [mark("t2", 4)]));
  await h.service.exportPass();
}

async function restart(h: Rig, options: Options) {
  h.open(true, options);
  await h.drain();
  await h.service.exportPass();
}

describe("the export of conversations: the setting", () => {
  it("is refused without the conversations", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "conversation-export-"));
    const store = new DeviceCaptureStore(path.join(dir, "metadata.history.db"), { sessionsFile: true, conversationExport: true });
    expect(() => store.init()).toThrow("CAPTURE_CONVERSATION_EXPORT=on needs CAPTURE_CONVERSATIONS=on");
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("the export of conversations: which way a turn goes", () => {
  it("takes a turn with a call in a conversation, and leaves every other turn the old way", async () => {
    const h = make();
    const lf = stand(h);
    h.open(true, ON);
    await twoTurns(h);
    // A turn whose only call is a side call, as for a title, has a session id but nothing in a conversation.
    await h.send(batch(call(5, 1, { ...SESSION, "x-claude-code-request-class": "title" }), [mark("t3", 6)]));
    await h.service.exportPass();
    expect(lf.whole()).toEqual(["t2", "t3"]);
    expect(marks(h)).toEqual(["t1:2", "t2:1", "t3:1"]);
    expect(cursors(h)).toEqual([[1, 0]]);
  });

  for (const [what, options, up] of [["not", ON, ["t1"]], ["", OFF, ["t1", "t2"]]] as const) {
    it(`does ${what} send a turn that waits for the conversation step the old way, with the form ${options === ON ? "on" : "off"}`, async () => {
      const h = make();
      const lf = stand(h);
      h.open(true, options);
      // The step runs for the first turn only, so the second one stays waiting; neither goes up while Langfuse is down.
      const due = h.store.dueTurns.bind(h.store);
      vi.spyOn(h.store, "dueTurns").mockImplementation((limit, o) => due(limit, o).filter((t) => t.turnId !== "t2"));
      lf.answer = () => ({ outcome: "down" });
      await h.send(batch(call(1, 1, {}), [mark("t1", 2)]));
      await h.send(batch(call(3, 3, {}), [mark("t2", 4)]));
      lf.answer = () => ({ outcome: "sent" });
      h.now += 3 * 60_000;
      // One batch takes the turns of a session one after the other: the second one is not added while it waits.
      await h.service.exportPass();
      expect(lf.whole()).toEqual(up);
    });
  }

  it("sends nothing again at a start when the form was never on", async () => {
    const h = make();
    const lf = stand(h);
    h.open(true, OFF);
    await h.send(batch(call(1, 1), [mark("t1", 2)]));
    await h.send(batch(call(3, 3), [mark("t2", 4)]));
    await restart(h, OFF);
    await restart(h, OFF);
    expect(lf.whole()).toEqual(["t1", "t2"]);
    expect(marks(h)).toEqual(["t1:1", "t2:1"]);
  });

  for (const [what, off] of [["", OFF], [", also when the conversations are off again", {}]] as const) {
    it(`sends each turn that it took and did not prove once, whole, when it is switched off${what}`, async () => {
      const h = make();
      const lf = stand(h);
      h.open(true, ON);
      await h.send(batch(call(1, 1), [mark("t1", 2)]));
      await h.send(batch(call(3, 3), [mark("t2", 4)]));
      await h.service.exportPass();
      expect(lf.whole()).toEqual([]);
      h.close();
      // The first call is proved.
      sql(h, "UPDATE device_capture_conversations SET langfuse_cursor = 1");
      await restart(h, off);
      await restart(h, off);
      expect(lf.whole()).toEqual(["t2"]);
      expect(marks(h)).toEqual(["t1:2", "t2:1"]);
    });
  }
});

describe("the export of conversations: what Langfuse is proved to hold", () => {
  for (const [form, options, marked] of [["on", ON, ["t1:2", "t2:2"]], ["off", OFF, ["t1:1", "t2:1"]]] as const) {
  it(`goes back before a call whose turn is opened again by a late reply, and the hash of its answer goes, with the form ${form}`, async () => {
    const h = make();
    stand(h);
    h.open(true, options);
    await h.send(batch(call(1, 1), [mark("t1", 2)]));
    await h.send(batch([call(3, 3)[0]!], [mark("t2", 3)]));
    proved(h);
    await h.send(batch([call(3, 3)[1]!]));
    await h.drain();
    expect(cursors(h)).toEqual([[2, 1]]);
    expect(answers(h)).toEqual(["sent", null]);
    expect(marks(h)).toEqual(marked);
  });
  }

  it("goes back before a call that a late mark gives to another turn, also after a proof that came in between", async () => {
    const h = make();
    stand(h);
    h.open(true, ON);
    await h.send(batch([...call(1, 1), ...call(3, 3)], [mark("later", 4)]));
    proved(h);
    const step = vi.spyOn(h.store, "dueTurns").mockReturnValue([]);
    await h.send(batch([], [mark("earlier", 2)], { id: "late", from: 5, to: 4 }));
    // A proof of what was sent before the mark, between the mark and the step.
    proved(h);
    step.mockRestore();
    await h.drain();
    expect(cursors(h)).toEqual([[2, 0]]);
  });

  it("counts a lost proof for its call, and one of the whole conversation for each call", async () => {
    const h = make();
    h.open(true, ON);
    await h.send(batch(call(1, 1), [mark("t1", 2)]));
    await h.send(batch([call(3, 3)[0]!], [mark("t2", 3)]));
    const lost = () => [h.store.lostProofs(1, 1), h.store.lostProofs(1, 2), h.store.lostProofs(1)];
    await h.send(batch([call(3, 3)[1]!]));
    await h.drain();
    expect(lost()).toEqual([0, 1, 1]);
    proved(h);
    expect(h.store.giveUpProof(1, 2)).toBe(true);
    expect(lost()).toEqual([1, 2, 2]);
  });

  for (const [form, options] of [["on", ON], ["off", OFF]] as const) {
    it(`goes back before a call of a socket that got more of its reply after the end of its turn, with the form ${form}`, async () => {
      const h = make();
      stand(h);
      h.open(true, options);
      const open: CaptureRow = { ...wsOpenRow(1), agent: AGENT, req: Buffer.from("GET /backend-api/codex/responses HTTP/1.1\r\nsession-id: cx-1\r\n\r\n").toString("base64") };
      const msg = (seq: number, dir: "c2s" | "s2c", m: unknown): CaptureRow => ({ ...wsMsgRow(seq, dir, m), agent: AGENT });
      const create = (text: string) => ({ type: "response.create", model: "gpt", input: [{ type: "message", role: "user", content: [{ type: "input_text", text }] }] });
      const codex = (turn: string, end: number) => ({ turn_id: turn, session_id: "session-1", tool: "codex" as const, key: { agent: AGENT }, end_seq: end, ended_at: T0 + end * 10 });
      await h.send(batch([open, msg(2, "c2s", create("one")), msg(3, "s2c", { type: "response.created", response: { id: "r1" } })], [codex("c1", 3)]));
      proved(h);
      await h.send(batch([msg(4, "s2c", { type: "response.completed", response: { id: "r1" } }), msg(5, "c2s", create("two"))], [codex("c2", 5)]));
      expect(cursors(h)).toEqual([[2, 0]]);
      expect(answers(h)).toEqual([null, null]);
    });
  }
});

// ── a stand-in of Langfuse that answers for what it took ─────────────────────────────────────────

interface Copy {
  id: string;
  traceId: string;
  name: string;
  input?: string;
  output?: string;
  metadata: Record<string, string>;
  json: string;
  /** When the record starts: a question with a time range gives it only from inside the range. A copy made by hand has none. */
  start?: number;
}

const META = "langfuse.observation.metadata.";

/** Takes bodies as Langfuse does and keeps every copy of each record; a question for ids gets their metadata. */
async function langfuse() {
  const lf = {
    records: new Map<string, Copy[]>(),
    /** The copies of each body that was taken, in the order they came. */
    bodies: [] as Copy[][],
    answer: (_json: string): SendOutcome => ({ outcome: "sent" }),
    /** A record that is taken with a 200 and not kept. */
    drop: (_copy: Copy): boolean => false,
    during: undefined as ((what: "send" | "question") => Promise<void>) | undefined,
    questions: 0,
    /** Every question, in the order they came. */
    requests: [] as FakeRequest[],
    /** True while a question gets no answer. */
    refuses: (): boolean => false,
    /** The number of record ids of each question. */
    asked: [] as number[],
    sender: undefined as unknown as LangfuseSender,
    connection: { host: "", publicKey: "pk", secretKey: "sk" },
    latest: (id: string) => lf.records.get(id)?.at(-1),
    /** The records of the calls that went up, in order: number, trace and answer. */
    calls: () => lf.bodies.flat().filter((c) => c.metadata.call !== undefined),
    conversations: () => lf.bodies.flat().filter((c) => c.name === "conversation"),
  };
  lf.sender = {
    send: async (json) => {
      await lf.during?.("send");
      const out = lf.answer(json);
      if (out.outcome !== "sent") return out;
      const spans = (JSON.parse(json) as { resourceSpans: { scopeSpans: { spans: (Span & Record<string, unknown>)[] }[] }[] }).resourceSpans[0]!.scopeSpans[0]!.spans;
      const body = spans.map((s): Copy => ({
        id: s.spanId, traceId: s.traceId, name: s.name, input: attr(s, "langfuse.observation.input") ?? attr(s, "langfuse.trace.input"), output: attr(s, "langfuse.observation.output") ?? attr(s, "langfuse.trace.output"),
        metadata: Object.fromEntries(s.attributes.filter((a) => a.key.startsWith(META)).map((a) => [a.key.slice(META.length), a.value.stringValue!])), json: JSON.stringify(s), start: Number(BigInt(String(s.startTimeUnixNano)) / 1_000_000n),
      }));
      lf.bodies.push(body);
      for (const c of body) if (!lf.drop(c)) (lf.records.get(c.id) ?? lf.records.set(c.id, []).get(c.id)!).push(c);
      return out;
    },
  };
  const server = await fakeLangfuse((req, res) => {
    void (async () => {
      lf.questions += 1;
      await lf.during?.("question");
      if (lf.refuses()) return void res.writeHead(503).end();
      const [filter] = JSON.parse(req.query.get("filter")!) as { value: string[] | string }[];
      if (Array.isArray(filter!.value)) lf.asked.push(filter!.value.length);
      const from = Date.parse(req.query.get("fromStartTime") ?? ""), to = Date.parse(req.query.get("toStartTime") ?? "");
      // Without a bound the comparison with NaN is false.
      const found = [filter!.value].flat().flatMap((id) => lf.records.get(id) ?? []).filter((c) => !(c.start! < from || c.start! >= to));
      const texts = req.query.get("fields")!.includes("io");
      sendJson(res, { data: found.map((c) => ({ id: c.id, traceId: c.traceId, metadata: c.metadata, ...(texts ? { input: c.input, output: c.output ?? null } : {}) })), meta: {} });
    })();
  });
  servers.push(server);
  lf.connection.host = server.url;
  lf.requests = server.requests;
  return lf;
}
type Langfuse = Awaited<ReturnType<typeof langfuse>>;

const MIN = 60_000;
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const pass = (h: Rig) => h.service.exportPass();

/** A Core with the form of the conversations on and a team whose Langfuse is the stand-in. */
async function exporting() {
  const h = make();
  const lf = await langfuse();
  h.sender = lf.sender;
  h.connection = lf.connection;
  h.open(true, ON);
  return { h, lf };
}

/** Lets the quiet time pass and sends, then asks. */
async function sendAndProve(h: Rig) {
  h.now += 31 * MIN;
  await pass(h);
  h.now += MIN;
  await pass(h);
}

const conversationText = async (h: Rig, teamId = "team-1", sessionId = "s-1") => {
  const key = { userId: "user-a", teamId, tool: "claude", sessionId, subagentId: "" };
  return { trace: conversationTraceId(key), text: (await h.store.conversationText(key, h.store.conversationCursor(key))).toString() };
};
const traceOf = (turnId: string, sessionId = "session-1") => turnTraceId({ deviceId: "dev-a", streamId: STREAM, sessionId, turnId });
const answerOf = (seq: number) => claudeSse(`answer ${seq}`);

/** The next call of the session of `call`, in a turn of its own. */
function nextCall(h: Rig) {
  const k = cursors(h)[0]?.[0] ?? 0;
  return batch(call(2 * k + 1, 2 * k + 1), [mark(`t${k + 1}`, 2 * k + 2)]);
}

/** The rows and the mark of one call of the chat of another session. */
const otherChat = (seq: number, sessionId: string) => batch(call(seq, 1, { "x-claude-code-session-id": sessionId }), [mark(sessionId, seq + 1)]);

/** A call that comes while a pass runs. Not with `h.send`: that one waits for the pass that runs. */
async function callDuringPass(h: Rig) {
  const k = cursors(h)[0]![0]!;
  await h.service.ingest(DEV, nextCall(h));
  await vi.waitFor(() => expect(cursors(h)[0]![0]).toBe(k + 1), { timeout: 20_000 });
}

/**
 * The clock, one minute in each step, with a pass in each. In the minutes that `talks` names, a call is added after the
 * pass. `sent` holds the steps in which a conversation record went up.
 */
function minutes(h: Rig, lf: Langfuse, talks: (minute: number) => boolean = (m) => m % 10 === 0) {
  const began = h.now;
  const sent: number[] = [];
  let next = 0;
  return {
    sent,
    now: () => (h.now - began) / MIN,
    /** Goes on up to and with the step `last`. */
    async to(last: number) {
      for (; next <= last; next++) {
        h.now = Math.max(h.now, began + next * MIN);
        const count = lf.conversations().length;
        await pass(h);
        if (talks(next)) await h.send(nextCall(h));
        if (lf.conversations().length > count) sent.push(next);
      }
    },
  };
}

describe("the export of conversations: the read of the waiting turns", () => {
  it("still uses the index of the team, and looks a waiting turn up by its key", async () => {
    const h = make();
    h.open(true, ON);
    const db = h.store.connection();
    const prepare = db.prepare.bind(db);
    const seen: string[] = [];
    db.prepare = (statement: string) => (seen.push(statement), prepare(statement));
    h.store.headTurns("langfuse", 10, { teamId: "team-1", now: T0, tried: false });
    db.prepare = prepare;
    const plan = (prepare(`EXPLAIN QUERY PLAN ${seen[0]}`).all(...Array(seen[0]!.match(/\?/g)!.length).fill("x")) as { detail: string }[]).map((r) => r.detail).filter((d) => /^(SEARCH|SCAN)/.test(d));
    expect(plan.filter((d) => d.includes("device_capture_turns_waiting_langfuse_team"))).toHaveLength(2);
    expect(plan.filter((d) => !d.includes("device_capture_turns_waiting_langfuse_team"))).toEqual([expect.stringMatching(/^SEARCH d USING .*INDEX sqlite_autoindex_device_capture_conversation_due_1 \(device_id=\? AND stream_id=\? AND turn_id=\?\)/)]);
  });
});

describe("the export of conversations: the new searches", () => {
  /** The plan of every statement that `run` prepares on this connection. */
  function plans(db: DatabaseSync, run: () => void): { sql: string; plan: string }[] {
    const prepare = db.prepare.bind(db);
    const seen: string[] = [];
    db.prepare = (statement: string) => (seen.push(statement), prepare(statement));
    run();
    db.prepare = prepare;
    return seen.map((sql) => ({ sql, plan: (prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...Array(sql.match(/\?/g)?.length ?? 0).fill("x")) as { detail: string }[]).map((r) => r.detail).join(" | ") }));
  }

  it("at a start with the form off, read no table as a whole", async () => {
    const h = make();
    stand(h);
    h.open(true, ON);
    await h.send(batch(call(1, 1), [mark("t1", 2)]));
    h.close();
    // The statements of the start are recorded on the connection that the next store opens.
    const prepare = DatabaseSync.prototype.prepare;
    const seen: string[] = [];
    vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (this: DatabaseSync, statement: string) {
      seen.push(statement);
      return prepare.call(this, statement);
    });
    h.open(true, OFF);
    vi.restoreAllMocks();
    const from = seen.findIndex((s) => s.includes("name = 'device_capture_turns_taken'"));
    const plan = plans(h.store.connection(), () => {
      for (const statement of seen.slice(from + 1)) if (/device_capture_(turns|turn_calls|conversations)\b/.test(statement)) h.store.connection().prepare(statement);
    });
    // A scan of one of these indexes reads only the rows that it is for.
    const scans = plan.filter(({ plan: detail }) => /SCAN (?!\S+ USING (COVERING )?INDEX (device_capture_conversations_unproved|device_capture_turns_taken))/.test(detail));
    expect(scans).toEqual([]);
    expect(plan.find(({ sql }) => sql.startsWith("SELECT 1 FROM main.device_capture_turns"))!.plan).toContain("device_capture_turns_taken");
    const calls = plan.find(({ sql }) => sql.includes("device_capture_turn_calls c"))!;
    expect(calls.plan).toMatch(/SCAN v USING INDEX device_capture_conversations_unproved \| SEARCH c USING INDEX device_capture_turn_calls_conversation/);
  });

  it("find the unproved conversations by their index, for all teams and for one", () => {
    const h = make();
    h.open(true, ON);
    const found = plans(h.store.connection(), () => (h.store.unprovedConversations(), h.store.unprovedConversations("team-1")));
    expect(found).toHaveLength(2);
    for (const { plan } of found) expect(plan).toMatch(/USING INDEX device_capture_conversations_unproved/);
  });
});

describe("the export of conversations: what goes up and when", () => {
  it("sends a quiet session: the records of its calls, then the conversation alone, and proves it with a question", async () => {
    const { h, lf } = await exporting();
    await h.send(batch(call(1, 1), [mark("t1", 2)]));
    await h.send(batch(call(3, 3), [mark("t2", 4)]));
    h.now += 29 * MIN;
    await pass(h);
    expect(lf.bodies).toEqual([]);
    h.now += 2 * MIN;
    await pass(h);
    const { trace, text } = await conversationText(h);
    expect(lf.bodies.at(-1)!.map((c) => [c.id, c.traceId])).toEqual([[conversationRecordId(trace), trace]]);
    const conversation = lf.latest(conversationRecordId(trace))!;
    expect(conversation.input).toBe(`${text}]}`);
    expect(conversation.output).toBe(answerOf(3));
    expect(conversation.metadata).toEqual({ cursor: "2", proof: expect.stringMatching(/^[0-9a-f]{64}$/) });
    // Each request comes back from what Langfuse got: the ranges of its record on the text of the conversation.
    for (const [seq, turn] of [[1, "t1"], [3, "t2"]] as const) {
      const record = lf.latest(callRecordId(traceOf(turn), seq))!;
      const request = rebuild(JSON.parse(record.input!) as Range[], (at, length) => Buffer.from(conversation.input!).subarray(at, at + length));
      expect(sha(request.toString())).toBe(record.metadata.sha256);
      expect(request).toEqual(Buffer.from(call(seq, seq)[0]!.raw!, "base64").subarray(-request.length));
      expect(record.output).toBe(answerOf(seq));
      expect(record.metadata).toMatchObject({ conversation: trace, answer_sha256: sha(answerOf(seq)) });
    }
    expect(cursors(h)).toEqual([[2, 0]]);
    h.now += MIN;
    await pass(h);
    expect(cursors(h)).toEqual([[2, 2]]);
    const sent = lf.bodies.length;
    h.now += 24 * 60 * MIN;
    await pass(h);
    expect([lf.bodies.length, lf.questions]).toEqual([sent, 1]);
  });

  it("sends the same version again when Langfuse answers 200 and drops a record, and no newer one before the proof", async () => {
    const { h, lf } = await exporting();
    await h.send(batch(call(1, 1), [mark("t1", 2)]));
    let drops = 1;
    lf.drop = (c) => c.name === "conversation" && drops-- > 0;
    await sendAndProve(h);
    await h.send(batch(call(3, 3), [mark("t2", 4)]));
    h.now += 13 * MIN;
    await pass(h);
    expect([cursors(h), lf.conversations().map((c) => c.metadata.cursor)]).toEqual([[[2, 0]], ["1"]]);
    h.now += 2 * MIN;
    await pass(h);
    expect(lf.conversations().map((c) => c.metadata.cursor)).toEqual(["1", "1"]);
    await sendAndProve(h);
    await sendAndProve(h);
    expect(cursors(h)).toEqual([[2, 2]]);
    expect(lf.conversations().map((c) => c.metadata.cursor)).toEqual(["1", "1", "2"]);
  });

  it("holds back no other session when Langfuse refuses one for a day", async () => {
    const { h, lf } = await exporting();
    lf.answer = (json) => (json.includes('"s-refused"') ? { outcome: "permanent", status: 413 } : { outcome: "sent" });
    await h.send(batch(call(1, 1, { "x-claude-code-session-id": "s-refused" }), [mark("t1", 2)]));
    await h.send(batch(call(3, 3), [mark("t2", 4)]));
    for (let hour = 0; hour < 24; hour++) {
      h.now += 60 * MIN;
      await pass(h);
    }
    expect(cursors(h)).toEqual([[1, 0], [1, 1]]);
    expect(h.logs.filter((l) => l.includes("does not take conversation"))).toHaveLength(1);
  });

  for (const failed of [{ outcome: "down", status: 503 }, { outcome: "transient", status: 503 }, { outcome: "broken", error: "TimeoutError" }] as const) {
    it(`starts the session again from its first POST after its wait, when a POST is ${failed.outcome}`, async () => {
      const { h, lf } = await exporting();
      await h.send(batch(call(1, 1), [mark("t1", 2)]));
      // The records of the calls are taken, the conversation is not.
      let posts = 0;
      lf.answer = () => (++posts === 2 ? failed : { outcome: "sent" });
      h.now += 31 * MIN;
      await pass(h);
      h.now += MIN;
      await pass(h);
      expect([posts, lf.conversations()]).toEqual([2, []]);
      // After a broken connection the session also has a wait of its own, as after a refusal.
      h.now += (failed.outcome === "broken" ? 15 : 2) * MIN;
      await pass(h);
      h.now += MIN;
      await pass(h);
      expect(cursors(h)).toEqual([[1, 1]]);
      expect([lf.calls().length, lf.conversations().length]).toEqual([2, 1]);
    });
  }

  it("asks for at most 100 records in one question", async () => {
    const { h, lf } = await exporting();
    const rows = Array.from({ length: 110 }, (_, i) => call(2 * i + 1, 1)).flat();
    await h.send(batch(rows, [mark("t1", 220)]));
    await sendAndProve(h);
    expect(lf.asked).toEqual([100, 11]);
    expect(cursors(h)).toEqual([[110, 110]]);
  });

  for (const during of ["send", "question"] as const) {
    it(`keeps the cursors different for a chat that comes during the ${during}, and sends it next`, async () => {
      const { h, lf } = await exporting();
      await h.send(batch(call(1, 1), [mark("t1", 2)]));
      let once = true;
      lf.during = async (what) => {
        if (what !== during || !once) return;
        once = false;
        // Stored at once; the step of the drain runs beside the send.
        await h.service.ingest(DEV, batch(call(3, 3), [mark("t2", 4)]));
        await vi.waitFor(() => expect(cursors(h)[0]![0]).toBe(2), { timeout: 20_000 });
      };
      await sendAndProve(h);
      expect(cursors(h)).toEqual([[2, 1]]);
      await sendAndProve(h);
      expect(cursors(h)).toEqual([[2, 2]]);
      expect(lf.conversations().map((c) => c.metadata.cursor)).toEqual(["1", "2"]);
    });
  }

  for (const [when, steps, sends] of [["before the send", 0, 1], ["after the send", 1, 1], ["after the proof", 2, 1]] as const) {
    it(`asks Langfuse first after a restart ${when}, and sends only what is missing`, async () => {
      const { h, lf } = await exporting();
      await h.send(batch(call(1, 1), [mark("t1", 2)]));
      if (steps > 0) ((h.now += 31 * MIN), await pass(h));
      if (steps > 1) ((h.now += MIN), await pass(h));
      h.open(true, ON);
      h.now += 2 * MIN;
      await pass(h);
      h.now += MIN;
      await pass(h);
      expect(cursors(h)).toEqual([[1, 1]]);
      expect(lf.conversations()).toHaveLength(sends);
      expect(lf.calls()).toHaveLength(sends);
    });
  }

  it("sends only the record that Langfuse lost when Core starts again before the proof", async () => {
    const { h, lf } = await exporting();
    await h.send(batch(call(1, 1), [mark("t1", 2)]));
    await h.send(batch(call(3, 3), [mark("t2", 4)]));
    lf.drop = (c) => c.id === callRecordId(traceOf("t2"), 3);
    h.now += 31 * MIN;
    await pass(h);
    lf.drop = () => false;
    h.open(true, ON);
    h.now += 2 * MIN;
    await pass(h);
    // The call that was held does not go again; the last one goes always, since the conversation takes its answer.
    expect(lf.calls().map((c) => c.metadata.call)).toEqual(["1", "2", "2"]);
    h.now += MIN;
    await pass(h);
    expect(cursors(h)).toEqual([[2, 2]]);
  });
});

describe("the export of conversations: replies and marks that come late", () => {
  /** The second turn has its request only; its reply comes with the last batch. */
  async function withLateReply(h: Rig) {
    await h.send(batch(call(1, 1), [mark("t1", 2)]));
    await h.send(batch([call(3, 3)[0]!], [mark("t2", 3)]));
  }
  const reply = () => batch([call(3, 3)[1]!]);

  it("sends a call again when its reply comes after the proof, and only then the cursors are equal", async () => {
    const { h, lf } = await exporting();
    await withLateReply(h);
    await sendAndProve(h);
    expect(cursors(h)).toEqual([[2, 2]]);
    const id = callRecordId(traceOf("t2"), 3);
    expect(lf.latest(id)!.output).toBeUndefined();
    await h.send(reply());
    await h.drain();
    expect(cursors(h)).toEqual([[2, 1]]);
    await sendAndProve(h);
    expect(lf.latest(id)!.output).toBe(answerOf(3));
    expect(lf.latest(conversationRecordId((await conversationText(h)).trace))!.output).toBe(answerOf(3));
    expect(cursors(h)).toEqual([[2, 2]]);
  });

  it("does not move the cursor for a proof that was on the way when a reply came, and sends the new answer", async () => {
    const { h, lf } = await exporting();
    await withLateReply(h);
    h.now += 31 * MIN;
    await pass(h);
    // The step of the turn is done again before the question.
    await h.send(reply());
    await h.drain();
    h.now += MIN;
    await pass(h);
    expect(cursors(h)).toEqual([[2, 0]]);
    h.now += 15 * MIN;
    await pass(h);
    await sendAndProve(h);
    expect(lf.latest(callRecordId(traceOf("t2"), 3))!.output).toBe(answerOf(3));
    expect(cursors(h)).toEqual([[2, 2]]);
  });

  it("does not send a session while one of its turns waits for the conversation step", async () => {
    const { h, lf } = await exporting();
    await withLateReply(h);
    const step = vi.spyOn(h.store, "dueTurns").mockReturnValue([]);
    await h.send(reply());
    h.now += 31 * MIN;
    await pass(h);
    expect(lf.bodies).toEqual([]);
    step.mockRestore();
    await h.drain();
    await sendAndProve(h);
    expect(cursors(h)).toEqual([[2, 2]]);
  });

  for (const when of ["after the proof", "with the proof on the way", "with a restart right after the mark"] as const) {
    it(`sends a call that a late mark moved again under its new trace, ${when}`, async () => {
      const { h, lf } = await exporting();
      await h.send(batch([...call(1, 1), ...call(3, 3)], [mark("later", 4)]));
      h.now += 31 * MIN;
      await pass(h);
      if (when === "after the proof") ((h.now += MIN), await pass(h));
      await h.send(batch([], [mark("earlier", 2)], { id: "late", from: 5, to: 4 }));
      if (when === "with a restart right after the mark") h.open(true, ON);
      await h.drain();
      h.now += MIN;
      await pass(h);
      expect(cursors(h)).toEqual([[2, 0]]);
      h.now += 15 * MIN;
      await pass(h);
      await sendAndProve(h);
      expect(cursors(h)).toEqual([[2, 2]]);
      expect(lf.latest(callRecordId(traceOf("earlier"), 1))).toMatchObject({ traceId: traceOf("earlier"), metadata: { call: "1" } });
      expect(lf.latest(callRecordId(traceOf("later"), 3))).toMatchObject({ traceId: traceOf("later"), metadata: { call: "2" } });
    });
  }
});

describe("the export of conversations: between the two forms", () => {
  it("sends each unproved turn whole when switched off, and the same ids again when switched on", async () => {
    const { h, lf } = await exporting();
    await h.send(batch(call(1, 1), [mark("t1", 2)]));
    await h.send(batch(call(3, 3), [mark("t2", 4)]));
    lf.drop = () => true;
    h.now += 31 * MIN;
    await pass(h);
    lf.drop = () => false;
    const small = () => lf.calls().map((c) => c.id);
    const first = small();
    await restart(h, OFF);
    expect(lf.bodies.flat().filter((c) => c.name === "device-turn" && c.input !== undefined).map((c) => c.traceId)).toEqual([traceOf("t1"), traceOf("t2")]);
    h.open(true, ON);
    h.now += 2 * MIN;
    await pass(h);
    h.now += MIN;
    await pass(h);
    expect(cursors(h)).toEqual([[2, 2]]);
    expect(small()).toEqual([...first, ...first]);
  });

  it("sends a session from call 1 at the first switch-on, and every record of the old way stays as it was", async () => {
    const h = make();
    const lf = await langfuse();
    h.sender = lf.sender;
    h.connection = lf.connection;
    h.open(true, OFF);
    await h.send(batch(call(1, 1), [mark("t1", 2)]));
    await h.send(batch(call(3, 3), [mark("t2", 4)]));
    const old = lf.bodies.flat().map((c) => c.id);
    expect(marks(h)).toEqual(["t1:1", "t2:1"]);
    h.open(true, ON);
    h.now += 2 * MIN;
    await pass(h);
    h.now += MIN;
    await pass(h);
    expect(cursors(h)).toEqual([[2, 2]]);
    const added = lf.bodies.flat().slice(old.length);
    expect(added.map((c) => c.name === "conversation" ? "conversation" : c.metadata.call)).toEqual(["1", "2", "conversation"]);
    for (const id of old) expect(lf.records.get(id)).toHaveLength(1);
  });

  it("replaces the turn record of a turn that the old way sent when a late reply opens it again", async () => {
    const h = make();
    const lf = await langfuse();
    h.sender = lf.sender;
    h.connection = lf.connection;
    h.open(true, OFF);
    await h.send(batch([call(1, 1)[0]!], [mark("t1", 1)]));
    h.open(true, ON);
    await h.send(batch([call(1, 1)[1]!]));
    await h.drain();
    await sendAndProve(h);
    expect(marks(h)).toEqual(["t1:2"]);
    const roots = lf.bodies.flat().filter((c) => c.name === "device-turn");
    expect([roots[0]!.id, roots[0]!.input !== undefined, roots.at(-1)!.id, roots.at(-1)!.input]).toEqual([roots.at(-1)!.id, true, roots[0]!.id, undefined]);
  });
});

describe("the export of conversations: a socket", () => {
  const open: CaptureRow = { ...wsOpenRow(1), agent: AGENT, req: Buffer.from("GET /backend-api/codex/responses HTTP/1.1\r\nsession-id: cx-1\r\n\r\n").toString("base64") };
  const msg = (seq: number, dir: "c2s" | "s2c", m: unknown): CaptureRow => ({ ...wsMsgRow(seq, dir, m), agent: AGENT });
  const create = (text: string) => ({ type: "response.create", model: "gpt", input: [{ type: "message", role: "user", content: [{ type: "input_text", text }] }] });
  const event = (type: string, id: string) => ({ type, response: { id } });
  const codex = (turn: string, end: number) => ({ turn_id: turn, session_id: "session-1", tool: "codex" as const, key: { agent: AGENT }, end_seq: end, ended_at: T0 + end * 10 });
  const first = [open, msg(2, "c2s", create("one")), msg(3, "s2c", event("response.created", "r1")), msg(4, "c2s", create("two")), msg(5, "s2c", event("response.created", "r2"))];
  const late = msg(6, "s2c", event("response.completed", "r2"));
  const answers = (lf: Langfuse) => [2, 4].map((seq) => lf.latest(callRecordId(traceOf("c1"), seq))!.output!);

  it("has a record for each call, and a reply that came after the end of the turn is in the record of its request, once", async () => {
    const { h, lf } = await exporting();
    await h.send(batch(first, [codex("c1", 5)]));
    await h.send(batch([late], [], { id: "more", from: 6, to: 6 }));
    await sendAndProve(h);
    expect(lf.calls().map((c) => c.metadata.call)).toEqual(["1", "2"]);
    expect(new Set(lf.calls().map((c) => c.metadata.exchange)).size).toBe(1);
    expect(answers(lf)[0]).toBe(JSON.stringify(event("response.created", "r1")));
    expect(answers(lf)[1]!.split("response.completed")).toHaveLength(2);
  });

  it("sends a call again when a later turn begins with more of its reply", async () => {
    const { h, lf } = await exporting();
    await h.send(batch(first, [codex("c1", 5)]));
    await sendAndProve(h);
    await h.send(batch([late, msg(7, "c2s", create("three"))], [codex("c2", 7)], { id: "more", from: 6, to: 7 }));
    await h.drain();
    await sendAndProve(h);
    expect(answers(lf)[1]!.split("response.completed")).toHaveLength(2);
    expect(cursors(h)).toEqual([[3, 3]]);
  });
});

describe("the export of conversations: a reply over a socket goes up once", () => {
  const OTHER = "agent-b";
  const TURNS = ["c0", "c1", "c2", "c3", "c4", "c5"];

  const create = (text: string, source?: string) => ({ type: "response.create", model: "gpt", input: [{ type: "message", role: "user", content: [{ type: "input_text", text }] }], ...(source ? { client_metadata: { thread_source: source } } : {}) });
  /** A request that is in no conversation. */
  const title = (text: string) => create(text, "thread_title");
  const started = (id: string) => ({ type: "response.created", response: { id } });
  const part = (text: string) => ({ type: "response.output_item.done", item: { type: "message", role: "assistant", content: [{ type: "output_text", text }] } });
  const done = (id: string) => ({ type: "response.completed", response: { id, usage: { input_tokens: 100, output_tokens: 20 } } });
  /** From the tool, and no request. */
  const note = { type: "response.processed", note: "said by the tool alone" };

  const codex = (turn: string, end: number, agent = AGENT) => ({ turn_id: turn, session_id: "session-1", tool: "codex" as const, key: { agent }, end_seq: end, ended_at: T0 + end * 10 });

  interface Socket {
    ex?: string;
    agent?: string;
    session?: string;
    deflate?: boolean;
  }
  const upgrade = (seq = 1, o: Socket = {}): CaptureRow => ({
    ...wsOpenRow(seq, { ex: o.ex, deflate: o.deflate }), t: T0 + seq, agent: o.agent ?? AGENT,
    req: Buffer.from(`GET /backend-api/codex/responses HTTP/1.1\r\nsession-id: ${o.session ?? "cx-1"}\r\n\r\n`).toString("base64"),
  });
  /** The messages of a socket from row `from`, one for each row. */
  const ws = (from: number, messages: { type: string }[], o: Socket = {}): CaptureRow[] =>
    messages.map((m, i) => {
      const seq = from + i;
      const dir = m.type === "response.create" || m.type === "response.processed" ? "c2s" : "s2c";
      const row = o.deflate ? wsFrameRow(seq, dir, wsFrames([JSON.stringify(m)], { masked: dir === "c2s", deflate: true })[0]!, { ex: o.ex }) : wsMsgRow(seq, dir, m, { ex: o.ex });
      return { ...row, t: T0 + seq, agent: o.agent ?? AGENT };
    });
  /** One exchange over HTTP, by default of another chat than the one of the socket, with no count of tokens. */
  const http = (seq: number, o: { session?: string; agent?: string; reply?: unknown[] } = {}): CaptureRow[] => {
    const row = { ex: `h${seq}`, tool: "codex" as const, agent: o.agent ?? AGENT, pid: null };
    const request = httpRequest("/backend-api/codex/responses", create(`asked over http ${seq}`), { "session-id": o.session ?? "cx-2" });
    const reply = o.reply ?? [part(`answered over http ${seq}`), { type: "response.completed", response: { id: `h${seq}` } }];
    return [
      { ...row, seq, t: T0 + seq, kind: "req", raw: request.toString("base64") },
      { ...row, seq: seq + 1, t: T0 + seq + 1, kind: "res", status: 200, raw: httpResponse(200, sse(...reply)).toString("base64") },
    ];
  };

  /** The tokens that Langfuse counts: those of the last copy of each record. */
  const tokens = (lf: Langfuse) =>
    [...lf.records.values()].reduce((sum, copies) => {
      const usage = (JSON.parse(copies.at(-1)!.json) as Span).attributes.find((a) => a.key === "langfuse.observation.usage_details")?.value.stringValue;
      return sum + (usage ? (JSON.parse(usage) as { total: number }).total : 0);
    }, 0);
  /** Each generation that ever went up with `text`: its turn, and whether it is the record of a call. */
  const holders = (lf: Langfuse, text: string, field: "output" | "input" = "output") => {
    const found = lf.bodies.flat().filter((c) => c.name !== "conversation" && c.name !== "device-turn" && c[field]?.includes(text));
    return [...new Set(found.map((c) => `${TURNS.find((t) => traceOf(t) === c.traceId)}:${c.metadata.call ? "call" : "other"}`))].sort();
  };
  const ofTurn = (lf: Langfuse, turn: string) => lf.bodies.flat().filter((c) => c.traceId === traceOf(turn));
  const requests = (h: Rig) => h.query<{ seq: number }>(h.sessions, "SELECT seq FROM device_capture_turn_calls ORDER BY seq").map((r) => r.seq);
  /** Nothing is sent any more, and nothing is left unproved. */
  async function settled(h: Rig, lf: Langfuse) {
    const sent = lf.bodies.length;
    await sendAndProve(h);
    expect(lf.bodies).toHaveLength(sent);
    expect(cursors(h).filter(([current, proved]) => current !== proved)).toEqual([]);
  }

  /** The first turn asks, and its reply ends in the second one, which has a call of another chat. */
  async function lateEnd(o: Socket = {}) {
    const { h, lf } = await exporting();
    await h.send(batch([upgrade(1, o), ...ws(2, [create("one"), started("r1"), part("begins one")], o)], [codex("c1", 4)]));
    await h.send(batch([...ws(5, [part("ends one"), done("r1")], o), ...http(7)], [codex("c2", 8)]));
    await sendAndProve(h);
    return { h, lf };
  }

  it("counts the tokens of a reply that came in the next turn once, in the record of its request", async () => {
    const { h, lf } = await exporting();
    await h.send(batch([upgrade(), ...ws(2, [create("one")])], [codex("c1", 2)]));
    await h.send(batch([...ws(3, [started("r1"), part("reply one"), done("r1")]), ...http(6)], [codex("c2", 7)]));
    await sendAndProve(h);
    expect([holders(lf, "reply one"), tokens(lf)]).toEqual([["c1:call"], 120]);
    // The record of the request goes up once: what the later turn reads is the reply that it was sent with.
    expect(lf.records.get(callRecordId(traceOf("c1"), 2))).toHaveLength(1);
    await settled(h, lf);
  });

  for (const [what, o] of [["", {}], [", with compressed frames", { deflate: true }]] as const) {
    it(`sends a reply that begins in one turn and ends in the next once and whole${what}`, async () => {
      const { h, lf } = await lateEnd(o);
      expect([holders(lf, "begins one"), holders(lf, "ends one"), tokens(lf)]).toEqual([["c1:call"], ["c1:call"], 120]);
      expect(lf.records.get(callRecordId(traceOf("c1"), 2))).toHaveLength(1);
      await settled(h, lf);
    });

    it(`keeps each agent of one stream to its own replies${what}`, async () => {
      const { h, lf } = await exporting();
      const one = { ...o }, two = { ...o, ex: "sock-b", agent: OTHER, session: "cx-3" };
      await h.send(batch([upgrade(1, one), ...ws(2, [create("one"), started("r1"), part("begins one")], one), upgrade(5, two), ...ws(6, [create("other"), started("r2"), part("begins other")], two)], [codex("c1", 4), codex("c3", 8, OTHER)]));
      await h.send(batch([...ws(9, [part("ends one"), done("r1")], one), ...ws(11, [part("ends other"), done("r2")], two), ...http(13), ...http(15, { session: "cx-4", agent: OTHER })], [codex("c2", 14), codex("c4", 16, OTHER)]));
      await sendAndProve(h);
      expect([holders(lf, "ends one"), holders(lf, "ends other"), tokens(lf)]).toEqual([["c1:call"], ["c3:call"], 240]);
      await settled(h, lf);
    });
  }

  it("sends the late part of a reply to no chat with its own turn, once, when the first turn has another call in the socket", async () => {
    const { h, lf } = await exporting();
    await h.send(batch([upgrade(), ...ws(2, [create("one"), started("r1"), part("reply one"), done("r1"), title("name it"), started("r2"), part("begins title")])], [codex("c1", 8)]));
    await h.send(batch([...ws(9, [part("ends title"), done("r2")]), ...http(11)], [codex("c2", 12)]));
    await sendAndProve(h);
    expect([holders(lf, "reply one"), holders(lf, "begins title"), holders(lf, "ends title"), tokens(lf)]).toEqual([["c1:call"], ["c1:other"], ["c2:other"], 240]);
    await settled(h, lf);
  });

  it("sends the late part of a reply to no chat with its own turn when the first turn has no call in the socket", async () => {
    const { h, lf } = await exporting();
    await h.send(batch([upgrade(), ...ws(2, [title("name it"), started("r1"), part("begins title")]), ...http(5, { session: "cx-3" })], [codex("c1", 6)]));
    await h.send(batch([...ws(7, [part("ends title"), done("r1")]), ...http(9)], [codex("c2", 10)]));
    await sendAndProve(h);
    expect([holders(lf, "begins title"), holders(lf, "ends title"), tokens(lf)]).toEqual([["c1:other"], ["c2:other"], 120]);
    await settled(h, lf);
  });

  it("sends each reply once when the next turn has a request of its own in the socket", async () => {
    const { h, lf } = await exporting();
    await h.send(batch([upgrade(), ...ws(2, [create("one"), started("r1"), part("begins one")])], [codex("c1", 4)]));
    await h.send(batch(ws(5, [part("ends one"), done("r1"), create("two"), started("r2"), part("reply two"), done("r2")]), [codex("c2", 10)]));
    await sendAndProve(h);
    expect([holders(lf, "ends one"), holders(lf, "reply two"), tokens(lf)]).toEqual([["c1:call"], ["c2:call"], 240]);
    await settled(h, lf);
  });

  it("sends a message of the tool with its own turn, without the reply that came beside it", async () => {
    const { h, lf } = await exporting();
    await h.send(batch([upgrade(), ...ws(2, [create("one"), started("r1"), part("begins one")])], [codex("c1", 4)]));
    await h.send(batch([...ws(5, [part("ends one"), done("r1"), note]), ...http(8)], [codex("c2", 9)]));
    await sendAndProve(h);
    expect([holders(lf, note.note, "input"), holders(lf, "ends one"), tokens(lf)]).toEqual([["c2:other"], ["c1:call"], 120]);
    // The id of the record of the whole exchange: it takes the place of one that was sent before.
    expect(ofTurn(lf, "c2").map((c) => c.id)).toContain(sha(`${traceOf("c2")}:ex:sock`).slice(0, 16));
    await settled(h, lf);
  });

  it("does not send a reply again with a later turn when the old way sent its turn and the call went up afterwards", async () => {
    const { h, lf } = await exporting();
    h.open(true, OFF);
    await h.send(batch([upgrade(), ...ws(2, [create("one"), started("r1"), part("begins one")])], [codex("c1", 4)]));
    h.open(true, ON);
    await h.send(batch([...ws(5, [part("ends one"), done("r1")]), ...http(7)], [codex("c2", 8)]));
    h.now += 2 * MIN;
    await pass(h);
    h.now += MIN;
    await pass(h);
    await sendAndProve(h);
    expect([holders(lf, "ends one"), tokens(lf)]).toEqual([["c1:call"], 120]);
  });

  it("sends the late part of a reply to no chat once, with the rest of the turn that has its own call in the socket", async () => {
    const { h, lf } = await exporting();
    await h.send(batch([upgrade(), ...ws(2, [title("name it"), started("r1"), part("begins title")])], [codex("c1", 4)]));
    await h.send(batch(ws(5, [part("ends title"), done("r1"), create("two"), started("r2"), part("reply two"), done("r2")]), [codex("c2", 10)]));
    await sendAndProve(h);
    expect([holders(lf, "begins title"), holders(lf, "ends title"), holders(lf, "reply two"), tokens(lf)]).toEqual([["c1:other"], ["c2:other"], ["c2:call"], 240]);
    await settled(h, lf);
  });

  it("sends a reply over HTTP that came after its turn with the turn of its request", async () => {
    const { h, lf } = await exporting();
    const [request, reply] = http(1, { session: "cx-1", reply: [part("late over http"), done("h1")] });
    await h.send(batch([request!], [codex("c1", 1)]));
    await h.send(batch(http(2, { session: "cx-1" }), [codex("c2", 3)]));
    await h.send(batch([{ ...reply!, seq: 4, t: T0 + 4 }]));
    await h.drain();
    await sendAndProve(h);
    expect([holders(lf, "late over http"), tokens(lf)]).toEqual([["c1:call"], 120]);
    await settled(h, lf);
  });

  it("sends a call again for a reply that came after it went up, and the later turn without that reply", async () => {
    const { h, lf } = await exporting();
    await h.send(batch([upgrade(), ...ws(2, [create("one"), started("r1"), part("begins one")])], [codex("c1", 4)]));
    await sendAndProve(h);
    await h.send(batch([...ws(5, [part("ends one"), done("r1")]), ...http(7)], [codex("c2", 8)]));
    await h.drain();
    await sendAndProve(h);
    await sendAndProve(h);
    expect([holders(lf, "ends one"), tokens(lf)]).toEqual([["c1:call"], 120]);
    await settled(h, lf);
  });

  it("sends a call again once when the later turn has a call of the same chat", async () => {
    const { h, lf } = await exporting();
    await h.send(batch([upgrade(), ...ws(2, [create("one"), started("r1"), part("begins one")])], [codex("c1", 4)]));
    await sendAndProve(h);
    await h.send(batch([...ws(5, [part("ends one"), done("r1")]), ...http(7, { session: "cx-1" })], [codex("c2", 8)]));
    await h.drain();
    await sendAndProve(h);
    await sendAndProve(h);
    expect([holders(lf, "ends one"), tokens(lf)]).toEqual([["c1:call"], 120]);
    // Without and then with the end of its reply: what is built with it takes no proof back again.
    expect(lf.records.get(callRecordId(traceOf("c1"), 2))).toHaveLength(2);
    await settled(h, lf);
  });

  it("does not hold a turn back for a request before it that still waits and has no reply in it", async () => {
    const { h, lf } = await exporting();
    // The first turn holds a request that is in no chat, and one over HTTP whose reply comes late.
    const [request, reply] = http(5, { session: "cx-1" });
    await h.send(batch([upgrade(), ...ws(2, [title("name it"), started("r1"), done("r1")]), request!], [codex("c1", 5)]));
    await h.send(batch(ws(6, [create("two"), started("r2"), part("begins two")]), [codex("c2", 8)]));
    await h.send(batch([...ws(9, [part("ends two"), done("r2")]), ...http(11)], [codex("c3", 12)]));
    const due = h.store.dueTurns.bind(h.store);
    const stop = vi.spyOn(h.store, "dueTurns").mockImplementation((limit, o) => due(limit, o).filter((t) => t.turnId !== "c1"));
    await h.send(batch([{ ...reply!, seq: 13, t: T0 + 13 }]));
    expect(h.query(h.sessions, "SELECT turn_id FROM device_capture_conversation_due")).toEqual([{ turn_id: "c1" }]);
    await sendAndProve(h);
    expect([ofTurn(lf, "c3").some((c) => c.metadata.call !== undefined), holders(lf, "ends two")]).toEqual([true, []]);
    stop.mockRestore();
    await h.drain();
    await sendAndProve(h);
    await sendAndProve(h);
    expect(holders(lf, "ends two")).toEqual(["c2:call"]);
    await settled(h, lf);
  });

  it("does not hold a turn back while the chat of a reply in it is built again, and the reply then goes up with its request too", async () => {
    const { h, lf } = await exporting();
    await h.send(batch([upgrade(), ...ws(2, [create("one"), started("r1"), part("begins one")])], [codex("c1", 4)]));
    await h.send(batch([...ws(5, [part("ends one"), done("r1")]), ...http(7)], [codex("c2", 8)]));
    expect(await h.store.takeApart(1)).toBe(true);
    // A start that comes before the step of the first turn.
    h.open(true, ON);
    const due = h.store.dueTurns.bind(h.store);
    const stop = vi.spyOn(h.store, "dueTurns").mockImplementation((limit, o) => due(limit, o).filter((t) => t.turnId !== "c1"));
    await h.drain();
    await sendAndProve(h);
    expect([requests(h), holders(lf, "ends one")]).toEqual([[7], ["c2:other"]]);
    stop.mockRestore();
    await h.drain();
    await sendAndProve(h);
    await sendAndProve(h);
    // The tokens count twice: the limit of a reply that goes up before its request has a number.
    expect([holders(lf, "ends one"), tokens(lf)]).toEqual([["c1:call", "c2:other"], 240]);
    await settled(h, lf);
  });

  /**
   * The chat of team-1 on a socket can leave Core. A chat of team-2, which has no Langfuse, is on the same socket and stays:
   * so the rows of the socket stay. `before` are the turns of team-1 until the move.
   */
  async function away(before: (h: Rig) => Promise<void>) {
    const { h, lf } = await exporting();
    h.archive = { objects: fakeObjects(), prefix: "area", move: true, expiry: false };
    h.open(true, ARCHIVE);
    h.team = "team-2";
    await h.send(batch([upgrade(), ...ws(2, [create("zero"), started("r0"), part("reply zero"), done("r0")])], [codex("c0", 5)]));
    h.team = "team-1";
    await before(h);
    await sendAndProve(h);
    await weekLater(h);
    expect([h.store.conversationPlace(1), h.store.conversationPlace(2)]).toEqual(["core", "s3"]);
    return { h, lf };
  }
  const oneRequest = (h: Rig) => h.send(batch(ws(6, [create("one"), started("r1"), part("begins one")]), [codex("c1", 8)])).then(() => {});
  const comeBack = async (h: Rig) => {
    h.service["archive"]!.comeBack(2);
    await back(h);
    expect(h.store.conversationPlace(2)).toBe("core");
  };

  it("sends a reply with its own turn when the chat of its request left Core", async () => {
    const { h, lf } = await away(oneRequest);
    await h.send(batch([...ws(9, [part("ends one"), done("r1")]), ...http(11)], [codex("c2", 12)]));
    await sendAndProve(h);
    expect([holders(lf, "begins one"), holders(lf, "ends one"), tokens(lf)]).toEqual([["c1:call"], ["c2:other"], 120]);
  });

  it("sends the call again, and not the later turn, when the chat came back before that turn went up", async () => {
    const { h, lf } = await away(oneRequest);
    await h.send(batch([...ws(9, [part("ends one"), done("r1")]), ...http(11)], [codex("c2", 12)]));
    await comeBack(h);
    await sendAndProve(h);
    await sendAndProve(h);
    expect([holders(lf, "ends one"), tokens(lf)]).toEqual([["c1:call"], 120]);
    expect(ofTurn(lf, "c2").filter((c) => c.metadata.call !== undefined).length).toBeGreaterThan(0);
  });

  it("does not take the record of before for the call with its late reply, when an earlier call lost its proof and Core starts again", async () => {
    const { h, lf } = await away(async (h) => {
      await h.send(batch(http(6, { session: "cx-1" }), [codex("c1", 7)]));
      await h.send(batch(ws(8, [create("one"), started("r1"), part("begins one")]), [codex("c2", 10)]));
      await h.send(batch(http(11, { session: "cx-1" }), [codex("c3", 12)]));
    });
    await h.send(batch([...ws(13, [part("ends one"), done("r1")]), ...http(15)], [codex("c4", 16)]));
    await comeBack(h);
    h.store.unproveCall(DEV.deviceId, STREAM, 6);
    h.now += 31 * MIN;
    await pass(h);
    // The later turn went up, and the chat of the socket did not yet.
    expect([ofTurn(lf, "c4").some((c) => c.metadata.call !== undefined), holders(lf, "ends one")]).toEqual([true, []]);
    h.open(true, ARCHIVE);
    await h.drain();
    await sendAndProve(h);
    await sendAndProve(h);
    expect([holders(lf, "ends one"), tokens(lf)]).toEqual([["c2:call"], 120]);
  });

  // ── no reply is left out ─────────────────────────────────────────────────────────────────────

  const titled = [upgrade(), ...ws(2, [create("one"), started("r1"), part("reply one"), done("r1"), title("name it"), started("r2"), part("begins title")])];
  const titleEnd = ws(9, [part("ends title"), done("r2")]);

  it("sends the late part of a reply to no chat with the turn of its request when no turn follows before the send", async () => {
    const { h, lf } = await exporting();
    await h.send(batch(titled, [codex("c1", 8)]));
    await h.send(batch(titleEnd, [], { id: "more", from: 9, to: 10 }));
    await sendAndProve(h);
    expect([holders(lf, "ends title"), tokens(lf)]).toEqual([["c1:other"], 240]);
  });

  it("sends the late part of a reply to no chat with the next turn when that turn comes before the send", async () => {
    const { h, lf } = await exporting();
    await h.send(batch(titled, [codex("c1", 8)]));
    await h.send(batch([...titleEnd, ...http(11)], [codex("c2", 12)]));
    await sendAndProve(h);
    expect([holders(lf, "begins title"), holders(lf, "ends title"), tokens(lf)]).toEqual([["c1:other"], ["c2:other"], 240]);
    await settled(h, lf);
  });

  it("does not send, before a next turn, the late part of a reply to no chat that came after the send", async () => {
    const { h, lf } = await exporting();
    await h.send(batch(titled, [codex("c1", 8)]));
    await sendAndProve(h);
    await h.send(batch(titleEnd, [], { id: "more", from: 9, to: 10 }));
    await h.drain();
    await sendAndProve(h);
    expect(holders(lf, "ends title")).toEqual([]);
    await h.send(batch(http(11), [codex("c2", 12)]));
    await sendAndProve(h);
    expect([holders(lf, "ends title"), tokens(lf)]).toEqual([["c2:other"], 240]);
  });

  it("leaves a row after a turn with no call in the socket to the turn that holds it", async () => {
    const { h, lf } = await exporting();
    await h.send(batch([upgrade(), ...ws(2, [create("one"), started("r1"), part("reply one"), done("r1")])], [codex("c1", 5)]));
    await h.send(batch([...ws(6, [title("name it"), started("r2"), part("begins title")]), ...http(9)], [codex("c2", 10)]));
    await h.send(batch(ws(11, [part("ends title"), done("r2")]), [], { id: "more", from: 11, to: 12 }));
    await sendAndProve(h);
    await h.send(batch(http(13), [codex("c3", 14)]));
    await sendAndProve(h);
    expect([holders(lf, "begins title"), holders(lf, "ends title"), tokens(lf)]).toEqual([["c2:other"], ["c3:other"], 240]);
    await settled(h, lf);
  });

  it("sends a reply whose request is lost once, as a reply of the request before it", async () => {
    const { h, lf } = await exporting();
    await h.send(batch([upgrade(), ...ws(2, [create("one"), started("r1"), part("reply one"), done("r1")])], [codex("c1", 5)]));
    const lost = { seq: 6, t: T0 + 6, kind: "gap", gap_to: 6, reason: "not_in_queue" } as CaptureRow;
    await h.send(batch([lost, ...ws(7, [started("r2"), part("reply two"), done("r2")]), ...http(10)], [codex("c2", 11)]));
    await sendAndProve(h);
    await sendAndProve(h);
    expect([holders(lf, "reply two"), tokens(lf)]).toEqual([["c1:call"], 240]);
    await settled(h, lf);
  });

  for (const [what, waits] of [["", false], [", also while an earlier turn of the socket waits", true]] as const) {
    it(`sends a reply of a socket without any stored request with the turn that holds it${what}`, async () => {
      const { h, lf } = await exporting();
      const [request, reply] = http(2, { session: "cx-3" });
      await h.send(batch([upgrade(), request!, reply!], [codex("c1", 3)]));
      await h.send(batch([...ws(4, [started("r9"), part("nobody asked"), done("r9")]), ...http(7)], [codex("c2", 8)]));
      if (waits) {
        // A second reply of the first turn opens it again, and its step does not run.
        const due = h.store.dueTurns.bind(h.store);
        vi.spyOn(h.store, "dueTurns").mockImplementation((limit, o) => due(limit, o).filter((t) => t.turnId !== "c1"));
        await h.send(batch([{ ...reply!, seq: 9, t: T0 + 9 }]));
        expect(h.query(h.sessions, "SELECT turn_id FROM device_capture_conversation_due")).toEqual([{ turn_id: "c1" }]);
      }
      await sendAndProve(h);
      expect([holders(lf, "nobody asked"), tokens(lf)]).toEqual([["c2:other"], 120]);
    });
  }

  // ── no turn waits for another, and an unfinished turn holds no row ───────────────────────────

  /** The replies that Langfuse holds in the generations of a turn: those of the last copy of each record. */
  const replies = (lf: Langfuse, turn: string) =>
    [...lf.records.values()].map((copies) => copies.at(-1)!).filter((c) => c.traceId === traceOf(turn) && c.name !== "conversation" && c.name !== "device-turn").map((c) => c.output);
  /** The bytes of a reply that is these messages. */
  const said = (...messages: object[]) => `[${messages.map((m) => JSON.stringify(m)).join(",")}]`;
  const BEGINS = [started("r1"), part("begins one")];
  const ENDS = [part("ends one"), done("r1")];
  /** The log lines for replies that a built version holds while the turn of their request waits. */
  const counted = (h: Rig) => h.logs.filter((l) => l.includes("the built version holds replies="));
  /** One such line for one reply: counts only. */
  const ONE_REPLY = ["device-capture: the built version holds replies=1 whose request is in a turn that still waits for the step"];

  /**
   * The first turn holds the start of a reply and two lost rows, the next one the end of the reply and a chat of its own. Then
   * the lost rows come: a call of a chat that left Core, while the object store does not answer. So the step of the first turn waits.
   */
  async function storeDown(asked: { type: string }) {
    const { h, lf } = await exporting();
    const objects = fakeObjects();
    h.archive = { objects, prefix: "area", move: true, expiry: false };
    h.open(true, ARCHIVE);
    await h.send(batch(http(1, { session: "cx-old" }), [codex("c0", 2)]));
    await sendAndProve(h);
    await weekLater(h);
    expect(h.store.conversationPlace(1)).toBe("s3");
    const lost = { seq: 7, t: T0 + 7, kind: "gap", gap_to: 8, reason: "not_in_queue" } as CaptureRow;
    await h.send(batch([upgrade(3), ...ws(4, [asked, ...BEGINS]), lost], [codex("c1", 8)], { to: 8 }));
    await h.send(batch([...ws(9, ENDS), ...http(11, { session: "cx-b" })], [codex("c2", 12)]));
    await h.drain();
    objects.before = (what) => {
      if (what === "get") throw new Error("the store does not answer");
    };
    await h.send(batch(http(7, { session: "cx-old" })));
    await h.drain();
    await back(h);
    expect(h.query(h.sessions, "SELECT turn_id FROM device_capture_conversation_due")).toEqual([{ turn_id: "c1" }]);
    return { h, lf, objects };
  }

  /** The object store answers again: the step of the first turn runs, and what it changed goes up. */
  async function storeAnswers(h: Rig, objects: ReturnType<typeof fakeObjects>) {
    objects.before = undefined;
    h.now += 24 * 60 * MIN;
    await h.drain();
    await back(h);
    await h.drain();
    await sendAndProve(h);
    await sendAndProve(h);
    expect(h.query(h.sessions, "SELECT turn_id FROM device_capture_conversation_due")).toEqual([]);
  }

  for (const [what, restart] of [["", false], [", also after a new start", true]] as const) {
    it(`sends the end of a reply to no chat with its own turn while the step of the first turn waits for the object store${what}`, async () => {
      const { h, lf, objects } = await storeDown(title("name it"));
      if (restart) h.open(true, ARCHIVE);
      await sendAndProve(h);
      expect(replies(lf, "c2")).toContain(said(...ENDS));
      expect(counted(h)).toEqual(ONE_REPLY);
      await storeAnswers(h, objects);
      expect([replies(lf, "c1").includes(said(...BEGINS)), replies(lf, "c2").includes(said(...ENDS))]).toEqual([true, true]);
      expect([holders(lf, "begins one"), holders(lf, "ends one")]).toEqual([["c1:other"], ["c2:other"]]);
      await settled(h, lf);
    });

    it(`sends the end of a reply to a call with the later turn while the step of the first turn waits, and then with its call too${what}`, async () => {
      const { h, lf, objects } = await storeDown(create("one"));
      expect(requests(h)).toContain(4);
      if (restart) h.open(true, ARCHIVE);
      await sendAndProve(h);
      expect(replies(lf, "c2")).toContain(said(...ENDS));
      expect(counted(h)).toEqual(ONE_REPLY);
      await storeAnswers(h, objects);
      expect([replies(lf, "c1").includes(said(...BEGINS, ...ENDS)), replies(lf, "c2").includes(said(...ENDS))]).toEqual([true, true]);
      expect(holders(lf, "ends one")).toEqual(["c1:call", "c2:other"]);
      await settled(h, lf);
    });
  }

  it("sends the whole reply with its request while the next turn is not complete, and loses no byte when it completes", async () => {
    const { h, lf } = await exporting();
    await h.send(batch(titled, [codex("c1", 8)]));
    // The next turn ends at 12, and its last two rows do not come.
    await h.send(batch(titleEnd, [codex("c2", 12)]));
    await sendAndProve(h);
    const whole = said(started("r2"), part("begins title"), part("ends title"), done("r2"));
    expect(replies(lf, "c1")).toContain(whole);
    expect(marks(h).some((m) => m.startsWith("c2:"))).toBe(true);
    await h.send(batch(http(11, { session: "cx-b" })));
    await h.drain();
    await sendAndProve(h);
    expect(replies(lf, "c1")).toContain(whole);
    expect(replies(lf, "c2")).toContain(said(part("ends title"), done("r2")));
    await settled(h, lf);
  });

  it("leaves the end of a reply on a socket without a call in its first turn to the turn that holds it", async () => {
    const { h, lf } = await exporting();
    const y = { ex: "sock-y" };
    await h.send(batch([upgrade(), ...ws(2, [create("one"), started("r1"), part("reply one"), done("r1")]), upgrade(6, y), ...ws(7, [title("name it"), started("r2"), part("begins title")], y)], [codex("c1", 9)]));
    await h.send(batch(ws(10, [part("ends title"), done("r2")], y), [codex("c2", 13)]));
    await sendAndProve(h);
    expect(replies(lf, "c1")).toContain(said(started("r2"), part("begins title")));
    expect(holders(lf, "ends title")).toEqual([]);
    await h.send(batch(http(12, { session: "cx-b" })));
    await h.drain();
    await sendAndProve(h);
    expect(replies(lf, "c2")).toContain(said(part("ends title"), done("r2")));
    await settled(h, lf);
  });

  /** Puts `wrap` around the read of the exchanges of a turn: a step in the middle of a build. */
  function aroundRead(h: Rig, wrap: (turn: TurnRecord, read: (last: boolean) => Promise<{ key?: string }[]>) => Promise<unknown>) {
    const service = h.service as unknown as { exchangesWithCalls(turn: TurnRecord, calls: unknown, kept: unknown, last?: unknown): Promise<{ key?: string }[]> };
    const real = service.exchangesWithCalls.bind(h.service);
    service.exchangesWithCalls = (turn, calls, kept, last) => wrap(turn, (shared) => real(turn, calls, kept, shared ? last : undefined)) as Promise<{ key?: string }[]>;
  }
  /** Runs `act` once, before the exchanges of the turn `turnId` are read. */
  function inBuild(h: Rig, turnId: string, act: () => unknown) {
    let acted = false;
    aroundRead(h, async (turn, read) => {
      if (turn.turnId === turnId && !acted) {
        acted = true;
        await act();
      }
      return read(true);
    });
  }
  /** A batch that goes in while a build holds its conversation: `send` would wait for the step, and the step for the build. */
  const ingest = (h: Rig, b: CaptureBatch) => h.service.ingest(DEV, b, { userKey: "k", serviceId: "default" });
  /** Two turns on one socket, each with a call of its own. The reply of the second one has not ended. */
  const twoCalls = async (h: Rig, o: Socket) => {
    await h.send(batch([upgrade(1, o), ...ws(2, [create("one"), started("r1"), part("reply one"), done("r1")], o)], [codex("c1", 5)]));
    await h.send(batch(ws(6, [create("two"), started("r2"), part("begins two")], o), [codex("c2", 8)]));
  };

  for (const [what, o] of [["", {}], [", with compressed frames", { deflate: true }]] as const) {
    it(`sends the same records with one read of a socket as with a read for each turn${what}`, async () => {
      const run = async (perTurn: boolean) => {
        const { h, lf } = await exporting();
        // No exchange has a name to share a read under, and no list is shared.
        if (perTurn) aroundRead(h, async (_, read) => (await read(false)).map(({ key: _key, ...exchange }) => exchange));
        const other = { ...o, ex: "sock-b", agent: OTHER, session: "cx-3" };
        // A socket with no call at all, which lives over the turns too.
        const titles = { ...o, ex: "sock-t" };
        await h.send(batch([
          upgrade(1, o), ...ws(2, [create("one"), started("r1"), part("begins one")], o),
          upgrade(5, other), ...ws(6, [create("other"), started("r2"), part("reply other"), done("r2")], other),
          upgrade(10, titles), ...ws(11, [title("name it"), started("t1"), part("begins name")], titles),
        ], [codex("c1", 4), codex("c3", 9, OTHER)]));
        await h.send(batch([
          ...ws(14, [part("ends one"), done("r1"), create("two"), started("r3"), part("reply two"), done("r3"), title("name two"), started("r4"), part("begins title")], o),
          ...ws(23, [part("ends name"), done("t1")], titles),
        ], [codex("c2", 24)]));
        await h.send(batch([
          ...ws(25, [part("ends title"), done("r4"), note, create("three"), started("r5"), part("reply three"), done("r5")], o),
          ...ws(32, [title("name three"), started("t2"), part("reply name"), done("t2")], titles),
          ...ws(36, [create("more"), started("r6"), part("reply more"), done("r6")], other),
        ], [codex("c4", 35), codex("c5", 39, OTHER)]));
        await sendAndProve(h);
        await settled(h, lf);
        return lf.bodies.map((body) => body.map((c) => c.json));
      };
      const want = await run(true);
      expect(want.flat().length).toBeGreaterThan(12);
      expect(await run(false)).toEqual(want);
    });

    it(`keeps the hash of the text that was sent, and sends a part that came during the build with the next turn${what}`, async () => {
      const { h, lf } = await exporting();
      await twoCalls(h, o);
      // The build has read all it sends when its first body goes out.
      let late = true;
      lf.during = async (what) => {
        if (what !== "send" || !late) return;
        late = false;
        await ingest(h, batch(ws(9, [part("ends two"), done("r2")], o)));
      };
      await sendAndProve(h);
      const two = callRecordId(traceOf("c2"), 6);
      const first = said(started("r1"), part("reply one"), done("r1"));
      const begun = said(started("r2"), part("begins two"));
      expect(lf.records.get(two)!.map((c) => c.output)).toEqual([begun]);
      expect(answers(h)).toEqual([sha(first), sha(begun)]);
      await h.send(batch(http(11, { session: "cx-b" }), [codex("c3", 12)]));
      await h.drain();
      await sendAndProve(h);
      const whole = said(started("r2"), part("begins two"), part("ends two"), done("r2"));
      expect(lf.records.get(two)!.at(-1)!.output).toBe(whole);
      expect(answers(h)[1]).toBe(sha(whole));
      await settled(h, lf);
    });

    it(`sends the end of a reply that comes after the build read its socket and before its last turn${what}`, async () => {
      // The chat has no further mark, so no later build would send the end.
      const lf = await asPerTurn(async (h) => {
        await twoCalls(h, o);
        inBuild(h, "c2", () => ingest(h, batch(ws(9, [part("ends two"), done("r2")], o))));
      });
      expect(outputs(lf, [["c1", 2], ["c2", 6]])).toEqual([reply("r1", "reply one"), reply("r2", "begins two", "ends two")]);
    });

    it(`reads a socket once for a build, and no more than twice when it grows all the time${what}`, async () => {
      const reads = async (grows: boolean, after: CaptureRow[] = []) => {
        const { h, lf } = await exporting();
        await h.send(batch([upgrade(1, o), ...ws(2, [create("one"), started("r1"), part("reply one"), done("r1")], o)], [codex("c1", 5)]));
        await h.send(batch(ws(6, [create("two"), started("r2"), part("reply two"), done("r2")], o), [codex("c2", 9)]));
        await h.send(batch(ws(10, [create("three"), started("r3"), part("begins three")], o), [codex("c3", 12)]));
        if (after.length > 0) await h.send(batch(after));
        const list = vi.spyOn(h.store, "listRowsOfExchange");
        let seq = 13 + after.length;
        if (grows) aroundRead(h, async (_, read) => {
          await ingest(h, batch(ws(seq++, [part("more")], o)));
          return read(true);
        });
        await sendAndProve(h);
        expect(outputs(lf, [["c3", 10]])[0]).toContain("begins three");
        return list.mock.calls.length;
      };
      expect(await reads(false)).toBe(1);
      expect(await reads(true)).toBe(2);
      // Another process has a socket of the same name, with later rows: they are not growth.
      expect(await reads(false, ws(13, [create("other"), started("r4")], o).map((r) => ({ ...r, agent: null, pid: 7 })))).toBe(1);
    });

    it(`sends nothing of a build when its turn goes in the middle of it${what}`, async () => {
      const { h, lf } = await exporting();
      await twoCalls(h, o);
      inBuild(h, "c2", () => h.store.deleteTurn(h.store.turnOfKey({ deviceId: DEV.deviceId, streamId: STREAM, turnId: "c2" } as TurnRecord)!));
      h.now += 31 * MIN;
      await pass(h);
      expect([lf.bodies.length, cursors(h).map(([, proved]) => proved)]).toEqual([0, [0]]);
    });
  }

  /** Sends until nothing is due, and says how many versions of the chat went up by then. */
  async function settledAfterOneMore(h: Rig, lf: Langfuse, versions: number) {
    await sendAndProve(h);
    await settled(h, lf);
    expect(lf.conversations()).toHaveLength(versions);
  }

  /** Runs `chat` with one read of a socket for a build, and with a read for each turn, which is the old way. Both send the same bytes. */
  async function asPerTurn(chat: (h: Rig) => Promise<void>) {
    const run = async (perTurn: boolean) => {
      const { h, lf } = await exporting();
      // No exchange has a name to share a read under, and no list is shared.
      if (perTurn) aroundRead(h, async (_, read) => (await read(false)).map(({ key: _key, ...exchange }) => exchange));
      await chat(h);
      await sendAndProve(h);
      await settled(h, lf);
      return { lf, bytes: lf.bodies.map((body) => body.map((c) => c.json)) };
    };
    const want = await run(true);
    const got = await run(false);
    expect(got.bytes).toEqual(want.bytes);
    return got.lf;
  }
  /** The messages of a compressed socket, one row each. Those of a direction share one deflate context, as a real socket does. */
  async function compressed(messages: { type: string }[], o: Socket = {}) {
    const ofTool = (m: { type: string }) => m.type === "response.create" || m.type === "response.processed";
    const both = await Promise.all([true, false].map(async (tool) => [tool, await wsFramesShared(messages.filter((m) => ofTool(m) === tool).map((m) => JSON.stringify(m)), { masked: tool })] as const));
    const frames = new Map(both);
    return messages.map((m) => {
      const frame = frames.get(ofTool(m))!.shift()!;
      return (seq: number): CaptureRow => ({ ...wsFrameRow(seq, ofTool(m) ? "c2s" : "s2c", frame, { ex: o.ex }), t: T0 + seq, agent: o.agent ?? AGENT });
    });
  }
  /** The rows of `places`, numbered from `seq`. */
  const numbered = (seq: number, places: ((seq: number) => CaptureRow)[]) => places.map((row, i) => row(seq + i));
  const outputs = (lf: Langfuse, calls: [string, number][]) => calls.map(([turn, seq]) => lf.latest(callRecordId(traceOf(turn), seq))?.output);
  const reply = (id: string, ...parts: string[]) => said(started(id), ...parts.map(part), done(id));

  it("sends the same records when the frames of a socket share one deflate context over its turns", async () => {
    const again = "an invented phrase that comes again and again. ".repeat(4);
    const o = { deflate: true }, titles = { deflate: true, ex: "sock-t" };
    // A socket with calls, and one with none: a turn reads the first one whole, and of the other its own rows after the earlier frames.
    const messages = [
      create(`one ${again}`), started("r1"), part(`begins one ${again}`),
      part(`ends one ${again}`), done("r1"), create(`two ${again}`), started("r2"), part(`reply two ${again}`), done("r2"),
      create(`three ${again}`), started("r3"), part(`reply three ${again}`), done("r3"),
    ];
    const chat = await compressed(messages, o);
    // A later message points back into earlier ones: it is much shorter than when it is compressed alone.
    const alone = wsFrames([JSON.stringify(messages.at(-2))], { masked: false, deflate: true })[0]!;
    expect(Buffer.from((chat.at(-2)!(1) as { raw: string }).raw, "base64").length).toBeLessThan(alone.length / 2);
    const names = await compressed([
      title(`name one ${again}`), started("t1"), part(`begins name ${again}`),
      part(`ends name ${again}`), done("t1"), title(`name two ${again}`), started("t2"),
      part(`second name ${again}`), done("t2"),
    ], titles);
    const lf = await asPerTurn(async (h) => {
      await h.send(batch([upgrade(1, o), upgrade(2, titles), ...numbered(3, chat.slice(0, 3)), ...numbered(6, names.slice(0, 3))], [codex("c1", 8)]));
      await h.send(batch([...numbered(9, chat.slice(3, 9)), ...numbered(15, names.slice(3, 7))], [codex("c2", 18)]));
      await h.send(batch([...numbered(19, chat.slice(9)), ...numbered(23, names.slice(7))], [codex("c3", 24)]));
    });
    expect(outputs(lf, [["c1", 3], ["c2", 11], ["c3", 19]])).toEqual([
      reply("r1", `begins one ${again}`, `ends one ${again}`), reply("r2", `reply two ${again}`), reply("r3", `reply three ${again}`),
    ]);
    // The later messages of the socket with no call could be read.
    expect([holders(lf, "ends name"), holders(lf, "second name")]).toEqual([["c2:other"], ["c3:other"]]);
  });

  it("sends the same records when each turn holds calls of two compressed sockets", async () => {
    const o = { deflate: true }, second = { deflate: true, ex: "sock-b" };
    const chat = (socket: string) => ["one", "two"].flatMap((n) => [create(`${socket} asks ${n}`), started(`${socket}-${n}`), part(`${socket} says ${n}`), done(`${socket}-${n}`)]);
    const a = await compressed(chat("a"), o), b = await compressed(chat("b"), second);
    const lf = await asPerTurn(async (h) => {
      await h.send(batch([upgrade(1, o), upgrade(2, second), ...numbered(3, a.slice(0, 4)), ...numbered(7, b.slice(0, 4))], [codex("c1", 10)]));
      await h.send(batch([...numbered(11, a.slice(4)), ...numbered(15, b.slice(4))], [codex("c2", 18)]));
    });
    expect(outputs(lf, [["c1", 3], ["c1", 7], ["c2", 11], ["c2", 15]])).toEqual([
      reply("a-one", "a says one"), reply("b-one", "b says one"), reply("a-two", "a says two"), reply("b-two", "b says two"),
    ]);
  });

  it("sends the same records when two processes have a socket of the same name, and no agent key", async () => {
    // Both are in one chat, so one build reads the two sockets.
    const of = (pid: number) => (r: CaptureRow): CaptureRow => ({ ...r, agent: null, pid });
    const seven = of(7), eight = of(8);
    const mine = (turn: string, end: number, pid: number) => ({ ...codex(turn, end), key: { pid } });
    const lf = await asPerTurn(async (h) => {
      await h.send(batch([
        eight(upgrade(1)), seven(upgrade(2)),
        ...ws(3, [create("one of 7"), started("r1"), part("begins one of 7")]).map(seven),
        ...ws(6, [create("one of 8"), started("r2"), part("reply of 8"), done("r2")]).map(eight),
      ], [mine("c1", 5, 7), mine("c3", 9, 8)]));
      // The reply of process 7 ends in a turn of its own with no call in the socket.
      await h.send(batch([...ws(10, [part("ends one of 7"), done("r1")]).map(seven), ...http(12).map(seven)], [mine("c2", 13, 7)]));
      await h.send(batch(ws(14, [create("two of 8"), started("r4"), part("second reply of 8"), done("r4")]).map(eight), [mine("c4", 17, 8)]));
    });
    expect(outputs(lf, [["c1", 3], ["c3", 6], ["c4", 14]])).toEqual([
      reply("r1", "begins one of 7", "ends one of 7"), reply("r2", "reply of 8"), reply("r4", "second reply of 8"),
    ]);
  });

  /** Runs `act` once, while the rows of the turn `turnId` are listed: its exchanges are asked for, and nothing of them is read. */
  function inList(h: Rig, turnId: string, act: () => unknown) {
    const list = h.store.listRowsOfTurn.bind(h.store);
    let acted = false;
    vi.spyOn(h.store, "listRowsOfTurn").mockImplementation(async (...args) => {
      const rows = await list(...args);
      if (args[0].turnId === turnId && !acted) {
        acted = true;
        await act();
      }
      return rows;
    });
  }
  /** One row for each message: as a decoded message, or as the raw frame that the recorder could not decode. */
  const asMessages = async (messages: { type: string }[]) => messages.map((m) => (seq: number) => ws(seq, [m])[0]!);
  const asRawFrames = async (messages: { type: string }[]) => messages.map((m) => (seq: number): CaptureRow => {
    const fromTool = m.type === "response.create";
    return { ...wsFrameRow(seq, fromTool ? "c2s" : "s2c", wsFrames([JSON.stringify(m)], { masked: fromTool, deflate: false })[0]!), t: T0 + seq, agent: AGENT };
  });
  for (const [what, o, rowsOf] of [
    ["", {}, asMessages],
    [", with raw frames", {}, asRawFrames],
    [", with frames that share a deflate context", { deflate: true }, (messages: { type: string }[]) => compressed(messages, { deflate: true })],
  ] as const) {
    it(`sends the end of a reply that comes while the rows of its turn are listed${what}`, async () => {
      const rows = await rowsOf([create("one"), started("r1"), part("reply one"), done("r1"), create("two"), started("r2"), part("begins two"), part("ends two"), done("r2")]);
      const lf = await asPerTurn(async (h) => {
        await h.send(batch([upgrade(1, o), ...numbered(2, rows.slice(0, 4))], [codex("c1", 5)]));
        await h.send(batch(numbered(6, rows.slice(4, 7)), [codex("c2", 8)]));
        inList(h, "c2", () => ingest(h, batch(numbered(9, rows.slice(7)))));
      });
      expect(outputs(lf, [["c1", 2], ["c2", 6]])).toEqual([reply("r1", "reply one"), reply("r2", "begins two", "ends two")]);
    });
  }

  it("lists a compressed socket again when it grew and nothing was read from its list", async () => {
    // The first turn has its call over HTTP, and of the socket only a request that is no call: the socket is listed, not read.
    const rows = await compressed([title("name it"), started("t1"), part("the name"), done("t1"), create("two"), started("r2"), part("begins two"), part("ends two"), done("r2")], { deflate: true });
    const lf = await asPerTurn(async (h) => {
      await h.send(batch([upgrade(1, { deflate: true }), ...numbered(2, rows.slice(0, 4)), ...http(6, { session: "cx-1" })], [codex("c1", 7)]));
      await h.send(batch(numbered(8, rows.slice(4, 7)), [codex("c2", 10)]));
      inList(h, "c2", () => ingest(h, batch(numbered(11, rows.slice(7)))));
    });
    expect(outputs(lf, [["c2", 8]])).toEqual([reply("r2", "begins two", "ends two")]);
  });

  it("reads a socket again when a later turn holds the first frame of a reply whose last frame came after the read", async () => {
    /** A raw frame of the server, not masked; `op` 0 goes on with the message before it. */
    const frame = (seq: number, op: number, fin: boolean, payload: Buffer): CaptureRow => {
      const head = payload.length < 126 ? Buffer.from([(fin ? 0x80 : 0) | op, payload.length]) : Buffer.from([(fin ? 0x80 : 0) | op, 126, payload.length >> 8, payload.length & 255]);
      return { ...wsFrameRow(seq, "s2c", Buffer.concat([head, payload])), t: T0 + seq, agent: AGENT };
    };
    const rows = await asRawFrames([create("one"), started("r1"), part("begins one"), done("r1")]);
    const ends = Buffer.from(JSON.stringify(part("ends one")));
    const half = ends.length >> 1;
    const { h, lf } = await exporting();
    await h.send(batch([upgrade(1), ...numbered(2, rows.slice(0, 3))], [codex("c1", 4)]));
    // The later turn has its own call over HTTP, and of the socket only the first frame of the rest of the reply.
    await h.send(batch([frame(5, 1, false, ends.subarray(0, half)), ...http(6, { session: "cx-1" })], [codex("c2", 7)]));
    // Its last frame comes after the first turn read the socket, and no turn holds it. No later mark comes.
    inBuild(h, "c2", () => ingest(h, batch([frame(8, 0, true, ends.subarray(half)), rows[3]!(9)])));
    await sendAndProve(h);
    // The call lost its proof in the build, so the next version sends it with the whole reply.
    await sendAndProve(h);
    await settled(h, lf);
    expect(outputs(lf, [["c1", 2]])).toEqual([reply("r1", "begins one", "ends one")]);
  });

  it("reads a socket again for the first frame of a reply when a newer request of the tool lies between its two frames", async () => {
    /** A raw frame of the server, not masked; `op` 0 goes on with the message before it. */
    const frame = (seq: number, op: number, fin: boolean, payload: Buffer): CaptureRow => {
      const head = payload.length < 126 ? Buffer.from([(fin ? 0x80 : 0) | op, payload.length]) : Buffer.from([(fin ? 0x80 : 0) | op, 126, payload.length >> 8, payload.length & 255]);
      return { ...wsFrameRow(seq, "s2c", Buffer.concat([head, payload])), t: T0 + seq, agent: AGENT };
    };
    const rows = await asRawFrames([create("one"), started("r1"), part("begins one"), create("two")]);
    const ends = Buffer.from(JSON.stringify(part("ends one")));
    const half = ends.length >> 1;
    const { h, lf } = await exporting();
    await h.send(batch([upgrade(1), ...numbered(2, rows.slice(0, 3))], [codex("c1", 4)]));
    // The later turn holds the first frame of the rest of the reply; a newer request of the tool comes after it, in no turn.
    await h.send(batch([frame(5, 1, false, ends.subarray(0, half)), ...http(6, { session: "cx-1" }), rows[3]!(8)], [codex("c2", 7)]));
    // The last frame of the reply comes after the first turn read the socket. A row after it would be of the newer request.
    inBuild(h, "c2", () => ingest(h, batch([frame(9, 0, true, ends.subarray(half))])));
    await sendAndProve(h);
    // The call lost its proof in the build, so the next version sends it with the whole reply.
    await sendAndProve(h);
    await settled(h, lf);
    expect(outputs(lf, [["c1", 2]])).toEqual([said(started("r1"), part("begins one"), part("ends one"))]);
  });

  for (const [what, o] of [["", {}], [", with compressed frames", { deflate: true }]] as const) {
    const b = { ...o, ex: "sock-b" };
    it(`sends the end of a reply when the last turn of the build lies on another socket${what}`, async () => {
      const lf = await asPerTurn(async (h) => {
        await twoCalls(h, o);
        await h.send(batch([upgrade(9, b), ...ws(10, [create("three"), started("r3"), part("reply three"), done("r3")], b)], [codex("c3", 13)]));
        inBuild(h, "c2", () => ingest(h, batch(ws(14, [part("ends two"), done("r2")], o))));
      });
      expect(outputs(lf, [["c1", 2], ["c2", 6], ["c3", 10]])).toEqual([reply("r1", "reply one"), reply("r2", "begins two", "ends two"), reply("r3", "reply three")]);
    });

    it(`sends the end of a reply that comes between two later turns that hold only parts of it${what}`, async () => {
      let lists = 0;
      const chat = (late: boolean) => async (h: Rig) => {
        // The two later turns have calls of another chat, so their build does not make the record of the first call. One
        // pass sends the first chat and then builds the other one: the call is proved with the reply as that build reads it.
        await h.send(batch([upgrade(1, o), ...ws(2, [create("one"), started("r1"), part("begins one")], o)], [codex("c1", 4)]));
        await h.send(batch([...ws(5, [part("goes on")], o), ...http(6), ...ws(8, [part("goes further")], o), ...http(9)], [codex("c2", 7), codex("c3", 10)]));
        if (late) inBuild(h, "c3", () => ingest(h, batch(ws(11, [part("ends one"), done("r1")], o))));
        const list = vi.spyOn(h.store, "listRowsOfExchange");
        await sendAndProve(h);
        lists = list.mock.calls.length;
        await sendAndProve(h);
      };
      const begun = [started("r1"), part("begins one"), part("goes on"), part("goes further")];
      const copies = (lf: Langfuse) => lf.records.get(callRecordId(traceOf("c1"), 2))!.map((c) => c.output);
      // Nothing comes during a build: each of the two chats lists the socket once.
      expect(copies(await asPerTurn(chat(false)))).toEqual([said(...begun)]);
      expect(lists).toBe(2);
      // The end comes between the two turns: one list more, and the call loses its proof and goes up again with the end.
      expect(copies(await asPerTurn(chat(true)))).toEqual([said(...begun), said(...begun, part("ends one"), done("r1"))]);
      expect(lists).toBe(3);
    });

    /** One socket reply that goes on under later later turns, each with a call over HTTP in the same chat. */
    const goingOn = async (h: Rig, later: number) => {
      await h.send(batch([upgrade(1, o), ...ws(2, [create("one"), started("r1"), part("begins one")], o)], [codex("c1", 4)]));
      const rows: CaptureRow[] = [], marks = [];
      for (let k = 0, seq = 5; k < later; k++, seq += 3) {
        rows.push(...ws(seq, [part("goes on " + k)], o), ...http(seq + 1, { session: "cx-1" }));
        marks.push(codex("c" + (k + 2), seq + 2));
      }
      await h.send(batch(rows, marks));
      return 5 + 3 * later;
    };
    const BEGUN = (later: number) => [started("r1"), part("begins one"), ...Array.from({ length: later }, (_, k) => part("goes on " + k))];
    const FIRST = callRecordId(traceOf("c1"), 2);

    it(`sends the whole reply with the next version when its end comes after the build made the record of its call${what}`, async () => {
      for (const late of [false, true]) {
        const { h, lf } = await exporting();
        const seq = await goingOn(h, 2);
        if (late) inBuild(h, "c3", () => ingest(h, batch(ws(seq, [part("ends one"), done("r1")], o))));
        const list = vi.spyOn(h.store, "listRowsOfExchange");
        await sendAndProve(h);
        // Without the end, the version is proved and no call lost a proof. With it, the call of the reply is not.
        expect([list.mock.calls.length, cursors(h)]).toEqual(late ? [2, [[3, 0]]] : [1, [[3, 3]]]);
        const records = [...lf.records.keys()];
        await settledAfterOneMore(h, lf, late ? 2 : 1);
        expect(lf.latest(FIRST)!.output).toBe(said(...BEGUN(2), ...(late ? [part("ends one"), done("r1")] : [])));
        // The next version updates the records that are there. The end is in the record of its call and in no other one.
        expect([...lf.records.keys()]).toEqual(records);
        if (late) expect(holders(lf, "ends one")).toEqual(["c1:call"]);
      }
    });

    for (const restarted of [false, true]) {
      it(`reads a socket 3 times at most in a build, and the next version has the whole reply${restarted ? ", also after a restart" : ""}${what}`, async () => {
        const { h, lf } = await exporting();
        let seq = await goingOn(h, 30);
        let rows = 0, growing = true;
        // Rows of the reply arrive before the exchanges of each turn of the first build.
        aroundRead(h, async (_, read) => {
          if (growing) await ingest(h, batch(ws(seq++, [part("more " + rows++)], o)));
          return read(true);
        });
        const list = vi.spyOn(h.store, "listRowsOfExchange");
        await sendAndProve(h);
        expect([rows, list.mock.calls.length, cursors(h)]).toEqual([31, 3, [[31, 0]]]);
        // Nothing arrives any more: no new row and no new mark.
        growing = false;
        if (restarted) h.open(true, ON);
        const reads = vi.spyOn(h.store, "listRowsOfExchange");
        reads.mockClear();
        await settledAfterOneMore(h, lf, 2);
        expect(reads.mock.calls.length).toBe(1);
        expect(lf.latest(FIRST)!.output).toBe(said(...BEGUN(30), ...Array.from({ length: rows }, (_, k) => part("more " + k))));
      });
    }

    it(`takes the proof at the limit of reads, so that an end that comes there goes up with the next version${what}`, async () => {
      const { h, lf } = await exporting();
      let seq = await goingOn(h, 4);
      // Before the second and the third turn come rows that are no part of the reply. The end comes before the fourth.
      const before: Record<string, { type: string }[]> = { c2: [note], c3: [note], c4: [part("ends one"), done("r1")] };
      aroundRead(h, async (turn, read) => {
        const messages = before[turn.turnId];
        if (messages) {
          delete before[turn.turnId];
          await ingest(h, batch(ws(seq, messages, o)));
          seq += messages.length;
        }
        return read(true);
      });
      const list = vi.spyOn(h.store, "listRowsOfExchange");
      await sendAndProve(h);
      expect([list.mock.calls.length, cursors(h)]).toEqual([3, [[5, 0]]]);
      await settledAfterOneMore(h, lf, 2);
      expect(lf.latest(FIRST)!.output).toBe(said(...BEGUN(4), part("ends one"), done("r1")));
    });

    for (const restarted of [false, true]) {
      it(`reads a socket again over the limit of reads when no call loses a proof${restarted ? ", also after a restart" : ""}${what}`, async () => {
        const { h, lf } = await exporting();
        // The reply of the first socket goes on over two turns.
        let seq = await goingOn(h, 2);
        // The second socket: a call, and then a turn with a call and a title, whose reply has only begun.
        await h.send(batch([upgrade(seq, b), ...ws(seq + 1, [create("four"), started("r4"), part("reply four"), done("r4")], b)], [codex("c4", seq + 4)]));
        await h.send(batch(ws(seq + 5, [create("five"), started("r5"), part("reply five"), done("r5"), title("name it"), started("t1"), part("begins title")], b), [codex("c5", seq + 11)]));
        seq += 12;
        // Two rows that are no reply take both repeated reads of the build. The end of the title comes before the last turn.
        const before: Record<string, [{ type: string }[], Socket]> = { c2: [[note], o], c3: [[note], o], c5: [[part("ends title"), done("t1")], b] };
        aroundRead(h, async (turn, read) => {
          const found = before[turn.turnId];
          if (found) {
            delete before[turn.turnId];
            await ingest(h, batch(ws(seq, ...found)));
            seq += found[0].length;
          }
          return read(true);
        });
        const list = vi.spyOn(h.store, "listRowsOfExchange");
        await sendAndProve(h);
        const reads = (ex: string) => list.mock.calls.filter((call) => call[1] === ex).length;
        expect([reads(upgrade().ex!), reads(b.ex)]).toEqual([3, 2]);
        if (restarted) h.open(true, ON);
        await settled(h, lf);
        expect(holders(lf, "ends title")).toEqual(["c5:other"]);
        expect(lf.bodies.flat().filter((c) => c.output?.includes("ends title"))).toHaveLength(1);
      });
    }

    it(`sends each record once and reads a socket once more when new requests come in the middle of a build${what}`, async () => {
      const { h, lf } = await exporting();
      for (const k of [1, 2, 3]) await h.send(batch([...(k === 1 ? [upgrade(1, o)] : []), ...ws(4 * k - 2, [create("ask " + k), started("r" + k), part("reply " + k), done("r" + k)], o)], [codex("c" + k, 4 * k + 1)]));
      let seq = 14;
      // From the second turn on: the first one reads the socket, and the later rows are not in that read.
      aroundRead(h, async (turn, read) => {
        if (turn.turnId !== "c1") await ingest(h, batch(ws(seq++, [create("later " + seq)], o)));
        return read(true);
      });
      const list = vi.spyOn(h.store, "listRowsOfExchange");
      await sendAndProve(h);
      expect([list.mock.calls.length, lf.calls().length, cursors(h)]).toEqual([2, 3, [[3, 3]]]);
    });

    it(`takes the proof of a call that it did not make anew, as Langfuse holds it, when its reply got longer${what}`, async () => {
      const { h, lf } = await exporting();
      const seq = await goingOn(h, 1);
      // Langfuse does not keep the record of the second call. After a start, the question finds only the first one.
      let drops = 1;
      lf.drop = (c) => c.traceId === traceOf("c2") && c.metadata.call !== undefined && drops-- > 0;
      h.now += 31 * MIN;
      await pass(h);
      h.open(true, ON);
      await ingest(h, batch(ws(seq, [part("ends one"), done("r1")], o)));
      h.now += 2 * MIN;
      await pass(h);
      // The build did not make the first call, and its reply is not the one that went up.
      expect(lf.bodies.slice(-2).flat().filter((c) => c.metadata.call).map((c) => c.metadata.call)).toEqual(["2"]);
      expect(cursors(h)).toEqual([[2, 0]]);
      await settledAfterOneMore(h, lf, 3);
      expect(lf.latest(FIRST)!.output).toBe(said(...BEGUN(1), part("ends one"), done("r1")));
    });

    it(`reads each of two sockets that grow all the time no more than twice in a build${what}`, async () => {
      const { h } = await exporting();
      await twoCalls(h, o);
      await h.send(batch([upgrade(9, b), ...ws(10, [create("three"), started("r3"), part("reply three"), done("r3")], b)], [codex("c3", 13)]));
      await h.send(batch(ws(14, [create("four"), started("r4"), part("begins four")], b), [codex("c4", 16)]));
      const list = vi.spyOn(h.store, "listRowsOfExchange");
      let seq = 17;
      aroundRead(h, async (_, read) => {
        await ingest(h, batch([...ws(seq, [part("more")], o), ...ws(seq + 1, [part("more")], b)]));
        seq += 2;
        return read(true);
      });
      await sendAndProve(h);
      const reads = (ex: string) => list.mock.calls.filter((call) => call[1] === ex).length;
      expect([reads(upgrade().ex!), reads(b.ex)]).toEqual([2, 2]);
    });
  }

  it("sends the same records when the rows of a socket are copied to the other file in the middle of a build", async () => {
    const run = async (copy: boolean) => {
      const h = make();
      const lf = await langfuse();
      h.sender = lf.sender;
      h.connection = lf.connection;
      // The upgrade and the first request are stored before the sessions file is on: they stay in the history file.
      h.open(false);
      await h.send(batch([upgrade(), ...ws(2, [create("one")])]));
      h.open(true, ON);
      await h.send(batch(ws(3, [started("r1"), part("reply one"), done("r1")]), [codex("c1", 5)]));
      await h.send(batch(ws(6, [create("two"), started("r2"), part("reply two"), done("r2")]), [codex("c2", 9)]));
      expect(h.query(h.old, "SELECT seq FROM device_capture_rows ORDER BY seq")).toEqual([{ seq: 1 }, { seq: 2 }]);
      const columns = "device_id, stream_id, seq, user_id, kind, tool, ex, agent_key, pid, t, digest, body";
      // Core's own connection has the history file attached.
      if (copy) inBuild(h, "c2", () => h.store.connection().exec(`INSERT OR IGNORE INTO main.device_capture_rows (${columns}) SELECT ${columns} FROM other.device_capture_rows`));
      await sendAndProve(h);
      expect(h.query(h.sessions, "SELECT seq FROM device_capture_rows WHERE seq <= 2")).toHaveLength(copy ? 2 : 0);
      return lf.bodies.map((body) => body.map((c) => c.json));
    };
    const want = await run(false);
    expect(want.flat().length).toBeGreaterThan(3);
    expect(await run(true)).toEqual(want);
  });
});

describe("the export of conversations: two teams", () => {
  async function twoTeams(connected: string[] = ["team-1", "team-2"]) {
    const h = make();
    const of = { "team-1": await langfuse(), "team-2": await langfuse() };
    h.teams = async () => (["team-1", "team-2"] as const).filter((t) => connected.includes(t)).map((teamId) => ({ teamId, sender: of[teamId].sender, connection: of[teamId].connection }));
    h.open(true, ON);
    return { h, a: of["team-1"], b: of["team-2"] };
  }
  const OTHER_USER = { deviceId: "dev-a", userId: "user-b" };
  const MOVED = "said only in the call that moves";
  const STAYS = "said in a call that stays";
  const said = (content: string) => [{ role: "user", content }];
  /** Two calls of one turn that share no message; then the mark of a turn of team 2 takes the first one. */
  const first = (h: Rig) => h.send(batch([...call(1, 1, SESSION, said(MOVED)), ...call(3, 1, SESSION, said(STAYS))], [mark("later", 4)]));
  const lateMark = async (h: Rig) => {
    h.team = "team-2";
    await h.send(batch([], [mark("earlier", 2)], { id: "late", from: 5, to: 4 }));
    await h.drain();
  };
  const conversationOf = async (h: Rig, lf: Langfuse, teamId: string) => lf.latest(conversationRecordId((await conversationText(h, teamId)).trace))!;

  async function expectBothSent(h: Rig, a: Langfuse, b: Langfuse) {
    const own = await conversationOf(h, a, "team-1");
    expect([own.input!.includes(STAYS), own.input!.includes(MOVED), own.metadata.cursor]).toEqual([true, false, "3"]);
    const other = await conversationOf(h, b, "team-2");
    expect([other.input!.includes(MOVED), other.input!.includes(STAYS), other.metadata.cursor]).toEqual([true, false, "1"]);
    expect(b.calls().map((c) => c.id)).toEqual([callRecordId(traceOf("earlier"), 1)]);
    expect(a.latest(callRecordId(traceOf("later"), 3))!.metadata.call).toBe("3");
    // Nothing of the turn of the second team goes to the first one after the mark.
    expect(a.bodies.flat().filter((c) => c.traceId === traceOf("earlier"))).toEqual([]);
    expect(cursors(h)).toEqual([[3, 3], [1, 1]]);
    expect(marks(h)).toEqual(["earlier:2", "later:2"]);
  }

  it("gives each team its own calls when a late mark comes before the first send", async () => {
    const { h, a, b } = await twoTeams();
    await first(h);
    await lateMark(h);
    await sendAndProve(h);
    await expectBothSent(h, a, b);
  });

  it("sends the conversation again without the moved call when a late mark comes after the proof", async () => {
    const { h, a, b } = await twoTeams();
    await first(h);
    await sendAndProve(h);
    const before = await conversationOf(h, a, "team-1");
    expect([before.input!.includes(MOVED), before.metadata.cursor]).toEqual([true, "2"]);
    await lateMark(h);
    await sendAndProve(h);
    await expectBothSent(h, a, b);
    // The same record gets the new text, and the record of the moved call stays.
    expect((await conversationOf(h, a, "team-1")).id).toBe(before.id);
    expect(a.records.get(callRecordId(traceOf("later"), 1))).toHaveLength(1);
  });

  it("does not count a version that was on the way when the conversation was built again", async () => {
    const { h, a, b } = await twoTeams();
    await first(h);
    h.now += 31 * MIN;
    await pass(h);
    await lateMark(h);
    h.now += MIN;
    await pass(h);
    // No question for a version whose last call is not in the list any more.
    expect(a.questions).toBe(0);
    expect(cursors(h)).toEqual([[3, 0], [1, 0]]);
    await sendAndProve(h);
    await expectBothSent(h, a, b);
  });

  it("sends nothing of a conversation while it is built again", async () => {
    const { h, a } = await twoTeams();
    await h.send(batch(call(1, 1, SESSION, said("said before")), [mark("t0", 2)]));
    await h.send(batch([...call(3, 1, SESSION, said(MOVED)), ...call(5, 1, SESSION, said(STAYS))], [mark("later", 6)]));
    await sendAndProve(h);
    const sent = a.conversations().length;
    // The step adds the first turn again, and not yet the one with the call that stays.
    const due = h.store.dueTurns.bind(h.store);
    const stop = vi.spyOn(h.store, "dueTurns").mockImplementation((limit, o) => due(limit, o).filter((t) => t.turnId !== "later"));
    h.team = "team-2";
    await h.send(batch([], [mark("earlier", 4)], { id: "late", from: 7, to: 6 }));
    await h.drain();
    await sendAndProve(h);
    expect(a.conversations()).toHaveLength(sent);
    stop.mockRestore();
    await h.drain();
    await sendAndProve(h);
    const own = await conversationOf(h, a, "team-1");
    expect([own.input!.includes("said before"), own.input!.includes(STAYS), own.input!.includes(MOVED)]).toEqual([true, true, false]);
  });

  it("gives nothing to a team without a connection, and still updates the other one", async () => {
    const { h, a, b } = await twoTeams(["team-1"]);
    await first(h);
    await sendAndProve(h);
    await lateMark(h);
    await sendAndProve(h);
    expect((await conversationOf(h, a, "team-1")).input!.includes(MOVED)).toBe(false);
    expect(b.bodies).toEqual([]);
    expect(cursors(h)).toEqual([[3, 3], [1, 0]]);
  });

  for (const [waiting, state, sent] of [["of another team does not hold back", "team_id = 'team-2', resolved = 1", 1], ["whose team is not known yet holds back", "team_id = NULL, resolved = 0", 0]] as const) {
    it(`sends the conversation that was built again: a waiting turn of the same user ${waiting} it`, async () => {
      const { h, lf } = await exporting();
      await first(h);
      await lateMark(h);
      const due = h.store.dueTurns.bind(h.store);
      vi.spyOn(h.store, "dueTurns").mockImplementation((limit, o) => due(limit, o).filter((t) => t.turnId !== "other"));
      await h.send(batch(call(1, 1, SESSION, said("on another stream")), [mark("other", 2)], { id: "of-stream-2", stream: "stream-2" }));
      sql(h, `UPDATE device_capture_turns SET ${state} WHERE turn_id = 'other'`);
      await sendAndProve(h);
      expect(lf.conversations()).toHaveLength(sent);
    });
  }

  for (const restart of [false, true]) {
    it(`takes no proof for a conversation whose list is empty, and sends its next call once${restart ? ", also after a start" : ""}`, async () => {
      const { h, lf } = await exporting();
      await first(h);
      const add = vi.spyOn(h.store, "addCall").mockImplementation(() => {
        throw new Error("stopped");
      });
      await lateMark(h);
      // The turns do not wait any more, as if the step had found nothing to add.
      sql(h, "DELETE FROM device_capture_conversation_due");
      expect(h.store.proveConversation(1, 2)).toBe(false);
      // An empty text must not take the place of the record that Langfuse has.
      await sendAndProve(h);
      expect([lf.conversations(), lf.calls(), lf.questions]).toEqual([[], [], 0]);
      expect(cursors(h)).toEqual([[2, 0]]);
      add.mockRestore();
      h.team = "team-1";
      h.now += 4 * 60 * MIN;
      await pass(h);
      if (restart) h.open(true, ON);
      await h.send(batch(call(5, 3), [mark("next", 6)]));
      // It may go at once, since its 3 hours can be over. It goes once.
      for (let m = 0; m < 240; m++) {
        h.now += MIN;
        await pass(h);
      }
      expect([lf.conversations().length, cursors(h)]).toEqual([1, [[3, 3]]]);
    });
  }

  /** A turn of two calls, the `k`-th one; its rows are 4k-1 to 4k+2. */
  const twoCalls = (h: Rig, k: number) => h.send(batch([...call(4 * k - 1, 4 * k - 1), ...call(4 * k + 1, 4 * k + 1)], [mark(`t${k + 1}`, 4 * k + 2)]));
  /** A late mark gives the first call of that turn to the other team: the conversation is taken apart. */
  const takeAway = async (h: Rig, k: number) => {
    h.team = "team-2";
    await h.send(batch([], [mark(`early${k}`, 4 * k)], { id: `late${k}`, from: 4 * k + 3, to: 4 * k + 2 }));
    h.team = "team-1";
  };
  /** Only the turns of the late marks are looked at, so a conversation that is taken apart stays so. */
  const holdRebuild = (h: Rig) => {
    const due = h.store.dueTurns.bind(h.store);
    return vi.spyOn(h.store, "dueTurns").mockImplementation((limit, o) => due(limit, o).filter((t) => t.turnId.startsWith("early")));
  };

  it("sends the call that stays within 3 hours while late marks keep taking newer calls away", async () => {
    const { h, a } = await twoTeams();
    await h.send(batch(call(1, 1), [mark("t1", 2)]));
    const began = h.now;
    let sentAt: number | undefined;
    let slow: { mockRestore(): void } | undefined;
    for (let m = 1; m <= 360 && sentAt === undefined; m++) {
      h.now = began + m * MIN;
      await pass(h);
      if (m % 10 === 0) await twoCalls(h, m / 10);
      // The conversation waits past its 3 hours to be built again.
      if (m === 170) slow = holdRebuild(h);
      if (m % 170 === 0) await takeAway(h, m / 10);
      if (m === 185) {
        slow!.mockRestore();
        await h.drain();
        // The drain does not wait for the export.
        await pass(h);
      }
      if (a.conversations().length > 0) sentAt = m;
    }
    expect(sentAt).toBe(185);
    expect((await conversationOf(h, a, "team-1")).input).toContain("invented message 0 ");
  });

  it("keeps the 3 hours of a chat when a late mark takes its conversation apart while a version is on the way", async () => {
    const { h, a } = await twoTeams();
    await h.send(batch(call(1, 1), [mark("t1", 2)]));
    const began = h.now;
    const sent: number[] = [];
    // The version of minute 180 is not there, so it is still on the way at the late mark.
    a.drop = (c) => c.name === "conversation" && h.now - began < 200 * MIN;
    let slow: { mockRestore(): void } | undefined;
    for (let m = 1; m <= 380; m++) {
      h.now = began + m * MIN;
      const count = a.conversations().length;
      await pass(h);
      if (m % 10 === 0) await twoCalls(h, m / 10);
      if (m === 190) {
        slow = holdRebuild(h);
        await takeAway(h, 19);
      }
      if (m === 195) {
        slow!.mockRestore();
        await h.drain();
        await pass(h);
      }
      if (a.conversations().length > count) sent.push(m);
    }
    // 3 hours after the call of minute 180, the first one that the version on the way did not hold.
    expect(sent).toEqual([180, 360]);
  });

  /**
   * The version of minute 30 is not shown, calls keep coming, and a late mark at minute 210 takes the conversation apart
   * until minute 215. The minutes up to `last` at which a POST goes to the first team.
   */
  async function builtAgainInAWait(h: Rig, a: Langfuse, last: number) {
    await h.send(batch(call(1, 1), [mark("t1", 2)]));
    const began = h.now;
    const posted = new Set<number>();
    a.drop = (c) => c.name === "conversation";
    a.during = async (what) => void (what === "send" && posted.add((h.now - began) / MIN));
    let turns = 0;
    let slow: { mockRestore(): void } | undefined;
    for (let m = 1; m <= last; m++) {
      h.now = began + m * MIN;
      await pass(h);
      if (m === 31 || (m > 31 && m % 10 === 0)) await twoCalls(h, ++turns);
      if (m === 210) {
        slow = holdRebuild(h);
        await takeAway(h, turns);
      }
      if (m === 215) {
        slow!.mockRestore();
        await h.drain();
        await pass(h);
      }
    }
    return [...posted];
  }

  it("keeps the wait after a refused POST when a late mark takes the conversation apart", async () => {
    const { h, a } = await twoTeams();
    const began = h.now;
    // The version of minute 30 is taken; each later POST is refused.
    a.answer = () => (h.now - began > 30 * MIN ? { outcome: "permanent", status: 413 } : { outcome: "sent" });
    // Waits of 15, 30, 60 and 120 minutes, also past the mark.
    expect(await builtAgainInAWait(h, a, 300)).toEqual([30, 45, 60, 90, 150, 270]);
  });

  it("keeps the wait after a failed question when a late mark takes the conversation apart", async () => {
    const { h, a } = await twoTeams();
    const began = h.now;
    a.refuses = () => h.now - began > 30 * MIN;
    // The wait that holds at the mark ends at minute 256.
    expect(await builtAgainInAWait(h, a, 250)).toEqual([30]);
  });

  it("does not take a record of before a rebuild for a call of the rebuilt conversation", async () => {
    const { h, a } = await twoTeams();
    await h.send(batch([...call(1, 1), ...call(3, 3), ...call(5, 5)], [mark("later", 6)]));
    await sendAndProve(h);
    // A late mark gives the first call to the other team; what is built again is refused, and then Core starts again.
    a.answer = () => ({ outcome: "permanent", status: 413 });
    h.team = "team-2";
    await h.send(batch([], [mark("earlier", 2)], { id: "late", from: 7, to: 6 }));
    await h.drain();
    h.now += 31 * MIN;
    await pass(h);
    h.open(true, ON);
    a.answer = () => ({ outcome: "sent" });
    const before = a.calls().length;
    h.now += 2 * MIN;
    await pass(h);
    h.now += MIN;
    await pass(h);
    // Calls 2 and 3 are calls 4 and 5 now. Their old records have the same ids, and point into the text of before.
    expect([a.calls().slice(before).map((c) => c.metadata.call), cursors(h)]).toEqual([["4", "5"], [[5, 5], [1, 1]]]);
  });

  for (const restart of [false, true]) {
    it(`does not prove a rebuilt conversation by the record of a call of before the rebuild${restart ? ", also after a start" : ""}`, async () => {
      const { h, a } = await twoTeams();
      await h.send(batch([...call(1, 1), ...call(3, 3), ...call(5, 5)], [mark("later", 6)]));
      await sendAndProve(h);
      // Langfuse takes what is built again, but not the new record of call 5. The one of before has the same id.
      h.team = "team-2";
      a.drop = (c) => c.metadata.call === "5";
      await h.send(batch([], [mark("earlier", 2)], { id: "late", from: 7, to: 6 }));
      await h.drain();
      h.now += 31 * MIN;
      await pass(h);
      a.drop = () => false;
      if (restart) h.open(true, ON);
      const before = a.calls().length;
      h.now += 2 * MIN;
      await pass(h);
      expect(cursors(h)[0]![1]).toBeLessThan(5);
      for (const minutes of [15, 1]) {
        h.now += minutes * MIN;
        await pass(h);
      }
      // After a start Langfuse has said that it holds call 4, so only call 5 goes again.
      expect([a.calls().slice(before).map((c) => c.metadata.call), cursors(h)[0]]).toEqual([restart ? ["5"] : ["4", "5"], [5, 5]]);
    });
  }

  it("sends no call whole to another team, also when a conversation cannot be built again", async () => {
    const { h, b } = await twoTeams();
    await first(h);
    sql(h, "DELETE FROM device_capture_rows WHERE seq = 3");
    await lateMark(h);
    await sendAndProve(h);
    expect(b.bodies).toEqual([]);
    expect(marks(h)).toEqual(["earlier:2", "later:2"]);
  });

  it("gives each user of one team its own calls when a late mark of another user comes", async () => {
    const { h, lf } = await exporting();
    await first(h);
    await sendAndProve(h);
    await h.send(batch([], [mark("earlier", 2)], { id: "late", from: 5, to: 4 }), OTHER_USER);
    await h.drain();
    await sendAndProve(h);
    const of = (userId: string) => lf.latest(conversationRecordId(conversationTraceId({ userId, teamId: "team-1", tool: "claude", sessionId: "s-1", subagentId: "" })))!;
    expect([of("user-a").input!.includes(STAYS), of("user-a").input!.includes(MOVED)]).toEqual([true, false]);
    expect([of("user-b").input!.includes(MOVED), of("user-b").input!.includes(STAYS)]).toEqual([true, false]);
    expect(cursors(h)).toEqual([[3, 3], [1, 1]]);
  });

  it("sends no turn record with the conversation of another user, also when it cannot be built again", async () => {
    const { h, lf } = await exporting();
    await first(h);
    sql(h, "DELETE FROM device_capture_rows WHERE seq = 3");
    await h.send(batch([], [mark("earlier", 2)], { id: "late", from: 5, to: 4 }), OTHER_USER);
    await h.drain();
    await sendAndProve(h);
    expect(lf.bodies.flat().filter((c) => c.traceId === traceOf("earlier")).map((c) => c.id)).toEqual([callRecordId(traceOf("earlier"), 1)]);
  });

  it("sends whole, when switched off, the turns of a conversation that is being built again", async () => {
    const h = make();
    const lf = stand(h);
    h.open(true, ON);
    // A turn of another stream has a call in the same conversation; the late mark does not open it again.
    await h.send(batch(call(1, 1, SESSION, said("on another stream")), [mark("u1", 2)], { id: "of-stream-2", stream: "stream-2" }));
    await first(h);
    // Core stops right after the conversation was taken apart.
    vi.spyOn(h.store, "addCall").mockImplementation(() => {
      throw new Error("stopped");
    });
    await lateMark(h);
    vi.restoreAllMocks();
    h.open(true, OFF);
    await pass(h);
    expect(lf.whole()).toEqual(expect.arrayContaining(["later", "u1"]));
    expect(marks(h)).toEqual(["earlier:0", "later:1", "u1:1"]);
  });
});

describe("the export of conversations: the proof over everything", () => {
  /** The hash from what Core stores, and from what Langfuse answers for the same calls. */
  async function proofs(h: Rig, lf: Langfuse) {
    const { trace, text } = await conversationText(h);
    const rows = h.query<{ seq: number; trace_id: string; n: number; ranges: Uint8Array; sha256: string; answer_sha256: string }>(
      h.sessions,
      "SELECT t.seq, t.trace_id, t.n, p.ranges, p.sha256, p.answer_sha256 FROM device_capture_turn_calls t JOIN device_capture_conversation_pieces p ON p.conversation = t.conversation AND p.n = t.n ORDER BY t.n",
    );
    const core = conversationProof(Buffer.from(text), rows.map((r) => ({ n: r.n, ranges: gunzipSync(r.ranges).toString("utf8"), sha256: r.sha256, answerSha256: r.answer_sha256 })));
    const conversation = await readConversation(lf.connection, { traceId: trace, id: conversationRecordId(trace) });
    const calls: ProvedCall[] = [];
    for (const r of rows) {
      const found = await readCallRecord(lf.connection, { traceId: r.trace_id, id: callRecordId(r.trace_id, r.seq) });
      if (found) calls.push({ n: found.n, ranges: found.ranges, sha256: found.sha256, answerSha256: sha(found.answer) });
    }
    return { core, langfuse: conversation && conversationProof(conversation.text, calls), cursor: conversation?.cursor, said: conversation?.proof };
  }

  async function proved() {
    const { h, lf } = await exporting();
    await h.send(batch(call(1, 1), [mark("t1", 2)]));
    await h.send(batch(call(3, 3), [mark("t2", 4)]));
    await sendAndProve(h);
    return { h, lf, second: lf.records.get(callRecordId(traceOf("t2"), 3))! };
  }

  it("is equal when Langfuse holds the text and every call record", async () => {
    const { h, lf } = await proved();
    const got = await proofs(h, lf);
    expect(got.langfuse).toBe(got.core);
    // The record says the same hash, made when it was sent.
    expect(got.said).toBe(got.core);
    expect(got.cursor).toBe(2);
  });

  for (const [what, damage] of [
    ["a call record is missing", (copies: Copy[]) => void copies.splice(0)],
    ["the ranges of a record are cut", (copies: Copy[]) => void (copies[0] = { ...copies[0]!, input: copies[0]!.input!.slice(0, 5) })],
    ["only the answer of a record is another one", (copies: Copy[]) => void (copies[0] = { ...copies[0]!, output: "" })],
    ["a record names another request", (copies: Copy[]) => void (copies[0] = { ...copies[0]!, metadata: { ...copies[0]!.metadata, sha256: "0" } })],
  ] as const) {
    it(`is not equal when ${what}`, async () => {
      const { h, lf, second } = await proved();
      damage(second);
      const got = await proofs(h, lf);
      expect(got.langfuse).not.toBe(got.core);
    });
  }

  it("is not equal when the text of the conversation is cut", async () => {
    const { h, lf } = await proved();
    const copies = lf.records.get(conversationRecordId((await conversationText(h)).trace))!;
    copies[0] = { ...copies[0]!, input: `${copies[0]!.input!.slice(0, 100)}]}` };
    const got = await proofs(h, lf);
    expect(got.langfuse).not.toBe(got.core);
  });

  it("reads, of two copies that reach as far, the one with the asked proof", async () => {
    const lf = await langfuse();
    const copy = (proof: string) => ({ id: "id", traceId: "trace", name: "conversation", input: `{"messages":["${proof}"]}`, metadata: { cursor: "3", proof }, json: "" });
    lf.records.set("id", [copy("older"), copy("newer")]);
    const found = await readConversation(lf.connection, { traceId: "trace", id: "id", proof: "newer" });
    expect(found!.proof).toBe("newer");
  });

  it("reads a text that is larger than the limit of the other reads", async () => {
    const lf = await langfuse();
    const input = `{"messages":["${"x".repeat(25 * 1024 * 1024)}"]}`;
    lf.records.set("id", [{ id: "id", traceId: "trace", name: "conversation", input, metadata: { cursor: "3" }, json: "" }]);
    const found = await readConversation(lf.connection, { traceId: "trace", id: "id" });
    expect([found!.cursor, found!.text.length]).toEqual([3, input.length - 2]);
  });
});

describe("the export of conversations: a record that starts before the conversation did", () => {
  const DAY = 86_400_000;
  /** The rows of a call, made `days` later by the clock of its device. */
  const madeLater = (days: number, rows: CaptureRow[]) => rows.map((r) => ({ ...r, t: r.t + days * DAY }));
  const markLater = (days: number, turnId: string, endSeq: number) => ({ ...mark(turnId, endSeq), ended_at: T0 + days * DAY + endSeq * 10 });
  const hours = async (h: Rig, count: number) => {
    for (let hour = 0; hour < count; hour++) {
      h.now += 60 * MIN;
      await pass(h);
    }
  };

  /** The newer stream of a chat reaches Core first and is proved; then one that began three days before it. */
  async function newerThenOlder() {
    const { h, lf } = await exporting();
    h.now = T0 + 3 * DAY;
    await h.send(batch(madeLater(3, call(1, 3)), [markLater(3, "t2", 2)], { stream: "stream-new" }));
    await sendAndProve(h);
    await h.send(batch(call(1, 1), [mark("t1", 2)], { stream: "stream-old" }));
    return { h, lf };
  }

  it("proves a call of an older stream that came after a newer one, and does not send it again", async () => {
    const { h, lf } = await newerThenOlder();
    await sendAndProve(h);
    expect(cursors(h)).toEqual([[2, 2]]);
    await hours(h, 48);
    expect([lf.calls().length, lf.conversations().length]).toEqual([2, 2]);
  });

  it("proves it also when Core starts again before the proof, and asks before it sends", async () => {
    const { h, lf } = await newerThenOlder();
    h.now += 31 * MIN;
    await pass(h);
    h.open(true, ON);
    h.now += 2 * MIN;
    await pass(h);
    expect(cursors(h)).toEqual([[2, 2]]);
    await hours(h, 48);
    expect([lf.calls().length, lf.conversations().length]).toEqual([2, 2]);
  });

  it("proves a call of one stream whose device clock went back by more than a day", async () => {
    const { h, lf } = await exporting();
    h.now = T0 + 3 * DAY;
    await h.send(batch(madeLater(3, call(1, 1)), [markLater(3, "t1", 2)]));
    await h.send(batch(call(3, 3), [mark("t2", 4)]));
    await sendAndProve(h);
    expect(cursors(h)).toEqual([[2, 2]]);
    await hours(h, 48);
    expect([lf.calls().length, lf.conversations().length]).toEqual([2, 1]);
  });

  /** Two sessions that went up and are not proved, then a start of Core. The clock of the first went back. */
  async function twoAfterAStart() {
    const { h, lf } = await exporting();
    h.now = T0 + 3 * DAY;
    await h.send(batch(madeLater(3, call(1, 1)), [markLater(3, "t1", 2)]));
    await h.send(batch(call(3, 3), [mark("t2", 4)]));
    await h.send(batch(madeLater(3, call(5, 1, { "x-claude-code-session-id": "s-2" })), [markLater(3, "t3", 6)]));
    h.now += 31 * MIN;
    await pass(h);
    h.open(true, ON);
    h.now += 2 * MIN;
    lf.requests.length = 0;
    return { h, lf };
  }
  const froms = (lf: Langfuse) => lf.requests.map((r) => r.query.get("fromStartTime"));
  const dayBefore = (t: number) => new Date(t - DAY).toISOString();

  it("asks one question for each session, from a day before its own oldest record", async () => {
    const { h, lf } = await twoAfterAStart();
    await pass(h);
    expect(froms(lf)).toEqual([dayBefore(T0 + 3), dayBefore(T0 + 3 * DAY + 5)]);
    expect(cursors(h)).toEqual([[2, 2], [1, 1]]);
  });

  it("keeps the proof of the first session when Langfuse gives no answer for the second", async () => {
    const { h, lf } = await twoAfterAStart();
    lf.refuses = () => lf.requests.length === 2;
    await pass(h);
    expect(cursors(h)).toEqual([[2, 2], [1, 0]]);
    expect(h.logs.filter((l) => l.includes("Langfuse question for conversations failed"))).toHaveLength(1);
    lf.refuses = () => false;
    h.now += 15 * MIN;
    await pass(h);
    expect(cursors(h)).toEqual([[2, 2], [1, 1]]);
    expect(lf.conversations()).toHaveLength(2);
  });

  it("lets a session whose question always fails wait longer each time, and proves the others", async () => {
    const { h, lf } = await twoAfterAStart();
    const bad = conversationRecordId((await conversationText(h)).trace);
    const namesIt = (r: FakeRequest) => r.query.get("filter")!.includes(bad);
    lf.refuses = () => namesIt(lf.requests.at(-1)!);
    const asks = () => lf.requests.filter(namesIt).length;
    const after = async (ms: number) => {
      h.now += ms;
      await pass(h);
    };
    await after(0);
    // The round stops at it, and the next one begins with the other session.
    expect([lf.requests.length, cursors(h)]).toEqual([1, [[2, 0], [1, 0]]]);
    await after(0);
    expect([lf.requests.length, cursors(h)]).toEqual([2, [[2, 0], [1, 1]]]);
    const sent = lf.bodies.length;
    // It is asked again after 15 minutes, then after 30.
    for (const [minutes, times] of [[14, 1], [1, 2], [29, 2], [1, 3]] as const) {
      await after(minutes * MIN);
      expect(asks()).toBe(times);
    }
    // The wait grows up to one day. An error never says that a record is not there, so nothing of it is sent.
    for (let day = 0; day < 8; day++) await after(DAY);
    const before = asks();
    await after(DAY - MIN);
    expect(asks()).toBe(before);
    await after(MIN);
    expect([asks(), lf.bodies.length]).toEqual([before + 1, sent]);
  });

  it("lets the question of a version that just went up wait as well", async () => {
    const { h, lf } = await exporting();
    await h.send(batch(call(1, 1), [mark("t1", 2)]));
    h.now += 31 * MIN;
    await pass(h);
    lf.refuses = () => true;
    h.now += MIN;
    await pass(h);
    lf.refuses = () => false;
    const sent = lf.bodies.length;
    // The second pass is at the time at which a version that is not proved goes again.
    for (const minutes of [1, 13]) {
      h.now += minutes * MIN;
      await pass(h);
    }
    // No question before the wait is over, and no second send before a question is answered.
    expect([lf.requests.length, lf.bodies.length, cursors(h)]).toEqual([1, sent, [[1, 0]]]);
    h.now += MIN;
    await pass(h);
    expect([lf.requests.length, lf.bodies.length, cursors(h)]).toEqual([2, sent, [[1, 1]]]);
  });

  it("ends the round at a stop of Core, before the next question", async () => {
    const { h, lf } = await twoAfterAStart();
    let stopping: Promise<void> | undefined;
    lf.during = async () => void (stopping = h.service.stop());
    await pass(h);
    await stopping;
    expect(lf.requests).toHaveLength(1);
  });

  it("asks with no early bound when a request row is gone, and does not send for that again", async () => {
    const { h, lf } = await twoAfterAStart();
    sql(h, "DELETE FROM device_capture_rows WHERE seq = 3");
    const sent = lf.bodies.length;
    await pass(h);
    expect(froms(lf)[0]).toBe(new Date(0).toISOString());
    expect(cursors(h)).toEqual([[2, 2], [1, 1]]);
    await hours(h, 48);
    expect(lf.bodies).toHaveLength(sent);
  });
});

describe("the export of conversations: a chat that never rests", () => {
  it("goes up 3 hours after its first call that was not sent, and not before", async () => {
    const { h, lf } = await exporting();
    const clock = minutes(h, lf);
    await clock.to(420);
    // The call of minute 180 is the first that the first version does not hold.
    expect(clock.sent).toEqual([180, 360]);
  });

  it("goes up 30 minutes after its last call when it stops, not earlier and not later", async () => {
    const { h, lf } = await exporting();
    const clock = minutes(h, lf, (m) => m === 0);
    await clock.to(60);
    expect(clock.sent).toEqual([30]);
  });

  it("counts the 3 hours of a call that comes while the bodies go up from the start of that send", async () => {
    const { h, lf } = await exporting();
    const clock = minutes(h, lf);
    let once = true;
    lf.during = async (what) => {
      if (what !== "send" || !once) return;
      once = false;
      await callDuringPass(h);
      // The send takes five minutes.
      h.now += 5 * MIN;
    };
    await clock.to(420);
    expect(clock.sent).toEqual([180, 360]);
  });

  it("gives a call that comes while a version is on the way its own 3 hours", async () => {
    const { h, lf } = await exporting();
    const clock = minutes(h, lf, (m) => m === 0 || (m >= 100 && m % 10 === 0));
    // The first version is not there until it goes again at minute 135.
    lf.drop = (c) => c.name === "conversation" && clock.now() < 100;
    await clock.to(300);
    expect(clock.sent).toEqual([30, 45, 75, 135, 280]);
  });

  it("counts the 3 hours of a proved session that lost its proof without a new call from when it is found", async () => {
    const { h, lf } = await exporting();
    await h.send(batch(call(1, 1), [mark("t1", 2)]));
    await h.send(batch([call(3, 3)[0]!], [mark("t2", 3)]));
    await sendAndProve(h);
    await h.send(batch([call(3, 3)[1]!]));
    const clock = minutes(h, lf, (m) => m > 0 && m % 10 === 0);
    await clock.to(200);
    expect(clock.sent).toEqual([180]);
  });

  it("goes up after the wait of the team when Langfuse is down at its time, not 3 hours later", async () => {
    const { h, lf } = await exporting();
    const clock = minutes(h, lf);
    let posts = 0;
    lf.answer = () => (++posts === 1 ? { outcome: "down", status: 503 } : { outcome: "sent" });
    await clock.to(200);
    expect(clock.sent).toEqual([182]);
  });

  /** The minutes at which a POST that Langfuse refuses is tried. */
  function refused(h: Rig, lf: Langfuse, talks: (minute: number) => boolean) {
    const clock = minutes(h, lf, talks);
    const tries: number[] = [];
    lf.answer = () => {
      tries.push(clock.now());
      return { outcome: "permanent", status: 413 };
    };
    return { clock, tries };
  }

  it("tries a session that Langfuse refuses once at the end of each wait, and the waits grow", async () => {
    const { h, lf } = await exporting();
    const { clock, tries } = refused(h, lf, (m) => m % 10 === 0);
    await clock.to(420);
    expect(tries).toEqual([180, 195, 225, 285, 405]);
  });

  it("does not try a refused session before its wait is over when a call comes in the wait", async () => {
    const { h, lf } = await exporting();
    const { clock, tries } = refused(h, lf, (m) => m === 0 || m === 90);
    await clock.to(140);
    expect(tries).toEqual([30, 45, 75, 135]);
  });

  /** A call that went up and is not proved, then a start of Core and two minutes in which nothing runs. */
  async function sentAndStartedAgain() {
    const { h, lf } = await exporting();
    await h.send(batch(call(1, 1), [mark("t1", 2)]));
    h.now += 31 * MIN;
    await pass(h);
    h.open(true, ON);
    return { h, lf };
  }

  /** The minutes at which Langfuse is asked. */
  function asking(h: Rig, lf: Langfuse, talks: (minute: number) => boolean) {
    const clock = minutes(h, lf, talks);
    const asked: number[] = [];
    lf.during = async (what) => void (what === "question" && asked.push(clock.now()));
    return { clock, asked };
  }

  for (const [when, talks, last, expected] of [
    ["calls keep coming", (m: number) => m % 10 === 0, 240, [1, 16, 46, 106, 226]],
    ["one call comes in a wait", (m: number) => m === 60, 110, [1, 16, 46, 106]],
  ] as const) {
    it(`asks again at the end of each wait for a question without an answer after a start, when ${when}`, async () => {
      const { h, lf } = await sentAndStartedAgain();
      lf.refuses = () => true;
      const { clock, asked } = asking(h, lf, talks);
      await clock.to(last);
      expect(asked).toEqual(expected);
    });
  }

  it("asks Langfuse one minute after a start also when calls keep coming, and sends what is missing", async () => {
    const { h, lf } = await sentAndStartedAgain();
    const { clock, asked } = asking(h, lf, (m) => m % 10 === 0);
    await clock.to(5);
    expect([asked[0], clock.sent]).toEqual([1, [1]]);
    // The call that Langfuse held does not go again.
    expect(lf.calls().map((c) => c.metadata.call)).toEqual(["1", "2"]);
  });

  for (const [when, talks, expected] of [
    ["after its own 30 minutes", () => false, [30]],
    ["3 hours after the question at the latest, when more calls come", (m: number) => m > 0 && m % 10 === 0, [180]],
  ] as const) {
    it(`sends a call that comes during the question which proves the version before it ${when}`, async () => {
      const { h, lf } = await sentAndStartedAgain();
      h.now += 2 * MIN;
      const clock = minutes(h, lf, talks);
      let once = true;
      lf.during = async (what) => {
        if (what !== "question" || !once) return;
        once = false;
        await callDuringPass(h);
        // The question takes five minutes; the 3 hours count from its start.
        h.now += 5 * MIN;
      };
      await clock.to(200);
      expect(clock.sent).toEqual(expected);
    });
  }

  it("sends no newer version before the one on the way is proved, and the next one then at once", async () => {
    const { h, lf } = await exporting();
    const clock = minutes(h, lf);
    lf.drop = (c) => c.name === "conversation" && clock.now() < 400;
    await clock.to(406);
    expect(clock.sent).toEqual([180, 195, 225, 285, 405, 406]);
    expect(lf.conversations().map((c) => c.metadata.cursor)).toEqual(["18", "18", "18", "18", "18", "41"]);
  });

  /** Call 1 in a stream of its own, its request only; `reply` brings the rest of it. */
  const halfCall = (h: Rig, stream: string, turnId: string, messages: number) =>
    h.send(batch([call(1, messages)[0]!], [mark(turnId, 1)], { stream }));
  const reply = (stream: string, messages: number) => batch([call(1, messages)[1]!], [], { stream, id: `reply-${stream}` });
  const firstRecord = (lf: Langfuse) => lf.latest(callRecordId(traceOf("t1"), 1))!;

  it("proves the version on the way when a late reply changes a newer call", async () => {
    const { h } = await exporting();
    await h.send(batch(call(1, 1), [mark("t1", 2)]));
    h.now += 31 * MIN;
    await pass(h);
    await h.send(batch([call(3, 3)[0]!], [mark("t2", 3)]));
    await h.send(batch([call(3, 3)[1]!]));
    h.now += MIN;
    await pass(h);
    expect(cursors(h)).toEqual([[2, 1]]);
  });

  it("proves a version that goes again after late replies changed a call inside it and a newer one", async () => {
    const { h, lf } = await exporting();
    await halfCall(h, STREAM, "t1", 1);
    let drops = 1;
    lf.drop = (c) => c.name === "conversation" && drops-- > 0;
    h.now += 31 * MIN;
    await pass(h);
    await halfCall(h, "stream-2", "t2", 3);
    await h.send(reply(STREAM, 1));
    await h.send(reply("stream-2", 3));
    h.now += 15 * MIN;
    await pass(h);
    h.now += MIN;
    await pass(h);
    expect(cursors(h)).toEqual([[2, 1]]);
    expect(firstRecord(lf).output).toBe(answerOf(1));
  });

  for (const restart of [false, true]) {
    it(`takes no proof of an old answer when a late reply comes during the question${restart ? " after a start" : ""}`, async () => {
      const { h, lf } = await exporting();
      await halfCall(h, STREAM, "t1", 1);
      // The call after it, so that the changed one is not the last of the version.
      await h.send(batch(call(1, 3), [mark("t2", 2)], { stream: "stream-2", id: "whole-2" }));
      h.now += 31 * MIN;
      await pass(h);
      if (restart) h.open(true, ON);
      let once = true;
      lf.during = async (what) => {
        if (what !== "question" || !once) return;
        once = false;
        await h.service.ingest(DEV, reply(STREAM, 1));
        await vi.waitFor(() => expect(h.query(h.sessions, "SELECT turn_id FROM device_capture_conversation_due")).toEqual([]), { timeout: 20_000 });
      };
      h.now += 2 * MIN;
      await pass(h);
      expect(cursors(h)).toEqual([[2, 0]]);
      // After a start the pass that asked sends the new answer; a version on the way goes again at its time.
      if (!restart) {
        h.now += 15 * MIN;
        await pass(h);
      }
      expect(firstRecord(lf).output).toBe(answerOf(1));
      await sendAndProve(h);
      expect(cursors(h)).toEqual([[2, 2]]);
    });
  }

  it("does not let newer calls wait after a version is proved during a wait", async () => {
    const { h, lf } = await exporting();
    const clock = minutes(h, lf, (m) => m === 0 || m === 100);
    // The first version is taken, and Langfuse shows it only at minute 160. Until then each later POST is refused.
    const hidden: Copy[] = [];
    lf.drop = (c) => clock.now() < 160 && hidden.push(c) > 0;
    lf.answer = () => (clock.now() > 30 && clock.now() < 160 ? { outcome: "permanent", status: 413 } : { outcome: "sent" });
    await clock.to(159);
    for (const c of hidden) lf.records.set(c.id, [c]);
    await clock.to(200);
    expect(clock.sent).toEqual([30, 160]);
  });

  it("does not send a held call again when a late reply came before the question after a start", async () => {
    const { h, lf } = await exporting();
    await h.send(batch(call(1, 1), [mark("t1", 2)]));
    await h.send(batch([call(3, 3)[0]!], [mark("t2", 3)]));
    h.now += 31 * MIN;
    await pass(h);
    h.open(true, ON);
    // The reply changes call 2 before Langfuse is asked.
    await h.send(batch([call(3, 3)[1]!]));
    h.now += 2 * MIN;
    await pass(h);
    expect(lf.calls().map((c) => c.metadata.call)).toEqual(["1", "2", "2"]);
  });
});

describe("the export of conversations: which calls go up again", () => {
  /** The numbers of the calls that went up after the first `from` ones. */
  const sentCalls = (lf: Langfuse, from: number) => lf.calls().slice(from).map((c) => c.metadata.call);

  it("sends the calls of other streams that have the row number of a call that Langfuse holds", async () => {
    const { h, lf } = await exporting();
    for (const [i, stream] of [STREAM, "stream-2", "stream-3"].entries()) {
      await h.send(batch(call(1, 2 * i + 1), [mark(`t${i + 1}`, 2)], { stream, id: stream }));
    }
    // Langfuse keeps the record of the first call only.
    lf.drop = (c) => c.metadata.call !== "1";
    h.now += 31 * MIN;
    await pass(h);
    lf.drop = () => false;
    const before = lf.calls().length;
    h.open(true, ON);
    h.now += 2 * MIN;
    await pass(h);
    expect(sentCalls(lf, before)).toEqual(["2", "3"]);
  });

  it("sends a held call with its new answer when the answer changes before the next try", async () => {
    const { h, lf } = await exporting();
    await h.send(batch([call(1, 1)[0]!], [mark("t1", 1)]));
    await h.send(batch(call(1, 3), [mark("t2", 2)], { stream: "stream-2", id: "second" }));
    lf.drop = (c) => c.metadata.call !== "1";
    h.now += 31 * MIN;
    await pass(h);
    lf.drop = () => false;
    h.open(true, ON);
    // Langfuse holds the first call; the send of the other one is refused.
    lf.answer = () => ({ outcome: "permanent", status: 413 });
    h.now += 2 * MIN;
    await pass(h);
    lf.answer = () => ({ outcome: "sent" });
    await h.send(batch([call(1, 1)[1]!], [], { id: "reply" }));
    const before = lf.calls().length;
    h.now += 15 * MIN;
    await pass(h);
    expect(lf.calls().slice(before).find((c) => c.metadata.call === "1")?.output).toBe(answerOf(1));
  });

  /**
   * Two chats, sent and not asked for yet, and from now on a question about the first one fails. `holds` says that
   * Langfuse keeps the records of the second one.
   */
  async function twoOnTheWay(holds = true) {
    const { h, lf } = await exporting();
    await h.send(batch(call(1, 1), [mark("t1", 2)]));
    await h.send(batch(call(3, 1, { "x-claude-code-session-id": "s-2" }), [mark("t2", 4)]));
    const first = conversationRecordId((await conversationText(h)).trace);
    const second = conversationRecordId((await conversationText(h, "team-1", "s-2")).trace);
    if (!holds) lf.drop = (c) => c.id === second || c.traceId === traceOf("t2");
    h.now += 31 * MIN;
    await pass(h);
    const chatOf = (r: FakeRequest) => (r.query.get("filter")!.includes(first) ? "first" : "second");
    lf.refuses = () => chatOf(lf.requests.at(-1)!) === "first";
    return {
      h, lf,
      /** The chats that a pass asks for, in order, after `minutes`. */
      async asked(minutes: number) {
        const from = lf.requests.length;
        h.now += minutes * MIN;
        await pass(h);
        return lf.requests.slice(from).map(chatOf);
      },
      sends: () => lf.conversations().filter((c) => c.id === second).length,
    };
  }

  it("does not send a version again in a pass that could not ask for it", async () => {
    const { h, asked, sends } = await twoOnTheWay();
    // Its time to go again has come too.
    expect(await asked(15)).toEqual(["first"]);
    expect(sends()).toBe(1);
    expect(await asked(1)).toEqual(["second"]);
    expect(cursors(h)).toEqual([[1, 0], [1, 1]]);
    await asked(24 * 60);
    expect(sends()).toBe(1);
  });

  it("asks for the other chats before a chat whose question failed", async () => {
    const { asked } = await twoOnTheWay();
    await asked(15);
    // The first chat is due again at this pass.
    expect(await asked(15)).toEqual(["second", "first"]);
  });

  it("sends what Langfuse does not hold once it has its answer", async () => {
    const { asked, sends } = await twoOnTheWay(false);
    await asked(15);
    await asked(1);
    await asked(1);
    expect(sends()).toBe(2);
  });

  /** Says whether a question is about the chat of this session. */
  async function about(h: Rig, sessionId: string) {
    const id = conversationRecordId((await conversationText(h, "team-1", sessionId)).trace);
    return (r: FakeRequest) => r.query.get("filter")!.includes(id);
  }

  it("does not send a version whose question came due while another question ran", async () => {
    const { h, lf } = await exporting();
    const began = h.now;
    const passAt = async (ms: number) => {
      h.now = began + ms;
      await pass(h);
    };
    await h.send(otherChat(1, "s-2"));
    h.now = began + 16 * MIN + 20_000;
    await h.send(batch(call(3, 1), [mark("t1", 4)]));
    await h.drain();
    const slow = await about(h, "s-1");
    const second = conversationRecordId((await conversationText(h, "team-1", "s-2")).trace);
    // Langfuse keeps nothing of the second chat, and the question about the other one gets no answer.
    lf.drop = (c) => c.id === second || c.traceId === traceOf("s-2");
    lf.refuses = () => slow(lf.requests.at(-1)!);
    // The second chat goes up, and may go again 15 minutes later, at minute 47.5.
    await passAt(32.5 * MIN);
    await passAt(46 * MIN);
    // The slow chat goes up: its question is due 30 seconds later.
    await passAt(46 * MIN + 20_000);
    await passAt(46 * MIN + 40_000);
    // At minute 47 the question of the slow chat is due, and the one of the second chat is not. It takes 65 seconds.
    lf.during = async (what) => void (what === "question" && (h.now += 65_000));
    await passAt(47 * MIN);
    expect([h.now - began, lf.conversations().filter((c) => c.id === second).length]).toEqual([48 * MIN + 5_000, 1]);
  });

  it("sends the chats in the same order after a failed question", async () => {
    const { h, lf } = await exporting();
    await h.send(batch(call(1, 1), [mark("t1", 2)]));
    await h.send(otherChat(3, "s-2"));
    lf.drop = () => true;
    h.now += 31 * MIN;
    await pass(h);
    lf.drop = () => false;
    // The question of the first chat fails once.
    lf.refuses = () => true;
    h.now += MIN;
    await pass(h);
    lf.refuses = () => false;
    // From now on the POST of the second chat gets no answer in time, and that stops the sends of the team.
    lf.answer = (json) => (json.includes(traceOf("s-2")) ? { outcome: "broken", error: "TimeoutError" } : { outcome: "sent" });
    for (let round = 0; round < 3; round++) {
      h.now += 15 * MIN;
      await pass(h);
    }
    expect(cursors(h)).toEqual([[1, 1], [1, 0]]);
  });

  it("asks for a chat whose question failed before a chat that came after the failure", async () => {
    const { h, lf } = await exporting();
    const began = h.now;
    const passAt = async (ms: number) => {
      h.now = began + ms;
      await pass(h);
    };
    const arrives = async (ms: number, seq: number, sessionId: string) => {
      h.now = began + ms;
      await h.send(otherChat(seq, sessionId));
      await h.drain();
    };
    await h.send(batch(call(1, 1), [mark("t1", 2)]));
    await arrives(15 * MIN, 3, "s-2");
    const first = await about(h, "s-1");
    // The question about the first chat fails once; one about another chat fails each time.
    lf.refuses = () => !first(lf.requests.at(-1)!) || lf.requests.filter(first).length === 1;
    await passAt(31 * MIN);
    await passAt(32 * MIN);
    // This chat comes after the failure.
    await arrives(33 * MIN, 5, "s-3");
    const third = await about(h, "s-3");
    await passAt(46 * MIN);
    // The second chat holds back the question of the first one until the third one is due too.
    await passAt(63 * MIN);
    await passAt(64 * MIN);
    expect(lf.requests.filter((r) => first(r) || third(r)).map((r) => (first(r) ? "first" : "third"))).toEqual(["first", "first", "third"]);
    expect(cursors(h)[0]).toEqual([1, 1]);
  });
});

describe("the export of conversations: a chat whose send fails", () => {
  const SENT: SendOutcome = { outcome: "sent" };
  const TIMEOUT: SendOutcome = { outcome: "broken", error: "TimeoutError" };
  const HTTP_504: SendOutcome = { outcome: "transient", status: 504 };
  const traceOfChat = (sessionId: string) => conversationTraceId({ userId: "user-a", teamId: "team-1", tool: "claude", sessionId, subagentId: "" });

  /** A Core with a chat of one call for each session, in this order in the list. `tried` holds the chat of each POST that failed. */
  async function ready(...sessions: string[]) {
    const { h, lf } = await exporting();
    for (const [i, id] of sessions.entries()) await h.send(otherChat(2 * i + 1, id));
    await h.drain();
    const tried: string[] = [];
    /** From now on each POST of these chats gets `outcome`. Each POST of a chat names its conversation. */
    const fails = (outcome: SendOutcome, ...failing: string[]) => {
      lf.answer = (json) => {
        const id = failing.find((f) => json.includes(traceOfChat(f)));
        if (!id) return SENT;
        tried.push(id);
        return outcome;
      };
    };
    const passAfter = async (minutes: number) => {
      h.now += minutes * MIN;
      await pass(h);
    };
    const up = () => lf.conversations().map((c) => c.traceId);
    return { h, lf, tried, fails, passAfter, up };
  }

  it("sends the other chats when each POST of the first one gets a timeout", async () => {
    const { h, tried, fails, passAfter } = await ready("a", "b", "c");
    fails(TIMEOUT, "a");
    for (const minutes of [31, 3, 3]) await passAfter(minutes);
    expect([cursors(h), tried]).toEqual([[[1, 0], [1, 1], [1, 1]], ["a"]]);
    await passAfter(15);
    expect(tried).toEqual(["a", "a"]);
  });

  for (const [what, answer] of [
    ["gets HTTP 504", (json: string) => (json.includes(traceOfChat("a")) ? HTTP_504 : SENT)],
    // The records of its calls are taken, and then Langfuse does not pass its health check before the conversation.
    ["finds Langfuse down after its first POST", (json: string): SendOutcome => (json.includes(traceOfChat("a")) && json.includes('"name":"conversation"') ? { outcome: "down", status: 503 } : SENT)],
  ] as const) {
    it(`sends the other chats when the first one ${what} each time`, async () => {
      const { h, lf, passAfter } = await ready("a", "b", "c");
      lf.answer = answer;
      for (const minutes of [31, 3, 3]) await passAfter(minutes);
      expect(cursors(h)).toEqual([[1, 0], [1, 1], [1, 1]]);
    });
  }

  it("gives two chats that always fail a turn each, and sends the others", async () => {
    const { h, tried, fails, passAfter } = await ready("a", "b", "c", "d");
    fails(HTTP_504, "a", "b");
    await passAfter(31);
    for (let round = 0; round < 6; round++) await passAfter(3);
    expect(cursors(h)).toEqual([[1, 0], [1, 0], [1, 1], [1, 1]]);
    expect(tried).toEqual(["a", "b", "a", "b", "a", "b", "a"]);
  });

  it("sends a chat that failed once before a chat that came after the failure", async () => {
    const { h, fails, passAfter, up } = await ready("a");
    fails(HTTP_504, "a");
    await passAfter(31);
    // The new chat comes in the stop of the team, and is ready 30 minutes later.
    h.now += MIN;
    await h.send(otherChat(3, "new"));
    await h.drain();
    fails(HTTP_504, "new");
    await passAfter(31);
    expect(up()).toEqual([traceOfChat("a")]);
  });

  it("puts a chat that got a timeout behind the chats that are in the list", async () => {
    const { h, fails, passAfter, up } = await ready("a");
    await passAfter(29);
    await h.send(otherChat(3, "b"));
    await h.drain();
    fails(TIMEOUT, "a");
    await passAfter(2);
    // The wait of the first chat is over when the second one is ready.
    await passAfter(29);
    expect(up()).toEqual([traceOfChat("b")]);
  });

  it("keeps the order of the sends after a failed question", async () => {
    const { lf, passAfter, up } = await ready("a", "b");
    lf.drop = () => true;
    await passAfter(31);
    lf.drop = () => false;
    // The question about the first chat fails once.
    lf.refuses = () => true;
    await passAfter(1);
    lf.refuses = () => false;
    await passAfter(15);
    expect(up().slice(2)).toEqual([traceOfChat("a"), traceOfChat("b")]);
  });

  it("keeps the order of the questions after a POST that stops the team", async () => {
    const { lf, fails, passAfter } = await ready("a", "b");
    lf.drop = () => true;
    await passAfter(31);
    fails(HTTP_504, "a");
    await passAfter(15);
    const from = lf.requests.length;
    await passAfter(3);
    const chatOf = (r: FakeRequest) => (r.query.get("filter")!.includes(conversationRecordId(traceOfChat("a"))) ? "a" : "b");
    expect(lf.requests.slice(from).map(chatOf)).toEqual(["a", "b"]);
  });

  it("proves a chat that failed twice, once Langfuse takes it", async () => {
    const { h, lf, tried, fails, passAfter, up } = await ready("a");
    fails(HTTP_504, "a");
    await passAfter(31);
    await passAfter(3);
    lf.answer = () => SENT;
    await passAfter(3);
    await passAfter(1);
    expect([tried, cursors(h), lf.calls().map((c) => c.metadata.call), up()]).toEqual([["a", "a"], [[1, 1]], ["1"], [traceOfChat("a")]]);
  });

  for (const [what, outcome] of [["HTTP 504", HTTP_504], ["a timeout", TIMEOUT]] as const) {
    it(`asks and sends nothing of the team for 2 minutes after a POST that stops it with ${what}`, async () => {
      const { h, lf, tried, fails, passAfter } = await ready("c");
      h.now += 2 * MIN;
      await h.send(otherChat(3, "a"));
      await h.send(otherChat(5, "b"));
      await h.drain();
      // Langfuse keeps nothing of the first chat, so that it is asked again.
      lf.drop = () => true;
      await passAfter(29);
      lf.drop = () => false;
      fails(outcome, "a");
      await passAfter(1.5);
      const [asked, posted] = [lf.requests.length, lf.bodies.length];
      // A turn that goes the old way.
      await h.send(batch(call(7, 3, {}), [mark("old", 8)]));
      await h.drain();
      await passAfter(1);
      expect([lf.requests.length - asked, lf.bodies.length - posted, tried]).toEqual([0, 0, ["a"]]);
      await passAfter(1.5);
      expect(lf.requests.length).toBeGreaterThan(asked);
      expect(lf.bodies.flat().some((c) => c.traceId === traceOf("old"))).toBe(true);
    });
  }

  it("waits longer after each timeout, up to a day, and starts with the normal wait again after a proof", async () => {
    const { h, lf, tried, fails, passAfter } = await ready("a");
    const anotherCall = async (seq: number, turns: number) => {
      await h.send(batch(call(seq, turns, { "x-claude-code-session-id": "a" }), [mark(`a${seq}`, seq + 1)]));
      await h.drain();
    };
    fails(TIMEOUT, "a");
    await passAfter(31);
    let posts = 1;
    for (const minutes of [15, 30, 60, 120, 240, 480, 960, 1440, 1440]) {
      let passed = 0;
      // A new call in a wait does not make it shorter.
      if (minutes === 60) {
        h.now += (passed = 10) * MIN;
        await anotherCall(3, 3);
      }
      await passAfter(minutes - 1 - passed);
      expect(tried).toHaveLength(posts);
      await passAfter(1);
      expect(tried).toHaveLength(++posts);
    }
    lf.answer = () => SENT;
    await passAfter(1440);
    await passAfter(1);
    expect(cursors(h)).toEqual([[2, 2]]);
    await anotherCall(5, 5);
    fails(TIMEOUT, "a");
    await passAfter(31);
    await passAfter(15);
    expect(tried).toHaveLength(posts + 2);
  });

  it("sends a chat again right after the stop of the team when it got HTTP 504", async () => {
    const { lf, fails, passAfter, up } = await ready("a");
    fails(HTTP_504, "a");
    await passAfter(31);
    lf.answer = () => SENT;
    await passAfter(1);
    expect(lf.bodies).toHaveLength(0);
    await passAfter(1);
    expect(up()).toEqual([traceOfChat("a")]);
  });

  it("lets the old export go on after each stop while a chat fails each time", async () => {
    const { h, lf, tried, fails, passAfter } = await ready("a");
    fails(HTTP_504, "a");
    await passAfter(31);
    for (const [i, turn] of ["old-1", "old-2"].entries()) {
      await h.send(batch(call(3 + 2 * i, 3, {}), [mark(turn, 4 + 2 * i)]));
      await h.drain();
      await passAfter(3);
      expect(lf.bodies.flat().some((c) => c.traceId === traceOf(turn))).toBe(true);
    }
    expect(tried).toEqual(["a", "a", "a"]);
  });
});

describe("the export of conversations: a compaction call of Claude Code", () => {
  it("sends it as a small record with its answer and tokens, and the version is proved", async () => {
    const { h, lf } = await exporting();
    const instruction = "write a summary of this chat ".repeat(30);
    const [req, res] = call(3, 0, { ...SESSION, "x-claude-code-request-class": "compaction" }, [...chat(3), { role: "user", content: instruction }]);
    const answer = JSON.stringify({ content: [{ type: "text", text: "a summary of the work" }], usage: { input_tokens: 4321, output_tokens: 87 } });
    await h.send(batch([...call(1, 3), req!, { ...res!, raw: httpResponse(200, answer, { type: "application/json" }).toString("base64") }], [mark("t1", 4)]));
    await sendAndProve(h);
    const record = lf.latest(callRecordId(traceOf("t1"), 3))!;
    const { trace } = await conversationText(h);
    const text = Buffer.from(lf.latest(conversationRecordId(trace))!.input!);
    const request = rebuild(JSON.parse(record.input!) as Range[], (at, length) => text.subarray(at, at + length));
    expect(sha(request.toString())).toBe(record.metadata.sha256);
    expect(request).toEqual(Buffer.from(req!.raw!, "base64").subarray(-request.length));
    expect(record.output).toContain("a summary of the work");
    expect(JSON.parse(attr(JSON.parse(record.json) as Span, "langfuse.observation.usage_details") ?? "null")).toEqual({ input: 4321, output: 87, total: 4408 });
    // Only the record of the conversation holds the words of the request.
    expect(lf.bodies.flat().filter((c) => c.name !== "conversation" && c.input?.includes(instruction))).toEqual([]);
    expect(cursors(h)).toEqual([[2, 2]]);
  });
});

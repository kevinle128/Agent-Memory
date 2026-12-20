import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLangfuseSender, type LangfuseSender, type SendOutcome } from "./langfuse-export.js";
import { buildTurnPayload, groupByExchange, turnTraceId } from "./langfuse-trace.js";
import { rawExchange } from "./parse.js";
import { DeviceCaptureService, type CaptureBatch, type CaptureRow, type CaptureTurnMark, type L0Sink } from "./service.js";
import { DeviceCaptureStore } from "./store.js";
import { RECALL, claudeSse, httpRequest, httpResponse, wsFramesShared } from "./test-support.js";

const T0 = Date.parse("2026-12-09T04:00:00Z");
const MIN = 60_000;
const keyring = { activeId: "k1", keys: new Map([["k1", randomBytes(32)]]) };
const A = { deviceId: "dev-a", userId: "user-a" };

const dirs: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

interface Sent {
  json: { resourceSpans: { scopeSpans: { spans: Span[] }[] }[] };
}
interface Span {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  attributes: { key: string; value: { stringValue?: string; arrayValue?: { values: { stringValue: string }[] } } }[];
}
const spansOf = (s: Sent) => s.json.resourceSpans[0]!.scopeSpans[0]!.spans;
const attr = (span: Span, key: string) => span.attributes.find((a) => a.key === key)?.value.stringValue;
const keysOf = (span: Span) => span.attributes.map((a) => a.key);

/** A sender whose answer the test chooses; it records what it was given. */
function fakeSender(answer: () => SendOutcome | Promise<SendOutcome> = () => ({ outcome: "sent" })) {
  const sent: Sent[] = [];
  const sender: LangfuseSender = {
    send: async (json) => {
      sent.push({ json: JSON.parse(json) });
      return answer();
    },
  };
  return { sender, sent };
}

function setup(over: { identity?: () => Promise<{ teamId: string; agentId: string; taskId: string } | null>; sender?: LangfuseSender | null } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "dc-lf-"));
  dirs.push(dir);
  const file = path.join(dir, "metadata.db");
  const store = new DeviceCaptureStore(file);
  store.init();
  const sink: L0Sink = { upsert: async () => undefined, deleteIds: async () => undefined };
  const clock = { now: T0 };
  const logs: string[] = [];
  const service = new DeviceCaptureService({
    store,
    sink,
    resolveIdentity: async () => {
      const i = await (over.identity ?? (async () => ({ teamId: "team-1", agentId: "agent-1", taskId: "default" })))();
      return i ? { teamId: i.teamId, identity: i, reason: null } : { teamId: null, identity: null, reason: "no_team" };
    },
    now: () => clock.now,
    log: { info: (m) => logs.push(m), warn: (m) => logs.push(m) },
    ...(over.sender ? { langfuse: over.sender } : {}),
  });
  // The L0 and Langfuse work runs after the reply; most tests read it right after an upload, so their ingest waits for it.
  const replyOnly = service.ingest.bind(service);
  service.ingest = async (...args) => {
    const out = await replyOnly(...args);
    await service.settle();
    return out;
  };
  /** What the store holds for the Langfuse columns of a turn. */
  const lf = (turn: string) => {
    const db = new DatabaseSync(file);
    const row = db.prepare("SELECT langfuse_done AS done, langfuse_tries AS tries, langfuse_next_at AS nextAt FROM device_capture_turns WHERE turn_id = ?").get(turn) as { done: number; tries: number; nextAt: number };
    db.close();
    return { done: Number(row.done), tries: Number(row.tries), nextAt: Number(row.nextAt) };
  };
  return { service, store, file, clock, logs, lf };
}

let exCount = 0;
const claudeBody = (question: string) => JSON.stringify({ model: "claude-x", max_tokens: 100, stream: true, messages: [{ role: "user", content: [{ type: "text", text: question }] }] });

/** The rows of one Claude exchange as the recorder writes them. `extra` is added to the head of the request. */
function claudeExchange(seq: number, question: string, answer: string, o: { extra?: Record<string, string>; raw?: Buffer; res?: Partial<CaptureRow> } = {}): CaptureRow[] {
  const id = `e${++exCount}`;
  const req = httpRequest("/v1/messages?beta=true&key=SECRETQUERY", null, o.extra ?? {}, o.raw ?? Buffer.from(claudeBody(question)));
  const res = httpResponse(200, claudeSse(answer), { chunk: true });
  return [
    { seq, t: T0, kind: "open", ex: id, tool: "claude", agent: "ag1" },
    { seq: seq + 1, t: T0 + 1, kind: "req", ex: id, tool: "claude", host: "api.anthropic.com", agent: "ag1", pid: null, raw: req.toString("base64") },
    { seq: seq + 2, t: T0 + 5, kind: "res", ex: id, tool: "claude", agent: "ag1", pid: null, status: 200, raw: res.toString("base64"), ...o.res },
  ];
}

const mark = (turn: string, endSeq: number, over: Partial<CaptureTurnMark> = {}): CaptureTurnMark => ({
  turn_id: turn, session_id: "sess-1", tool: "claude", key: { agent: "ag1", pid: null }, end_seq: endSeq, ended_at: T0 + 1000, injected: null, ...over,
});
const batch = (id: string, from: number, to: number, rows: CaptureRow[], turns: CaptureTurnMark[] = []): CaptureBatch => ({ batch_id: id, stream_id: "s1", from_seq: from, to_seq: to, rows, turns });

describe("a completed turn goes to Langfuse as it was received", () => {
  it("sends one root span and one generation with stable ids, the request body byte for byte, the injected recall and the full answer", async () => {
    const { sender, sent } = fakeSender();
    const h = setup({ sender });
    const question = `${RECALL}\n\nwhat is a pelican?`;
    await h.service.ingest(A, batch("b1", 1, 3, claudeExchange(1, question, "A big bird."), [mark("t1", 3)]));
    await h.service.exportPass();
    expect(sent).toHaveLength(1);
    const [root, gen] = spansOf(sent[0]!);
    const traceId = turnTraceId({ deviceId: "dev-a", streamId: "s1", sessionId: "sess-1", turnId: "t1" });
    expect(traceId).toMatch(/^[0-9a-f]{32}$/);
    expect([root!.traceId, gen!.traceId]).toEqual([traceId, traceId]);
    expect(root!.spanId).toMatch(/^[0-9a-f]{16}$/);
    expect(gen!.parentSpanId).toBe(root!.spanId);
    expect(keysOf(root!)).toEqual([
      "langfuse.trace.name", "user.id", "session.id", "langfuse.trace.tags",
      "langfuse.trace.metadata.deviceId", "langfuse.trace.metadata.turnId", "langfuse.trace.metadata.tool",
      "langfuse.trace.input", "langfuse.trace.output",
    ]);
    expect(attr(root!, "langfuse.trace.name")).toBe("device-turn");
    expect(attr(root!, "user.id")).toBe("user-a");
    expect(attr(root!, "session.id")).toBe("sess-1");
    expect(root!.attributes.find((a) => a.key === "langfuse.trace.tags")!.value.arrayValue!.values).toEqual([{ stringValue: "claude" }]);
    expect(keysOf(gen!)).toEqual(["user.id", "session.id", "langfuse.observation.type", "langfuse.observation.input", "langfuse.observation.output", "langfuse.observation.model.name"]);
    expect(attr(gen!, "langfuse.observation.type")).toBe("generation");
    expect(attr(gen!, "langfuse.observation.model.name")).toBe("claude-x");
    // The body of the request, byte for byte, with the recall the plugin added; the answer with the reasoning block, nothing filtered.
    expect(attr(gen!, "langfuse.observation.input")).toBe(claudeBody(question));
    expect(attr(gen!, "langfuse.observation.input")).toContain("the user likes tea");
    expect(attr(gen!, "langfuse.observation.output")).toBe(claudeSse("A big bird."));
    expect(attr(gen!, "langfuse.observation.output")).toContain("secret reasoning");
    expect(attr(root!, "langfuse.trace.input")).toBe(attr(gen!, "langfuse.observation.input"));
    expect(attr(root!, "langfuse.trace.output")).toBe(attr(gen!, "langfuse.observation.output"));
    expect(h.lf("t1")).toEqual({ done: 1, tries: 0, nextAt: 0 });
  });

  it("builds the same ids when the same turn is built twice", async () => {
    const { sender, sent } = fakeSender();
    const h = setup({ sender });
    await h.service.ingest(A, batch("b1", 1, 3, claudeExchange(1, "q", "a"), [mark("t1", 3)]));
    await h.service.exportPass();
    const turn = h.store.turnsOf("user-a", 10, 0)[0]!;
    const rows = await h.store.rowsOfTurn(turn, turn.startSeq);
    const again = JSON.parse((await buildTurnPayload(turn, groupByExchange(rows))).json) as Sent["json"];
    const ids = (spans: Span[]) => spans.map((s) => [s.traceId, s.spanId, s.parentSpanId]);
    expect(ids(again.resourceSpans[0]!.scopeSpans[0]!.spans)).toEqual(ids(spansOf(sent[0]!)));
  });

  it("exports a turn whose owner has no session default; the L0 of that turn stays pending", async () => {
    const { sender, sent } = fakeSender();
    const h = setup({ sender, identity: async () => null });
    await h.service.ingest(A, batch("b1", 1, 3, claudeExchange(1, "q", "a"), [mark("t1", 3)]));
    await h.service.exportPass();
    expect(sent).toHaveLength(1);
    expect(h.store.turnsWithoutL0(10)).toHaveLength(1);
  });

  it("does not send the request line, the headers or the query of a request, nor the upgrade of a socket", async () => {
    const { sender, sent } = fakeSender();
    const h = setup({ sender });
    const secrets = { authorization: "Bearer sk-ant-SECRETTOKEN", "x-api-key": "sk-SECRETKEY", cookie: "session=SECRETCOOKIE" };
    const rows = [
      ...claudeExchange(1, "q", "a", { extra: secrets }),
      { seq: 4, t: T0, kind: "ws-open", ex: "sockx", tool: "claude" as const, agent: "ag1", pid: null, req: Buffer.from("GET /x HTTP/1.1\r\nauthorization: Bearer SECRETTOKEN\r\ncookie: SECRETCOOKIE\r\n\r\n").toString("base64"), res: Buffer.from("HTTP/1.1 101 x\r\nset-cookie: SECRETCOOKIE\r\n\r\n").toString("base64") },
    ];
    await h.service.ingest(A, batch("b1", 1, 4, rows, [mark("t1", 4)]));
    await h.service.exportPass();
    const all = JSON.stringify(sent[0]!.json);
    expect(all).not.toMatch(/authorization|x-api-key|cookie|SECRETTOKEN|SECRETKEY|SECRETCOOKIE|SECRETQUERY/i);
  });

  it("keeps hidden and truncated rows and says so; a body that is not UTF-8 goes as base64", async () => {
    const { sender, sent } = fakeSender();
    const h = setup({ sender });
    const binary = Buffer.from([0xff, 0xfe, 0x00, 0x80, 0xc3, 0x28]);
    const rows = [...claudeExchange(1, "q", "a", { res: { hidden: true, truncated: true } }), ...claudeExchange(4, "", "", { raw: binary })];
    await h.service.ingest(A, batch("b1", 1, 6, rows, [mark("t1", 6)]));
    await h.service.exportPass();
    const gens = spansOf(sent[0]!).slice(1);
    expect(gens).toHaveLength(2);
    expect(attr(gens[0]!, "langfuse.observation.output")).toBe(claudeSse("a"));
    expect(attr(gens[0]!, "langfuse.observation.metadata.hidden")).toBe("true");
    expect(attr(gens[0]!, "langfuse.observation.metadata.truncated")).toBe("true");
    expect(attr(gens[1]!, "langfuse.observation.input")).toBe(binary.toString("base64"));
    expect(attr(gens[1]!, "langfuse.observation.metadata.encoding")).toBe("base64");
    expect(attr(gens[0]!, "langfuse.observation.metadata.encoding")).toBeUndefined();
  });

  it("takes the usage of an Anthropic stream from message_start and message_delta", async () => {
    const { sender, sent } = fakeSender();
    const h = setup({ sender });
    const sse =
      `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 10, cache_read_input_tokens: 90, output_tokens: 1 } } })}\n\n` +
      `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", usage: { output_tokens: 25 } })}\n\n`;
    const id = "eu";
    const rows: CaptureRow[] = [
      { seq: 1, t: T0, kind: "req", ex: id, tool: "claude", agent: "ag1", pid: null, raw: httpRequest("/v1/messages", null, {}, Buffer.from(claudeBody("q"))).toString("base64") },
      { seq: 2, t: T0 + 3, kind: "res", ex: id, tool: "claude", agent: "ag1", pid: null, status: 200, raw: httpResponse(200, sse).toString("base64") },
    ];
    await h.service.ingest(A, batch("b1", 1, 2, rows, [mark("t1", 2)]));
    await h.service.exportPass();
    const gen = spansOf(sent[0]!)[1]!;
    expect(JSON.parse(attr(gen, "langfuse.observation.usage_details")!)).toEqual({ input: 10, output: 25, total: 125, cache_read_input_tokens: 90 });
  });
});

describe("a Codex socket over two turns", () => {
  const userItem = (text: string) => ({ type: "message", role: "user", content: [{ type: "input_text", text }] });
  const create = (...items: unknown[]) => JSON.stringify({ type: "response.create", model: "gpt", input: items });
  const answer = (text: string) => [
    { type: "response.created", response: { id: "r" } },
    { type: "response.output_item.done", item: { type: "message", role: "assistant", content: [{ type: "output_text", text }] } },
    { type: "response.completed", response: { id: "r", usage: { input_tokens: 7, output_tokens: 3 } } },
  ];
  const frameRow = (seq: number, dir: "c2s" | "s2c", raw: Buffer): CaptureRow => ({ seq, t: T0 + seq, kind: "ws-frame", ex: "sock", tool: "codex", agent: "ag1", pid: null, dir, raw: raw.toString("base64") });

  it("the second turn holds its own messages only, read with the deflate context of the first", async () => {
    const { sender, sent } = fakeSender();
    const h = setup({ sender });
    const first = "what is the plan for the quarterly report of the northern region?";
    const c2s = await wsFramesShared([create(userItem(first)), create(userItem(first), userItem("and the southern region?"))], { masked: true });
    const s2c = await wsFramesShared([...answer("The northern region plan is a long document."), ...answer("The southern region plan is like the northern plan.")].map((e) => JSON.stringify(e)), { masked: false });
    const rows: CaptureRow[] = [
      { seq: 1, t: T0, kind: "open", ex: "sock", tool: "codex", agent: "ag1" },
      { seq: 2, t: T0, kind: "ws-open", ex: "sock", tool: "codex", agent: "ag1", pid: null, req: "", res: Buffer.from("HTTP/1.1 101 x\r\nsec-websocket-extensions: permessage-deflate\r\n\r\n").toString("base64") },
      frameRow(3, "c2s", c2s[0]!), ...s2c.slice(0, 3).map((f, i) => frameRow(4 + i, "s2c", f)),
      frameRow(7, "c2s", c2s[1]!), ...s2c.slice(3).map((f, i) => frameRow(8 + i, "s2c", f)),
    ];
    const codexMark = (turn: string, end: number) => mark(turn, end, { tool: "codex" });
    await h.service.ingest(A, batch("b1", 1, 6, rows.slice(0, 6), [codexMark("t1", 6)]));
    await h.service.ingest(A, batch("b2", 7, 10, rows.slice(6), [codexMark("t2", 10)]));
    await h.service.exportPass();
    expect(sent).toHaveLength(2);
    const gen1 = spansOf(sent[0]!)[1]!;
    const gen2 = spansOf(sent[1]!)[1]!;
    // One message of this turn (so the bare message, not a list); the question of the first turn is in it only as the history the tool sent again.
    const input2 = JSON.parse(attr(gen2, "langfuse.observation.input")!) as { input: unknown[] };
    expect(input2.input).toHaveLength(2);
    // The first turn sent the first message only.
    expect((JSON.parse(attr(gen1, "langfuse.observation.input")!) as { input: unknown[] }).input).toHaveLength(1);
    const output2 = attr(gen2, "langfuse.observation.output")!;
    expect(output2).toContain("The southern region plan");
    expect(output2).not.toContain("The northern region plan");
    expect(attr(gen1, "langfuse.observation.output")).toContain("The northern region plan");
    expect(attr(gen2, "langfuse.observation.model.name")).toBe("gpt");
    expect(JSON.parse(attr(gen2, "langfuse.observation.usage_details")!)).toEqual({ input: 7, output: 3, total: 10 });
  });

  it("a message that cannot be inflated is kept as the payload that was sent, and flagged", async () => {
    const bad = Buffer.from([0xc1, 0x05, 0xff, 0xff, 0xff, 0xff, 0xff]);
    const rows: CaptureRow[] = [
      { seq: 1, t: T0, kind: "ws-open", ex: "sock", tool: "codex", res: Buffer.from("HTTP/1.1 101 x\r\nsec-websocket-extensions: permessage-deflate\r\n\r\n").toString("base64") },
      { seq: 2, t: T0, kind: "ws-frame", ex: "sock", tool: "codex", dir: "s2c", raw: bad.toString("base64") },
    ];
    const x = await rawExchange(rows, 0);
    expect(x.output).toEqual([{ text: Buffer.from([0xff, 0xff, 0xff, 0xff, 0xff]).toString("base64"), base64: true }]);
    expect(x.flags).toEqual(["inflate_failed"]);
  });
});

describe("when Langfuse fails", () => {
  it("an outage never counts against the turn: six failures, then it is sent once after recovery", async () => {
    let step = 0;
    const answers: SendOutcome[] = [
      { outcome: "transient", error: "TypeError" }, { outcome: "transient", status: 503 }, { outcome: "transient", error: "TimeoutError" },
      { outcome: "transient", status: 429 }, { outcome: "transient", status: 502 }, { outcome: "transient", error: "TypeError" },
    ];
    const { sender, sent } = fakeSender(() => answers[step++] ?? { outcome: "sent" });
    const h = setup({ sender });
    await h.service.ingest(A, batch("b1", 1, 3, claudeExchange(1, "q", "a"), [mark("t1", 3)]));
    await h.service.exportPass();
    expect(sent).toHaveLength(1);
    for (let i = 0; i < 5; i++) {
      // Inside the wait nothing is asked; after it the turn is tried again.
      await h.service.exportPass();
      expect(sent).toHaveLength(1 + i);
      h.clock.now += 3 * MIN;
      await h.service.exportPass();
      expect(sent).toHaveLength(2 + i);
      expect(h.lf("t1")).toMatchObject({ done: 0, tries: 0 });
    }
    expect(h.lf("t1")).toMatchObject({ done: 0, tries: 0 });
    expect(h.lf("t1").nextAt).toBeGreaterThan(h.clock.now - 3 * MIN);
    h.clock.now += 3 * MIN;
    await h.service.exportPass();
    expect(h.lf("t1")).toMatchObject({ done: 1, tries: 0 });
    const calls = sent.length;
    await h.service.exportPass();
    expect(sent).toHaveLength(calls);
    expect(h.logs.join("\n")).not.toMatch(/sess-1|what is|http:/);
  });

  it("a refusal counts: after five the turn stays unsent, is skipped, and is logged once", async () => {
    const { sender, sent } = fakeSender(() => ({ outcome: "permanent", status: 413 }));
    const h = setup({ sender });
    await h.service.ingest(A, batch("b1", 1, 3, claudeExchange(1, "q", "a"), [mark("t1", 3)]));
    for (let i = 0; i < 7; i++) await h.service.exportPass();
    expect(sent).toHaveLength(5);
    expect(h.lf("t1")).toMatchObject({ done: 0, tries: 5 });
    expect(h.store.turnsWithoutLangfuse(10, h.clock.now)).toHaveLength(0);
    const warns = h.logs.filter((l) => l.includes("refused turn t1"));
    expect(warns).toHaveLength(1);
    expect(warns[0]).toMatch(/HTTP 413, \d+ bytes/);
  });

  it("a late reply gives a turn that was refused too often new tries, and a refusal of the old revision does not count", async () => {
    let accept = false;
    const { sender, sent } = fakeSender(() => (accept ? { outcome: "sent" } : { outcome: "permanent", status: 413 }));
    const h = setup({ sender });
    const [open, req, res] = claudeExchange(1, "q", "the late answer");
    await h.service.ingest(A, batch("b1", 1, 2, [open!, req!], [mark("t1", 2)]));
    for (let i = 0; i < 7; i++) await h.service.exportPass();
    expect(h.lf("t1")).toMatchObject({ done: 0, tries: 5 });
    const stale = h.store.turnOfKey({ deviceId: "dev-a", streamId: "s1", turnId: "t1" } as Parameters<typeof h.store.turnOfKey>[0])!;
    // The reply arrives after the turn's end: the turn is reopened with fresh tries, and the drain after the upload tries it once.
    const before = sent.length;
    await h.service.ingest(A, batch("b2", 3, 3, [res!]));
    expect(sent).toHaveLength(before + 1);
    expect(h.lf("t1")).toMatchObject({ done: 0, tries: 1 });
    // A refusal of the revision read before the reply came is not counted against the new one.
    h.store.addLangfuseTry(stale);
    expect(h.lf("t1")).toMatchObject({ tries: 1 });
    accept = true;
    await h.service.exportPass();
    expect(h.lf("t1")).toMatchObject({ done: 1 });
    expect(attr(spansOf(sent.at(-1)!)[0]!, "langfuse.trace.output")).toContain("message_stop");
  });

  it("a turn refused five times does not hold back the turns after it, and until then it does", async () => {
    // Only the first turn is refused, whichever pass reaches it first.
    const sentRef: { current: Sent[] } = { current: [] };
    const { sender, sent } = fakeSender(() => (JSON.stringify(sentRef.current.at(-1)).includes("q one") ? { outcome: "permanent", status: 413 } : { outcome: "sent" }));
    sentRef.current = sent;
    const h = setup({ sender });
    await h.service.ingest(A, batch("b1", 1, 3, claudeExchange(1, "q one", "a"), [mark("t1", 3, { ended_at: T0 + 1000 })]));
    await h.service.ingest(A, batch("b2", 4, 6, claudeExchange(4, "q two", "a"), [mark("t2", 6, { ended_at: T0 + 2000 })]));
    while (h.lf("t1").tries < 5) {
      expect(h.lf("t2").done).toBe(0);
      await h.service.exportPass();
    }
    await h.service.exportPass();
    expect(h.lf("t1")).toMatchObject({ done: 0, tries: 5 });
    expect(h.lf("t2").done).toBe(1);
  });
});

describe("trace ids and decoded messages", () => {
  it("two turns with the same turn id in two streams get two Langfuse traces", async () => {
    const { sender, sent } = fakeSender();
    const h = setup({ sender });
    await h.service.ingest(A, batch("b1", 1, 3, claudeExchange(1, "q one", "a"), [mark("s:1", 3)]));
    await h.service.ingest(A, { ...batch("b2", 1, 3, claudeExchange(1, "q two", "a"), [mark("s:1", 3)]), stream_id: "s2" });
    await h.service.exportPass();
    const ids = new Set(sent.map((s) => spansOf(s)[0]!.traceId));
    expect(ids.size).toBe(2);
  });

  it("the Langfuse payload of a codex turn holds its decoded messages", async () => {
    const { sender, sent } = fakeSender();
    const h = setup({ sender });
    const create = JSON.stringify({ type: "response.create", model: "gpt", input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hello codex" }] }] });
    const reply = JSON.stringify({ type: "response.completed", response: { id: "r" } });
    const msg = (seq: number, dir: "c2s" | "s2c", text: string): CaptureRow => ({ seq, t: T0 + seq, kind: "ws-msg", ex: "sock", tool: "codex", agent: "ag1", pid: null, dir, op: 1, raw: Buffer.from(text).toString("base64") });
    await h.service.ingest(A, batch("b1", 1, 2, [msg(1, "c2s", create), msg(2, "s2c", reply)], [mark("t1", 2, { tool: "codex" })]));
    await h.service.exportPass();
    const gen = spansOf(sent[0]!)[1]!;
    expect(attr(gen, "langfuse.observation.input")).toBe(create);
    expect(attr(gen, "langfuse.observation.output")).toBe(reply);
  });
});

describe("one pass at a time", () => {
  it("an upload and the timer asking together send each turn once", async () => {
    const { sender, sent } = fakeSender(async () => {
      await new Promise((r) => setImmediate(r));
      return { outcome: "sent" };
    });
    const h = setup({ sender });
    await h.service.ingest(A, batch("b1", 1, 3, claudeExchange(1, "q one", "a"), [mark("t1", 3, { ended_at: T0 + 1000 })]));
    await h.service.ingest(A, batch("b2", 4, 6, claudeExchange(4, "q two", "a"), [mark("t2", 6, { ended_at: T0 + 2000 })]));
    await Promise.all([h.service.exportPass(), h.service.exportPass(), h.service.exportPass()]);
    await h.service.exportPass();
    expect(sent.map((s) => spansOf(s)[0]!.traceId).sort()).toEqual([turnTraceId({ deviceId: "dev-a", streamId: "s1", sessionId: "sess-1", turnId: "t1" }), turnTraceId({ deviceId: "dev-a", streamId: "s1", sessionId: "sess-1", turnId: "t2" })].sort());
  });

  it("without a sender nothing is sent and nothing fails", async () => {
    const h = setup();
    const out = await h.service.ingest(A, batch("b1", 1, 3, claudeExchange(1, "q", "a"), [mark("t1", 3)]));
    expect(out.turnsCompleted).toBe(1);
    await expect(h.service.exportPass()).resolves.toBeUndefined();
    expect(h.logs.filter((l) => !l.startsWith("device-capture: stored batch") && !l.startsWith("device-capture: drain finished") && !l.startsWith("device-capture: timelines built"))).toEqual([]);
  });

  it("the start of retention sends pending turns, the 5-minute timer sends them again, and stop clears the timers", async () => {
    let up = false;
    const { sender, sent } = fakeSender(() => (up ? { outcome: "sent" } : { outcome: "transient", status: 503 }));
    const h = setup({ sender });
    await h.service.ingest(A, batch("b1", 1, 3, claudeExchange(1, "q", "a"), [mark("t1", 3)]));
    await h.service.exportPass();
    expect(sent).toHaveLength(1);
    up = true;
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setImmediate", "clearImmediate"] });
    h.service.startRetention();
    await vi.advanceTimersByTimeAsync(10);
    // Still inside the wait after the outage: not asked.
    expect(sent).toHaveLength(1);
    h.clock.now += 3 * MIN;
    await vi.advanceTimersByTimeAsync(5 * MIN);
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    expect(h.lf("t1").done).toBe(1);
    h.service.stop();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("the sender", () => {
  const cfg = { enabled: true, host: "https://lf.example/", publicKey: "pk", secretKey: "sk" };

  it("is absent when Langfuse is off or the host or a key is missing", () => {
    expect(createLangfuseSender({ ...cfg, enabled: false })).toBeNull();
    expect(createLangfuseSender({ ...cfg, host: "" })).toBeNull();
    expect(createLangfuseSender({ ...cfg, publicKey: "" })).toBeNull();
    expect(createLangfuseSender({ ...cfg, secretKey: "" })).toBeNull();
  });

  it("posts gzip JSON to the OTLP path with basic auth, and reads the status", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetchFake = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(null, { status: 200 });
    }) as unknown as typeof fetch;
    const out = await createLangfuseSender(cfg, fetchFake)!.send(JSON.stringify({ hello: "world" }));
    expect(out).toEqual({ outcome: "sent" });
    expect(calls[0]!.url).toBe("https://lf.example/api/public/otel/v1/traces");
    const headers = calls[0]!.init.headers as Record<string, string>;
    expect(headers.authorization).toBe(`Basic ${Buffer.from("pk:sk").toString("base64")}`);
    expect(headers["content-encoding"]).toBe("gzip");
    expect(headers["content-type"]).toBe("application/json");
    expect(JSON.parse(gunzipSync(calls[0]!.init.body as Buffer).toString())).toEqual({ hello: "world" });
  });

  it("sorts answers: 400, 413 and 422 are refusals; the network, a timeout, 408, 429, 5xx and a bad key are outages", async () => {
    const statusOf = async (status: number) => createLangfuseSender(cfg, (async () => new Response(null, { status })) as unknown as typeof fetch)!.send("{}");
    for (const s of [400, 413, 422]) expect(await statusOf(s)).toEqual({ outcome: "permanent", status: s });
    for (const s of [401, 404, 408, 429, 500, 503]) expect(await statusOf(s)).toEqual({ outcome: "transient", status: s });
    const down = (async () => {
      throw new TypeError("fetch failed https://lf.example/secret-path");
    }) as unknown as typeof fetch;
    // Only the name of the error comes back: its message can hold the URL.
    expect(await createLangfuseSender(cfg, down)!.send("{}")).toEqual({ outcome: "transient", error: "TypeError" });
    const hang = ((_u: string, init: RequestInit) => new Promise((_ok, bad) => init.signal!.addEventListener("abort", () => bad(init.signal!.reason)))) as unknown as typeof fetch;
    expect(await createLangfuseSender(cfg, hang, 20)!.send("{}")).toEqual({ outcome: "transient", error: "TimeoutError" });
  });
});

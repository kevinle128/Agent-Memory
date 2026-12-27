import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLangfuseSender, type LangfuseSender, type SendOutcome } from "./langfuse-export.js";
import { buildTurnPayload, groupByExchange, turnTraceId } from "./langfuse-trace.js";
import { rawExchange } from "./parse.js";
import { DeviceCaptureService, type CaptureBatch, type CaptureRow, type CaptureTurnMark, type L0Sink } from "./service.js";
import { DeviceCaptureStore, type TurnRecord } from "./store.js";
import { RECALL, claudeSse, httpRequest, httpResponse, wsFramesShared, oneTeam } from "./test-support.js";

const T0 = Date.parse("2026-12-09T04:00:00Z");
const MIN = 60_000;
const keyring = { activeId: "k1", keys: new Map([["k1", randomBytes(32)]]) };
const A = { deviceId: "dev-a", userId: "user-a" };

const dirs: string[] = [];
const servers: Server[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const s of servers.splice(0)) (s.closeAllConnections(), s.close());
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
const bodiesOf = async (turn: TurnRecord, groups: CaptureRow[][]): Promise<string[]> => {
  const out: string[] = [];
  for await (const body of buildTurnPayload(turn, groups)) out.push(body);
  return out;
};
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

function setup(over: { identity?: () => Promise<{ teamId: string; agentId: string; taskId: string } | null>; teamWithoutIdentity?: string; sender?: LangfuseSender | null } = {}) {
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
      return i ? { teamId: i.teamId, identity: i, reason: null } : { teamId: over.teamWithoutIdentity ?? null, identity: null, reason: "no_team" };
    },
    now: () => clock.now,
    log: { info: (m) => logs.push(m), warn: (m) => logs.push(m) },
    ...(over.sender ? { langfuseTeams: oneTeam(over.sender) } : {}),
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
  return { service, store, file, clock, logs, lf, ingestOnly: replyOnly };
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
    const again: Sent = { json: JSON.parse((await bodiesOf(turn, groupByExchange(rows)))[0]!) };
    const ids = (spans: Span[]) => spans.map((s) => [s.traceId, s.spanId, s.parentSpanId]);
    expect(ids(spansOf(again))).toEqual(ids(spansOf(sent[0]!)));
  });

  it("exports a turn whose owner has no session default; the L0 of that turn stays pending", async () => {
    const { sender, sent } = fakeSender();
    const h = setup({ sender, identity: async () => null, teamWithoutIdentity: "team-1" });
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

/** The size limit of one POST body, in bytes of UTF-8 JSON before the gzip. */
const LIMIT = 4 * 1024 * 1024;
const MB = 1024 * 1024;

const turnRecord = (over: Partial<TurnRecord> = {}): TurnRecord => ({
  deviceId: "dev-a", streamId: "s1", turnId: "t1", userId: "user-a", sessionId: "sess-1", tool: "claude", agentKey: "ag1", pid: null,
  startSeq: 0, endSeq: 3, endedAt: T0 + 1000, injected: null, project: null, complete: true, l0Done: false, recorded: true,
  taskClaim: null, taskClaimKind: "absent", taskId: null, teamId: null, resolved: false, l0Rounds: 0, rev: 0, ...over,
});

/** One HTTP exchange whose request and response bodies are exactly the given bytes. */
function bodyExchange(n: number, request: string | Buffer, response: string): CaptureRow[] {
  const id = `x${n}`;
  return [
    { seq: n * 2 + 1, t: T0 + n, kind: "req", ex: id, tool: "claude", agent: "ag1", pid: null, raw: httpRequest("/v1/messages", null, {}, Buffer.from(request)).toString("base64") },
    { seq: n * 2 + 2, t: T0 + n + 1, kind: "res", ex: id, tool: "claude", agent: "ag1", pid: null, status: 200, raw: httpResponse(200, response).toString("base64") },
  ];
}

const bytes = (s: string) => Buffer.byteLength(s);
/** Every body is valid JSON of at most the limit; the spans of each, in the order of the bodies. */
function spanLists(bodies: string[]): Span[][] {
  for (const body of bodies) expect(bytes(body)).toBeLessThanOrEqual(LIMIT);
  return bodies.map((body) => spansOf({ json: JSON.parse(body) }));
}
const ROOT = "device-turn";
const NOTE = /\n\[\.\.\. (\d+) bytes left out of (\d+) \.\.\.\]\n/;

/** A cut text is the start of the original, a note and the end of it; no character is cut in two. */
function expectCut(cut: string, original: string): void {
  const note = NOTE.exec(cut)!;
  expect(note).not.toBeNull();
  const head = cut.slice(0, note.index);
  const tail = cut.slice(note.index + note[0].length);
  expect(head.length).toBeGreaterThan(0);
  expect(tail.length).toBeGreaterThan(0);
  expect(original.startsWith(head)).toBe(true);
  expect(original.endsWith(tail)).toBe(true);
  expect(head.isWellFormed() && tail.isWellFormed()).toBe(true);
  expect(Number(note[2])).toBe(bytes(original));
  expect(Number(note[1])).toBe(bytes(original) - bytes(head) - bytes(tail));
}

describe("a large turn goes up in bodies of at most 4 MB", () => {
  it("many exchanges are split between bodies; each span goes up once as it is alone, and the root comes in the last body", async () => {
    const groups = Array.from({ length: 30 }, (_, n) => bodyExchange(n, claudeBody(`question ${n} ${"q".repeat(250_000)}`), `answer ${n} ${"a".repeat(50_000)}`));
    const turn = turnRecord();
    const lists = spanLists(await bodiesOf(turn, groups));
    expect(lists.length).toBeGreaterThan(2);
    expect(lists.slice(0, -1).flat().some((s) => s.name === ROOT)).toBe(false);
    const root = lists.at(-1)![0]!;
    expect(root.name).toBe(ROOT);
    const gens = lists.flat().filter((s) => s !== root);
    const alone = await Promise.all(groups.map(async (g) => spanLists(await bodiesOf(turn, [g]))[0]![1]!));
    expect(gens).toEqual(alone);
    expect(attr(root, "langfuse.trace.input")).toBe(attr(gens[0]!, "langfuse.observation.input"));
    expect(attr(root, "langfuse.trace.output")).toBe(attr(gens.at(-1)!, "langfuse.observation.output"));
    // A body is closed only when the next span would not fit.
    const bodies = await bodiesOf(turn, groups);
    for (let i = 0; i + 1 < bodies.length; i++) expect(bytes(bodies[i]!) + bytes(JSON.stringify(lists[i + 1]!.find((s) => s.name !== ROOT))) + 1).toBeGreaterThan(LIMIT);
  });

  it("a body of exactly the limit is one POST; with one byte more the root comes alone after the span", async () => {
    const build = (pad: number, device: string) => bodiesOf(turnRecord({ deviceId: device }), [bodyExchange(0, claudeBody("q".repeat(pad)), "a")]);
    const free = LIMIT - bytes((await build(0, "dev-a"))[0]!);
    // The question is in the span and in the root, the device only in the root.
    const pad = Math.floor(free / 2);
    const device = `dev-a${"x".repeat(free % 2)}`;
    for (const [extra, size] of [["", LIMIT], ["x", 0]] as const) {
      const bodies = await build(pad, device + extra);
      const lists = spanLists(bodies);
      if (size) {
        expect(bodies.map(bytes)).toEqual([size]);
        expect(lists[0]!.map((s) => s.name)).toEqual([ROOT, "claude-x"]);
      } else {
        expect(lists.map((l) => l.map((s) => s.name))).toEqual([["claude-x"], [ROOT]]);
        expect(lists.flat().some((s) => keysOf(s).some((k) => k.endsWith("metadata.cut")))).toBe(false);
      }
    }
    expect((await build(pad - 1, device)).map(bytes)).toEqual([LIMIT - 2]);
  });

  it("a span of exactly the limit is not cut; with one byte more it is", async () => {
    const build = async (pad: number) => spanLists(await bodiesOf(turnRecord(), [bodyExchange(0, claudeBody("q".repeat(pad)), "a")]));
    const start = 3 * MB;
    const [alone] = await bodiesOf(turnRecord(), [bodyExchange(0, claudeBody("q".repeat(start)), "a")]);
    const exact = start + LIMIT - bytes(alone!);
    const fits = await bodiesOf(turnRecord(), [bodyExchange(0, claudeBody("q".repeat(exact)), "a")]);
    expect(bytes(fits[0]!)).toBe(LIMIT);
    expect(keysOf((await build(exact))[0]![0]!)).not.toContain("langfuse.observation.metadata.cut");
    const [gen] = (await build(exact + 1))[0]!;
    expect(attr(gen!, "langfuse.observation.metadata.cut")).toBe("true");
    expectCut(attr(gen!, "langfuse.observation.input")!, claudeBody("q".repeat(exact + 1)));
  });

  const long = (mark: string, size: number) => `${mark} start ${mark.repeat(size)} ${mark} end`;
  // The model is named after the long text of the request, and the usage stands in the middle of the answer: both are read before the cut.
  const request = (size: number) => JSON.stringify({ messages: [{ role: "user", content: long("q", size) }], model: "claude-x" });
  const answer = (size: number) => `data: ${long("a", size)}\n\ndata: ${JSON.stringify({ type: "response.completed", response: { usage: { input_tokens: 7, output_tokens: 3 } } })}\n\ndata: ${long("b", size)}\n\n`;

  it.each([
    ["input", 6 * MB, 10],
    ["output", 10, 3 * MB],
    ["both", 6 * MB, 3 * MB],
  ])("one exchange over the limit in the %s keeps the start and the end with a note", async (_where, inSize, outSize) => {
    const input = request(inSize);
    const output = answer(outSize);
    const lists = spanLists(await bodiesOf(turnRecord(), [bodyExchange(0, input, output)]));
    const spans = lists.flat();
    const gen = spans.find((s) => s.name === "claude-x")!;
    const root = spans.find((s) => s.name === ROOT)!;
    expect(attr(gen, "langfuse.observation.model.name")).toBe("claude-x");
    expect(JSON.parse(attr(gen, "langfuse.observation.usage_details")!)).toEqual({ input: 7, output: 3, total: 10 });
    for (const [span, level] of [[gen, "observation"], [root, "trace"]] as const) {
      expect(attr(span, `langfuse.${level}.metadata.cut`)).toBe("true");
      expect(attr(span, `langfuse.${level}.metadata.input_bytes`)).toBe(String(bytes(input)));
      expect(attr(span, `langfuse.${level}.metadata.output_bytes`)).toBe(String(bytes(output)));
      for (const [key, original] of [["input", input], ["output", output]] as const) {
        const sentText = attr(span, `langfuse.${level}.${key}`)!;
        if (bytes(original) > MB) expectCut(sentText, original);
        else expect(sentText).toBe(original);
      }
      // The space is used: the output takes up to half of it, the input the rest.
      const size = bytes(JSON.stringify(span));
      if (inSize > MB) expect(size).toBeGreaterThan(LIMIT - 2048);
      else expect(size).toBeGreaterThan(LIMIT / 2 - 2048);
      if (inSize > MB && outSize > MB) expect(Math.abs(bytes(attr(span, `langfuse.${level}.input`)!) - bytes(attr(span, `langfuse.${level}.output`)!))).toBeLessThan(64 * 1024);
    }
  });

  it.each([
    ["quotes and line breaks", 'say "no"\\\n\t'],
    ["characters of 4 bytes", "a\u{1F600}\u{1F680}"],
    ["control characters and a line separator", "\u0001\u0002é\u2028 "],
  ])("a cut text with %s is measured after escaping", async (_what, piece) => {
    const input = piece.repeat(Math.ceil((6 * MB) / piece.length));
    const output = `${piece.repeat(Math.ceil((6 * MB) / piece.length))}.`;
    const spans = spanLists(await bodiesOf(turnRecord(), [bodyExchange(0, input, output)])).flat();
    const gen = spans.find((s) => s.name !== ROOT)!;
    expectCut(attr(gen, "langfuse.observation.input")!, input);
    expectCut(attr(gen, "langfuse.observation.output")!, output);
    expect(bytes(JSON.stringify(gen))).toBeGreaterThan(LIMIT - 2048);
  });

  it("very long names and a base64 body, in a span and in the root, stay within the limit", async () => {
    const name = `m${"\u0001".repeat(MB)}`;
    const binary = Buffer.alloc(5 * MB, 0xff);
    const turn = turnRecord({ project: { key: "k", hash: "h", name: `p${"\u{1F600}".repeat(MB)}` }, sessionId: "s".repeat(5 * MB), userId: "u".repeat(5 * MB) });
    const spans = spanLists(await bodiesOf(turn, [bodyExchange(0, JSON.stringify({ model: name }), "ok"), bodyExchange(1, binary, "ok")])).flat();
    const [named, base64] = spans.filter((s) => s.name !== ROOT);
    const root = spans.find((s) => s.name === ROOT)!;
    expect(attr(named!, "langfuse.observation.model.name")).toBe(name.slice(0, 4096));
    expect(named!.name).toBe(name.slice(0, 4096));
    expect(attr(named!, "session.id")).toBe("s".repeat(4096));
    expect(attr(named!, "user.id")).toBe("u".repeat(4096));
    const project = attr(root, "langfuse.trace.metadata.project")!;
    expect(project.length).toBeLessThanOrEqual(4096);
    expect(project.length).toBeGreaterThan(4090);
    expect(project.isWellFormed()).toBe(true);
    expect(attr(base64!, "langfuse.observation.metadata.encoding")).toBe("base64");
    expectCut(attr(base64!, "langfuse.observation.input")!, binary.toString("base64"));
    // The root repeats the first input: here the base64 body is the first.
    const alone = spanLists(await bodiesOf(turn, [bodyExchange(0, binary, "ok")])).flat().find((s) => s.name === ROOT)!;
    expectCut(attr(alone, "langfuse.trace.input")!, binary.toString("base64"));
  });

  it("a socket exchange of many large messages is one cut span", async () => {
    const message = (seq: number, dir: "c2s" | "s2c"): CaptureRow => ({ seq, t: T0 + seq, kind: "ws-msg", ex: "sock", tool: "codex", agent: "ag1", pid: null, dir, op: 1, raw: Buffer.from(JSON.stringify({ model: "gpt", n: seq, text: "w".repeat(MB) })).toString("base64") });
    const lists = spanLists(await bodiesOf(turnRecord({ tool: "codex" }), [[1, 2, 3, 4, 5, 6].map((seq) => message(seq, "c2s")).concat(message(7, "s2c"))]));
    const gen = lists.flat().find((s) => s.name === "gpt")!;
    expect(attr(gen, "langfuse.observation.metadata.cut")).toBe("true");
    expect(attr(gen, "langfuse.observation.input")!.startsWith('[{"model":"gpt","n":1,')).toBe(true);
    expect(attr(gen, "langfuse.observation.input")!.endsWith('"}]')).toBe(true);
    expect(attr(gen, "langfuse.observation.output")).toContain('"n":7');
  });

  it("a turn without exchanges is one body with the root only", async () => {
    const lists = spanLists(await bodiesOf(turnRecord(), []));
    expect(lists.map((l) => l.map((s) => s.name))).toEqual([[ROOT]]);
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
    expect(h.store.turnsWithoutLangfuse("team-1", 10, h.clock.now)).toHaveLength(0);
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

/** What a fake Langfuse does with one POST; `down` means the health ask failed and nothing was sent. */
type Answer = "sent" | "refused" | "broken" | "down";
const OUTCOMES: Record<Answer, SendOutcome> = {
  sent: { outcome: "sent" },
  refused: { outcome: "permanent", status: 413 },
  broken: { outcome: "broken", error: "TimeoutError" },
  down: { outcome: "down", status: 503 },
};

/** Turns in several streams, and passes that the test runs one by one. */
function passHarness() {
  const names = new Map<string, string>();
  const posts: { turn: string; spans: Span[] }[] = [];
  let answer: (turn: string, post: number) => Answer | Promise<Answer> = () => "sent";
  const sender: LangfuseSender = {
    send: async (json) => {
      const spans = spansOf({ json: JSON.parse(json) });
      const turn = names.get(spans[0]!.traceId)!;
      const a = await answer(turn, posts.filter((p) => p.turn === turn).length + 1);
      if (a !== "down") posts.push({ turn, spans });
      return OUTCOMES[a];
    },
  };
  const h = setup({ sender });
  // Many small writes; no test here is about the disk.
  h.store.connection().exec("PRAGMA journal_mode = MEMORY; PRAGMA synchronous = OFF");
  const seqs = new Map<string, number>();
  /** A complete turn of one exchange per question, stored without a pass of its own. */
  const add = async (stream: string, turnId: string, questions: string[] = ["q"], session = "sess-1") => {
    const from = seqs.get(stream) ?? 1;
    const to = from + 3 * questions.length - 1;
    seqs.set(stream, to + 1);
    names.set(turnTraceId({ deviceId: "dev-a", streamId: stream, sessionId: session, turnId }), turnId);
    const deps = (h.service as unknown as { d: { langfuseTeams?: ReturnType<typeof oneTeam> } }).d;
    const teams = deps.langfuseTeams;
    deps.langfuseTeams = undefined;
    await h.service.ingest(A, { ...batch(`${stream}-${from}`, from, to, questions.flatMap((q, i) => claudeExchange(from + 3 * i, q, "a")), [mark(turnId, to, { ended_at: T0 + to, session_id: session })]), stream_id: stream });
    deps.langfuseTeams = teams;
  };
  /** Runs one pass after `minutes` and gives the turns of its POSTs, in order. */
  const pass = async (minutes = 3) => {
    h.clock.now += minutes * MIN;
    const from = posts.length;
    await h.service.exportPass();
    return posts.slice(from).map((p) => p.turn);
  };
  const state = (turn: string) => {
    const row = h.store.connection().prepare("SELECT langfuse_done AS done, langfuse_tries AS tries, langfuse_failed AS failed, langfuse_next_at AS nextAt FROM device_capture_turns WHERE turn_id = ?").get(turn) as Record<string, number>;
    return { done: Number(row.done), tries: Number(row.tries), failed: Number(row.failed), wait: Math.max(0, Number(row.nextAt) - h.clock.now) / MIN };
  };
  return { h, add, pass, posts, state, answers: (f: typeof answer) => void (answer = f) };
}

/** Questions of a turn that goes up in five bodies: one for each of four exchanges, and the root alone. */
const fiveParts = [1, 2, 3, 4].map((n) => `${n} ${"q".repeat(3 * MB)}`);
const idsOf = (posts: { spans: Span[] }[]) => posts.map((p) => p.spans.map((s) => [s.traceId, s.spanId]));

describe("the order of the turns when Langfuse breaks", () => {
  it("an outage of a day counts nothing", async () => {
    const t = passHarness();
    await t.add("s1", "t1");
    t.answers(() => "down");
    for (let i = 0; i < 480; i++) expect(await t.pass()).toEqual([]);
    expect(t.state("t1")).toMatchObject({ done: 0, tries: 0, failed: 0 });
    t.answers(() => "sent");
    expect(await t.pass()).toEqual(["t1"]);
    expect(t.state("t1")).toMatchObject({ done: 1, tries: 0 });
  });

  it("a break stops the pass and counts for its turn only; the next pass takes the good turns behind it", async () => {
    const t = passHarness();
    await t.add("s1", "bad");
    await t.add("s2", "good1");
    await t.add("s3", "good2");
    t.answers((turn) => (turn === "bad" ? "broken" : "sent"));
    expect(await t.pass(0)).toEqual(["bad"]);
    expect([t.state("good1"), t.state("good2")]).toMatchObject([{ tries: 0 }, { tries: 0 }]);
    // Inside the two minutes nothing is asked.
    expect(await t.pass(1)).toEqual([]);
    expect(await t.pass(1)).toEqual(["good1", "good2"]);
  });

  it("one turn that breaks each time waits 4, 8, 16 and 32 minutes, and the fifth try leaves it out", async () => {
    const t = passHarness();
    await t.add("s1", "bad");
    t.answers(() => "broken");
    expect(await t.pass(0)).toEqual(["bad"]);
    for (const [tries, minutes] of [4, 8, 16, 32].entries()) {
      expect(t.state("bad")).toEqual({ done: 0, tries: tries + 1, failed: 0, wait: minutes });
      expect(await t.pass(minutes - 1)).toEqual([]);
      expect(await t.pass(1)).toEqual(["bad"]);
    }
    expect(t.state("bad")).toMatchObject({ done: 0, tries: 5, failed: 1 });
    expect(await t.pass(60)).toEqual([]);
    const left = t.h.logs.filter((l) => l.includes("not sent again"));
    expect(left).toHaveLength(1);
    expect(left[0]).toMatch(/turn bad 5 times \(TimeoutError, \d+ bytes, 0 parts went up\)/);
  });

  it("one turn that is refused each time gets five tries in five passes", async () => {
    const t = passHarness();
    await t.add("s1", "bad");
    t.answers(() => "refused");
    for (let i = 0; i < 5; i++) expect(await t.pass(0)).toEqual(["bad"]);
    expect(await t.pass(0)).toEqual([]);
    expect(t.state("bad")).toMatchObject({ done: 0, tries: 5, failed: 1 });
  });

  it("a good turn that arrives after a pass of a retry alone begins the next pass", async () => {
    const t = passHarness();
    await t.add("s1", "bad");
    t.answers((turn) => (turn === "bad" ? "refused" : "sent"));
    for (let i = 0; i < 3; i++) expect(await t.pass(0)).toEqual(["bad"]);
    await t.add("s2", "good");
    expect(await t.pass(0)).toEqual(["good"]);
    expect(await t.pass(0)).toEqual(["bad"]);
  });

  it("the next pass is of the other kind than the pass that ran", async () => {
    const t = passHarness();
    await t.add("s1", "bad");
    t.answers((turn) => (turn === "bad" ? "broken" : "sent"));
    expect(await t.pass(0)).toEqual(["bad"]);
    // The retry is not due, so this pass runs as a good pass.
    await t.add("s2", "good1");
    expect(await t.pass()).toEqual(["good1"]);
    await t.add("s2", "good2");
    expect(await t.pass()).toEqual(["bad"]);
  });

  it("of the retries the one that waits longest goes first, and a turn refused just now goes behind it", async () => {
    const t = passHarness();
    await t.add("s4", "a");
    t.answers(() => "broken");
    expect(await t.pass(0)).toEqual(["a"]);
    await t.add("s3", "b");
    expect(await t.pass()).toEqual(["b"]);
    await t.add("s1", "c");
    t.answers(() => "refused");
    // `a` was due before `b`; `c` is new.
    expect(await t.pass(10)).toEqual(["a", "c"]);
    // `b` has waited longer than the two that were just refused, though its stream sorts after the one of `c`.
    expect(await t.pass(0)).toEqual(["b"]);
  });

  it("an outage does not change the kind of the next pass", async () => {
    const t = passHarness();
    await t.add("s2", "bad");
    t.answers(() => "refused");
    expect(await t.pass(0)).toEqual(["bad"]);
    await t.add("s1", "good");
    t.answers(() => "down");
    for (let i = 0; i < 7; i++) expect(await t.pass()).toEqual([]);
    expect([t.state("bad").tries, t.state("good").tries]).toEqual([1, 0]);
    t.answers(() => "sent");
    expect(await t.pass()).toEqual(["bad", "good"]);
  });

  it("more than 50 new good turns in every pass do not keep a due retry waiting", async () => {
    const t = passHarness();
    await t.add("z", "bad");
    t.answers((turn) => (turn === "bad" ? "refused" : "sent"));
    expect(await t.pass(0)).toEqual(["bad"]);
    let n = 0;
    const more = async () => {
      for (let i = 0; i < 55; i++, n++) await t.add(`s${String(n).padStart(3, "0")}`, `g${n}`);
    };
    await more();
    const first = await t.pass(0);
    expect([first.length, first[0]]).toEqual([50, "bad"]);
    await more();
    const second = await t.pass(0);
    expect([second.length, second.includes("bad")]).toEqual([50, false]);
    await more();
    expect((await t.pass(0))[0]).toBe("bad");
  });

  it("a new bad turn that breaks every good pass does not keep a due retry waiting", async () => {
    const t = passHarness();
    await t.add("z", "old");
    t.answers((turn) => (turn === "old" ? "refused" : "broken"));
    expect(await t.pass(0)).toEqual(["old"]);
    await t.add("s1", "new1");
    expect(await t.pass()).toEqual(["old", "new1"]);
    await t.add("s2", "new2");
    expect(await t.pass()).toEqual(["new2"]);
    await t.add("s3", "new3");
    expect((await t.pass())[0]).toBe("old");
  });

  it("with three bad streams, a pass that begins with good turns stands between two retries, and the turns behind a bad turn follow it", async () => {
    const t = passHarness();
    const bad = ["bad1", "bad2", "bad3"];
    for (const [i, turn] of bad.entries()) {
      await t.add(`s${i + 1}`, turn);
      // A session of its own, so that it does not share a body with the turn before it.
      await t.add(`s${i + 1}`, `behind${i + 1}`, ["q"], "sess-2");
    }
    t.answers((turn) => (bad.includes(turn) ? "broken" : "sent"));
    const beganWithRetry: boolean[] = [];
    const seen = new Set<string>();
    for (let n = 0; n < 80 && !bad.every((turn) => t.state(turn).failed); n++) {
      await t.add("s4", `good${n}`);
      const turns = await t.pass();
      beganWithRetry.push(turns.length > 0 && seen.has(turns[0]!));
      for (const turn of turns) seen.add(turn);
    }
    expect(beganWithRetry.filter(Boolean).length).toBeGreaterThan(5);
    expect(beganWithRetry.some((retry, i) => retry && beganWithRetry[i + 1])).toBe(false);
    for (let i = 0; i < 80 && t.state("behind3").done + t.state("behind2").done + t.state("behind1").done < 3; i++) await t.pass();
    const order = t.posts.map((p) => p.turn);
    for (const [i, turn] of bad.entries()) {
      expect(order.filter((x) => x === turn)).toHaveLength(5);
      expect(order.filter((x) => x === `behind${i + 1}`)).toHaveLength(1);
      expect(order.indexOf(`behind${i + 1}`)).toBeGreaterThan(order.lastIndexOf(turn));
    }
  });

  it("both choices of heads are read through the index of the step", () => {
    const t = passHarness();
    const db = t.h.store.connection();
    const prepare = db.prepare.bind(db);
    const seen: string[] = [];
    db.prepare = (sql: string) => (seen.push(sql), prepare(sql));
    t.h.store.headTurns("langfuse", 1, { teamId: "team-1", now: T0, tried: false });
    t.h.store.headTurns("langfuse", 1, { teamId: "team-1", now: T0, tried: true });
    t.h.store.headTurns("langfuse", 1, { teamId: "team-1", now: T0, tried: false, stream: { deviceId: "dev-a", streamId: "s1" } });
    db.prepare = prepare;
    expect(seen).toHaveLength(3);
    for (const sql of seen) {
      const plan = (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...Array(sql.match(/\?/g)!.length).fill(1)) as { detail: string }[]).map((r) => r.detail);
      const reads = plan.filter((d) => /^(SCAN|SEARCH) [tp]\b/.test(d));
      expect(reads).toHaveLength(2);
      for (const read of reads) expect(read).toContain("device_capture_turns_waiting_langfuse");
    }
  });
});

describe("a turn that goes up in parts", () => {
  it("is sent again from its first part after a break, with the same ids", async () => {
    const t = passHarness();
    await t.add("s1", "big", fiveParts);
    t.answers((_turn, post) => (post === 3 ? "broken" : "sent"));
    expect(await t.pass(0)).toEqual(["big", "big", "big"]);
    expect(t.state("big")).toMatchObject({ done: 0, tries: 1 });
    expect(await t.pass(4)).toEqual(Array(5).fill("big"));
    expect(idsOf(t.posts.slice(3, 6))).toEqual(idsOf(t.posts.slice(0, 3)));
    expect(t.state("big")).toMatchObject({ done: 1, failed: 0 });
  });

  it("that breaks at the same part each time is left out after five tries, and the log says how many parts went up", async () => {
    const t = passHarness();
    await t.add("s1", "big", fiveParts);
    t.answers((_turn, post) => (post % 3 === 0 ? "broken" : "sent"));
    for (const minutes of [0, 4, 8, 16, 32]) expect(await t.pass(minutes)).toEqual(["big", "big", "big"]);
    expect(t.state("big")).toMatchObject({ done: 0, tries: 5, failed: 1 });
    const third = Buffer.byteLength(JSON.stringify({ resourceSpans: [{ resource: { attributes: [{ key: "service.name", value: { stringValue: "agent-memory-core" } }] }, scopeSpans: [{ scope: { name: "agent-memory-core.device-capture" }, spans: t.posts.at(-1)!.spans }] }] }));
    expect(t.h.logs.filter((l) => l.includes("not sent again"))).toEqual([`device-capture: Langfuse broke the connection for turn big 5 times (TimeoutError, ${third} bytes, 2 parts went up); it is not sent again`]);
    // One line for each POST: turn, part, bytes, time and outcome; nothing of the turn's text.
    const lines = t.h.logs.filter((l) => l.includes("Langfuse POST"));
    expect(lines).toHaveLength(15);
    expect(lines[2]).toMatch(/^device-capture: Langfuse POST turn=big part=3 bytes=\d+ ms=\d+ outcome=broken TimeoutError$/);
    expect(lines[0]).toMatch(/ part=1 bytes=\d+ ms=\d+ outcome=sent$/);
    expect(t.h.logs.join("\n")).not.toContain("qqqq");
  });

  it("asks for health before each part, and a bad answer before part 2 counts nothing", async () => {
    const r = await receiver({ health: (n) => (n === 1 ? 200 : 503) });
    const h = setup({ sender: r.sender() });
    const rows = fiveParts.flatMap((q, i) => claudeExchange(1 + 3 * i, q, "a"));
    await h.service.ingest(A, batch("b1", 1, 12, rows, [mark("t1", 12)]));
    expect(r.order).toEqual(["health", "post", "health"]);
    expect(h.lf("t1")).toEqual({ done: 0, tries: 0, nextAt: h.clock.now + 2 * MIN });
  });

  it("is not marked as sent when a late reply arrives between two parts, and goes up again with the new spans", async () => {
    const t = passHarness();
    const late = claudeExchange(7, "q".repeat(3 * MB), "the late answer");
    const from = [...claudeExchange(1, "p".repeat(3 * MB), "a"), ...claudeExchange(4, "r".repeat(3 * MB), "a")];
    const deps = (t.h.service as unknown as { d: { langfuseTeams?: ReturnType<typeof oneTeam> } }).d;
    const teams = deps.langfuseTeams;
    deps.langfuseTeams = undefined;
    await t.h.service.ingest(A, batch("b1", 1, 8, [...from, late[0]!, late[1]!], [mark("big", 8)]));
    deps.langfuseTeams = teams;
    const trace = turnTraceId({ deviceId: "dev-a", streamId: "s1", sessionId: "sess-1", turnId: "big" });
    const sent: Span[][] = [];
    deps.langfuseTeams = oneTeam({
      send: async (json) => {
        sent.push(spansOf({ json: JSON.parse(json) }));
        if (sent.length === 2) await t.h.ingestOnly(A, batch("b2", 9, 9, [{ ...late[2]!, seq: 9 }]));
        return { outcome: "sent" };
      },
    });
    await t.h.service.exportPass();
    await t.h.service.settle();
    await t.h.service.exportPass();
    // Four bodies of the first build (the root alone), then all four of the second.
    expect(sent).toHaveLength(8);
    const [before, after] = [sent.slice(0, 4).flat(), sent.slice(4).flat()];
    expect(after.map((s) => s.spanId)).toEqual(before.map((s) => s.spanId));
    expect(after.every((s) => s.traceId === trace)).toBe(true);
    // The third exchange had no reply in the first build.
    const answered = (spans: Span[]) => spans.filter((s) => s.name !== "device-turn" && attr(s, "langfuse.observation.output") !== undefined).length;
    expect([answered(before), answered(after)]).toEqual([2, 3]);
    expect(t.state("big")).toMatchObject({ done: 1, tries: 0 });
  });

  it("is sent again from its first part by a Core that starts again between two parts", async () => {
    const t = passHarness();
    await t.add("s1", "big", fiveParts);
    let reached!: () => void;
    const atPartTwo = new Promise<void>((r) => (reached = r));
    // The first Core never gets past its second part.
    t.answers((_turn, post) => (post === 2 ? (reached(), new Promise<Answer>(() => undefined)) : "sent"));
    void t.h.service.exportPass();
    await atPartTwo;
    expect(t.state("big")).toMatchObject({ done: 0, tries: 0 });
    const again: Span[][] = [];
    const store = new DeviceCaptureStore(t.h.file);
    store.init();
    const restarted = new DeviceCaptureService({
      store, sink: { upsert: async () => undefined, deleteIds: async () => undefined },
      resolveIdentity: async () => ({ teamId: null, identity: null, reason: "no_team" }),
      now: () => t.h.clock.now, log: { info: () => undefined, warn: () => undefined },
      langfuseTeams: oneTeam({ send: async (json) => (again.push(spansOf({ json: JSON.parse(json) })), { outcome: "sent" }) }),
    });
    await restarted.exportPass();
    expect(again).toHaveLength(5);
    expect(idsOf(again.slice(0, 1).map((spans) => ({ spans })))).toEqual(idsOf(t.posts.slice(0, 1)));
    expect(t.state("big")).toMatchObject({ done: 1, tries: 0 });
  });

  it("counts the limit of a pass in bytes, not in characters", async () => {
    const t = passHarness();
    // About 11 MB of UTF-8 in half as many characters: three turns are over 32 MB of bytes and under it in characters.
    const questions = Array.from({ length: 10 }, () => "\u{1F600}".repeat(MB / 4));
    for (const n of [1, 2, 3, 4]) await t.add(`s${n}`, `t${n}`, questions);
    const first = await t.pass(0);
    expect([...new Set(first)]).toEqual(["t1", "t2", "t3"]);
    expect([...new Set(await t.pass(0))]).toEqual(["t4"]);
  });
});

/** What the local receiver does with a request: answer with this status, close the connection, or give no answer. */
type Reply = number | "close" | "silent";

/** A stand-in for Langfuse on 127.0.0.1. It records every request in order: `health`, or the parsed body of a POST. */
async function receiver(o: { health?: (n: number) => Reply; post?: (n: number, body: string) => Reply } = {}) {
  const order: ("health" | "post")[] = [];
  const posts: { url: string; headers: Record<string, unknown>; body: string }[] = [];
  const server = createServer((req, res) => {
    const reply = (r: Reply) => {
      if (r === "close") req.socket.destroy();
      else if (r !== "silent") (res.statusCode = r), res.end("{}");
    };
    if (req.method === "GET" && req.url === "/api/public/health") {
      order.push("health");
      return reply(o.health?.(order.filter((x) => x === "health").length) ?? 200);
    }
    const chunks: Buffer[] = [];
    req.on("data", (d: Buffer) => chunks.push(d));
    req.on("end", () => {
      order.push("post");
      const body = gunzipSync(Buffer.concat(chunks)).toString("utf8");
      posts.push({ url: req.url!, headers: req.headers, body });
      reply(o.post?.(posts.length, body) ?? 200);
    });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const host = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const cfg = { enabled: true, host, publicKey: "pk", secretKey: "sk" };
  return { order, posts, host, sender: (timeoutMs = 5000, healthMs = 5000) => createLangfuseSender(cfg, fetch, timeoutMs, healthMs)! };
}

describe("the sender against a local receiver", () => {
  it("asks for health before every POST", async () => {
    const r = await receiver();
    const sender = r.sender();
    expect(await sender.send('{"n":1}')).toEqual({ outcome: "sent" });
    expect(await sender.send('{"n":2}')).toEqual({ outcome: "sent" });
    expect(r.order).toEqual(["health", "post", "health", "post"]);
    expect(r.posts.map((p) => [p.url, p.body])).toEqual([["/api/public/otel/v1/traces", '{"n":1}'], ["/api/public/otel/v1/traces", '{"n":2}']]);
    expect(r.posts[0]!.headers.authorization).toBe(`Basic ${Buffer.from("pk:sk").toString("base64")}`);
  });

  it.each([
    ["an error status", 503 as Reply, { outcome: "down", status: 503 }],
    ["another success status", 204 as Reply, { outcome: "down", status: 204 }],
    ["a closed connection", "close" as Reply, { outcome: "down", error: "TypeError" }],
    ["no answer", "silent" as Reply, { outcome: "down", error: "TimeoutError" }],
  ])("sends nothing when the health ask gets %s", async (_what, health, outcome) => {
    const r = await receiver({ health: () => health });
    expect(await r.sender(5000, 100).send("{}")).toEqual(outcome);
    expect(r.order).toEqual(["health"]);
  });

  it.each([
    ["closes the connection", "close" as Reply, "TypeError"],
    ["gives no answer in time", "silent" as Reply, "TimeoutError"],
  ])("says the connection broke when health is good and the receiver %s during the POST", async (_what, post, error) => {
    const r = await receiver({ post: () => post });
    expect(await r.sender(200).send("{}")).toEqual({ outcome: "broken", error });
    expect(r.order).toEqual(["health", "post"]);
  });

  it("sorts the status of a POST: 400, 413 and 422 are refusals; other errors mean try later", async () => {
    let status = 200;
    const r = await receiver({ post: () => status });
    for (status of [200, 204]) expect(await r.sender().send("{}")).toEqual({ outcome: "sent" });
    for (status of [400, 413, 422]) expect(await r.sender().send("{}")).toEqual({ outcome: "permanent", status });
    for (status of [401, 404, 408, 429, 500, 502, 503, 504]) expect(await r.sender().send("{}")).toEqual({ outcome: "transient", status });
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
    expect(calls.map((c) => c.url)).toEqual(["https://lf.example/api/public/health", "https://lf.example/api/public/otel/v1/traces"]);
    const headers = calls[1]!.init.headers as Record<string, string>;
    expect(headers.authorization).toBe(`Basic ${Buffer.from("pk:sk").toString("base64")}`);
    expect(headers["content-encoding"]).toBe("gzip");
    expect(headers["content-type"]).toBe("application/json");
    expect(JSON.parse(gunzipSync(calls[1]!.init.body as Buffer).toString())).toEqual({ hello: "world" });
  });

  it("sorts answers: 400, 413 and 422 are refusals; 408, 429, 5xx and a bad key wait; a POST that throws is a broken connection", async () => {
    // Health is good; `post` is what the POST does.
    const healthy = (post: (init: RequestInit) => Promise<Response>) => (async (url: string, init: RequestInit) => (url.endsWith("/health") ? new Response(null, { status: 200 }) : post(init))) as unknown as typeof fetch;
    const statusOf = async (status: number) => createLangfuseSender(cfg, healthy(async () => new Response(null, { status })))!.send("{}");
    for (const s of [400, 413, 422]) expect(await statusOf(s)).toEqual({ outcome: "permanent", status: s });
    for (const s of [401, 404, 408, 429, 500, 503]) expect(await statusOf(s)).toEqual({ outcome: "transient", status: s });
    const down = healthy(async () => {
      throw new TypeError("fetch failed https://lf.example/secret-path");
    });
    // Only the name of the error comes back: its message can hold the URL.
    expect(await createLangfuseSender(cfg, down)!.send("{}")).toEqual({ outcome: "broken", error: "TypeError" });
    const hang = healthy((init) => new Promise((_ok, bad) => init.signal!.addEventListener("abort", () => bad(init.signal!.reason))));
    expect(await createLangfuseSender(cfg, hang, 20)!.send("{}")).toEqual({ outcome: "broken", error: "TimeoutError" });
  });
});

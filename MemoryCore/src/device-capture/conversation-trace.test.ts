/** The spans of the form with one conversation per session: a small record for each call, the turn record, the conversation. */

import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  bodyPacker, callRecordId, conversationRecordId, conversationSpan, conversationTurnSpans, turnSpans, turnTraceId,
  type CallRef, type ConversationSpan, type TurnExchange,
} from "./langfuse-trace.js";
import type { CaptureRow, TurnRecord } from "./store.js";
import { claudeExchangeRows, claudeSse, wsMsgRow, wsOpenRow } from "./test-support.js";

interface Span {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: { key: string; value: { stringValue?: string } }[];
}

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const idOf = (traceId: string, name: string) => sha(`${traceId}:${name}`).slice(0, 16);
const attr = (s: Span, key: string) => s.attributes.find((a) => a.key === key)?.value.stringValue;
const input = (s: Span) => attr(s, "langfuse.observation.input");
const output = (s: Span) => attr(s, "langfuse.observation.output");
const meta = (s: Span, key: string) => attr(s, `langfuse.observation.metadata.${key}`);

const turnOf = (over: Partial<TurnRecord> = {}): TurnRecord => ({
  deviceId: "dev-a", streamId: "s1", turnId: "t1", userId: "user-a", sessionId: "pane-1", tool: "claude", agentKey: "ag", pid: null,
  startSeq: 0, endSeq: 100, endedAt: 1_700_000_100_000, injected: null, project: null, complete: true, l0Done: true, recorded: true,
  taskClaim: null, taskClaimKind: "absent", taskId: null, teamId: "team-1", resolved: true, l0Rounds: 1, rev: 0, ...over,
});

const REF: CallRef = { n: 7, conversation: "c".repeat(32), ranges: '[[0,5],"tail"]', sha256: "d".repeat(64) };

async function spans(iterable: AsyncIterable<{ json: string }>): Promise<Span[]> {
  const out: Span[] = [];
  for await (const s of iterable) out.push(JSON.parse(s.json) as Span);
  return out;
}

const newForm = (turn: TurnRecord, exchanges: TurnExchange[], calls: Map<number, CallRef | null>, rest = true) =>
  spans(conversationTurnSpans(turn, exchanges, { sessionId: "harness-1", call: (seq) => calls.get(seq), rest, inCall: () => false, heldTo: turn.endSeq, lost: () => false }) as AsyncIterable<ConversationSpan>);

const http = (seq: number, question: string, answer: string) => claudeExchangeRows(seq, "ag", question, answer, 1_700_000_000_000 + seq, `e${seq}`) as CaptureRow[];
const whole = (rows: CaptureRow[]): TurnExchange => ({ rows: () => rows });
const withCalls = (rows: CaptureRow[], all = rows): TurnExchange => ({ rows: () => rows, all: () => all });

describe("a call over HTTP", () => {
  it("has a record of its own with the ranges as input, its answer and the ids of its conversation and exchange", async () => {
    const turn = turnOf();
    const rows = http(1, "question", "yes");
    const [call, root] = await newForm(turn, [withCalls(rows)], new Map([[2, REF]]));
    const traceId = turnTraceId(turn);
    const [oldCall, oldRoot] = await spans(turnSpans(turn, [rows]));

    expect([call!.traceId, call!.spanId, call!.parentSpanId]).toEqual([traceId, callRecordId(traceId, 2), idOf(traceId, "root")]);
    expect(call!.spanId).not.toBe(oldCall!.spanId);
    expect(input(call!)).toBe(REF.ranges);
    expect(output(call!)).toBe(claudeSse("yes"));
    expect(output(call!)).toBe(output(oldCall!));
    expect(attr(call!, "session.id")).toBe("harness-1");
    expect(attr(call!, "langfuse.observation.model.name")).toBe("m");
    expect([meta(call!, "call"), meta(call!, "conversation"), meta(call!, "sha256")]).toEqual(["7", REF.conversation, REF.sha256]);
    expect(meta(call!, "answer_sha256")).toBe(sha(claudeSse("yes")));
    expect(meta(call!, "exchange")).toBe(oldCall!.spanId);

    // The turn record takes the place of the old one: same id and times, the harness session, no request and no answer.
    expect([root!.spanId, root!.startTimeUnixNano, root!.endTimeUnixNano]).toEqual([oldRoot!.spanId, oldRoot!.startTimeUnixNano, oldRoot!.endTimeUnixNano]);
    expect(attr(root!, "session.id")).toBe("harness-1");
    expect(root!.attributes.map((a) => a.key)).not.toContain("langfuse.trace.input");
    expect(root!.attributes.map((a) => a.key)).not.toContain("langfuse.trace.output");
  });

  it("is all that goes up of a turn whose other records Langfuse has", async () => {
    const calls = new Map([[2, REF]]);
    const out = await newForm(turnOf(), [withCalls(http(1, "q", "a")), whole(http(4, "title?", "a title"))], calls, false);
    expect(out.map((s) => s.spanId)).toEqual([callRecordId(turnTraceId(turnOf()), 2)]);
  });

  it("goes whole when it is in no conversation, and gives nothing when its conversation is not sent now", async () => {
    const turn = turnOf();
    const side = http(4, "title?", "a title");
    const out = await newForm(turn, [withCalls(http(1, "q", "a")), whole(side), withCalls(http(7, "q2", "a2"))], new Map<number, CallRef | null>([[2, REF], [8, null]]));
    const old = (await spans(turnSpans(turn, [side])))[0]!;
    expect(out).toHaveLength(3);
    expect(out[1]!.spanId).toBe(old.spanId);
    expect([input(out[1]!), output(out[1]!)]).toEqual([input(old), output(old)]);
  });
});

describe("calls in one socket", () => {
  const create = (text: string) => ({ type: "response.create", model: "gpt", input: [text] });
  const event = (type: string, id: string) => ({ type, response: { id } });
  // A message before the first request, then two requests; the last event of the first reply comes after the end of its turn.
  const socket = [
    wsOpenRow(1),
    wsMsgRow(2, "s2c", { type: "session.created" }),
    wsMsgRow(3, "c2s", create("one")),
    wsMsgRow(4, "s2c", event("response.created", "r1")),
    wsMsgRow(5, "s2c", event("response.completed", "r1")),
    wsMsgRow(6, "c2s", create("two")),
    wsMsgRow(7, "s2c", event("response.completed", "r2")),
  ] as CaptureRow[];
  const first = turnOf({ tool: "codex", startSeq: 0, endSeq: 4 });
  const second = turnOf({ tool: "codex", turnId: "t2", startSeq: 4, endSeq: 7 });
  const upTo = (t: TurnRecord) => socket.filter((r) => r.seq <= t.endSeq);
  const both = new Map<number, CallRef>([[3, REF], [6, { ...REF, n: 8 }]]);
  const messages = (s: Span) => JSON.parse(output(s)!).map((m: { type: string; response?: { id: string } }) => `${m.type}:${m.response?.id ?? ""}`);

  it("are records of their own, and every message of the server is in the record of its request", async () => {
    const [one] = await newForm(first, [withCalls(upTo(first), socket)], both, false);
    const [two] = await newForm(second, [withCalls(upTo(second), socket)], both, false);
    expect([one!.spanId, two!.spanId]).toEqual([callRecordId(turnTraceId(first), 3), callRecordId(turnTraceId(second), 6)]);
    expect([meta(one!, "call"), meta(two!, "call")]).toEqual(["7", "8"]);
    expect(messages(one!)).toEqual(["session.created:", "response.created:r1", "response.completed:r1"]);
    // One message: the value is that message itself, as in the old form.
    expect(JSON.parse(output(two!)!)).toEqual(event("response.completed", "r2"));
    expect(meta(one!, "exchange")).toBe(idOf(turnTraceId(first), "ex:sock"));
  });

  it("of which one is in no conversation keep that request and its reply in a record of their own", async () => {
    const turn = turnOf({ tool: "codex", startSeq: 0, endSeq: 7 });
    const out = await newForm(turn, [withCalls(socket, socket)], new Map([[3, REF]]));
    expect(out).toHaveLength(3);
    const rest = out[1]!;
    expect(rest.spanId).toBe(idOf(turnTraceId(turn), "rest:sock"));
    expect(JSON.parse(input(rest)!)).toEqual(create("two"));
    expect(JSON.parse(output(rest)!)).toEqual(event("response.completed", "r2"));
  });
});

describe("the record of a conversation", () => {
  it("writes a long text as the same JSON string that one call would give, also where a part of it ends", async () => {
    const part = 2 * 1024 * 1024;
    const special = '"\\\n\t\u0001\u001f\u2028 é 中 😀';
    // An emoji over the first cut, then quotes, control characters and more emoji around the next ones.
    const said = `${"a".repeat(part - 1)}😀${"b".repeat(part - 20)}${special.repeat(4)}${"c".repeat(part - 10)}${special}`;
    const text = Buffer.from(said);
    const span = await conversationSpan({ traceId: "a".repeat(32), userId: "user-a", sessionId: "harness-1", text, cursor: 1, startedAt: 1_700_000_000_000, endedAt: 1_700_000_000_000 });
    expect(input(JSON.parse(span.json) as Span)).toBe(`${said}]}`);
    // The strict comparison: a half of a character that was written alone would stand as an escape.
    expect(span.json === JSON.stringify(JSON.parse(span.json))).toBe(true);
  });

  it("holds the whole text with its end, is never cut and goes in a body of its own", async () => {
    const text = Buffer.from(`{"messages":[{"role":"user","content":"${"x".repeat(5 * 1024 * 1024)}"}`);
    const span = await conversationSpan({ traceId: "a".repeat(32), userId: "user-a", sessionId: "harness-1", text, answer: "done", cursor: 3, startedAt: 1_700_000_000_000, endedAt: 1_700_000_005_000 });
    const s = JSON.parse(span.json) as Span;
    expect(s.spanId).toBe(conversationRecordId("a".repeat(32)));
    expect(input(s)).toBe(`${text.toString()}]}`);
    expect(output(s)).toBe("done");
    expect([meta(s, "cursor"), attr(s, "session.id"), attr(s, "langfuse.observation.type"), s.startTimeUnixNano]).toEqual(["3", "harness-1", "span", "1700000000000000000"]);
    const packer = bodyPacker<string>();
    expect(packer.fits(span)).toBe(true);
    packer.add("conversation", span);
    expect(packer.fits({ json: "{}", root: false })).toBe(false);
  });
});

/** One call read back from Langfuse, over records that the real export sent to a stand-in of it. */

import { afterEach, describe, expect, it } from "vitest";
import { langfuseReads, readLangfuseCall } from "./conversation-read.js";
import { LangfuseError } from "./langfuse-client.js";
import { callRecordId, conversationRecordId, conversationTraceId, turnTraceId } from "./langfuse-trace.js";
import { AGENT, batch, DEV, mark, rig, STREAM, T0 } from "./sessions-test-support.js";
import type { CaptureRow } from "./store.js";
import { claudeSse, fakeLangfuse, httpRequest, httpResponse, sendJson } from "./test-support.js";

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanup.splice(0).reverse()) await c();
});

const chat = (messages: number) => Array.from({ length: messages }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `invented message ${i} `.repeat(30) }));
const requestOf = (messages: number) => ({ model: "m", max_tokens: 100, messages: chat(messages) });

function exchange(seq: number, messages: number): CaptureRow[] {
  const request = httpRequest("/v1/messages", requestOf(messages), { "x-claude-code-session-id": "s-1" });
  return [
    { seq, t: T0 + seq, kind: "req", ex: `e${seq}`, tool: "claude", agent: AGENT, pid: null, raw: request.toString("base64") },
    { seq: seq + 1, t: T0 + seq + 1, kind: "res", ex: `e${seq}`, tool: "claude", agent: AGENT, pid: null, status: 200, raw: httpResponse(200, claudeSse(`answer ${seq}`)).toString("base64") },
  ];
}

interface Stored {
  id: string;
  traceId: string;
  type?: string;
  input?: string;
  output?: string;
  metadata: Record<string, string>;
}

const METADATA = "langfuse.observation.metadata.";
const traceOf = (turnId: string) => turnTraceId({ deviceId: DEV.deviceId, streamId: STREAM, sessionId: "session-1", turnId });
const CONVERSATION = conversationTraceId({ userId: DEV.userId, teamId: "team-1", tool: "claude", sessionId: "s-1", subagentId: "" });

/** Two turns of one chat, sent by the export; `first` and `second` name their call records. */
async function exported() {
  const records = new Map<string, Stored>();
  /** The record ids that were asked for, in order. */
  const asked: string[] = [];
  /** `stray`: records that lead each answer, as from a server that does not keep to the question. */
  const state = { down: "", stray: [] as Stored[] };
  const server = await fakeLangfuse((req, res) => {
    const id = (JSON.parse(req.query.get("filter")!) as { value: string }[])[0]!.value;
    asked.push(id);
    if (id === state.down) return sendJson(res, {}, 503);
    const found = records.get(id);
    const listed = found && req.query.get("traceId") && (req.query.get("type") !== "GENERATION" || found.type === "generation");
    sendJson(res, { data: [...state.stray, ...(listed ? [found] : [])], meta: {} });
  });
  const h = rig();
  cleanup.push(() => server.close(), () => h.remove());
  h.sender = {
    send: async (json) => {
      for (const s of JSON.parse(json).resourceSpans[0].scopeSpans[0].spans as { spanId: string; traceId: string; attributes: { key: string; value: { stringValue: string } }[] }[]) {
        const attr = (key: string) => s.attributes.find((a) => a.key === key)?.value.stringValue;
        records.set(s.spanId, {
          id: s.spanId, traceId: s.traceId, type: attr("langfuse.observation.type"), input: attr("langfuse.observation.input"), output: attr("langfuse.observation.output"),
          metadata: Object.fromEntries(s.attributes.filter((a) => a.key.startsWith(METADATA)).map((a) => [a.key.slice(METADATA.length), a.value.stringValue])),
        });
      }
      return { outcome: "sent" };
    },
  };
  const connection = { host: server.url, publicKey: "pk", secretKey: "sk" };
  h.connection = connection;
  h.open(true, { conversations: true, conversationExport: true });
  await h.send(batch(exchange(1, 1), [mark("t1", 2)]));
  await h.send(batch(exchange(3, 3), [mark("t2", 4)]));
  h.now += 31 * 60_000;
  await h.service.exportPass();
  asked.length = 0;

  const first = { traceId: traceOf("t1"), id: callRecordId(traceOf("t1"), 1) };
  const second = { traceId: traceOf("t2"), id: callRecordId(traceOf("t2"), 3) };
  const conversation = conversationRecordId(CONVERSATION);
  const read = (ref: { traceId: string; id: string }, reads = langfuseReads()) => readLangfuseCall(connection, reads, ref);
  const change = (id: string, to: (record: Stored) => Partial<Stored>) => records.set(id, { ...records.get(id)!, ...to(records.get(id)!) });
  return { records, asked, state, first, second, conversation, read, change };
}

const got = (messages: number, seq: number) => ({ request: JSON.stringify(requestOf(messages)), response: claudeSse(`answer ${seq}`), cut: false });

describe("a call of the new form, read back from Langfuse", () => {
  it("is the request as it was sent, also when the conversation has grown since, and the text is read once", async () => {
    const lf = await exported();
    const reads = langfuseReads();
    expect(await lf.read(lf.first, reads)).toEqual(got(1, 1));
    expect(await lf.read(lf.second, reads)).toEqual(got(3, 3));
    expect(await lf.read(lf.first, reads)).toEqual(got(1, 1));
    expect(lf.asked).toEqual([lf.first.id, lf.conversation, lf.second.id]);
  });

  it("gives the event loop turns between its long steps, also when all is read already", async () => {
    const lf = await exported();
    const reads = langfuseReads();
    await lf.read(lf.first, reads);
    let turns = 0;
    let running = true;
    const next = () => {
      turns++;
      if (running) setImmediate(next);
    };
    setImmediate(next);
    await lf.read(lf.first, reads);
    running = false;
    expect(turns).toBeGreaterThanOrEqual(3);
  });

  it("is read from the records that were asked for, whatever else Langfuse gives", async () => {
    const lf = await exported();
    const conversation = lf.records.get(lf.conversation)!;
    lf.state.stray = [
      // The conversation of another trace, as far as any conversation, and a call that was not asked for.
      { ...conversation, traceId: "0".repeat(32), input: "another chat", metadata: { ...conversation.metadata, cursor: "99" } },
      { ...lf.records.get(lf.second.id)!, id: "other" },
    ];
    expect(await lf.read(lf.first)).toEqual(got(1, 1));
  });

  it("is the request also when the record holds all of it as its own bytes", async () => {
    const lf = await exported();
    lf.change(lf.second.id, () => ({ input: JSON.stringify([JSON.stringify(requestOf(3))]) }));
    expect(await lf.read(lf.second)).toEqual(got(3, 3));
  });

  it.each<[string, (lf: Awaited<ReturnType<typeof exported>>) => unknown]>([
    ["the conversation is missing", (lf) => lf.records.delete(lf.conversation)],
    ["the conversation does not reach the call", (lf) => lf.change(lf.conversation, (r) => ({ metadata: { ...r.metadata, cursor: "1" } }))],
    ["the text of the conversation is another one", (lf) => lf.change(lf.conversation, (r) => ({ input: r.input!.replace("invented message 2", "invented message X") }))],
    ["the list of ranges is cut", (lf) => lf.change(lf.second.id, (r) => ({ input: r.input!.slice(0, -3) }))],
  ])("is not ready when %s", async (_name, damage) => {
    const lf = await exported();
    damage(lf);
    expect(await lf.read(lf.second)).toBe("not_ready");
  });

  it("fails as Langfuse does when the conversation cannot be read, which is not the same as not ready", async () => {
    const lf = await exported();
    lf.state.down = lf.conversation;
    await expect(lf.read(lf.first)).rejects.toThrow(LangfuseError);
  });
});

describe("a call record", () => {
  it("of the old form gives its input as the request, with its cut mark, and needs no conversation", async () => {
    const lf = await exported();
    lf.records.set("old", { id: "old", traceId: lf.first.traceId, type: "generation", input: "the request", output: "the response", metadata: { cut: "true" } });
    expect(await lf.read({ traceId: lf.first.traceId, id: "old" })).toEqual({ request: "the request", response: "the response", cut: true });
    expect(lf.asked).toEqual(["old"]);
  });

  it("is no call when it is the root record of a turn, which is no generation", async () => {
    const lf = await exported();
    const root = [...lf.records.values()].find((r) => r.traceId === lf.first.traceId && r.type !== "generation")!;
    expect(await lf.read({ traceId: root.traceId, id: root.id })).toBeNull();
  });

  it("is no call when Langfuse does not have it, or answers with another id or trace", async () => {
    const lf = await exported();
    expect(await lf.read({ traceId: lf.first.traceId, id: "none" })).toBeNull();
    lf.change(lf.first.id, () => ({ id: "other" }));
    expect(await lf.read(lf.first)).toBeNull();
    lf.change(lf.second.id, () => ({ traceId: lf.first.traceId }));
    expect(await lf.read(lf.second)).toBeNull();
  });
});

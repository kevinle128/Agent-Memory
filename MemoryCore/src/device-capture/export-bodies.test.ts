/**
 * The exact bytes of the bodies that the export of a set of turns sends: their count, order, sizes and hashes. The snapshot
 * holds what the export gave when it built each turn as one whole in memory, so it shows any change of the wire form.
 */

import { constants, deflateRawSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import type { LangfuseSender } from "./langfuse-export.js";
import type { CaptureBatch } from "./service.js";
import { AGENT, DEV, batch, mark, rig, sha, type Rig } from "./sessions-test-support.js";
import { claudeExchangeRows, httpRequest, httpResponse, sse, wsFrameRow, wsFrames, wsFramesShared, wsMsgRow, wsOpenRow } from "./test-support.js";
import type { CaptureRow } from "./store.js";

/** The bytes of a body that its spans can take: the limit of a body less its fixed frame. */
const ROOM = 4 * 1024 * 1024 - 185;
const T = 1_700_000_000_000;

const rigs: Rig[] = [];
afterEach(() => {
  for (const h of rigs.splice(0)) h.remove();
});

function capture() {
  const bodies: string[] = [];
  const sender: LangfuseSender = { send: async (json) => (bodies.push(json), { outcome: "sent" }) };
  const h = rig();
  rigs.push(h);
  h.sender = sender;
  h.open(false);
  return { h, bodies };
}

const keyed = (rows: object[]): CaptureRow[] => rows.map((r) => ({ agent: AGENT, pid: null, ...r }) as CaptureRow);
const summary = (bodies: string[]) => bodies.map((b) => ({ bytes: Buffer.byteLength(b), sha: sha(b) }));

/** The upload of a batch that is too large for the device socket. */
const upload = async (h: Rig, b: CaptureBatch) => {
  await h.service.ingest(DEV, b, { userKey: "k", serviceId: "default" });
  await h.service.settle();
};

/** Uploads each turn in a batch of its own and returns what was sent. */
async function exported(turns: CaptureRow[][], o: { h?: Rig; bodies?: string[] } = {}) {
  const { h, bodies } = o.h ? { h: o.h, bodies: o.bodies! } : capture();
  for (const [i, rows] of turns.entries()) await upload(h, batch(rows, [mark(`t${i + 1}`, rows.at(-1)!.seq)]));
  await h.drain();
  await h.service.exportPass();
  expect(h.turns().every((t) => t.complete === 1)).toBe(true);
  return summary(bodies);
}

const req = (seq: number, body: string | Buffer, ex: string, extra: Record<string, unknown> = {}) => ({
  seq, t: T + seq, kind: "req", ex, tool: "claude", raw: httpRequest("/v1/messages", null, {}, Buffer.from(body)).toString("base64"), ...extra,
});
const res = (seq: number, body: string, ex: string, extra: Record<string, unknown> = {}) => ({
  seq, t: T + seq, kind: "res", ex, tool: "claude", status: 200, raw: httpResponse(200, body).toString("base64"), ...extra,
});
const msg = (seq: number, dir: "c2s" | "s2c", body: string | Buffer, ex = "sock") => ({
  seq, t: T + seq, kind: "ws-msg", ex, tool: "codex", dir, op: 1, raw: Buffer.from(body).toString("base64"),
});

const claudeBody = (text: string) => JSON.stringify({ model: "claude-x", messages: [{ role: "user", content: text }] });
/** Text with characters of one to four UTF-8 bytes, and the ones that JSON escapes. */
const mixed = (chars: number) => 'ấ"\\\n\u0001đ😀 x\tệ'.repeat(Math.ceil(chars / 13)).slice(0, chars).toWellFormed();

/** One message in several frames, the first one marked compressed when `deflate` is set. */
function fragmented(text: string, deflate: boolean, pieces = 3): Buffer[] {
  let payload: Buffer = Buffer.from(text);
  if (deflate) {
    const z = deflateRawSync(payload, { finishFlush: constants.Z_SYNC_FLUSH });
    payload = z.subarray(0, z.length - 4);
  }
  const size = Math.ceil(payload.length / pieces);
  return Array.from({ length: pieces }, (_, i) => {
    const part = payload.subarray(i * size, (i + 1) * size);
    const first = (i === pieces - 1 ? 0x80 : 0) | (i === 0 ? 1 | (deflate ? 0x40 : 0) : 0);
    return Buffer.concat([Buffer.from([first, 126, part.length >> 8, part.length & 255]), part]);
  });
}

describe("the bodies of an export are the same bytes", () => {
  it("one part each way, with usage of an Anthropic stream", async () => {
    expect(await exported([keyed(claudeExchangeRows(1, AGENT, "what is a pelican?", "A big bird.", T))])).toMatchSnapshot();
  });

  it("several messages of JSON, not JSON and base64, an empty one, and usage of both forms", async () => {
    const usage = JSON.stringify({ type: "response.completed", response: { usage: { input_tokens: 7, output_tokens: 3, input_tokens_details: {} } } });
    const rows = [
      wsOpenRow(1),
      msg(2, "c2s", '{"model":"gpt-x","input":"tin nhắn"}'),
      msg(3, "c2s", "not json: ấ \"quoted\" \\ \n"),
      msg(4, "c2s", Buffer.from([0xff, 0xfe, 0, 0x80])),
      msg(5, "c2s", ""),
      msg(6, "s2c", usage),
      msg(7, "s2c", `event: x\ndata: {"type":"message_start","message":{"usage":{"input_tokens":2,"cache_read_input_tokens":4}}}\n\ndata: {"type":"message_delta","usage":{"output_tokens":9}}\n\n`),
      msg(8, "s2c", " 12 "),
    ];
    expect(await exported([keyed(rows)])).toMatchSnapshot();
  });

  it("an empty request body and a reply that is empty", async () => {
    expect(await exported([keyed([req(1, "", "e"), res(2, "", "e")])])).toMatchSnapshot();
  });

  it.each([ROOM - 2000, ROOM - 700, ROOM, ROOM + 1, ROOM + 2, ROOM + 3, ROOM + 5000])("an input of %i characters", async (chars) => {
    expect(await exported([keyed([req(1, "a".repeat(chars), "e")])])).toMatchSnapshot();
  });

  it("a span of exactly the limit, and one of one byte more", async () => {
    const span = async (chars: number) => {
      const { h, bodies } = capture();
      await exported([keyed([req(1, "a".repeat(chars), "e")])], { h, bodies });
      return JSON.stringify((JSON.parse(bodies[0]!) as { resourceSpans: { scopeSpans: { spans: unknown[] }[] }[] }).resourceSpans[0]!.scopeSpans[0]!.spans.at(-1));
    };
    const exact = 1000 + ROOM - Buffer.byteLength(await span(1000));
    for (const chars of [exact, exact + 1]) expect(await exported([keyed([req(1, "a".repeat(chars), "e")])])).toMatchSnapshot();
  });

  it.each([0, 1, 2, 3])("input and output over the limit, with characters of two halves at the cuts (shift %i)", async (shift) => {
    const long = (mark: string) => mark.repeat(shift) + "😀".repeat(1_500_000);
    expect(await exported([keyed([req(1, long("a"), "e"), res(2, long("b"), "e")])])).toMatchSnapshot();
  });

  it("escapes at the cut, in one part and in an array of parts", async () => {
    const one = [req(1, claudeBody(mixed(3_000_000)), "e"), res(2, mixed(1_700_000), "e")];
    const many = [wsOpenRow(3), ...Array.from({ length: 40 }, (_, i) => msg(4 + i, i % 2 ? "s2c" : "c2s", i % 3 ? JSON.stringify({ t: mixed(150_000 + i) }) : mixed(150_000 + i)))];
    expect(await exported([keyed(one), keyed(many.map((r) => ({ ...r, seq: r.seq })))])).toMatchSnapshot();
  });

  it("a text whose start and end alone are over the limit, among many messages", async () => {
    const rows = [wsOpenRow(1), ...Array.from({ length: 3000 }, (_, i) => msg(2 + i, "c2s", `{"i":${i},"v":"${mixed(2000).replace(/["\\\n\u0001\t]/g, "")}"}`))];
    expect(await exported([keyed(rows)])).toMatchSnapshot();
  });

  it("many exchanges over several bodies, in the order the exchanges began", async () => {
    const rows = Array.from({ length: 9 }, (_, i) => [req(1 + 2 * i, claudeBody(`${i} ${mixed(500_000)}`), `e${i}`), res(2 + 2 * i, `reply ${i}`, `e${i}`)]).flat();
    const out = await exported([keyed(rows)]);
    expect(out.length).toBeGreaterThan(1);
    expect(out).toMatchSnapshot();
  });

  it("hidden, retry and truncated rows, a body that cannot be unpacked, and a reply after the end of the turn", async () => {
    const { h, bodies } = capture();
    const first = keyed([
      req(1, claudeBody("q1"), "a", { hidden: true }),
      { seq: 2, t: T + 2, kind: "res", ex: "a", tool: "claude", status: 200, retry: true, truncated: true, raw: Buffer.from("HTTP/1.1 200 OK\r\ncontent-encoding: gzip\r\n\r\nnot gzip").toString("base64") },
      req(3, claudeBody("q2"), "b"),
    ]);
    // The turn ends before the reply of its second request arrives.
    await upload(h, batch(first));
    await upload(h, batch(keyed([res(4, "late reply", "b")]), [mark("t1", 3)], { from: 4 }));
    await h.drain();
    await h.service.exportPass();
    expect(summary(bodies)).toMatchSnapshot();
  });

  it("a socket from an earlier turn with a shared deflate context, and a turn in which it says nothing", async () => {
    const up = await wsFramesShared(['{"model":"gpt-x","n":1}', '{"model":"gpt-x","n":2,"again":"model gpt-x"}', '{"model":"gpt-x","n":3}'], { masked: true });
    const down = await wsFramesShared(["answer one", "answer one and two", "answer one two three"], { masked: false });
    const turns = [
      keyed([wsOpenRow(1, { deflate: true }), wsFrameRow(2, "c2s", up[0]!), wsFrameRow(3, "s2c", down[0]!)]),
      keyed([wsFrameRow(4, "c2s", up[1]!), wsFrameRow(5, "s2c", down[1]!), req(6, claudeBody("beside the socket"), "h")]),
      keyed([req(7, claudeBody("no socket here"), "h2")]),
      keyed([wsFrameRow(8, "c2s", up[2]!), wsFrameRow(9, "s2c", down[2]!)]),
    ];
    expect(await exported(turns)).toMatchSnapshot();
  });

  it("messages in several frames, a message that cannot be inflated, control frames and a stray continuation", async () => {
    const rows = [
      wsOpenRow(1, { deflate: true }),
      // A continuation with no start takes the number of the first frame of its direction.
      wsFrameRow(2, "c2s", Buffer.from([0x80, 3, 1, 2, 3])),
      ...fragmented("in three frames, compressed ".repeat(50), true).map((f, i) => wsFrameRow(3 + i, "c2s", f)),
      wsFrameRow(6, "c2s", Buffer.from([0x89, 0])),
      wsFrameRow(7, "c2s", Buffer.from([0x81])),
      wsFrameRow(8, "s2c", Buffer.from([0xc1, 4, 0xff, 0xff, 0xff, 0xff])),
      wsFrameRow(9, "s2c", wsFrames(["after the broken one"], { masked: false, deflate: true })[0]!),
    ];
    expect(await exported([keyed(rows)])).toMatchSnapshot();
  });

  it("frame rows before message rows of one direction in one socket", async () => {
    const rows = [
      wsOpenRow(1),
      wsFrameRow(2, "c2s", wsFrames(["from a frame"], { masked: true, deflate: false })[0]!),
      wsFrameRow(3, "s2c", wsFrames(["to a frame"], { masked: false, deflate: false })[0]!),
      wsFrameRow(4, "s2c", Buffer.from([0x82, 2, 250, 251]), { undecoded: true }),
      msg(5, "c2s", "from a message"),
      msg(6, "s2c", "to a message"),
      { ...msg(7, "s2c", "\u0003\u00e8"), op: 8 },
    ];
    expect(await exported([keyed(rows)])).toMatchSnapshot();
  });

  it("rows of one turn in both capture files", async () => {
    const { h, bodies } = capture();
    const up = await wsFramesShared(["first of the socket", "second of the socket"], { masked: true });
    await upload(h, batch(keyed([wsOpenRow(1, { deflate: true }), wsFrameRow(2, "c2s", up[0]!)]), [mark("t1", 2)]));
    await upload(h, batch(keyed([req(3, claudeBody("asked before the switch"), "x"), wsFrameRow(4, "c2s", up[1]!)])));
    h.open(true);
    await upload(h, batch(keyed([res(5, sse({ type: "response.completed", response: { usage: { total_tokens: 5 } } }), "x")]), [mark("t2", 5)], { from: 5 }));
    await h.drain();
    await h.service.exportPass();
    expect(summary(bodies)).toMatchSnapshot();
  });
});

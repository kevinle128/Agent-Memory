/**
 * The rows of a turn are read while its bodies go up, so the store can change in between. What Langfuse then holds is the
 * turn: no span that the last complete send does not have, and a turn that was not sent as it is stays to be sent.
 */

import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { openRow, packSessionRow } from "./row-form.js";
import type { CaptureBatch } from "./service.js";
import { AGENT, DEV, batch, mark, rig, type Rig } from "./sessions-test-support.js";
import type { CaptureRow, TurnRecord } from "./store.js";
import { httpRequest, httpResponse, wsFrameRow, wsFramesShared, wsOpenRow } from "./test-support.js";

interface Span {
  spanId: string;
  attributes: { key: string; value: { stringValue?: string } }[];
}

const rigs: Rig[] = [];
afterEach(() => {
  for (const h of rigs.splice(0)) h.remove();
});

const keyed = (rows: object[]): CaptureRow[] => rows.map((r) => ({ agent: AGENT, pid: null, ...r }) as CaptureRow);
const request = (seq: number, ex: string, chars: number) => ({
  seq, t: seq, kind: "req", ex, tool: "claude", raw: httpRequest("/v1/messages", { model: "m", text: "x".repeat(chars) }).toString("base64"),
});
const reply = (seq: number, ex: string, text: string) => ({ seq, t: seq, kind: "res", ex, tool: "claude", status: 200, raw: httpResponse(200, text).toString("base64") });
/** Five exchanges of 1.5 million characters each: three bodies, the last two read after the first one went up. */
const large = () => keyed(Array.from({ length: 5 }, (_, i) => request(i + 1, `e${i}`, 1_500_000)));

const upload = async (h: Rig, b: CaptureBatch) => {
  await h.service.ingest(DEV, b, { userKey: "k", serviceId: "default" });
  await h.service.settle();
};

/** A rig with the turns uploaded and nothing sent; `start` turns the export on. `during` runs before the answer to the body of that number. */
async function uploaded(turns: CaptureRow[][]) {
  const h = rig();
  rigs.push(h);
  h.open(false);
  for (const [i, rows] of turns.entries()) await upload(h, batch(rows, [mark(`t${i + 1}`, rows.at(-1)!.seq)]));
  const bodies: Span[][] = [];
  const hooks: Record<number, () => Promise<unknown> | unknown> = {};
  h.sender = {
    send: async (json) => {
      bodies.push((JSON.parse(json) as { resourceSpans: { scopeSpans: { spans: Span[] }[] }[] }).resourceSpans[0]!.scopeSpans[0]!.spans);
      await hooks[bodies.length]?.();
      return { outcome: "sent" };
    },
  };
  return {
    h,
    bodies,
    hooks,
    turn: (id: string): TurnRecord => h.store.turnsOf(DEV.userId, 10, 0).find((t) => t.turnId === id)!,
    start: (sessionsFile = false) => h.open(sessionsFile),
    ids: (from = 0) => [...new Set(bodies.slice(from).flat().map((s) => s.spanId))].sort(),
    done: () => Object.fromEntries(h.query<{ turn_id: string; langfuse_done: number; langfuse_tries: number }>(h.old, "SELECT turn_id, langfuse_done, langfuse_tries FROM device_capture_turns").map((r) => [r.turn_id, [Number(r.langfuse_done), Number(r.langfuse_tries)]])),
  };
}

/** Only turn `id` is left to send. */
const skip = (h: Rig, id: string) => h.store.setLangfuseDone(h.store.turnsOf(DEV.userId, 10, 0).find((t) => t.turnId === id)!);

describe("the store changes while a turn goes up", () => {
  it("the turn is deleted between two bodies: the export stops and marks nothing", async () => {
    const t = await uploaded([large()]);
    t.hooks[1] = () => t.h.store.deleteTurn(t.turn("t1"));
    t.start();
    await t.h.service.exportPass();
    expect(t.bodies).toHaveLength(1);
    expect(t.h.turns()).toEqual([]);
    expect(t.h.logs.filter((l) => /Langfuse (export|turn)/.test(l))).toEqual([]);
  });

  it("the turn is deleted while its first rows are read: nothing is sent", async () => {
    const t = await uploaded([large()]);
    t.start();
    const read = t.h.store.readRows.bind(t.h.store);
    let first = true;
    t.h.store.readRows = (turn, listed) => {
      if (first) (first = false, t.h.store.deleteTurn(turn));
      return read(turn, listed);
    };
    await t.h.service.exportPass();
    expect(t.bodies).toEqual([]);
  });

  it("the turn moves to the other file between two bodies", async () => {
    const whole = await uploaded([large()]);
    whole.start();
    await whole.h.service.exportPass();

    const t = await uploaded([large()]);
    t.start(true);
    t.hooks[1] = () => t.h.store.prepareMoves([t.turn("t1")]);
    await t.h.service.exportPass();
    expect(t.bodies).toEqual(whole.bodies);
    expect(t.h.query(t.h.sessions, "SELECT langfuse_done FROM device_capture_turns")).toEqual([{ langfuse_done: 1 }]);
  });

  it("both files hold the same row: it goes up once", async () => {
    const whole = await uploaded([large()]);
    whole.start();
    await whole.h.service.exportPass();

    const t = await uploaded([large()]);
    t.start(true);
    const columns = "device_id, stream_id, seq, user_id, kind, tool, ex, agent_key, pid, t, digest";
    const into = new DatabaseSync(t.h.sessions);
    for (const row of t.h.query<Record<string, string | number | null> & { body: Uint8Array }>(t.h.old, `SELECT ${columns}, body FROM device_capture_rows`)) {
      const body = await packSessionRow(await openRow(false, Buffer.from(row.body)));
      into.prepare(`INSERT INTO device_capture_rows (${columns}, body) VALUES (${columns.replace(/\w+/g, "?")}, ?)`).run(...columns.split(", ").map((c) => row[c] as string | number | null), body);
    }
    into.close();
    await t.h.service.exportPass();
    expect(t.bodies).toEqual(whole.bodies);
  });

  it("a late reply reopens the turn: it is sent again, with the same spans", async () => {
    const t = await uploaded([large()]);
    // Without `settle`: it waits for the export that waits for this answer.
    t.hooks[1] = () => t.h.service.ingest(DEV, batch(keyed([reply(6, "e4", "late")]), [], { from: 6 }), { userKey: "k", serviceId: "default" });
    t.start();
    await t.h.service.exportPass();
    await t.h.service.settle();
    await t.h.service.exportPass();
    // The first send was of the rows without the reply, so the turn went up a second time, with the reply.
    const output = (spans: Span[]) => spans.filter((s) => s.attributes.some((a) => a.key === "langfuse.observation.output"));
    expect(t.bodies.flatMap(output).map((s) => s.spanId)).toHaveLength(1);
    expect(t.ids()).toHaveLength(6);
    expect(t.done()).toEqual({ t1: [1, 0] });
  });

  it("an earlier turn of a shared socket is deleted: the export starts again from its first exchange, with the same spans", async () => {
    const socks = ["a", "b", "c"];
    const shared = await Promise.all(socks.map(() => wsFramesShared(["y".repeat(60_000), "y".repeat(60_000)], { masked: false })));
    const first = socks.flatMap((ex, i) => [wsOpenRow(1 + 2 * i, { ex, deflate: true }), wsFrameRow(2 + 2 * i, "c2s", shared[i]![0]!, { ex })]);
    // A large request beside each socket message, so that the third socket is read after the first body went up.
    const second = socks.flatMap((ex, i) => [wsFrameRow(7 + 2 * i, "c2s", shared[i]![1]!, { ex }), request(8 + 2 * i, ex, 2_500_000)]);
    const t = await uploaded([keyed(first), keyed(second)]);
    skip(t.h, "t1");
    t.hooks[1] = () => t.h.store.deleteTurn(t.turn("t1"));
    t.start();
    await t.h.service.exportPass();

    // The second try begins with the first exchange again, and its root closes it.
    const again = t.bodies.findIndex((body, i) => i > 0 && body.some((s) => s.spanId === t.bodies[0]![0]!.spanId));
    expect(again).toBeGreaterThan(0);
    expect(t.ids()).toEqual(t.ids(again));
    expect(t.ids()).toHaveLength(4);
    expect(t.done()).toEqual({ t2: [1, 0] });
    // Without the upgrade of the earlier turn the message of the third socket goes up as it was sent.
    const asSent = t.bodies.slice(again).flat().filter((s) => s.attributes.some((a) => a.key === "langfuse.observation.metadata.encoding"));
    expect(asSent.length).toBeGreaterThan(0);
  });
});

/**
 * A turn moves to the file that takes the writes only when something must change on it. Every answer and every read stays the
 * one that a single file gives, so each case runs twice: once with the switch left off, and once with the switch moving.
 */

import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openRow } from "./row-form.js";
import { AGENT, batch, DEV, exchanges, mark, rig, sha, STREAM, T0, type Rig } from "./sessions-test-support.js";
import { CopyPending, type CaptureRow } from "./store.js";
import { httpRequest, httpResponse, sse } from "./test-support.js";

const rigs: Rig[] = [];
const make = () => (rigs.push(rig()), rigs.at(-1)!);
afterEach(() => {
  for (const r of rigs.splice(0)) r.remove();
});

type Period = (h: Rig) => Promise<unknown>;

/** Rows with digests as the recorder sets them. */
const signed = (rows: CaptureRow[]) => rows.map((r) => ({ ...r, d: sha(JSON.stringify(r)) }));

/** Runs the periods with the switch off all the time, and with the switch as `flips` says, and compares what the two show. */
async function compare(periods: Period[], flips: boolean[] = periods.map((_, i) => i % 2 === 1), setUp: (h: Rig) => void = () => {}) {
  const run = async (switches: boolean[]) => {
    const h = make();
    setUp(h);
    const answers: unknown[] = [];
    for (const [i, period] of periods.entries()) {
      h.open(switches[i]!);
      answers.push(await period(h));
      await h.drain();
    }
    return { h, answers, read: await h.read() };
  };
  const one = await run(periods.map(() => false));
  const two = await run(flips);
  expect(two.answers).toEqual(one.answers);
  expect(two.read).toEqual(one.read);
  expect([...two.h.l0]).toEqual([...one.h.l0]);
  expect(two.h.turns()).toEqual(one.h.turns());
  const rows = await two.h.rows();
  expect(new Set(rows.map((r) => `${r.stream}/${r.seq}`)).size).toBe(rows.length);
  return { one: one.h, two: two.h };
}

/** Where the newest copy of a turn is, and its revision. */
function copyOf(h: Rig, turnId: string) {
  const copies = [h.old, h.sessions].flatMap((file) => h.query<{ rev: number }>(file, "SELECT rev FROM device_capture_turns WHERE turn_id = ?", turnId).map((t) => ({ file: file === h.old ? "old" : "sessions", rev: Number(t.rev) })));
  return copies.sort((a, b) => b.rev - a.rev)[0]!;
}

/** A complete turn as it is stored now, as a step of the drain holds it. */
const readTurn = (h: Rig, turnId: string) => h.store.turnsOf(DEV.userId, 1, 0, { turnId })[0]!;

/** The rows of exchanges without their replies, from `from`: an open and a request row for each. */
const asked = (from: number, count: number): CaptureRow[] => Array.from({ length: count }, (_, i) => exchanges(from + 2 * i).slice(0, 2).map((r, j) => ({ ...r, seq: from + 2 * i + j }))).flat();
/** The reply row of the exchange whose open row was number `open`, stored under number `seq`. */
const reply = (open: number, seq: number): CaptureRow => ({ ...exchanges(open)[2]!, seq });

describe("a turn that changes after the switch", () => {
  it("is built again when a late reply arrives", async () => {
    const { two } = await compare([
      async (h) => [await h.send(batch(asked(1, 1), [mark("t1", 2)])), await h.send(batch(exchanges(3), [mark("t2", 5)]))],
      (h) => h.send(batch([reply(1, 6)])),
    ]);
    expect(copyOf(two, "t1").file).toBe("sessions");
    expect(copyOf(two, "t2").file).toBe("old");
  });

  it("is built again when the rows of its gap arrive", async () => {
    const { two } = await compare([
      async (h) => {
        const out = [await h.send(batch(exchanges(1), [mark("t1", 3)]))];
        for (let i = 0; i < 10; i++) out.push(await h.send(batch(exchanges(7 + 3 * i), i === 0 ? [mark("t2", 9)] : [])));
        return out;
      },
      (h) => h.send(batch(exchanges(4))),
    ]);
    expect(copyOf(two, "t2").file).toBe("sessions");
    expect(copyOf(two, "t1").file).toBe("old");
  });

  it("gives rows to a turn whose mark arrives late", async () => {
    const { two } = await compare([
      (h) => h.send(batch(exchanges(1, 2), [mark("t2", 6)])),
      (h) => h.send({ ...batch(exchanges(7), [mark("t1", 3)]) }),
    ]);
    expect(copyOf(two, "t2").file).toBe("sessions");
    expect(copyOf(two, "t1").file).toBe("sessions");
  });

  it("takes the next turn of an agy turn with it", async () => {
    const agy = (turnId: string, endSeq: number) => ({ ...mark(turnId, endSeq), tool: "agy" as const });
    const { two } = await compare([
      async (h) => [await h.send(batch(asked(1, 1), [agy("t1", 2)])), await h.send(batch(exchanges(3), [agy("t2", 5)]))],
      (h) => h.send(batch([reply(1, 6)])),
    ]);
    expect(copyOf(two, "t1").file).toBe("sessions");
  });

  it("fills the pending call of an agy turn that is only in the history file", async () => {
    const q = (text: string) => ({ role: "user", parts: [{ text }] });
    const call = { functionCall: { name: "read", args: { path: "x" } } };
    const next = [q("read it"), { role: "model", parts: [call] }, { role: "user", parts: [{ functionResponse: { name: "read", response: { output: "content" } } }] }, q("thanks")];
    const agy = (turnId: string, endSeq: number) => ({ ...mark(turnId, endSeq), tool: "agy" as const });
    const exchange = (seq: number, ex: string, contents: unknown[], parts: unknown[]) =>
      signed([
        { seq, t: T0 + seq, kind: "req", ex, tool: "agy", agent: AGENT, pid: null, raw: httpRequest("/v1internal:streamGenerateContent", { request: { contents } }).toString("base64") },
        { seq: seq + 1, t: T0 + seq + 1, kind: "res", ex, tool: "agy", agent: AGENT, pid: null, status: 200, raw: httpResponse(200, sse({ response: { candidates: [{ content: { role: "model", parts } }] } })).toString("base64") },
      ]);
    const { two } = await compare([
      (h) => h.send(batch(exchange(1, "a1", [q("read it")], [call]), [agy("t1", 2)])),
      (h) => h.send(batch(exchange(3, "a2", next, [{ text: "welcome" }]), [agy("t2", 4)])),
    ]);
    const calls = two.query<{ item: string }>(two.sessions, "SELECT item FROM device_capture_items WHERE turn_id = 't1'").map((r) => JSON.parse(r.item)).filter((i) => i.type === "tool_call");
    expect(calls).toMatchObject([{ status: "ok", result: "content" }]);
  });

  it("builds the first timeline of a turn that is only in the history file", async () => {
    /** One build pass over a turn whose first build did not run before the restart. */
    const run = async (sessionsFile: boolean) => {
      const h = make();
      h.open(false);
      vi.spyOn(h.service, "buildTimelines").mockResolvedValue(0);
      await h.send(batch(exchanges(1), [mark("t1", 3)]));
      h.open(sessionsFile);
      // A turn that the pass does not store stays first in line and the pass has no end, so it gets the turn a few times only.
      const heads = h.store.headTurns.bind(h.store);
      let asked = 0;
      vi.spyOn(h.store, "headTurns").mockImplementation((...args) => (++asked > 10 ? [] : heads(...args)));
      await h.service.buildTimelines();
      return h;
    };
    const one = await run(false);
    const two = await run(true);
    const built = "SELECT timeline_done FROM device_capture_turns WHERE turn_id = 't1'";
    expect(two.query(two.sessions, built)).toEqual([{ timeline_done: 1 }]);
    expect(two.query(two.old, built)).toEqual([{ timeline_done: 0 }]);
    expect(two.query(two.sessions, "SELECT 1 FROM device_capture_items WHERE turn_id = 't1'")).not.toEqual([]);
    expect((await two.read()).history).toEqual((await one.read()).history);
  });

  it("leaves an open mark of the history file that ends below the stored range", async () => {
    const { two } = await compare([
      async (h) => {
        await h.send(batch(exchanges(1), [mark("t1", 3)]));
        // No write leaves such a mark behind; a later batch must not read the marks below its range in either file.
        const db = new DatabaseSync(h.old);
        db.prepare("UPDATE device_capture_turns SET complete = 0 WHERE turn_id = 't1'").run();
        db.close();
      },
      (h) => h.send(batch(exchanges(4), [mark("t2", 6)])),
    ]);
    expect(copyOf(two, "t1").file).toBe("old");
    expect(two.turns()).toMatchObject([{ turn: "t1", complete: 0 }, { turn: "t2", complete: 1 }]);
  });

  it("drops the reply of a telemetry request that is in the history file", async () => {
    const base = { ex: "tel", tool: "claude" as const, agent: AGENT, pid: null };
    const [req, res] = signed([
      { ...base, seq: 1, t: T0, kind: "req", host: "api.anthropic.com", raw: httpRequest("/api/event_logging/v2/batch", { events: [] }).toString("base64") },
      { ...base, seq: 2, t: T0 + 1, kind: "res", status: 200, raw: httpResponse(200, "{}", { type: "application/json" }).toString("base64") },
    ]);
    const { one, two } = await compare([(h) => h.send(batch([req!])), (h) => h.send(batch([res!]))]);
    const stored = async (h: Rig) => (await h.rows()).map((r) => [r.seq, r.hash]);
    expect(await stored(two)).toEqual(await stored(one));
    const [reply] = two.query<{ body: Uint8Array }>(two.sessions, "SELECT body FROM device_capture_rows WHERE seq = 2");
    expect((await openRow(true, Buffer.from(reply!.body))).kind).toBe("dropped");
  });

  it("completes a mark that was open at the switch with the rows of both files", async () => {
    const { two } = await compare([
      async (h) => [await h.send(batch(exchanges(1), [mark("t1", 3)])), await h.send(batch(exchanges(4).slice(0, 2), [mark("t2", 6)]))],
      (h) => h.send(batch(exchanges(4).slice(2))),
    ]);
    expect(copyOf(two, "t2")).toEqual({ file: "sessions", rev: 1 });
    expect(two.query(two.old, "SELECT complete FROM device_capture_turns WHERE turn_id = 't2'")).toEqual([{ complete: 0 }]);
  });

  it("moves over the copy that an earlier period left, three times", async () => {
    const { two } = await compare(
      [
        async (h) => [await h.send(batch(asked(1, 3), [mark("t1", 6)])), await h.send(batch(exchanges(7), [mark("t2", 9)]))],
        (h) => h.send(batch([reply(1, 10)])),
        (h) => h.send(batch([reply(3, 11)])),
        (h) => h.send(batch([reply(5, 12)])),
      ],
      [false, true, false, true],
      // The pipeline takes nothing, so each copy of the turn keeps unsent notices.
      (h) => (h.noticesDown = true),
    );
    expect(copyOf(two, "t1")).toMatchObject({ file: "sessions" });
    // Once the pipeline answers, each round is told once, from the current copy.
    two.noticesDown = false;
    await two.drain();
    expect(new Set(two.notices).size).toBe(two.notices.length);
    expect(two.notices.length).toBeGreaterThan(0);
  });
});

describe("a step that was waiting at the switch", () => {
  it("writes the L0 of the turns of the history file in turn order, and tells each round once", async () => {
    const { one, two } = await compare(
      [
        async (h) => {
          h.identityDown = true;
          return [await h.send(batch(exchanges(1), [mark("t1", 3)])), await h.send(batch(exchanges(4), [mark("t2", 6)]))];
        },
        async (h) => {
          h.identityDown = false;
          return h.send(batch(exchanges(7), [mark("t3", 9)]));
        },
      ],
      [false, true],
    );
    expect(two.notices).toEqual(one.notices);
    expect(two.notices).toHaveLength(3);
    expect(copyOf(two, "t1").file).toBe("sessions");
  });

  it("sends each turn to Langfuse once, the turns of the history file first", async () => {
    const sent: Record<string, string[]> = {};
    const up = new WeakSet<Rig>();
    const { one, two } = await compare(
      [
        (h) => h.send(batch(exchanges(1), [mark("t1", 3)])),
        async (h) => {
          up.add(h);
          h.now = T0 + 3_600_000;
          // A session of its own, so that the two turns do not share a body.
          return h.send(batch(exchanges(4), [{ ...mark("t2", 6), session_id: "session-2" }]));
        },
      ],
      [false, true],
      (h) => {
        sent[h.dir] = [];
        h.sender = { send: async (json) => (up.has(h) ? (sent[h.dir]!.push(json), { outcome: "sent" }) : { outcome: "down" }) };
      },
    );
    expect(copyOf(two, "t1").file).toBe("sessions");
    expect(sent[two.dir]).toEqual(sent[one.dir]);
    expect(sent[two.dir]!.length).toBeGreaterThanOrEqual(2);
  });

  it("counts a try and waits when the connection breaks for a turn of the history file", async () => {
    const h = make();
    h.open(false);
    await h.send(batch(exchanges(1), [mark("t1", 3)]));
    h.sender = { send: async () => ({ outcome: "broken", error: "reset" }) };
    h.open(true);
    // An upload starts the export pass; this one adds no turn.
    await h.send(batch(exchanges(4)));
    const [turn] = h.query<{ tries: number; next: number }>(h.sessions, "SELECT langfuse_tries AS tries, langfuse_next_at AS next FROM device_capture_turns WHERE turn_id = 't1'");
    expect(Number(turn!.tries)).toBe(1);
    expect(Number(turn!.next)).toBeGreaterThan(h.now);
  });

  it("marks nothing for a turn that was read before the reply that opened it again", async () => {
    const h = make();
    h.open(false);
    await h.send(batch(asked(1, 1), [mark("t1", 2)]));
    h.open(true);
    const before = readTurn(h, "t1");
    await h.send(batch([reply(1, 3)]));
    await h.store.prepareMoves([before]);
    h.store.setLangfuseDone(before);
    const after = h.store.turnOfKey(before)!;
    expect(h.query(h.sessions, "SELECT langfuse_done FROM device_capture_turns WHERE turn_id = 't1'")).toEqual([{ langfuse_done: 0 }]);
    h.store.setLangfuseDone(after);
    expect(h.query(h.sessions, "SELECT langfuse_done FROM device_capture_turns WHERE turn_id = 't1'")).toEqual([{ langfuse_done: 1 }]);
  });
});

describe("a write that meets a turn that was not copied", () => {
  it("stores nothing, and the next try of the upload stores once", async () => {
    const h = make();
    h.open(false);
    await h.send(batch(asked(1, 1), [mark("t1", 2)]));
    h.open(true);
    // As if the look ahead of the write had missed the turn.
    vi.spyOn(h.store, "movesOfBatch").mockReturnValue([]);
    const late = batch([reply(1, 3)]);
    expect((await h.send(late)).status).toBe(500);
    expect((await h.rows()).map((r) => r.seq)).toEqual([1, 2]);
    expect((await h.send(late)).status).toBe(200);
    expect((await h.rows()).map((r) => r.seq)).toEqual([1, 2, 3]);
    expect(copyOf(h, "t1").file).toBe("sessions");
  });
});

describe("a turn whose source changes after its rows were copied", () => {
  it("is not moved until the rows are copied again", async () => {
    const h = make();
    h.open(false);
    await h.send(batch(exchanges(1), [mark("t1", 3)]));
    h.open(true);
    const read = readTurn(h, "t1");
    await h.store.prepareMoves([read]);
    // Another writer of the history file: the turn gets one more item and a higher revision.
    const db = new DatabaseSync(h.old);
    db.exec(`INSERT INTO device_capture_items (device_id, stream_id, turn_id, idx, item) SELECT device_id, stream_id, turn_id, 99, 'late' FROM device_capture_items WHERE turn_id = 't1' LIMIT 1;
      UPDATE device_capture_turns SET rev = rev + 1 WHERE turn_id = 't1'`);
    db.close();
    const items = (file: string) => h.query(file, "SELECT idx, item FROM device_capture_items WHERE turn_id = 't1' ORDER BY idx");

    expect(() => h.store.setLangfuseDone(read)).toThrow(CopyPending);
    expect(copyOf(h, "t1").file).toBe("old");

    const again = readTurn(h, "t1");
    await h.store.prepareMoves([again]);
    h.store.setLangfuseDone(again);
    expect(copyOf(h, "t1").file).toBe("sessions");
    expect(items(h.sessions)).toEqual(items(h.old));
    expect(h.query(h.sessions, "SELECT langfuse_done FROM device_capture_turns WHERE turn_id = 't1'")).toEqual([{ langfuse_done: 1 }]);
  });
});

describe("the copy ahead of a write that moves many turns", () => {
  it("takes them together, not one transaction for each turn", async () => {
    const h = make();
    h.open(false);
    await h.send(batch(exchanges(1, 40), Array.from({ length: 40 }, (_, i) => mark(`t${i}`, 3 * i + 3))));
    h.open(true);
    const db = h.store.connection();
    const exec = vi.spyOn(db, "exec");
    await h.store.prepareMoves(Array.from({ length: 40 }, (_, i) => ({ deviceId: DEV.deviceId, streamId: STREAM, turnId: `t${i}` })));
    expect(exec.mock.calls.filter(([sql]) => sql.startsWith("BEGIN"))).toHaveLength(1);
    expect(h.query(h.sessions, "SELECT 1 FROM device_capture_batches WHERE device_id = ? AND to_seq = 100", `copy-turn:${DEV.deviceId}`)).toHaveLength(40);
  });
});

/** Gives every column of a capture table in `file` a value of its own, except the columns that name the row. */
function fillColumns(file: string, table: string, keep: string[]): void {
  const db = new DatabaseSync(file);
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string; type: string }[];
  for (const [i, c] of columns.entries()) {
    if (keep.includes(c.name)) continue;
    const value = c.type === "INTEGER" ? 1000 + i : c.type === "BLOB" ? Buffer.from(`${c.name}-value`) : `${c.name}-value`;
    db.prepare(`UPDATE ${table} SET ${c.name} = ?`).run(value);
  }
  db.close();
}

describe("a copy into the file that takes the writes", () => {
  // A column that a copy does not name arrives empty. Every column has a value here, so a column that is added later is checked too.
  it("keeps every column of a turn, its items, links and notices, and of the gaps and pieces of its stream", async () => {
    const h = make();
    h.open(false);
    await h.send(batch(exchanges(1), [mark("t1", 3)]));
    h.close();
    const db = new DatabaseSync(h.old);
    const who = `'${DEV.deviceId}', '${STREAM}'`;
    db.exec(`DELETE FROM device_capture_items; DELETE FROM device_capture_turn_l0; DELETE FROM device_capture_l1_outbox;
      DELETE FROM device_capture_gaps; DELETE FROM device_capture_pieces;
      INSERT INTO device_capture_items (device_id, stream_id, turn_id, idx, item) VALUES (${who}, 't1', 0, 'x');
      INSERT INTO device_capture_turn_l0 (device_id, stream_id, turn_id, l0_id) VALUES (${who}, 't1', 'l');
      INSERT INTO device_capture_l1_outbox (device_id, stream_id, turn_id, round_total, rounds, team_id, agent_id) VALUES (${who}, 't1', 1, 1, 'team', 'agent');
      INSERT INTO device_capture_gaps (device_id, stream_id, kind, from_seq, to_seq, turn_id, state, reason, first_seen_at) VALUES (${who}, 'row', 90, 91, '', 'pending', 'not_received', 1);
      INSERT INTO device_capture_pieces (device_id, stream_id, piece_id, kind, start_seq, end_seq, payload, received_at) VALUES (${who}, 'p', 'batch', 92, 93, x'00', 1)`);
    db.close();
    const key = ["device_id", "stream_id", "turn_id"];
    fillColumns(h.old, "device_capture_turns", [...key, "rev"]);
    fillColumns(h.old, "device_capture_items", key);
    fillColumns(h.old, "device_capture_turn_l0", key);
    // An unsent notice is the one that moves, and a pending gap the one that is taken over.
    fillColumns(h.old, "device_capture_l1_outbox", [...key, "sent"]);
    fillColumns(h.old, "device_capture_gaps", ["device_id", "stream_id", "state"]);
    fillColumns(h.old, "device_capture_pieces", ["device_id", "stream_id"]);
    const all = (file: string, table: string) => h.query(file, `SELECT * FROM ${table}`);
    const before = Object.fromEntries(["turns", "items", "turn_l0", "l1_outbox", "gaps", "pieces"].map((t) => [t, all(h.old, `device_capture_${t}`)]));

    h.open(true);
    await h.store.takeOver(DEV.deviceId, STREAM, DEV.userId);
    const notice = { deviceId: DEV.deviceId, streamId: STREAM, turnId: "t1", roundTotal: (before.l1_outbox![0] as { round_total: number }).round_total } as never;
    await h.store.prepareMoves([notice]);
    h.store.markNoticeSent(notice);

    const rev = Number((before.turns![0] as { rev: number }).rev);
    expect(all(h.sessions, "device_capture_turns")).toEqual([{ ...before.turns![0]!, rev: rev + 1 }]);
    expect(all(h.sessions, "device_capture_l1_outbox")).toEqual([{ ...before.l1_outbox![0]!, sent: 1 }]);
    for (const t of ["items", "turn_l0", "gaps", "pieces"]) expect(all(h.sessions, `device_capture_${t}`), t).toEqual(before[t]);
  });
});

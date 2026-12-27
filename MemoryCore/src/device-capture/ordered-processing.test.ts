/**
 * Processing after the store, per stream and in turn order: timeline, task, L0, the L1 notice and Langfuse each follow
 * `(end_seq, ended_at, turn_id)`. A blocked head holds its own stream only, and the block shows in a table and in the log.
 */

import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LocalStateBackend } from "../core/state/local-backend.js";
import { DeviceCaptureService, type CaptureBatch, type CaptureRow, type CaptureTurnMark } from "./service.js";
import type { SendOutcome } from "./langfuse-export.js";
import { DeviceCaptureStore } from "./store.js";
import { captureFrame, claudeExchangeRows, oneTeam } from "./test-support.js";

const T0 = Date.parse("2026-12-09T04:00:00Z");
const HOUR = 3_600_000;
const DEV = { deviceId: "dev-a", userId: "user-a" };
const CALLER = { userKey: "k", serviceId: "default" };

const dirs: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const withDigest = <T extends object>(o: T): T & { d: string } => ({ ...o, d: sha(JSON.stringify(o)) });

/** A body as one body for each of its turns: a body can hold the turns of a batch. The first span of each is its root. */
const turnsOfBody = (json: string): { turn: string; json: string }[] => {
  const body = JSON.parse(json);
  const spans = body.resourceSpans[0].scopeSpans[0].spans as { traceId: string; attributes: { key: string; value: { stringValue: string } }[] }[];
  return [...new Set(spans.map((s) => s.traceId))].map((trace) => {
    const own = spans.filter((s) => s.traceId === trace);
    body.resourceSpans[0].scopeSpans[0].spans = own;
    return { turn: own[0]!.attributes.find((a) => a.key === "langfuse.trace.metadata.turnId")!.value.stringValue, json: JSON.stringify(body) };
  });
};
const spansOf = (json: string) => JSON.parse(json).resourceSpans[0].scopeSpans[0].spans.slice(1) as { spanId: string }[];

interface Opts {
  /** Throws for an L0 write whose texts it names: the head of the stream blocks. */
  failL0?: (texts: string[]) => boolean;
  identity?: () => boolean;
  langfuse?: (turn: string) => SendOutcome;
  afterL0?: (n: { key: string; rounds: number }) => Promise<void>;
}

function setup(over: Opts = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "op-"));
  dirs.push(dir);
  const file = path.join(dir, "metadata.db");
  const h = {
    file,
    opts: over,
    clock: { now: T0 + HOUR },
    /** Every L0 write, in the order the sink saw it. */
    writes: [] as string[],
    deleted: [] as string[],
    l0: new Map<string, string>(),
    /** The keys the notices carried, in the order they were sent. */
    keys: [] as string[],
    /** The turns sent to Langfuse, in order, with their bodies. */
    sent: [] as { turn: string; json: string }[],
    logs: [] as string[],
    store: undefined as unknown as DeviceCaptureStore,
    service: undefined as unknown as DeviceCaptureService,
    open(): void {
      h.store = new DeviceCaptureStore(file);
      h.store.init();
      h.service = new DeviceCaptureService({
        store: h.store,
        sink: {
          upsert: async (records) => {
            const texts = records.map((r) => r.messageText);
            if (h.opts.failL0?.(texts)) throw new Error("store down");
            for (const r of records) (h.writes.push(r.messageText), h.l0.set(r.id, r.messageText));
          },
          deleteIds: async (ids) => void ids.forEach((id) => (h.deleted.push(id), h.l0.delete(id))),
        },
        resolveIdentity: async () => (h.opts.identity?.() === false ? { teamId: null, identity: null, reason: "no_team" } : { teamId: "team-1", identity: { teamId: "team-1", agentId: "agent-1", taskId: "default" }, reason: null }),
        afterL0: async (n) => {
          h.keys.push(n.key);
          await h.opts.afterL0?.(n);
        },
        now: () => h.clock.now,
        log: { info: (m) => h.logs.push(m), warn: (m) => h.logs.push(m) },
        langfuseTeams: oneTeam({
          send: async (json) => {
            const turns = turnsOfBody(json);
            const out = h.opts.langfuse?.(turns[0]!.turn) ?? { outcome: "sent" as const };
            if (out.outcome === "sent") h.sent.push(...turns);
            return out;
          },
        }),
      });
    },
    close(): void {
      h.service.stop();
      h.store.close();
    },
    query: <T>(sql: string, ...args: (string | number)[]): T[] => {
      const db = new DatabaseSync(file, { readOnly: true });
      try {
        return db.prepare(sql).all(...args) as T[];
      } finally {
        db.close();
      }
    },
    blocks: () => h.query<{ stream_id: string; step: string; turn_id: string; tries: number }>("SELECT stream_id, step, turn_id, tries FROM device_capture_blocks ORDER BY stream_id, step"),
  };
  h.open();
  return h;
}
type H = ReturnType<typeof setup>;

/** One exchange (3 queue numbers from `seq`), as the rows of agent `agent`. */
const ex = (seq: number, agent: string, q: string, a: string): CaptureRow[] => claudeExchangeRows(seq, agent, q, a, T0 + seq * 1000) as CaptureRow[];
const markOf = (turn: string, agent: string, end: number, o: Partial<CaptureTurnMark> = {}): CaptureTurnMark => ({
  turn_id: turn, session_id: `sess-${agent}`, tool: "claude", key: { agent, pid: null }, end_seq: end, ended_at: T0 + end * 1000, injected: null, ...o,
});
const batch = (id: string, stream: string, from: number, to: number, rows: CaptureRow[], turns: CaptureTurnMark[] = []): CaptureBatch => ({ batch_id: id, stream_id: stream, from_seq: from, to_seq: to, rows, turns });

/** Stream `stream` with `n` turns, each one exchange: turn `i` asks `${stream}-q${i}`. Uploaded as one batch. */
function turns(h: H, stream: string, n: number, agent = "ag1") {
  const rows: CaptureRow[] = [];
  const marks: CaptureTurnMark[] = [];
  for (let i = 1; i <= n; i++) {
    rows.push(...ex(3 * i - 2, agent, `${stream}-q${i}`, `${stream}-a${i}`));
    marks.push(markOf(`${stream}-t${i}`, agent, 3 * i));
  }
  return h.service.ingest(DEV, batch(`${stream}-b`, stream, 1, 3 * n, rows, marks));
}
const settled = async (h: H, uploads: Promise<unknown>[]) => {
  await Promise.all(uploads);
  await h.service.settle();
};
const order = (texts: string[], stream: string) => texts.filter((t) => t.startsWith(`${stream}-`));

describe("ordered processing of a stream", () => {
  it("a stream whose head is blocked waits while another stream of the same device goes on, and then catches up in order", async () => {
    const h = setup({ failL0: (t) => t.some((x) => x.startsWith("A-")) });
    await settled(h, [turns(h, "A", 3), turns(h, "B", 3)]);
    expect(order(h.writes, "A")).toEqual([]);
    expect(order(h.writes, "B")).toEqual(["B-q1", "B-a1", "B-q2", "B-a2", "B-q3", "B-a3"]);
    expect(h.keys.filter((k) => k.includes(":B:"))).toEqual(["capture:dev-a:B:B-t1:1", "capture:dev-a:B:B-t2:1", "capture:dev-a:B:B-t3:1"]);
    expect(h.keys.filter((k) => k.includes(":A:"))).toEqual([]);
    // Langfuse is its own step: it does not wait for the L0 of the stream.
    expect(h.sent.filter((s) => s.turn.startsWith("A-")).map((s) => s.turn)).toEqual(["A-t1", "A-t2", "A-t3"]);
    expect(h.blocks()).toEqual([{ stream_id: "A", step: "l0", turn_id: "A-t1", tries: expect.any(Number) }]);
    h.opts.failL0 = undefined;
    await h.service.retryPending();
    expect(order(h.writes, "A")).toEqual(["A-q1", "A-a1", "A-q2", "A-a2", "A-q3", "A-a3"]);
    expect(h.blocks()).toEqual([]);
    h.close();
  });

  it("ready turns behind a blocked head wait, then run in end_seq order once the head is free", async () => {
    const h = setup({ failL0: (t) => t.includes("S-q1") });
    await settled(h, [turns(h, "S", 4)]);
    expect(h.writes).toEqual([]);
    expect(h.keys).toEqual([]);
    expect(h.query("SELECT turn_id FROM device_capture_turns WHERE l0_done = 1")).toEqual([]);
    h.opts.failL0 = undefined;
    await h.service.retryPending();
    expect(h.writes).toEqual(["S-q1", "S-a1", "S-q2", "S-a2", "S-q3", "S-a3", "S-q4", "S-a4"]);
    expect(h.keys).toEqual([1, 2, 3, 4].map((i) => `capture:dev-a:S:S-t${i}:1`));
    h.close();
  });

  it("the head stays blocked for 48 hours, the block row stays, and the log names it once an hour", async () => {
    const h = setup({ failL0: () => true });
    await settled(h, [turns(h, "S", 2)]);
    for (let i = 0; i < 48 * 12; i++) {
      h.clock.now += HOUR / 12;
      await h.service.retryPending();
    }
    expect(h.writes).toEqual([]);
    expect(h.blocks()).toHaveLength(1);
    expect(h.blocks()[0]).toMatchObject({ step: "l0", turn_id: "S-t1" });
    const lines = h.logs.filter((l) => l.startsWith("device-capture: stream blocked") && l.includes("step=l0"));
    expect(lines.length).toBeGreaterThanOrEqual(48);
    expect(lines.length).toBeLessThanOrEqual(50);
    expect(lines[0]).toMatch(/device=dev-a stream=S turn=S-t1 step=l0 since=\S+ tries=\d+ reason=/);
    expect(h.store.blockCount()).toBe(1);
    h.close();
  });

  it("L0 rows, notices and Langfuse sends follow end_seq, and equal end_seq and ended_at fall back to the turn id", async () => {
    const h = setup();
    // Two agents end at the same number and the same time; the marks arrive with the larger turn id first.
    const rows = [...ex(1, "ag1", "one", "a-one"), ...ex(4, "ag2", "two", "a-two")];
    const tie = { ended_at: T0 + 9_000 };
    await settled(h, [h.service.ingest(DEV, batch("b", "S", 1, 6, rows, [markOf("tb", "ag2", 6, tie), markOf("ta", "ag1", 6, tie)]))]);
    expect(h.writes).toEqual(["one", "a-one", "two", "a-two"]);
    expect(h.keys).toEqual(["capture:dev-a:S:ta:1", "capture:dev-a:S:tb:1"]);
    expect(h.sent.map((s) => s.turn)).toEqual(["ta", "tb"]);
    h.close();
  });

  it("a notice crashed after the pipeline counted it is sent again under the same key and counts once, also after a restart", async () => {
    const counted = new Map<string, number>();
    let crash = true;
    const h = setup({
      afterL0: async (n) => {
        if (!counted.has(n.key)) counted.set(n.key, n.rounds);
        if (crash) throw new Error("crash after the count");
      },
    });
    await settled(h, [turns(h, "S", 1)]);
    expect([...counted.values()]).toEqual([1]);
    expect(h.query("SELECT sent FROM device_capture_l1_outbox")).toEqual([{ sent: 0 }]);
    // Core restarts: the notice is in the file, the memory is empty.
    h.close();
    crash = false;
    h.open();
    await h.service.retryPending();
    expect(h.keys).toEqual(["capture:dev-a:S:S-t1:1", "capture:dev-a:S:S-t1:1"]);
    expect([...counted.values()].reduce((a, b) => a + b, 0)).toBe(1);
    expect(h.query("SELECT sent FROM device_capture_l1_outbox")).toEqual([{ sent: 1 }]);
    await h.service.retryPending();
    expect(h.keys).toHaveLength(2);
    h.close();
  });

  it("the state backend counts a repeated idempotency key once, and a call without a key as before", async () => {
    const backend = new LocalStateBackend();
    const call = (key?: string) =>
      backend.captureAtomic({
        instanceId: "i", sessionId: "s", threshold: 100, fireAtMs: Date.now() + 1000, timerMember: "m", nowMs: Date.now(), rounds: 2, idempotencyKey: key,
        taskPayload: { id: "t", type: "L1", instanceId: "i", sessionId: "s", priority: 0, data: {}, createdAt: Date.now() },
      });
    expect(await call("k1")).toMatchObject({ conversationCount: 2 });
    expect(await call("k1")).toMatchObject({ conversationCount: 2, duplicate: true });
    expect(await call("k2")).toMatchObject({ conversationCount: 4 });
    expect(await call()).toMatchObject({ conversationCount: 6 });
    expect(await call()).toMatchObject({ conversationCount: 8 });
    await backend.destroy();
  });

  it("a late reply reopens its turn: a later turn that is not done waits for it, and a turn that is done is not written again", async () => {
    const h = setup();
    // t0 is one exchange; t1 has its request only; the reply of t1 arrives with the next batch, which also ends t2.
    const x1 = ex(4, "ag1", "question one", "answer one");
    await settled(h, [h.service.ingest(DEV, batch("b1", "S", 1, 5, [...ex(1, "ag1", "question zero", "answer zero"), x1[0]!, x1[1]!], [markOf("t0", "ag1", 3), markOf("t1", "ag1", 5)]))]);
    expect(h.writes).toEqual(["question zero", "answer zero", "question one"]);
    h.opts.failL0 = (t) => t.includes("question one");
    await settled(h, [h.service.ingest(DEV, batch("b2", "S", 6, 9, [x1[2]!, ...ex(7, "ag1", "question two", "answer two")], [markOf("t2", "ag1", 9)]))]);
    // t1 is rebuilt with its reply and cannot be written; t2 is later and not done, so it waits.
    expect(h.writes).not.toContain("question two");
    expect(h.blocks()).toMatchObject([{ step: "l0", turn_id: "t1" }]);
    h.opts.failL0 = undefined;
    await h.service.retryPending();
    expect(h.writes.slice(3)).toEqual(["question one", "answer one", "question two", "answer two"]);
    expect(h.writes.filter((t) => t === "question zero")).toHaveLength(1);
    expect(h.keys).toEqual(["capture:dev-a:S:t0:1", "capture:dev-a:S:t1:1", "capture:dev-a:S:t2:1"]);
    h.close();
  });

  it("more than 200 blocked streams do not hide a ready stream", async () => {
    const h = setup({ failL0: (t) => !t.some((x) => x.startsWith("zz-")) });
    const uploads: Promise<unknown>[] = [];
    for (let i = 0; i < 205; i++) uploads.push(turns(h, `blocked-${String(i).padStart(3, "0")}`, 1));
    uploads.push(turns(h, "zz-ready", 1));
    await settled(h, uploads);
    expect(order(h.writes, "zz-ready")).toEqual(["zz-ready-q1", "zz-ready-a1"]);
    expect(h.store.blockCount()).toBe(205);
    h.close();
  }, 60_000);

  it("a backlog behind a block is finished by the 60 second tick with no more uploads", async () => {
    let known = false;
    const h = setup({ identity: () => known });
    await settled(h, [turns(h, "S", 30)]);
    expect(h.writes).toEqual([]);
    known = true;
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    h.service.startRetention();
    await vi.advanceTimersByTimeAsync(60_000);
    // The turns are written one by one and counted by a later step of the same tick, which can take longer than 1 second.
    await vi.waitFor(() => {
      expect(h.l0.size).toBe(60);
      expect(h.keys).toHaveLength(30);
      expect(h.store.blockCount()).toBe(0);
    }, { timeout: 30_000 });
    h.close();
  }, 60_000);
});

describe("Langfuse in order", () => {
  it("a turn that Langfuse could not take holds the stream, and the turns go out in order when it is back", async () => {
    let up = false;
    const h = setup({ langfuse: () => (up ? { outcome: "sent" } : { outcome: "transient", status: 503 }) });
    await settled(h, [turns(h, "S", 3)]);
    expect(h.sent).toEqual([]);
    expect(h.blocks()).toMatchObject([{ step: "langfuse", turn_id: "S-t1" }]);
    up = true;
    h.clock.now += 3 * 60_000;
    await h.service.exportPass();
    expect(h.sent.map((s) => s.turn)).toEqual(["S-t1", "S-t2", "S-t3"]);
    expect(h.blocks()).toEqual([]);
    h.close();
  });

  it("five permanent refusals end the turn as failed, and the stream goes on", async () => {
    const h = setup({ langfuse: (turn) => (turn === "S-t1" ? { outcome: "permanent", status: 413 } : { outcome: "sent" }) });
    await settled(h, [turns(h, "S", 2)]);
    for (let i = 0; i < 6; i++) await h.service.exportPass();
    expect(h.query("SELECT turn_id, langfuse_failed AS failed, langfuse_done AS done FROM device_capture_turns ORDER BY turn_id")).toEqual([
      { turn_id: "S-t1", failed: 1, done: 0 },
      { turn_id: "S-t2", failed: 0, done: 1 },
    ]);
    expect(h.sent.map((s) => s.turn)).toEqual(["S-t2"]);
    expect(h.blocks()).toEqual([]);
    h.close();
  });
});

describe("a fill after processing past a hole", () => {
  const frame = (b: CaptureBatch) => captureFrame(1, String(Math.random()).slice(2).padEnd(32, "0").slice(0, 32), b);
  const send = async (h: H, b: CaptureBatch) => {
    await h.service.receiveFrame(DEV, frame(b), CALLER);
    await h.service.settle();
  };
  const dig = (b: CaptureBatch): CaptureBatch => ({ ...b, rows: b.rows.map(withDigest), turns: b.turns.map(withDigest) });

  it("rebuilds the turn with the filled exchange: no stale L0 row, spans keep their ids, and the notice adds only the new round", async () => {
    const h = setup();
    // Exchange 1 is turn t1; exchanges 2 and 3 are one turn t23. Exchange 2 (numbers 4 to 6) is missing until the end.
    await send(h, dig(batch("b1", "S", 1, 3, ex(1, "ag1", "q1", "a1"), [markOf("t1", "ag1", 3)])));
    await send(h, dig(batch("b3", "S", 7, 9, ex(7, "ag1", "q3", "a3"), [markOf("t23", "ag1", 9)])));
    for (let i = 4; i <= 12; i++) await send(h, dig(batch(`p${i}`, "S", 3 * i - 2, 3 * i, ex(3 * i - 2, "ag1", `p${i}`, `r${i}`), [markOf(`tp${i}`, "ag1", 3 * i)])));
    expect([...h.l0.values()].sort()).toEqual(expect.arrayContaining(["q3", "a3"]));
    expect([...h.l0.values()]).not.toContain("q2");
    const before = h.sent.filter((s) => s.turn === "t23").at(-1)!;
    expect(spansOf(before.json)).toHaveLength(1);

    await send(h, dig(batch("b2", "S", 4, 6, ex(4, "ag1", "q2", "a2"))));
    const mine = [...h.l0.entries()].filter(([id]) => h.query<{ l0_id: string }>("SELECT l0_id FROM device_capture_turn_l0 WHERE turn_id = 't23'").some((r) => r.l0_id === id)).map(([, t]) => t);
    expect(mine).toEqual(["q2", "a2", "q3", "a3"]);
    const after = h.sent.filter((s) => s.turn === "t23").at(-1)!;
    expect(spansOf(after.json)).toHaveLength(2);
    expect(spansOf(after.json).map((s) => s.spanId)).toContain(spansOf(before.json)[0]!.spanId);
    expect(h.keys.filter((k) => k.includes(":t23:"))).toEqual(["capture:dev-a:S:t23:1", "capture:dev-a:S:t23:2"]);
    h.close();
  });

  it("a rewrite that holds fewer messages deletes the L0 rows and links of the old write that the new one lacks", async () => {
    const h = setup();
    await settled(h, [turns(h, "S", 1)]);
    expect([...h.l0.values()].sort()).toEqual(["S-a1", "S-q1"]);
    const [turn] = h.store.turnsOf("user-a", 10, 0);
    // The timeline now reads as one message: the second id is stale. The turn is reopened as a fill would.
    h.store.setTimeline(turn!, [{ id: "i0", type: "user_message", ts: 1, text: "only" }] as never);
    const db = new DatabaseSync(h.file);
    db.exec("UPDATE device_capture_turns SET l0_done = 0, rev = rev + 1");
    db.close();
    h.close();
    h.open();
    await h.service.retryPending();
    expect([...h.l0.values()]).toEqual(["only"]);
    expect(h.deleted).toHaveLength(1);
    expect(h.query("SELECT l0_id FROM device_capture_turn_l0")).toHaveLength(1);
    h.close();
  });

  it("a buffered batch that differs from rows stored meanwhile is dropped as a visible pending gap, and later pieces go on", async () => {
    const h = setup();
    await send(h, dig(batch("b1", "S", 1, 3, ex(1, "ag1", "q1", "a1"), [markOf("t1", "ag1", 3)])));
    // Numbers 7 to 9 wait as a piece; then a batch that reaches number 8 stores its own numbers 7 and 8.
    await send(h, dig(batch("waits", "S", 7, 9, ex(7, "ag1", "qx", "ax"))));
    expect(h.store.pieceState("dev-a", "S").count).toBe(1);
    await send(h, dig(batch("overlap", "S", 4, 8, [...ex(4, "ag1", "q2", "a2"), ...ex(7, "ag1", "qy", "ay").slice(0, 2)])));
    const gaps = h.query<{ kind: string; from_seq: number; to_seq: number; state: string; reason: string }>("SELECT kind, from_seq, to_seq, state, reason FROM device_capture_gaps ORDER BY kind, from_seq");
    expect(gaps).toContainEqual({ kind: "row", from_seq: 9, to_seq: 9, state: "pending", reason: "conflict" });
    expect(h.store.pieceState("dev-a", "S").count).toBe(0);
    expect(h.store.cursors("dev-a", "S")).toEqual({ through: 9, stored: 8 });
    await send(h, dig(batch("next", "S", 10, 12, ex(10, "ag1", "q4", "a4"), [markOf("t4", "ag1", 12)])));
    expect(h.store.cursors("dev-a", "S").through).toBe(12);
    h.close();
  });
});

describe("retention of the gap and piece rows", () => {
  it("removes closed gap items and old pieces after the cutoff and keeps a pending gap", async () => {
    const h = setup();
    const db = new DatabaseSync(h.file);
    const gap = db.prepare("INSERT INTO device_capture_gaps (device_id, stream_id, kind, from_seq, to_seq, turn_id, state, reason, first_seen_at, closed_at) VALUES ('d', 's', 'row', ?, ?, '', ?, 'r', 1, ?)");
    gap.run(1, 2, "missing", 5);
    gap.run(3, 4, "filled", 5);
    gap.run(5, 6, "pending", null);
    db.prepare("INSERT INTO device_capture_pieces (device_id, stream_id, piece_id, kind, start_seq, end_seq, payload, received_at) VALUES ('d', 's', 'p', 'batch', 9, 9, 1, 5)").run();
    db.close();
    h.store.deleteGapsAndPiecesBefore(100);
    expect(h.query("SELECT from_seq FROM device_capture_gaps")).toEqual([{ from_seq: 5 }]);
    expect(h.query("SELECT 1 FROM device_capture_pieces")).toEqual([]);
    h.close();
  });
});

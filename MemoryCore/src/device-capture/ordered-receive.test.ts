/**
 * The receive side of the capture channel: pieces that arrive out of order are stored and processed in order, a hole is named at
 * the 5th piece behind it and processed past at the 10th, and a payload that is gone from the buffer is asked for again.
 * These tests call `receiveFrame` as the device channel does, with real frames and a real SQLite file.
 */

import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryCaptureBuffer, RedisCaptureBuffer, pieceKey, type CaptureBuffer } from "./capture-buffer.js";
import { DeviceCaptureService, type CaptureBatch, type CapturePart, type CaptureResult, type CaptureRow, type CaptureTurnMark } from "./service.js";
import { DeviceCaptureStore } from "./store.js";
import { READ_ALL } from "./read-access.js";
import { FakeRedis, captureFrame, claudeExchangeRows, oneTeam } from "./test-support.js";

const T0 = Date.parse("2026-12-09T04:00:00Z");
const DEV = { deviceId: "dev-a", userId: "user-a" };
const CALLER = { userKey: "test-key", serviceId: "default" };

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const withDigest = <T extends object>(o: T): T & { d: string } => ({ ...o, d: sha(JSON.stringify(o)) });

let counter = 0;
const nextId = () => String(++counter).padStart(32, "0");

/** The batch of exchange `i`: queue numbers 3i-2 to 3i, and the mark that ends its turn at 3i. */
function E(i: number, agent = "ag1", question = `q${i}`): CaptureBatch {
  const rows = (claudeExchangeRows(3 * i - 2, agent, question, `a${i}`, T0 + i * 1000) as CaptureRow[]).map(withDigest);
  const mark = withDigest<CaptureTurnMark>({ turn_id: `t${i}`, session_id: `sess-${agent}`, tool: "claude", key: { agent, pid: null }, end_seq: 3 * i, ended_at: T0 + i * 1000 + 10, injected: null });
  return { batch_id: `b${i}`, stream_id: "s1", from_seq: 3 * i - 2, to_seq: 3 * i, rows, turns: [mark] };
}

const markOf = (turnId: string, endSeq: number, o: Partial<CaptureTurnMark> = {}): CaptureTurnMark =>
  withDigest<CaptureTurnMark>({ turn_id: turnId, session_id: "sess-ag1", tool: "claude", key: { agent: "ag1", pid: null }, end_seq: endSeq, ended_at: T0 + endSeq * 1000, injected: null, ...o });

const marksOnly = (id: string, cursor: number, marks: CaptureTurnMark[]): CaptureBatch => ({ batch_id: id, stream_id: "s1", from_seq: cursor, to_seq: cursor, rows: [], turns: marks });

const plain = (seq: number): CaptureRow => withDigest({ seq, t: T0 + seq, kind: "open", ex: `x${seq}`, tool: "claude" as const, agent: "ag1" });

type Data = { ack: boolean; batch_id: string; duplicate: boolean; stored_through: number; through: number; gaps: { from: number; to: number }[]; buffered: number; resend: { from: number; to: number }[]; missing?: { from: number; to: number }[] };
type Reply = Omit<CaptureResult, "data"> & { data: Data & Record<string, unknown> };

function open(file: string, buffer: CaptureBuffer, texts: string[], logs: string[], sent: string[]) {
  const store = new DeviceCaptureStore(file);
  store.init();
  const service = new DeviceCaptureService({
    store,
    sink: {
      upsert: async (records) => void records.forEach((r) => texts.push(r.messageText)),
      deleteIds: async () => undefined,
    },
    resolveIdentity: async () => ({ teamId: "team-1", identity: { teamId: "team-1", agentId: "agent-1", taskId: "default" }, reason: null }),
    now: () => T0 + 3_600_000,
    log: { info: (m) => logs.push(m), warn: (m) => logs.push(m) },
    buffer,
    langfuseTeams: oneTeam({ send: async (json) => (sent.push(json), { outcome: "sent" as const }) }),
  });
  return { store, service };
}

function setup(buffer: CaptureBuffer = new MemoryCaptureBuffer()) {
  const dir = mkdtempSync(path.join(tmpdir(), "oc-"));
  dirs.push(dir);
  const file = path.join(dir, "metadata.db");
  const texts: string[] = [];
  const logs: string[] = [];
  const sent: string[] = [];
  const h = {
    file, texts, logs, buffer, sent,
    ...open(file, buffer, texts, logs, sent),
    /** A restart of Core: the same files and the same buffer, new objects and an empty memory. */
    restart(): void {
      h.store.close();
      Object.assign(h, open(file, buffer, texts, logs, sent));
    },
    db: () => new DatabaseSync(file, { readOnly: true }),
    frame: (kind: 1 | 2, body: unknown, id = nextId()) => captureFrame(kind, id, body),
  };
  return h;
}
type H = ReturnType<typeof setup>;

/** Sends one batch and waits for the work that follows it. */
async function send(h: H, batch: unknown, id?: string): Promise<Reply> {
  const out = await h.service.receiveFrame(DEV, h.frame(1, batch, id), CALLER);
  await h.service.settle();
  return out as unknown as Reply;
}

async function sendPart(h: H, part: CapturePart): Promise<Reply> {
  return (await h.service.receiveFrame(DEV, h.frame(2, part), CALLER)) as unknown as Reply;
}

const query = <T>(h: H, sql: string, ...args: (string | number)[]): T[] => {
  const db = h.db();
  try {
    return db.prepare(sql).all(...args) as T[];
  } finally {
    db.close();
  }
};
const gaps = (h: H) => query<{ kind: string; from_seq: number; to_seq: number; state: string; reason: string }>(h, "SELECT kind, from_seq, to_seq, state, reason FROM device_capture_gaps ORDER BY kind, from_seq");
const turn = (h: H, id: string) => query<{ start_seq: number; end_seq: number; complete: number; recorded: number; rev: number; digest: string | null }>(h, "SELECT start_seq, end_seq, complete, recorded, rev, digest FROM device_capture_turns WHERE turn_id = ?", id)[0];
const rowSeqs = (h: H) => query<{ seq: number }>(h, "SELECT seq FROM device_capture_rows ORDER BY seq").map((r) => r.seq);
const history = async (h: H) => (await h.service.history(DEV.userId, READ_ALL, { limit: 100, offset: 0 })).turns;

/** The stream has E1, then E3 to E12 arrive and the 10th piece makes Core process past the hole of E2 (numbers 4 to 6). */
async function holeOfE2(h: H): Promise<Reply[]> {
  await send(h, E(1));
  const replies: Reply[] = [];
  for (let i = 3; i <= 12; i++) replies.push(await send(h, E(i)));
  return replies;
}

describe.each([
  ["memory", () => ({ buffer: new MemoryCaptureBuffer() as CaptureBuffer })],
  ["redis", () => ({ buffer: new RedisCaptureBuffer(new FakeRedis(), { warn: () => undefined }) as CaptureBuffer })],
])("ordered receive with the %s buffer", (_name, make) => {
  const start = () => setup(make().buffer);

  describe("receive rules", () => {
    it("a batch ahead of the stream gets 202 buffered and stores nothing", async () => {
      const h = start();
      const r = await send(h, E(3));
      expect(r).toMatchObject({ status: 202, code: "buffered", data: { ack: true, batch_id: "b3", through: 0, stored_through: 0, buffered: 1 } });
      expect(rowSeqs(h)).toEqual([]);
    });

    it("a batch fully below the cursor is acked as stored, and its marks are still inserted", async () => {
      const h = start();
      await send(h, E(1));
      const again = await send(h, { ...E(1), batch_id: "again" });
      expect(again).toMatchObject({ status: 200, data: { through: 3, duplicate: false } });
      // A marks-only batch sits at the cursor: its mark must reach the turn table even though it holds no row.
      await send(h, marksOnly("m1", 3, [markOf("late-end", 3, { ended_at: T0 + 5000 })]));
      expect(turn(h, "late-end")).toMatchObject({ end_seq: 3, complete: 1 });
      expect(rowSeqs(h)).toEqual([1, 2, 3]);
    });

    it("a batch that overlaps the cursor stores only the rows after it", async () => {
      const h = start();
      await send(h, E(1));
      const rows = [...E(1).rows.slice(1), ...E(2).rows];
      const r = await send(h, { batch_id: "overlap", stream_id: "s1", from_seq: 2, to_seq: 6, rows, turns: [] });
      expect(r.data).toMatchObject({ through: 6, stored_through: 6 });
      expect(rowSeqs(h)).toEqual([1, 2, 3, 4, 5, 6]);
    });

    it("rows that are not contiguous or lie outside the range give invalid_batch and store nothing", async () => {
      const h = start();
      const hole = { batch_id: "x1", stream_id: "s1", from_seq: 1, to_seq: 3, rows: [plain(1), plain(3)], turns: [] };
      expect(await send(h, hole)).toMatchObject({ status: 400, code: "invalid_batch" });
      const outside = { ...hole, batch_id: "x2", rows: [plain(1), plain(2), plain(4)] };
      expect(await send(h, outside)).toMatchObject({ status: 400, code: "invalid_batch" });
      const short = { ...hole, batch_id: "x3", rows: [plain(1), plain(2)] };
      expect(await send(h, short)).toMatchObject({ status: 400, code: "invalid_batch" });
      const unordered = { ...hole, batch_id: "x4", rows: [plain(2), plain(1), plain(3)] };
      expect(await send(h, unordered)).toMatchObject({ status: 400, code: "invalid_batch" });
      expect(rowSeqs(h)).toEqual([]);
      expect(h.store.cursors("dev-a", "s1")).toEqual({ through: 0, stored: 0 });
    });

    it("pieces A3, A1, A2 are stored and processed as A1, A2, A3", async () => {
      const h = start();
      await send(h, E(3));
      await send(h, E(1));
      const last = await send(h, E(2));
      expect(last.data).toMatchObject({ through: 9, buffered: 0 });
      expect(rowSeqs(h)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
      const ranges = h.logs.filter((l) => l.includes("stored batch")).map((l) => /range=(\d+-\d+)/.exec(l)![1]);
      expect(ranges).toEqual(["1-3", "4-6", "7-9"]);
      expect(h.texts.filter((t) => /^q\d$/.test(t))).toEqual(["q1", "q2", "q3"]);
    });

    it("messages of one stream that race each other are applied in the order of their lock", async () => {
      // The piece E(3) is ahead of the stream, so its receive holds the stream's lock while it waits inside `put`.
      const buffer = make().buffer;
      const put = buffer.put.bind(buffer);
      let entered!: () => void;
      let release!: () => void;
      const inPut = new Promise<void>((resolve) => { entered = resolve; });
      const gate = new Promise<void>((resolve) => { release = resolve; });
      buffer.put = async (key, bytes) => {
        entered();
        await gate;
        return put(key, bytes);
      };
      const h = setup(buffer);
      // An old connection and its replacement can both be mid-flight: the stream's lock gives them one order.
      const answered: Reply[] = [];
      const receive = async (b: CaptureBatch) => {
        answered.push((await h.service.receiveFrame(DEV, h.frame(1, b), CALLER)) as unknown as Reply);
      };
      const third = receive(E(3));
      await inPut;
      const first = receive(E(1));
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(answered).toEqual([]);
      expect(rowSeqs(h)).toEqual([]);
      release();
      await Promise.all([third, first]);
      await receive(E(2));
      expect(answered).toMatchObject([
        { status: 202, data: { batch_id: "b3", through: 0 } },
        { status: 200, data: { batch_id: "b1", through: 3 } },
        { status: 200, data: { batch_id: "b2", through: 9 } },
      ]);
      await h.service.settle();
      expect(rowSeqs(h)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
      expect(h.logs.filter((l) => l.includes("stored batch")).map((l) => /range=(\d+-\d+)/.exec(l)![1])).toEqual(["1-3", "4-6", "7-9"]);
    });

    it("a marks-only piece beyond the cursor completes after forcing, with a visible pending gap", async () => {
      const h = start();
      await send(h, E(1));
      // Ten marks that all end at 20 while the rows 4 to 20 never come.
      for (let i = 1; i <= 10; i++) {
        const r = await send(h, marksOnly(`m${i}`, 3, [markOf(`far${i}`, 20)]));
        if (i < 10) expect(r.data.through).toBe(3);
        else expect(r.data).toMatchObject({ through: 20, stored_through: 3, gaps: [{ from: 4, to: 20 }], buffered: 0 });
      }
      expect(gaps(h)).toEqual([{ kind: "row", from_seq: 4, to_seq: 20, state: "pending", reason: "not_received" }]);
      expect(turn(h, "far1")).toMatchObject({ complete: 1, recorded: 1 });
      const shown = (await history(h)).find((t) => t.turn_id === "far1")!;
      expect(shown.items.some((i) => i.type === "error" && i.status === "gap_pending")).toBe(true);
    });

    it("parts that arrive as 3, 1, 2 are rebuilt in index order", async () => {
      const h = start();
      const row = withDigest({ seq: 1, t: T0, kind: "open", ex: "x1", tool: "claude" as const, agent: "ag1", raw: "A".repeat(300) });
      const text = JSON.stringify(row);
      const cuts = [text.slice(0, 100), text.slice(100, 200), text.slice(200)];
      const ref = { upload_id: "up-1", sha256: sha(text), size: Buffer.byteLength(text), total: 3 };
      for (const index of [2, 0, 1]) {
        const r = await sendPart(h, { stream_id: "s1", seq: 1, upload_id: "up-1", sha256: ref.sha256, total: 3, index, data: cuts[index]! });
        expect(r).toMatchObject({ status: 200, data: { ack: true } });
      }
      const r = await send(h, { batch_id: "p1", stream_id: "s1", from_seq: 1, to_seq: 1, rows: [{ seq: 1, parts: ref, d: row.d }], turns: [] });
      expect(r).toMatchObject({ status: 200, data: { through: 1 } });
      expect(rowSeqs(h)).toEqual([1]);
    });
  });

  describe("the 5th and the 10th piece behind a hole", () => {
    it("the missing notice is absent on pieces 1 to 4, present on piece 5 and repeated on piece 6", async () => {
      const h = start();
      await send(h, E(1));
      const replies: Reply[] = [];
      for (let i = 3; i <= 8; i++) replies.push(await send(h, E(i)));
      expect(replies.map((r) => r.data.missing)).toEqual([undefined, undefined, undefined, undefined, [{ from: 4, to: 6 }], [{ from: 4, to: 6 }]]);
      expect(replies.map((r) => r.data.buffered)).toEqual([1, 2, 3, 4, 5, 6]);
      expect(replies.every((r) => r.status === 202 && r.data.through === 3)).toBe(true);
    });

    it("at piece 10 with the hole open, Core processes past it: a pending gap, then the later pieces in order", async () => {
      const h = start();
      const replies = await holeOfE2(h);
      expect(replies[8]!.data).toMatchObject({ through: 3, buffered: 9 });
      expect(replies[9]).toMatchObject({ status: 200, data: { through: 36, stored_through: 3, gaps: [{ from: 4, to: 6 }], buffered: 0 } });
      expect(replies[9]!.data.missing).toBeUndefined();
      expect(rowSeqs(h)).toEqual([1, 2, 3, ...Array.from({ length: 30 }, (_, i) => 7 + i)]);
      expect(gaps(h)).toEqual([{ kind: "row", from_seq: 4, to_seq: 6, state: "pending", reason: "not_received" }]);
      expect(h.logs.some((l) => l.startsWith("device-capture: gap device=dev-a stream=s1 kind=row range=4-6 state=pending"))).toBe(true);
      const ranges = h.logs.filter((l) => l.includes("stored batch")).map((l) => /range=(\d+-\d+)/.exec(l)![1]);
      expect(ranges).toEqual(["1-3", ...Array.from({ length: 10 }, (_, i) => `${7 + 3 * i}-${9 + 3 * i}`)]);
      // The turn that follows the hole shows it.
      const t3 = (await history(h)).find((t) => t.turn_id === "t3")!;
      expect(t3.items.some((i) => i.type === "error" && i.status === "gap_pending" && i.text.includes("4-6"))).toBe(true);
    });

    it("a fill after forcing makes the gap filled and builds the affected turns again, in order", async () => {
      const h = start();
      await holeOfE2(h);
      const before = turn(h, "t3")!;
      const r = await send(h, E(2));
      expect(r.data).toMatchObject({ through: 36, stored_through: 36, gaps: [] });
      expect(gaps(h)).toEqual([{ kind: "row", from_seq: 4, to_seq: 6, state: "filled", reason: "not_received" }]);
      expect(rowSeqs(h)).toHaveLength(36);
      // The mark that came late takes its place before t3: t3 now starts at its end and is built again.
      expect(turn(h, "t2")).toMatchObject({ start_seq: 3, end_seq: 6, complete: 1, recorded: 1 });
      expect(turn(h, "t3")).toMatchObject({ start_seq: 6 });
      expect(turn(h, "t3")!.rev).toBeGreaterThan(before.rev);
      expect(h.logs.some((l) => l.includes("late mark"))).toBe(true);
      const turns = await history(h);
      expect(turns.find((t) => t.turn_id === "t2")!.items.some((i) => i.type === "user_message" && i.text === "q2")).toBe(true);
      expect(turns.find((t) => t.turn_id === "t3")!.items.some((i) => i.type === "error" && String(i.status).startsWith("gap_"))).toBe(false);
      expect(h.texts).toContain("q2");
    });

    it("with fewer than 10 pieces and then no more data, the pieces wait", async () => {
      const h = start();
      await send(h, E(1));
      let last!: Reply;
      for (let i = 3; i <= 11; i++) last = await send(h, E(i));
      await h.service.settle();
      expect(last.data).toMatchObject({ through: 3, buffered: 9, missing: [{ from: 4, to: 6 }], gaps: [] });
      expect(rowSeqs(h)).toEqual([1, 2, 3]);
      expect(gaps(h)).toEqual([]);
    });

    it("a hole at the start of a stream is processed past at the 10th piece", async () => {
      const h = start();
      let last!: Reply;
      for (let i = 2; i <= 11; i++) last = await send(h, E(i));
      expect(last.data).toMatchObject({ through: 33, stored_through: 0, gaps: [{ from: 1, to: 3 }] });
      expect(gaps(h)).toEqual([{ kind: "row", from_seq: 1, to_seq: 3, state: "pending", reason: "not_received" }]);
    });
  });

  describe("gaps", () => {
    it("a partial fill splits the gap, and stored_through stops at the part that is still pending", async () => {
      const h = start();
      await send(h, E(1));
      // E2, E3 and E4 never come: the gap is 4 to 12.
      for (let i = 5; i <= 14; i++) await send(h, E(i));
      expect(gaps(h)).toEqual([{ kind: "row", from_seq: 4, to_seq: 12, state: "pending", reason: "not_received" }]);
      const r = await send(h, E(2));
      expect(r.data).toMatchObject({ stored_through: 6, gaps: [{ from: 7, to: 12 }] });
      expect(gaps(h).map((g) => [g.from_seq, g.to_seq, g.state])).toEqual([[4, 6, "filled"], [7, 12, "pending"]]);
    });

    it("a marker turns a pending gap into missing and the turns that show it are built again", async () => {
      const h = start();
      await holeOfE2(h);
      const rev = turn(h, "t3")!.rev;
      const marker: CaptureRow = { seq: 4, t: T0, kind: "gap", gap_to: 6, reason: "not_in_queue" };
      const r = await send(h, { batch_id: "gone", stream_id: "s1", from_seq: 4, to_seq: 6, rows: [marker], turns: [] });
      expect(r.data).toMatchObject({ stored_through: 36, gaps: [] });
      expect(gaps(h)).toEqual([{ kind: "row", from_seq: 4, to_seq: 6, state: "missing", reason: "not_in_queue" }]);
      expect(turn(h, "t3")!.rev).toBeGreaterThan(rev);
      const t3 = (await history(h)).find((t) => t.turn_id === "t3")!;
      expect(t3.items.some((i) => i.type === "error" && i.status === "gap_missing" && i.text.includes("not_in_queue"))).toBe(true);
    });

    it("a marker above the cursor is stored as a missing gap in sequence", async () => {
      const h = start();
      await send(h, E(1));
      const marker: CaptureRow = { seq: 4, t: T0, kind: "gap", gap_to: 6, reason: "damaged_line" };
      const r = await send(h, { batch_id: "gone", stream_id: "s1", from_seq: 4, to_seq: 9, rows: [marker, ...E(3).rows], turns: [] });
      expect(r.data).toMatchObject({ through: 9, stored_through: 9 });
      expect(gaps(h)).toEqual([{ kind: "row", from_seq: 4, to_seq: 6, state: "missing", reason: "damaged_line" }]);
    });

    it("a turn whose rows all lie in a gap stays recorded, and after the fill it holds its rows", async () => {
      const h = start();
      await send(h, E(1));
      // The mark of the turn of agent ag2 comes with a later batch; its rows (E2 of ag2) are the hole.
      const late = E(12);
      late.turns = [...late.turns, markOf("t2-ag2", 6, { key: { agent: "ag2", pid: null }, session_id: "sess-ag2" })];
      for (let i = 3; i <= 11; i++) await send(h, E(i));
      await send(h, late);
      expect(turn(h, "t2-ag2")).toMatchObject({ complete: 1, recorded: 1 });
      const empty = (await history(h)).find((t) => t.turn_id === "t2-ag2")!;
      expect(empty.items.map((i) => i.type)).toEqual(["error"]);
      expect(empty.items[0]).toMatchObject({ status: "gap_pending" });
      await send(h, E(2, "ag2", "q2-ag2"));
      const full = (await history(h)).find((t) => t.turn_id === "t2-ag2")!;
      expect(full.items.some((i) => i.type === "user_message" && i.text === "q2-ag2")).toBe(true);
      expect(full.items.some((i) => i.type === "error")).toBe(false);
      expect(h.texts).toContain("q2-ag2");
      // The trace of the turn that Langfuse got last holds the rows that came with the fill.
      expect(h.sent.at(-1)).toBeDefined();
      expect(h.sent.filter((j) => j.includes("q2-ag2")).length).toBeGreaterThan(0);
      const exported = await h.service.exportAll(DEV.userId, READ_ALL, { offset: 0 });
      expect(exported.lines.map((l) => JSON.parse(l)).find((t) => t.turn_id === "t2-ag2").rows).toHaveLength(3);
    });

    it("two lost marks and a row gap at the same number, a partial fill, then a permanent loss", async () => {
      const h = start();
      await holeOfE2(h);
      const lost = [{ turn_id: "lost-a", end_seq: 5, ended_at: T0, reason: "mark_refused" }, { turn_id: "lost-b", end_seq: 5, ended_at: T0 + 1, reason: "mark_refused" }];
      await send(h, { batch_id: "lm", stream_id: "s1", from_seq: 36, to_seq: 36, rows: [], turns: [], lost_marks: lost });
      expect(gaps(h).map((g) => [g.kind, g.from_seq, g.state])).toEqual([["mark", 5, "missing"], ["mark", 5, "missing"], ["row", 4, "pending"]]);
      const t3 = (await history(h)).find((t) => t.turn_id === "t3")!;
      expect(t3.items.filter((i) => i.type === "error").map((i) => i.status).sort()).toEqual(["gap_missing", "gap_missing", "gap_pending"]);
      // Rows 4 and 5 come; 6 is gone for good.
      await send(h, { batch_id: "fill", stream_id: "s1", from_seq: 4, to_seq: 5, rows: E(2).rows.slice(0, 2), turns: [] });
      expect(gaps(h).filter((g) => g.kind === "row").map((g) => [g.from_seq, g.to_seq, g.state])).toEqual([[4, 5, "filled"], [6, 6, "pending"]]);
      await send(h, { batch_id: "gone", stream_id: "s1", from_seq: 6, to_seq: 6, rows: [{ seq: 6, t: T0, kind: "gap", gap_to: 6, reason: "invalid_row" }], turns: [] });
      expect(gaps(h).filter((g) => g.kind === "row").map((g) => [g.from_seq, g.to_seq, g.state])).toEqual([[4, 5, "filled"], [6, 6, "missing"]]);
      expect(h.store.cursors("dev-a", "s1")).toEqual({ through: 36, stored: 36 });
    });
  });

  describe("digests", () => {
    it("different content under the same number and batch id answers conflict, stores nothing, and never moves stored_through", async () => {
      const h = start();
      await send(h, E(1));
      const other = E(1);
      other.rows[1] = withDigest({ ...other.rows[1]!, d: undefined, raw: "QUJD" });
      const batch = { ...other, to_seq: 6, rows: [...other.rows, ...E(2).rows] };
      const r = await send(h, batch);
      expect(r).toMatchObject({ status: 409, code: "conflict", data: { seq: 2 } });
      expect(rowSeqs(h)).toEqual([1, 2, 3]);
      expect(h.store.cursors("dev-a", "s1")).toEqual({ through: 3, stored: 3 });
      expect(gaps(h)).toEqual([{ kind: "conflict", from_seq: 2, to_seq: 2, state: "conflict", reason: "conflict" }]);
      expect((await history(h)).find((t) => t.turn_id === "t1")!.items.some((i) => i.type === "error" && i.status === "gap_conflict")).toBe(true);
    });

    it("the same turn id with a different mark answers conflict", async () => {
      const h = start();
      await send(h, E(1));
      const r = await send(h, marksOnly("m1", 3, [markOf("t1", 3, { ended_at: T0 + 99 })]));
      expect(r).toMatchObject({ status: 409, code: "conflict", data: { turn_id: "t1" } });
      expect(turn(h, "t1")!.digest).toBe(E(1).turns[0]!.d);
    });

    it("the same content again is acked as a duplicate and changes nothing", async () => {
      const h = start();
      await send(h, E(1));
      const again = await send(h, E(1));
      expect(again).toMatchObject({ status: 200, data: { duplicate: true, through: 3 } });
      expect(gaps(h)).toEqual([]);
    });
  });

  describe("order of turns", () => {
    it("a late earlier mark reopens its successor, and both are built from their own rows", async () => {
      const h = start();
      const all = { batch_id: "all", stream_id: "s1", from_seq: 1, to_seq: 9, rows: [...E(1).rows, ...E(2).rows, ...E(3).rows], turns: [E(3).turns[0]!] };
      await send(h, all);
      expect(turn(h, "t3")).toMatchObject({ start_seq: 0, complete: 1 });
      await send(h, marksOnly("late", 9, [E(1).turns[0]!]));
      expect(turn(h, "t1")).toMatchObject({ start_seq: 0, end_seq: 3, complete: 1 });
      expect(turn(h, "t3")).toMatchObject({ start_seq: 3, rev: 1 });
      const turns = await history(h);
      const userTexts = (id: string) => turns.find((t) => t.turn_id === id)!.items.filter((i) => i.type === "user_message").map((i) => (i as { text: string }).text);
      expect(userTexts("t1")).toEqual(["q1"]);
      expect(userTexts("t3")).toEqual(["q2", "q3"]);
    });

    it("marks with the same end and time are completed in the order of their turn ids", async () => {
      const h = start();
      await send(h, { ...E(1), turns: [] });
      await send(h, marksOnly("tie", 3, [markOf("zz", 3, { ended_at: T0 }), markOf("aa", 3, { ended_at: T0 })]));
      // The first in order holds the rows; the second ends at the same number and holds none.
      expect(turn(h, "aa")).toMatchObject({ start_seq: 0, recorded: 1 });
      expect(turn(h, "zz")).toMatchObject({ start_seq: 3, recorded: 0 });
    });
  });

  describe("parts", () => {
    const put = (h: H, seq: number, upload: string, idx: number, sha256: string, total: number) =>
      h.store.putPart({ deviceId: "dev-a", streamId: "s1", seq, uploadId: upload, idx, sha256, total, data: "x", now: T0 });
    const refBatch = (seq: number, ref: { upload_id: string; sha256: string; size: number; total: number }) => ({ batch_id: `r${seq}`, stream_id: "s1", from_seq: seq, to_seq: seq, rows: [{ seq, parts: ref }], turns: [] });

    it("refuses an ahead row upload before buffering it, then stores it when the stream reaches it", async () => {
      const h = start();
      const text = JSON.stringify({ seq: 4, t: T0, kind: "open", agent: "ag1" });
      const ref = { upload_id: "ahead", sha256: sha(text), size: Buffer.byteLength(text), total: 1 };
      expect(await send(h, refBatch(4, ref))).toMatchObject({ status: 409, code: "parts_missing" });
      expect(h.store.pieceState("dev-a", "s1").count).toBe(0);
      expect(await sendPart(h, { stream_id: "s1", seq: 4, upload_id: ref.upload_id, sha256: ref.sha256, total: 1, index: 0, data: text })).toMatchObject({ status: 200 });
      expect(await send(h, refBatch(4, ref))).toMatchObject({ status: 202, data: { buffered: 1 } });
      expect(h.store.pieceState("dev-a", "s1").count).toBe(1);
      await send(h, E(1));
      expect(rowSeqs(h)).toEqual([1, 2, 3, 4]);
    });

    it("refuses an ahead row upload with a wrong hash before buffering it", async () => {
      const h = start();
      const text = JSON.stringify({ seq: 3, t: T0, kind: "open", agent: "ag1" });
      const other = text.replace('"open"', '"req "');
      const ref = { upload_id: "ahead-bad", sha256: sha(text), size: Buffer.byteLength(text), total: 1 };
      expect(Buffer.byteLength(other)).toBe(ref.size);
      await sendPart(h, { stream_id: "s1", seq: 3, upload_id: ref.upload_id, sha256: ref.sha256, total: 1, index: 0, data: other });
      await expect(h.service.receiveFrame(DEV, h.frame(1, refBatch(3, ref)), CALLER)).resolves.toMatchObject({ status: 409, code: "parts_missing", data: { restart: true } });
      expect(h.store.pieceState("dev-a", "s1").count).toBe(0);
    });

    it("the answer lists the exact missing indexes, including the last ones of the largest cut", async () => {
      const h = start();
      const total = 6146;
      const hash = sha("x".repeat(total));
      for (let i = 0; i < total - 2; i++) put(h, 1, "up-big", i, hash, total);
      const r = await send(h, refBatch(1, { upload_id: "up-big", sha256: hash, size: total, total }));
      expect(r).toMatchObject({ status: 409, code: "parts_missing", data: { missing: [total - 2, total - 1] } });
      expect(rowSeqs(h)).toEqual([]);
    });

    it("a cut that cannot be right answers restart", async () => {
      const h = start();
      put(h, 1, "up-bad", 0, sha("other"), 2);
      const r = await send(h, refBatch(1, { upload_id: "up-bad", sha256: sha("xx"), size: 2, total: 2 }));
      expect(r).toMatchObject({ status: 409, code: "parts_missing", data: { restart: true } });
    });

    it("a rebuilt row that is not valid is refused as invalid_param every time", async () => {
      const h = start();
      const text = JSON.stringify({ seq: 1, t: T0, kind: 5 });
      const cuts = [text.slice(0, 10), text.slice(10)];
      for (const [index, data] of cuts.entries()) await sendPart(h, { stream_id: "s1", seq: 1, upload_id: "up-inv", sha256: sha(text), total: 2, index, data });
      for (let i = 0; i < 5; i++) {
        const r = await send(h, refBatch(1, { upload_id: "up-inv", sha256: sha(text), size: Buffer.byteLength(text), total: 2 }));
        expect(r).toMatchObject({ status: 400, code: "invalid_param" });
      }
      expect(rowSeqs(h)).toEqual([]);
    });
  });

  describe("legacy HTTP", () => {
    it("a hole inside a batch is a visible missing gap, and the batch is still accepted", async () => {
      const h = start();
      const rows = [1, 2, 4, 5].map(plain);
      const out = await h.service.ingest(DEV, { batch_id: "l1", stream_id: "s1", from_seq: 1, to_seq: 5, rows, turns: [] });
      expect(out.through).toBe(5);
      expect(gaps(h)).toEqual([{ kind: "row", from_seq: 3, to_seq: 3, state: "missing", reason: "missing_in_batch" }]);
    });

    it("rows that arrive over HTTP fill a pending gap", async () => {
      const h = start();
      await holeOfE2(h);
      const out = await h.service.ingest(DEV, E(2));
      expect(out.through).toBe(36);
      expect(gaps(h)).toEqual([{ kind: "row", from_seq: 4, to_seq: 6, state: "filled", reason: "not_received" }]);
      expect(h.store.cursors("dev-a", "s1").stored).toBe(36);
    });

    it("a stream that starts above 1 shows the numbers before it as missing", async () => {
      const h = start();
      await h.service.ingest(DEV, { batch_id: "l1", stream_id: "s1", from_seq: 4, to_seq: 5, rows: [plain(4), plain(5)], turns: [] });
      expect(gaps(h)).toEqual([{ kind: "row", from_seq: 1, to_seq: 3, state: "missing", reason: "before_first_batch" }]);
    });

    it("the legacy path still refuses a batch ahead of the stream with a gap and buffers nothing", async () => {
      const h = start();
      await h.service.ingest(DEV, E(1));
      await expect(h.service.ingest(DEV, E(3))).rejects.toMatchObject({ code: "gap", through: 3 });
      expect(h.store.pieceState("dev-a", "s1").count).toBe(0);
    });
  });

  describe("frames", () => {
    it("a frame with a header that cannot be read is dropped without a reply", async () => {
      const h = start();
      expect(await h.service.receiveFrame(DEV, Buffer.from([2, 1, ...Buffer.from(nextId())]), CALLER)).toBeNull();
      expect(await h.service.receiveFrame(DEV, Buffer.from([1, 9, ...Buffer.from(nextId()), 1]), CALLER)).toBeNull();
      expect(await h.service.receiveFrame(DEV, Buffer.from([1, 1, 65, 66]), CALLER)).toBeNull();
    });
  });
});

describe("pieces that lose their payload in the buffer", () => {
  const redis = () => {
    const fake = new FakeRedis();
    return { fake, h: setup(new RedisCaptureBuffer(fake, { warn: () => undefined })) };
  };

  it("a flush in the middle of the buffer is asked for again, one piece after the other, and nothing is lost", async () => {
    const { fake, h } = redis();
    await send(h, E(1));
    for (let i = 3; i <= 5; i++) await send(h, E(i));
    fake.map.clear();
    let last = await send(h, E(2));
    // The first piece that cannot be read stops the pass and is named.
    expect(last.data).toMatchObject({ through: 6, resend: [{ from: 7, to: 9 }] });
    for (let i = 3; i <= 5; i++) last = await send(h, E(i));
    expect(last.data).toMatchObject({ through: 15, resend: [], buffered: 0 });
    expect(rowSeqs(h)).toHaveLength(15);
  });

  it("the eviction of one key is asked for again and the other pieces are kept", async () => {
    const { fake, h } = redis();
    await send(h, E(1));
    for (let i = 3; i <= 4; i++) await send(h, E(i));
    fake.map.delete(pieceKey("dev-a", "s1", "b3"));
    const r = await send(h, E(2));
    expect(r.data).toMatchObject({ through: 6, resend: [{ from: 7, to: 9 }], buffered: 2 });
    const again = await send(h, E(3));
    expect(again.data).toMatchObject({ through: 12, resend: [], buffered: 0 });
  });

  it("with Redis down from the first piece, the pieces are indexed, asked for again, and the 10th piece still processes past the hole", async () => {
    const { fake, h } = redis();
    fake.down = true;
    await send(h, E(1));
    const replies: Reply[] = [];
    for (let i = 3; i <= 12; i++) replies.push(await send(h, E(i)));
    expect(replies[0]!.data.resend).toEqual([{ from: 7, to: 9 }]);
    expect(replies[4]!.data.missing).toEqual([{ from: 4, to: 6 }]);
    expect(replies[9]!.data).toMatchObject({ through: 6, stored_through: 3, gaps: [{ from: 4, to: 6 }], buffered: 10 });
    fake.down = false;
    let last = replies[9]!;
    for (let i = 3; i <= 12; i++) last = await send(h, E(i));
    expect(last.data).toMatchObject({ through: 36, buffered: 0, resend: [] });
    expect(rowSeqs(h)).toHaveLength(33);
  });

  it("a Core restart with 9 pieces counted keeps the count: the 10th piece still processes past the hole", async () => {
    const { fake, h } = redis();
    await send(h, E(1));
    for (let i = 3; i <= 11; i++) await send(h, E(i));
    h.restart();
    // Redis lost its keys as well, as after a restart without persistence.
    fake.map.clear();
    const r = await send(h, E(12));
    expect(r.data).toMatchObject({ through: 6, stored_through: 3, gaps: [{ from: 4, to: 6 }], resend: [{ from: 7, to: 9 }], buffered: 10 });
    let last = r;
    for (let i = 3; i <= 11; i++) last = await send(h, E(i));
    expect(last.data).toMatchObject({ through: 36, buffered: 0, resend: [] });
  });

  it("a piece that is sent twice is stored once and does not move the counts", async () => {
    const { h } = redis();
    await send(h, E(1));
    await send(h, E(3));
    const again = await send(h, E(3));
    expect(again.data).toMatchObject({ buffered: 1, through: 3 });
    for (let i = 4; i <= 7; i++) await send(h, E(i));
    const sixth = await send(h, E(8));
    expect(sixth.data.missing).toEqual([{ from: 4, to: 6 }]);
    expect(sixth.data.buffered).toBe(6);
  });
});

/** The lookups of a turn's rows: they read only the rows of the turn's key, and give what a walk over the range gives. */
import { DatabaseSync } from "node:sqlite";
import { gzipSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { DeviceCaptureStore, type CaptureRow, type TurnRecord } from "./store.js";

function open() {
  const store = new DeviceCaptureStore(":memory:");
  store.init();
  return { store, db: (store as unknown as { db: DatabaseSync }).db };
}

/** `pid` is an SQL literal: a JS number can not hold the lowest and highest 64-bit values. */
function addRow(db: DatabaseSync, seq: number, kind: string, ex: string, agent: string | null, pid: string): void {
  db.prepare(`INSERT INTO device_capture_rows (device_id, stream_id, seq, user_id, kind, ex, agent_key, pid, t, body) VALUES ('d', 's', ?, 'u', ?, ?, ?, ${pid}, 0, ?)`)
    .run(seq, kind, ex, agent, gzipSync(JSON.stringify({ seq, kind })));
}

const turn = (agentKey: string | null, pid: number | null, endSeq: number) => ({ deviceId: "d", streamId: "s", agentKey, pid, endSeq }) as TurnRecord;

// ── the statements the lookups replace, as the reference ─────────────────────────────────────────

function walkHas(db: DatabaseSync, t: TurnRecord, startSeq: number): boolean {
  const keyed = t.agentKey ? "agent_key = ?" : "agent_key IS NULL AND pid IS ?";
  return !!db.prepare(`SELECT 1 FROM device_capture_rows WHERE device_id = ? AND stream_id = ? AND ${keyed} AND seq > ? AND seq <= ? LIMIT 1`)
    .get(t.deviceId, t.streamId, t.agentKey ? t.agentKey : t.pid, startSeq, t.endSeq);
}

function walkRows(db: DatabaseSync, t: TurnRecord, startSeq: number): number[] {
  const key = t.agentKey ? t.agentKey : t.pid;
  const keyed = (a: string) => (t.agentKey ? `${a}.agent_key = ?` : `${a}.agent_key IS NULL AND ${a}.pid IS ?`);
  const sql = `SELECT seq FROM (
      SELECT r.seq FROM device_capture_rows r
      WHERE r.device_id = ? AND r.stream_id = ? AND r.seq > ? AND r.seq <= ? AND ${keyed("r")}
        AND NOT (r.kind = 'res' AND EXISTS (SELECT 1 FROM device_capture_rows q INDEXED BY device_capture_rows_ex WHERE q.device_id = r.device_id AND q.stream_id = r.stream_id AND q.ex = r.ex AND q.kind = 'req' AND q.seq <= ?))
      UNION ALL
      SELECT late.seq FROM device_capture_rows q
      JOIN device_capture_rows late INDEXED BY device_capture_rows_ex ON late.device_id = q.device_id AND late.stream_id = q.stream_id AND late.ex = q.ex
      WHERE q.device_id = ? AND q.stream_id = ? AND q.kind = 'req' AND q.seq > ? AND q.seq <= ? AND ${keyed("q")} AND late.kind = 'res' AND late.seq > ?
    ) ORDER BY seq`;
  const args = [t.deviceId, t.streamId, startSeq, t.endSeq, key, startSeq, t.deviceId, t.streamId, startSeq, t.endSeq, key, t.endSeq];
  return (db.prepare(sql).all(...args) as { seq: number }[]).map((r) => r.seq);
}

const LOWEST = "-9223372036854775808";
const HIGHEST = "9223372036854775807";

describe("rows of a turn", () => {
  it.each(["NULL", LOWEST, "-3", "0", "7", HIGHEST])("a row of an agent is found when its pid is %s, among rows with other pids", async (pid) => {
    const { store, db } = open();
    const pids = ["NULL", LOWEST, "-3", "0", "7", HIGHEST];
    pids.forEach((p, i) => addRow(db, i + 1, "req", `e${i}`, "a", p));
    const seq = pids.indexOf(pid) + 1;
    expect(store.hasRowsOfKey(turn("a", null, seq), seq - 1)).toBe(true);
    expect((await store.rowsOfTurn(turn("a", null, seq), seq - 1)).map((r) => r.seq)).toEqual([seq]);
    store.close();
  });

  it("gives the same rows in the same order as a walk over the range: several pids, no pid, late replies, two keys between each other", async () => {
    const { store, db } = open();
    let seed = 11;
    const pick = <T>(list: T[]): T => list[(seed = (seed * 48271) % 2147483647) % list.length]!;
    const keys: [string | null, string][] = [["a", "NULL"], ["a", LOWEST], ["a", "-3"], ["a", "0"], ["a", "7"], ["a", HIGHEST], ["b", "7"], ["b", "NULL"], [null, "7"], [null, "NULL"]];
    const asked: { ex: string; key: [string | null, string] }[] = [];
    const N = 120;
    for (let seq = 1; seq <= N; seq++) {
      const kind = asked.length === 0 ? "req" : pick(["open", "req", "res", "res"]);
      if (kind === "res") {
        // A reply answers any earlier request, so some end after a later turn began; now and then its key is not the request's.
        const q = pick(asked);
        const [agent, pid] = pick([q.key, q.key, q.key, pick(keys)]);
        addRow(db, seq, kind, q.ex, agent, pid);
        continue;
      }
      // Now and then a second request of an exchange, as on a socket.
      const again = kind === "req" && asked.length > 0 && pick([false, false, false, true]) ? pick(asked) : null;
      const ex = again?.ex ?? `e${seq}`;
      const key = again?.key ?? pick(keys);
      addRow(db, seq, kind, ex, key[0], key[1]);
      if (kind === "req") asked.push({ ex, key });
    }
    const turns: [string | null, number | null][] = [["a", null], ["b", null], ["new", null], [null, 7], [null, null], [null, 99]];
    let lateReplies = 0;
    let empty = 0;
    for (let start = 0; start < N; start += 7) {
      for (let end = start + 1; end <= N; end += 9) {
        for (const [agent, pid] of turns) {
          const t = turn(agent, pid, end);
          const want = walkRows(db, t, start);
          expect((await store.rowsOfTurn(t, start)).map((r) => r.seq), `${agent}/${pid} ${start}..${end}`).toEqual(want);
          expect(store.hasRowsOfKey(t, start), `${agent}/${pid} ${start}..${end}`).toBe(walkHas(db, t, start));
          if (want.some((s) => s > end)) lateReplies += 1;
          if (want.length === 0) empty += 1;
        }
      }
    }
    expect(lateReplies).toBeGreaterThan(0);
    expect(empty).toBeGreaterThan(0);
    store.close();
  });

  it("a mark of a key without rows is complete and not recorded, unless a gap covers its range", async () => {
    const { store, db } = open();
    const rows: CaptureRow[] = [{ seq: 1, t: 0, kind: "req", ex: "e1", tool: "claude", agent: "a", pid: 7 }];
    const mark = (id: string, agent: string, end: number) => ({ turn_id: id, session_id: "p", tool: "claude" as const, key: { agent, pid: null }, end_seq: end, ended_at: 1, injected: null });
    const base = { deviceId: "d", userId: "u", streamId: "s", now: 1 };
    store.insertBatch({ ...base, batchId: "b1", fromSeq: 1, toSeq: 1, rows, bodies: rows.map((r) => gzipSync(JSON.stringify(r))), marks: [mark("has-rows", "a", 1), mark("no-rows", "new", 1)] });
    const lost: CaptureRow[] = [{ seq: 2, t: 0, kind: "gap", gap_to: 3 }];
    store.insertBatch({ ...base, batchId: "b2", fromSeq: 2, toSeq: 3, rows: lost, bodies: [gzipSync("{}")], marks: [mark("over-gap", "other", 3)] });
    expect(db.prepare("SELECT turn_id, complete, recorded FROM device_capture_turns ORDER BY turn_id").all().map((r) => ({ ...r }))).toEqual([
      { turn_id: "has-rows", complete: 1, recorded: 1 },
      { turn_id: "no-rows", complete: 1, recorded: 0 },
      { turn_id: "over-gap", complete: 1, recorded: 1 },
    ]);
    store.close();
  });
});

describe("index use of the row lookups", () => {
  const RANGE = "(device_id=? AND stream_id=? AND agent_key=? AND pid=? AND seq>? AND seq<?)";
  const byKey = (alias: string) => `SEARCH ${alias} USING INDEX device_capture_rows_key ${RANGE}`;

  /** The plans of what the store really prepares for `call`, without the lines that go by the exchange index. */
  async function lookups(db: DatabaseSync, call: () => unknown): Promise<string[]> {
    const spy = vi.spyOn(DatabaseSync.prototype, "prepare");
    let texts: string[];
    try {
      await call();
      texts = spy.mock.calls.map((c) => c[0]);
    } finally {
      spy.mockRestore();
    }
    expect(texts).toHaveLength(1);
    return (db.prepare(`EXPLAIN QUERY PLAN ${texts[0]}`).all() as { detail: string }[])
      .map((p) => p.detail.replace("COVERING ", "").replace(/^(SEARCH|SCAN) device_capture_rows /, "$1 r "))
      .filter((d) => /^(SEARCH|SCAN) (r|q|k|late)\b/.test(d) && !d.includes("device_capture_rows_ex"));
  }

  const cases = [
    { key: "an agent key", agent: "a1", pid: null },
    { key: "a pid key", agent: null, pid: 2 },
  ].flatMap((c) => [{ ...c, stats: "without statistics" }, { ...c, stats: "after ANALYZE" }]);

  it.each(cases)("both lookups for $key read a range of the key in the key index, $stats", async ({ agent, pid, stats }) => {
    const { store, db } = open();
    if (stats === "after ANALYZE") {
      db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 5000)
        INSERT INTO device_capture_rows (device_id, stream_id, seq, user_id, kind, ex, agent_key, pid, t, body)
        SELECT 'd', 's', i, 'u', CASE i % 2 WHEN 1 THEN 'req' ELSE 'res' END, 'e' || ((i + 1) / 2), CASE WHEN i % 4 = 0 THEN NULL ELSE 'a' || (i % 7) END, i % 3, i, x'00' FROM n;
        ANALYZE;`);
    }
    const t = turn(agent, pid, 100);
    const has = await lookups(db, () => store.hasRowsOfKey(t, 0));
    // The statement runs on the rows above, which have no readable body: an empty range keeps them closed.
    const rows = await lookups(db, () => store.rowsOfTurn(turn(agent, pid, 0), 0));
    const pids = "SEARCH k USING INDEX device_capture_rows_key (device_id=? AND stream_id=? AND agent_key=? AND pid>?)";
    expect.soft(has.filter((d) => d !== pids)).toEqual([byKey("r")]);
    expect.soft(rows.filter((d) => d !== pids)).toEqual([byKey("r"), byKey("q")]);
    store.close();
  });
});

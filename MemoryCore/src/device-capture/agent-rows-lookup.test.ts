/** The lookups of a turn's rows: they read only the rows of the turn's key, and give what a walk over the range gives. */
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { DeviceCaptureStore, type CaptureRow, type ListedRow, type TurnRecord } from "./store.js";

function open() {
  const store = new DeviceCaptureStore(":memory:");
  store.init();
  return { store, db: (store as unknown as { db: DatabaseSync }).db };
}

/** A store over two files. `old` writes to the file that the store reads only. */
function openBoth() {
  const dir = mkdtempSync(path.join(tmpdir(), "turn-rows-"));
  const file = path.join(dir, "history.db");
  const first = new DeviceCaptureStore(file);
  first.init();
  first.close();
  const store = new DeviceCaptureStore(file, { sessionsFile: true });
  store.init();
  const old = new DatabaseSync(file);
  return { store, db: store.connection(), old, close: () => { old.close(); store.close(); rmSync(dir, { recursive: true, force: true }); } };
}

/** The rows that each window of `list` gives. */
async function windowsOf(store: DeviceCaptureStore, list: () => Promise<ListedRow[]>) {
  const inner = store as unknown as { listed(...args: unknown[]): ListedRow[] };
  const listed = inner.listed.bind(store);
  const windows: ListedRow[][] = [];
  inner.listed = (...args) => (windows.push(listed(...args)), windows.at(-1)!);
  try {
    return { rows: await list(), windows };
  } finally {
    inner.listed = listed;
  }
}

/** `pid` is an SQL literal: a JS number can not hold the lowest and highest 64-bit values. */
function addRow(db: DatabaseSync, seq: number, kind: string, ex: string, agent: string | null, pid: string): void {
  db.prepare(`INSERT INTO device_capture_rows (device_id, stream_id, seq, user_id, kind, ex, agent_key, pid, t, body) VALUES ('d', 's', ?, 'u', ?, ?, ?, ${pid}, 0, ?)`)
    .run(seq, kind, ex, agent, gzipSync(JSON.stringify({ seq, kind })));
}

const turn = (agentKey: string | null, pid: number | null, endSeq: number) => ({ deviceId: "d", streamId: "s", turnId: "t", sessionId: "s", agentKey, pid, endSeq }) as TurnRecord;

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

/** The one statement that gave the list before it was read in windows. */
function oldList(db: DatabaseSync, files: ("main" | "other")[], t: TurnRecord, startSeq: number): ListedRow[] {
  const key = t.agentKey ? t.agentKey : t.pid;
  const parts: string[] = [];
  const args: (string | number | null)[] = [];
  for (const f of files) {
    const table = `${f}.device_capture_rows`;
    const pids = t.agentKey ? `WITH RECURSIVE pids(pid) AS (
        VALUES (NULL)
        UNION
        SELECT (SELECT MIN(k.pid) FROM ${table} k INDEXED BY device_capture_rows_key
                WHERE k.device_id = ? AND k.stream_id = ? AND k.agent_key = ? AND k.pid > COALESCE(pids.pid, -9e999))
        FROM pids
      ) ` : "";
    const pidArgs = t.agentKey ? [t.deviceId, t.streamId, t.agentKey] : [];
    const from = (a: string) => `${t.agentKey ? "pids CROSS JOIN " : ""}${table} ${a} INDEXED BY device_capture_rows_key`;
    const where = (a: string) => (t.agentKey ? `${a}.agent_key = ? AND ${a}.pid IS pids.pid` : `${a}.agent_key IS NULL AND ${a}.pid IS ?`);
    const asked = files
      .map((g) => `EXISTS (SELECT 1 FROM ${g}.device_capture_rows q INDEXED BY device_capture_rows_ex WHERE q.device_id = r.device_id AND q.stream_id = r.stream_id AND q.ex = r.ex AND q.kind = 'req' AND q.seq <= ?)`)
      .join(" OR ");
    parts.push(`SELECT * FROM (${pids}SELECT '${f}' AS src, r.seq AS seq, length(r.body) AS bytes, r.ex AS ex, r.kind AS kind FROM ${from("r")}
      WHERE r.device_id = ? AND r.stream_id = ? AND r.seq > ? AND r.seq <= ? AND ${where("r")}
        AND NOT (r.kind = 'res' AND (${asked})))`);
    args.push(...pidArgs, t.deviceId, t.streamId, startSeq, t.endSeq, key, ...files.map(() => startSeq));
    const late = files
      .map((g) => `SELECT '${g}' AS src, late.seq AS seq, length(late.body) AS bytes, late.ex AS ex, late.kind AS kind FROM requests
        CROSS JOIN ${g}.device_capture_rows late INDEXED BY device_capture_rows_ex ON late.device_id = ? AND late.stream_id = ? AND late.ex = requests.ex
        WHERE late.kind = 'res' AND late.seq > ?`)
      .join(" UNION ALL ");
    parts.push(`SELECT * FROM (${pids ? `${pids.trimEnd()}, ` : "WITH "}requests(ex) AS MATERIALIZED (SELECT q.ex FROM ${from("q")}
      WHERE q.device_id = ? AND q.stream_id = ? AND q.kind = 'req' AND q.seq > ? AND q.seq <= ? AND ${where("q")}) ${late})`);
    args.push(...pidArgs, t.deviceId, t.streamId, startSeq, t.endSeq, key, ...files.flatMap(() => [t.deviceId, t.streamId, t.endSeq]));
  }
  const all = parts.join(" UNION ALL ");
  const sql = files.length > 1 ? `SELECT MIN(src) AS src, seq, bytes, ex, kind FROM (${all}) GROUP BY seq ORDER BY seq` : `SELECT src, seq, bytes, ex, kind FROM (${all}) ORDER BY seq`;
  return (db.prepare(sql).all(...args) as unknown as ListedRow[]).map((r) => ({ ...r }));
}

/** Numbers in [0, 1) that are the same in each run. */
function numbers(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let x = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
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

describe("the list of a turn in windows", () => {
  const SEQS = 2_200;
  const range = { start: 300, end: 2_000 };

  /** Exchanges with up to some requests and replies anywhere in the stream, of three keys. With two files some numbers are in both. */
  function fill(files: DatabaseSync[], random: () => number): void {
    const one = <T>(of: T[]) => of[Math.floor(random() * of.length)]!;
    for (const db of files) db.exec("BEGIN");
    for (let seq = 1; seq <= SEQS; seq++) {
      const [agent, pid] = random() < 0.85 ? ["a", one(["NULL", LOWEST, "7", HIGHEST])] : one([["b", "7"], [null, "2"]] as [string | null, string][]);
      const [kind, ex] = [one(["req", "res", "res", "open"]), `e${Math.floor(random() * 500)}`];
      for (const db of files.length === 1 || random() < 0.1 ? files : [one(files)]) {
        db.prepare(`INSERT INTO main.device_capture_rows (device_id, stream_id, seq, user_id, kind, ex, agent_key, pid, t, body) VALUES ('d', 's', ?, 'u', ?, ?, ?, ${pid}, 0, ?)`)
          .run(seq, kind, ex, agent, Buffer.alloc(1 + Math.floor(random() * 500)));
      }
    }
    for (const db of files) db.exec("COMMIT");
  }

  for (const files of [["main"], ["main", "other"]] as ("main" | "other")[][]) {
    it.each([1, 2, 3, 4])(`is the list of the one statement, over ${files.length} files, seed %i`, async (seed) => {
      const both = files.length > 1 ? openBoth() : undefined;
      const { store, db } = both ?? open();
      fill(both ? [db, both.old] : [db], numbers(seed));
      for (const [agent, pid, least] of [["a", null, 1_000], [null, 2, 50]] as const) {
        const t = turn(agent, pid, range.end);
        const want = oldList(db, files, t, range.start);
        expect(want.length).toBeGreaterThan(least);
        expect(want.at(-1)!.seq).toBeGreaterThan(range.end);
        expect(await store.listRowsOfTurn(t, range.start), `${agent}/${pid}`).toEqual(want);
      }
      (both ?? store).close();
    });
  }

  it.each([[128, [128]], [129, [128, 1]], [256, [128, 128]], [0, []]])("has windows of 128 rows for a turn of %i rows", async (count, sizes) => {
    const { store, db } = open();
    for (let seq = 1; seq <= count; seq++) addRow(db, seq, "req", `e${seq}`, "a", "0");
    const t = turn("a", null, count);
    const { rows, windows } = await windowsOf(store, () => store.listRowsOfTurn(t, 0));
    expect(rows).toEqual(oldList(db, ["main"], t, 0));
    expect(rows).toHaveLength(count);
    expect(windows.map((w) => w.length)).toEqual(sizes);
    store.close();
  });

  it.each([[3, 1_000, 128], [200, 20, 128], [300, 5, 128], [70, 100, 128]])("has for %i pids of %i rows each no window above %i rows", async (pids, each, most) => {
    const { store, db } = open();
    db.exec(`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ${pids * each - 1})
      INSERT INTO device_capture_rows (device_id, stream_id, seq, user_id, kind, ex, agent_key, pid, t, body) SELECT 'd', 's', i + 1, 'u', 'req', 'e' || i, 'a', i % ${pids}, 0, x'00' FROM n`);
    const { rows, windows } = await windowsOf(store, () => store.listRowsOfTurn(turn("a", null, pids * each), 0));
    expect(rows.map((r) => r.seq)).toEqual(Array.from({ length: pids * each }, (_, i) => i + 1));
    expect(Math.max(...windows.map((w) => w.length))).toBeLessThanOrEqual(most);
    // Many pids do not shrink the windows to a row each.
    expect(windows.length).toBeLessThanOrEqual(2 * Math.ceil((pids * each) / most) + 1);
    store.close();
  });

  it("has no window above 128 rows when rows fill a gap in a pause", async () => {
    const { store, db } = open();
    for (let seq = 1; seq <= 100; seq++) addRow(db, seq, "req", `e${seq}`, "a", "0");
    for (const seq of [...Array.from({ length: 28 }, (_, i) => 101 + i), ...Array.from({ length: 72 }, (_, i) => 1_001 + i)]) addRow(db, seq, "req", `e${seq}`, "a", "1");
    let now = 0;
    let pauses = 0;
    const wait = globalThis.setImmediate;
    const spies = [
      vi.spyOn(performance, "now").mockImplementation(() => (now += 50)),
      vi.spyOn(globalThis, "setImmediate").mockImplementation(((go: () => void) => {
        // In the first pause, 872 rows fill the gap after the first window.
        if (++pauses === 1) for (let seq = 129; seq <= 1_000; seq++) addRow(db, seq, "req", `e${seq}`, "a", "0");
        return wait(go);
      }) as never),
    ];
    try {
      const t = turn("a", null, 2_000);
      const { rows, windows } = await windowsOf(store, () => store.listRowsOfTurn(t, 0));
      expect(rows.map((r) => r.seq)).toEqual(Array.from({ length: 1_072 }, (_, i) => i + 1));
      expect(Math.max(...windows.map((w) => w.length))).toBeLessThanOrEqual(128);
    } finally {
      for (const s of spies) s.mockRestore();
    }
    store.close();
  });

  it("reads the seqs of many pids once when nothing is written in the pauses", async () => {
    const { store, db } = open();
    const PIDS = 200;
    const PER_PID = 128;
    for (let i = 0; i < PIDS * PER_PID; i++) addRow(db, i + 1, "req", `e${i + 1}`, "a", String(i % PIDS));
    let fetched = 0;
    const prepare = db.prepare.bind(db);
    let now = 0;
    const spies = [
      vi.spyOn(db, "prepare").mockImplementation(((sql: string) => {
        const s = prepare(sql);
        if (!/ORDER BY seq LIMIT/.test(sql)) return s;
        const all = s.all.bind(s);
        return Object.assign(s, { all: (...args: never[]) => { const found = all(...args); fetched += found.length; return found; } });
      }) as never),
      // Every window is followed by a pause.
      vi.spyOn(performance, "now").mockImplementation(() => (now += 50)),
    ];
    try {
      const t = turn("a", null, PIDS * PER_PID);
      const { rows, windows } = await windowsOf(store, () => store.listRowsOfTurn(t, 0));
      expect(rows.map((r) => r.seq)).toEqual(Array.from({ length: PIDS * PER_PID }, (_, i) => i + 1));
      expect(Math.max(...windows.map((w) => w.length))).toBeLessThanOrEqual(128);
      expect(fetched).toBeLessThanOrEqual(2 * PIDS * PER_PID);
    } finally {
      for (const s of spies) s.mockRestore();
    }
    store.close();
  });

  it("holds every reply of one exchange, in the turn and after its end", async () => {
    const { store, db } = open();
    addRow(db, 1, "req", "e1", "a", "0");
    // So many that they can not be the arguments of one call.
    db.exec(`WITH RECURSIVE n(i) AS (SELECT 2 UNION ALL SELECT i + 1 FROM n WHERE i < 200000)
      INSERT INTO device_capture_rows (device_id, stream_id, seq, user_id, kind, ex, agent_key, pid, t, body) SELECT 'd', 's', i, 'u', 'res', 'e1', 'a', 0, 0, x'00' FROM n`);
    const t = turn("a", null, 300);
    const rows = await store.listRowsOfTurn(t, 0);
    expect(rows).toHaveLength(200_000);
    expect(rows).toEqual(oldList(db, ["main"], t, 0));
    store.close();
  });
});

describe("index use of the row lookups", () => {
  const RANGE = "(device_id=? AND stream_id=? AND agent_key=? AND pid=? AND seq>? AND seq<?)";
  const byKey = (alias: string) => `SEARCH ${alias} USING INDEX device_capture_rows_key ${RANGE}`;

  /** The plans of each statement that the store really prepares for `call`, without the lines that go by the exchange index. */
  async function lookups(db: DatabaseSync, call: () => unknown): Promise<string[][]> {
    const spy = vi.spyOn(DatabaseSync.prototype, "prepare");
    let texts: string[];
    try {
      await call();
      texts = spy.mock.calls.map((c) => c[0]);
    } finally {
      spy.mockRestore();
    }
    return texts.map((sql) => (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[])
      .map((p) => p.detail.replace(/^(SEARCH|SCAN) (main\.)?device_capture_rows /, "$1 r ").replace("r EXISTS ", "r "))
      .filter((d) => /^(SEARCH|SCAN) (r|q|k|late)\b/.test(d) && !d.includes("device_capture_rows_ex")));
  }

  const cases = [
    { key: "an agent key", agent: "a1", pid: null },
    { key: "a pid key", agent: null, pid: 2 },
  ].flatMap((c) => [{ ...c, stats: "without statistics" }, { ...c, stats: "after ANALYZE" }]);

  it.each(cases)("the lookups for $key read a range of the key in the key index, $stats", async ({ agent, pid, stats }) => {
    const { store, db } = open();
    if (stats === "after ANALYZE") {
      db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 5000)
        INSERT INTO device_capture_rows (device_id, stream_id, seq, user_id, kind, ex, agent_key, pid, t, body)
        SELECT 'd', 's', i, 'u', CASE i % 2 WHEN 1 THEN 'req' ELSE 'res' END, 'e' || ((i + 1) / 2), CASE WHEN i % 4 = 0 THEN NULL ELSE 'a' || (i % 7) END, i % 3, i, x'00' FROM n;
        ANALYZE;`);
    }
    addRow(db, 9_999, "req", "e9999", agent, String(pid ?? 0));
    const t = turn(agent, pid, 9_999);
    const has = await lookups(db, () => store.hasRowsOfKey(t, 0));
    const list = await lookups(db, () => store.listRowsOfTurn(t, 9_998));
    const walk = `SEARCH k USING ${agent ? "COVERING INDEX" : "INDEX"} device_capture_rows_key (device_id=? AND stream_id=? AND agent_key=? AND pid>?)`;
    const covering = (sql: string) => sql.replace("USING INDEX", "USING COVERING INDEX");
    const walked = agent ? [walk] : [];
    expect.soft(has).toEqual([[...walked, covering(byKey("r"))]]);
    // The pids, the end of a window, and the rows of a window: its own, and the requests whose late replies it takes.
    expect.soft(list).toEqual([
      [...walked, covering(byKey("r"))],
      [covering(byKey("r")).replace(" AND seq<?", "")],
      [byKey("r"), byKey("q")],
    ]);
    store.close();
  });
});

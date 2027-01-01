/** Lists and rows over two capture files give what one file gives that holds the newest copy of each turn only. */

import { createHash, randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { READ_ALL } from "./read-access.js";
import { sessionTurnsOfTeam } from "./test-support.js";
import type { CaptureRow, TurnRecord } from "./store.js";
import { AGENT, batch, DEV, exchanges, mark, rig, rowFixtures, sha, STREAM, T0, type Rig } from "./sessions-test-support.js";

const rigs: Rig[] = [];
const make = () => (rigs.push(rig()), rigs.at(-1)!);
afterEach(() => {
  for (const r of rigs.splice(0)) r.remove();
  vi.restoreAllMocks();
});

const blob = Buffer.from("patch of a file in the working tree");
const blobRef = { sha256: createHash("sha256").update(blob).digest("hex"), size: blob.length, total: 1 };
const git = { pane: AGENT, tree_hash: sha("tree"), changes: { repos: [{ path: ".", diff: blobRef, untracked: [] }] } };
const inSession = (turnId: string, endSeq: number, session: string) => ({ ...mark(turnId, endSeq), session_id: session });

/** Three periods that leave turns in both files, moved turns and stale copies, over two sessions. */
async function upload(h: Rig, switches: boolean[]) {
  h.open(switches[0]!);
  await h.frame(2, { stream_id: STREAM, seq: 3, upload_id: blobRef.sha256, sha256: blobRef.sha256, total: 1, index: 0, data: blob.toString("base64") });
  const asked = exchanges(1).slice(0, 2);
  await h.send(batch(asked, [{ ...mark("t1", 2), git }]));
  await h.send(batch(exchanges(3, 1), [inSession("t2", 5, "session-2")]));
  await h.send(batch(exchanges(6), [mark("t3", 8)]));
  h.open(switches[1]!);
  // The late reply moves t1; t4 and t5 are new.
  await h.send(batch([{ ...exchanges(1)[2]!, seq: 9 }]));
  await h.send(batch(exchanges(10), [mark("t4", 12)]));
  await h.send(batch(exchanges(13), [inSession("t5", 15, "session-2")]));
  h.open(switches[2]!);
  await h.send(batch(exchanges(16), [mark("t6", 18)]));
  // A late mark takes rows from t3, which moves, and t7 itself is new.
  await h.send(batch(exchanges(19), [mark("t7", 7)]));
  await h.drain();
}

const plain = (turns: TurnRecord[]) => turns.map(({ rev: _rev, ...t }) => t);

/** Every list of the owner, in small pages. */
async function lists(h: Rig) {
  const { service, store } = h;
  const user = DEV.userId;
  const pages = async <T>(page: (offset: number) => Promise<{ items: T[]; next: number | null }>) => {
    const out: { items: T[]; next: number | null }[] = [];
    for (let offset: number | null = 0; offset !== null; offset = out.at(-1)!.next) out.push(await page(offset));
    return out;
  };
  return {
    history: await pages(async (offset) => {
      const p = await service.history(user, READ_ALL, { limit: 2, offset });
      return { items: p.turns, next: p.next_offset };
    }),
    exported: await pages(async (offset) => {
      const p = await service.exportAll(user, READ_ALL, { offset, maxBytes: 2_000 });
      return { items: p.lines, next: p.next_offset };
    }),
    turnsOf: [0, 2, 4, 6].map((offset) => plain(store.turnsOf(user, 2, offset, { scope: READ_ALL }))),
    sessionTurns: await Promise.all(["session-1", "session-2"].map(async (s) => plain(await store.sessionTurns(user, s, 0, Number.MAX_SAFE_INTEGER)))),
    teamTurns: await Promise.all(["session-1", "session-2"].map(async (s) => plain(await sessionTurnsOfTeam(store, user, "team-1", s)))),
    teams: store.teamIdsOf(user),
    oldest: service.oldestTurnAt(user, READ_ALL),
    slice: service.gitBlobSlice(user, READ_ALL, { turnId: "t1", sha256: blobRef.sha256, offset: 6, length: 9 }),
  };
}

describe("the lists over two capture files", () => {
  it("give the pages that one file with only the newest copies gives", async () => {
    const one = make();
    await upload(one, [false, false, false]);
    const two = make();
    await upload(two, [false, true, false]);
    // The case holds stale copies: some turn has a copy in each file.
    const copies = (file: string) => two.query<{ turn_id: string }>(file, "SELECT turn_id FROM device_capture_turns").map((t) => t.turn_id);
    expect(copies(two.old).filter((id) => copies(two.sessions).includes(id))).not.toEqual([]);
    expect(await lists(two)).toEqual(await lists(one));
  });
});

describe("session turn reads", () => {
  it("reads a long person's history in bounded batches", async () => {
    const h = make();
    h.open(false);
    const db = h.store.connection();
    const insert = db.prepare("INSERT INTO device_capture_turns (device_id, stream_id, turn_id, user_id, session_id, tool, end_seq, ended_at, complete) VALUES (?, ?, ?, ?, ?, 'claude', ?, ?, ?)");
    db.exec("BEGIN");
    for (let i = 0; i < 5_000; i++) insert.run(DEV.deviceId, STREAM, `other-${i}`, DEV.userId, "other-session", i + 1, T0 + i, 1);
    insert.run(DEV.deviceId, STREAM, "target", DEV.userId, "session-1", 5_001, T0 + 5_001, 1);
    db.exec("COMMIT");
    const prepare = db.prepare.bind(db);
    const windows: { from: number; to: number; count: number }[] = [];
    db.prepare = ((sql: string) => {
      const statement = prepare(sql);
      if (sql.includes("session_id = ? AND complete = 1") && sql.includes("ORDER BY ended_at, stream_id, end_seq")) {
        const all = statement.all.bind(statement);
        statement.all = ((...args: never[]) => {
          const rows = all(...args) as unknown[];
          windows.push({ from: Number(args[1]), to: Number(args[2]), count: rows.length });
          return rows;
        }) as typeof statement.all;
      }
      return statement;
    }) as typeof db.prepare;
    let running = true;
    let pauses = 0;
    const heartbeat = () => {
      pauses++;
      if (running) setImmediate(heartbeat);
    };
    setImmediate(heartbeat);
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => (now += 50));
    const turns = await h.store.sessionTurns(DEV.userId, "other-session", T0, T0 + 4_999);
    running = false;
    expect(turns.map((t) => t.turnId)).toEqual(Array.from({ length: 5_000 }, (_, i) => `other-${i}`));
    const windowCount = windows.length;
    expect(pauses).toBeGreaterThanOrEqual(windowCount);
    expect(windows.reduce((sum, window) => sum + window.count, 0)).toBe(5_000);
    expect(Math.max(...windows.map((window) => window.count))).toBeLessThanOrEqual(512);
    expect(windows[0]?.from).toBe(T0);
    expect(windows.at(-1)?.to).toBe(T0 + 4_999);
    for (let i = 1; i < windows.length; i++) expect(windows[i]!.from).toBe(windows[i - 1]!.to + 1);
  });

  it("does not query when the requested range is empty", async () => {
    const h = make();
    h.open(false);
    const db = h.store.connection();
    const prepare = db.prepare.bind(db);
    let queries = 0;
    db.prepare = ((sql: string) => {
      queries++;
      return prepare(sql);
    }) as typeof db.prepare;
    expect(await h.store.sessionTurns(DEV.userId, "session-1", T0 + 1, T0)).toEqual([]);
    expect(queries).toBe(0);
  });

  it("keeps more than 512 turns with one end time together", async () => {
    const h = make();
    h.open(false);
    const db = h.store.connection();
    const insert = db.prepare("INSERT INTO device_capture_turns (device_id, stream_id, turn_id, user_id, session_id, tool, end_seq, ended_at, complete) VALUES (?, ?, ?, ?, 'session-1', 'claude', ?, ?, 1)");
    db.exec("BEGIN");
    for (let i = 0; i < 514; i++) insert.run(DEV.deviceId, STREAM, `same-time-${i}`, DEV.userId, i + 1, T0);
    insert.run(DEV.deviceId, STREAM, "after-same-time", DEV.userId, 515, T0 + 1);
    db.exec("COMMIT");
    const turns = await h.store.sessionTurns(DEV.userId, "session-1", T0, T0 + 1);
    expect(turns).toHaveLength(515);
    expect(turns.slice(0, 514).every((t) => t.endedAt === T0)).toBe(true);
    expect(turns.at(-1)?.turnId).toBe("after-same-time");
  });

  it("joins adjacent windows with turns on both sides in both files", async () => {
    const h = make();
    h.open(false);
    const old = h.store.connection();
    const insertOld = old.prepare("INSERT INTO device_capture_turns (device_id, stream_id, turn_id, user_id, session_id, tool, end_seq, ended_at, complete) VALUES (?, ?, ?, ?, 'session-1', 'claude', ?, ?, 1)");
    old.exec("BEGIN");
    for (let i = 0; i < 1024; i++) insertOld.run(DEV.deviceId, STREAM, `old-${i}`, DEV.userId, i + 1, T0 + i);
    old.exec("COMMIT");
    h.open(true);
    const db = h.store.connection();
    const insertSessions = db.prepare("INSERT INTO device_capture_turns (device_id, stream_id, turn_id, user_id, session_id, tool, end_seq, ended_at, complete) VALUES (?, ?, ?, ?, 'session-1', 'claude', ?, ?, 1)");
    db.exec("BEGIN");
    for (let i = 0; i < 1024; i++) insertSessions.run(DEV.deviceId, STREAM, `sessions-${i}`, DEV.userId, i + 1, T0 + i);
    db.prepare("INSERT INTO device_capture_turns (device_id, stream_id, turn_id, user_id, session_id, tool, end_seq, ended_at, complete, rev) VALUES (?, ?, 'old-1023', ?, 'session-1', 'claude', 1024, ?, 1, 1)").run(DEV.deviceId, STREAM, DEV.userId, T0 + 1023);
    db.exec("COMMIT");
    const prepare = db.prepare.bind(db);
    const ranges: { from: number; to: number }[] = [];
    db.prepare = ((sql: string) => {
      const statement = prepare(sql);
      if (sql.includes("session_id = ? AND complete = 1") && sql.includes("ORDER BY ended_at, stream_id, end_seq")) {
        const all = statement.all.bind(statement);
        statement.all = ((...args: never[]) => {
          ranges.push({ from: Number(args[1]), to: Number(args[2]) });
          return all(...args);
        }) as typeof statement.all;
      }
      return statement;
    }) as typeof db.prepare;
    const turns = await h.store.sessionTurns(DEV.userId, "session-1", T0, T0 + 1023);
    expect(turns).toHaveLength(2048);
    const rows = (file: string) => h.query<{ turn_id: string; end_seq: number; ended_at: number }>(file, "SELECT turn_id, end_seq, ended_at FROM device_capture_turns WHERE user_id = ? AND ended_at >= ? AND ended_at <= ? AND session_id = ? AND complete = 1", DEV.userId, T0, T0 + 1023, "session-1");
    const expected = [...rows(h.sessions), ...rows(h.old).filter((row) => row.turn_id !== "old-1023")].sort((a, b) => a.ended_at - b.ended_at || a.end_seq - b.end_seq);
    expect(turns.map((t) => t.turnId)).toEqual(expected.map((row) => row.turn_id));
    expect(ranges).toEqual([
      { from: T0, to: T0 + 511 },
      { from: T0 + 512, to: T0 + 1023 },
    ]);
    expect(turns.filter((t) => t.endedAt < T0 + 512)).toHaveLength(1024);
    expect(turns.filter((t) => t.endedAt >= T0 + 512)).toHaveLength(1024);
  });

  it("matches the old team session query for 1,040 rows across both files", async () => {
    const h = make();
    h.open(false);
    const old = h.store.connection();
    const insertOld = old.prepare("INSERT INTO device_capture_turns (device_id, stream_id, turn_id, user_id, session_id, tool, end_seq, ended_at, complete, team_id, resolved, rev) VALUES (?, ?, ?, ?, 'session-1', ?, ?, ?, 1, ?, 1, ?)");
    old.exec("BEGIN");
    for (let i = 0; i < 520; i++) {
      const stream = i % 2 === 0 ? "stream-a" : "stream-b";
      const team = i % 3 === 0 ? "team-2" : "team-1";
      insertOld.run(DEV.deviceId, stream, i === 0 ? "moved" : `old-${i}`, DEV.userId, i % 4 === 0 ? "claude" : "cursor", i + 1, T0 + Math.floor(i / 2), team, 0);
    }
    old.exec("COMMIT");
    h.open(true);
    const sessions = h.store.connection();
    const insertSessions = sessions.prepare("INSERT INTO device_capture_turns (device_id, stream_id, turn_id, user_id, session_id, tool, end_seq, ended_at, complete, team_id, resolved, rev) VALUES (?, ?, ?, ?, 'session-1', ?, ?, ?, 1, ?, 1, ?)");
    sessions.exec("BEGIN");
    for (let i = 0; i < 520; i++) {
      const stream = i % 2 === 0 ? "stream-a" : "stream-b";
      const team = i % 3 === 0 ? "team-2" : "team-1";
      insertSessions.run(DEV.deviceId, stream, i === 0 ? "moved" : `sessions-${i}`, DEV.userId, i % 4 === 0 ? "claude" : "cursor", i + 1, T0 + 260 + Math.floor(i / 2), team, i === 0 ? 1 : 0);
    }
    sessions.exec("COMMIT");
    expect(sessions.prepare("SELECT rev FROM main.device_capture_turns WHERE turn_id = 'moved'").get()).toEqual({ rev: 1 });
    expect(sessions.prepare("SELECT rev FROM other.device_capture_turns WHERE turn_id = 'moved'").get()).toEqual({ rev: 0 });

    const reference = sessions.prepare(`
      SELECT turn_id, stream_id, end_seq, ended_at, tool, team_id
      FROM main.device_capture_turns t INDEXED BY device_capture_turns_user_team
      WHERE user_id = ? AND team_id = ? AND session_id = ? AND complete = 1
        AND NOT EXISTS (SELECT 1 FROM other.device_capture_turns c
          WHERE c.device_id = t.device_id AND c.stream_id = t.stream_id AND c.turn_id = t.turn_id AND c.rev > t.rev)
      UNION ALL
      SELECT turn_id, stream_id, end_seq, ended_at, tool, team_id
      FROM other.device_capture_turns t INDEXED BY device_capture_turns_user_team
      WHERE user_id = ? AND team_id = ? AND session_id = ? AND complete = 1
        AND NOT EXISTS (SELECT 1 FROM main.device_capture_turns c
          WHERE c.device_id = t.device_id AND c.stream_id = t.stream_id AND c.turn_id = t.turn_id AND c.rev >= t.rev)
      ORDER BY ended_at, stream_id, end_seq
    `).all(DEV.userId, "team-1", "session-1", DEV.userId, "team-1", "session-1") as { turn_id: string; stream_id: string; end_seq: number; ended_at: number; tool: string; team_id: string }[];
    expect(reference).toHaveLength(692);
    const actual = (await sessionTurnsOfTeam(h.store, DEV.userId, "team-1", "session-1"))
      .map((turn) => ({ turn_id: turn.turnId, stream_id: turn.streamId, end_seq: turn.endSeq, ended_at: turn.endedAt, tool: turn.tool, team_id: turn.teamId }));
    expect(actual).toEqual(reference);
    expect(actual.at(-1)?.turn_id).toBe("sessions-518");
  });

  it("uses the lower window end from either file", async () => {
    const h = make();
    h.open(false);
    const old = h.store.connection();
    const insertOld = old.prepare("INSERT INTO device_capture_turns (device_id, stream_id, turn_id, user_id, session_id, tool, end_seq, ended_at, complete) VALUES (?, ?, ?, ?, 'session-1', 'claude', ?, ?, 1)");
    old.exec("BEGIN");
    for (let i = 0; i < 1024; i++) insertOld.run(DEV.deviceId, STREAM, `old-boundary-${i}`, DEV.userId, i + 1, T0 + i);
    old.exec("COMMIT");
    h.open(true);
    const db = h.store.connection();
    const insertSessions = db.prepare("INSERT INTO device_capture_turns (device_id, stream_id, turn_id, user_id, session_id, tool, end_seq, ended_at, complete) VALUES (?, ?, ?, ?, 'session-1', 'claude', ?, ?, 1)");
    db.exec("BEGIN");
    for (let i = 0; i < 600; i++) insertSessions.run(DEV.deviceId, STREAM, `sessions-boundary-${i}`, DEV.userId, i + 1, T0);
    db.exec("COMMIT");
    const prepare = db.prepare.bind(db);
    const ranges: { from: number; to: number; count: number }[] = [];
    db.prepare = ((sql: string) => {
      const statement = prepare(sql);
      if (sql.includes("session_id = ? AND complete = 1") && sql.includes("ORDER BY ended_at, stream_id, end_seq")) {
        const all = statement.all.bind(statement);
        statement.all = ((...args: never[]) => {
          const rows = all(...args) as unknown[];
          ranges.push({ from: Number(args[1]), to: Number(args[2]), count: rows.length });
          return rows;
        }) as typeof statement.all;
      }
      return statement;
    }) as typeof db.prepare;

    const turns = await h.store.sessionTurns(DEV.userId, "session-1", T0, T0 + 1023);
    expect(turns).toHaveLength(1624);
    expect(ranges).toEqual([
      { from: T0, to: T0, count: 601 },
      { from: T0 + 1, to: T0 + 512, count: 512 },
      { from: T0 + 513, to: T0 + 1023, count: 511 },
    ]);
  });

  it("keeps the old query result order and filters", async () => {
    const h = make();
    h.open(false);
    const db = h.store.connection();
    db.exec(`INSERT INTO device_capture_turns (device_id, stream_id, turn_id, user_id, session_id, tool, end_seq, ended_at, complete)
      VALUES ('${DEV.deviceId}', '${STREAM}', 'same-a', '${DEV.userId}', 'session-1', 'claude', 2, ${T0}, 1),
             ('${DEV.deviceId}', '${STREAM}', 'same-b', '${DEV.userId}', 'session-1', 'claude', 1, ${T0}, 1),
             ('${DEV.deviceId}', '${STREAM}', 'incomplete', '${DEV.userId}', 'session-1', 'claude', 3, ${T0 + 1}, 0),
             ('${DEV.deviceId}', '${STREAM}', 'outside', '${DEV.userId}', 'session-1', 'claude', 4, ${T0 + 100}, 1),
             ('${DEV.deviceId}', '${STREAM}', 'other-session', '${DEV.userId}', 'session-2', 'claude', 5, ${T0}, 1)`);
    const expected = db.prepare("SELECT turn_id FROM device_capture_turns WHERE user_id = ? AND ended_at >= ? AND ended_at <= ? AND session_id = ? AND complete = 1 ORDER BY ended_at, stream_id, end_seq").all(DEV.userId, T0, T0 + 1, "session-1") as { turn_id: string }[];
    expect((await h.store.sessionTurns(DEV.userId, "session-1", T0, T0 + 1)).map((t) => t.turnId)).toEqual(expected.map((t) => t.turn_id));
  });

  it.each([
    ["deleted", (db: ReturnType<Rig["store"]["connection"]>) => db.prepare("DELETE FROM device_capture_turns WHERE turn_id = 'target'").run(), []],
    ["new", (db: ReturnType<Rig["store"]["connection"]>) => db.prepare("INSERT INTO device_capture_turns (device_id, stream_id, turn_id, user_id, session_id, tool, end_seq, ended_at, complete) VALUES (?, ?, 'new', ?, 'session-1', 'claude', 100, ?, 1)").run(DEV.deviceId, STREAM, DEV.userId, T0 + 100), ["target"]],
  ] as const)("does not lose the listed result when a turn is %s between steps", async (_name, change, expected) => {
    const h = make();
    h.open(false);
    const db = h.store.connection();
    const insert = db.prepare("INSERT INTO device_capture_turns (device_id, stream_id, turn_id, user_id, session_id, tool, end_seq, ended_at, complete) VALUES (?, ?, ?, ?, ?, 'claude', ?, ?, 1)");
    db.exec("BEGIN");
    for (let i = 0; i < 512; i++) insert.run(DEV.deviceId, STREAM, `filler-${i}`, DEV.userId, "other-session", i + 1, T0 + i);
    insert.run(DEV.deviceId, STREAM, "target", DEV.userId, "session-1", 600, T0 + 600);
    db.exec("COMMIT");
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => (now += 50));
    setImmediate(() => change(db));
    const turns = await h.store.sessionTurns(DEV.userId, "session-1", T0, T0 + 600);
    expect(turns.map((t) => t.turnId)).toEqual(expected);
  });

  it("follows a turn that moves to the other capture file between steps", async () => {
    const h = make();
    h.open(false);
    const db = h.store.connection();
    const insert = db.prepare("INSERT INTO device_capture_turns (device_id, stream_id, turn_id, user_id, session_id, tool, end_seq, ended_at, complete) VALUES (?, ?, ?, ?, ?, 'claude', ?, ?, 1)");
    db.exec("BEGIN");
    for (let i = 0; i < 512; i++) insert.run(DEV.deviceId, STREAM, `filler-${i}`, DEV.userId, "other-session", i + 1, T0 + i);
    insert.run(DEV.deviceId, STREAM, "target", DEV.userId, "session-1", 600, T0 + 600);
    db.exec("COMMIT");
    h.open(true);
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => (now += 50));
    setImmediate(() => h.store.connection().exec("INSERT INTO main.device_capture_turns SELECT * FROM other.device_capture_turns WHERE turn_id = 'target'"));
    expect((await h.store.sessionTurns(DEV.userId, "session-1", T0, T0 + 600)).map((t) => t.turnId)).toEqual(["target"]);
  });
});

/** The fixtures of every tool as one turn of its own key each, with numbers in the order of the list. */
function numbered(): { rows: CaptureRow[]; from: number; agent: string }[] {
  let seq = 1;
  return rowFixtures.map(([, rows], i) => {
    const agent = `fx-${i}`;
    const out = rows.map((r) => ({ ...r, seq: seq++, agent, pid: null }));
    return { rows: out, from: out[0]!.seq, agent };
  });
}

describe("the rows of a turn", () => {
  it.each([
    ["from the history file", (turns: CaptureRow[][]) => [turns.flat(), [] as CaptureRow[]]],
    ["from the sessions file", (turns: CaptureRow[][]) => [[] as CaptureRow[], turns.flat()]],
    ["from both files", (turns: CaptureRow[][]) => [turns.flatMap((t) => t.slice(0, Math.ceil(t.length / 2))), turns.flatMap((t) => t.slice(Math.ceil(t.length / 2)))]],
  ])("read %s as they were sent", async (_name, split) => {
    const h = make();
    const turns = numbered();
    // Numbers must arrive in order, so the half of a turn that goes first takes the lower numbers.
    let seq = 1;
    const [first, second] = split(turns.map((t) => t.rows)).map((rows) => rows.map((r) => ({ ...r, seq: seq++ })));
    const marks = turns.map((t) => ({ ...mark(t.agent, Math.max(...[...first!, ...second!].filter((r) => r.agent === t.agent).map((r) => r.seq)), t.agent), tool: t.rows[0]!.tool as "claude" }));
    h.open(false);
    // The marks come with the first rows, so a turn is complete when its last row arrives.
    if (first!.length > 0) await h.send(batch(first!, second!.length === 0 ? marks : []));
    h.open(true);
    if (second!.length > 0) await h.send(batch(second!, marks));
    // Each file holds its part, so the read below is of the files that the case names.
    const stored = (file: string) => h.query<{ n: number }>(file, "SELECT COUNT(*) AS n FROM device_capture_rows")[0]?.n ?? 0;
    expect([stored(h.old), stored(h.sessions)]).toEqual([first!.length, second!.length]);
    const exported = await h.service.exportAll(DEV.userId, READ_ALL, { offset: 0 });
    const read = exported.lines.flatMap((line) => (JSON.parse(line) as { rows: CaptureRow[] }).rows);
    const hash = (rows: CaptureRow[]) => rows.map((r) => sha(JSON.stringify(r))).sort();
    expect(hash(read)).toEqual(hash([...first!, ...second!]));

    const one = make();
    one.open(false);
    await one.send(batch([...first!, ...second!], marks));
    await one.drain();
    await h.drain();
    const timelines = (r: Rig) => turns.map((t) => r.store.itemsOf(r.store.turnOfKey({ deviceId: DEV.deviceId, streamId: STREAM, turnId: t.agent, agentKey: t.agent } as never)!));
    expect(timelines(one).some((items) => items.length > 0)).toBe(true);
    expect(timelines(h)).toEqual(timelines(one));
  });
});

const MiB = 1024 * 1024;

describe("a read of the history file above the size of one step", () => {
  it("gives at most 4 MiB of a git blob at once", async () => {
    const h = make();
    h.open(false);
    // A part holds 192 KiB, so its base64 text is at the limit of a part.
    const large = randomBytes(5 * MiB);
    const PART = 192 * 1024;
    const ref = { sha256: createHash("sha256").update(large).digest("hex"), size: large.length, total: Math.ceil(large.length / PART) };
    for (let index = 0; index < ref.total; index++) {
      await h.frame(2, { stream_id: STREAM, seq: 3, upload_id: ref.sha256, sha256: ref.sha256, total: ref.total, index, data: large.subarray(index * PART, (index + 1) * PART).toString("base64") });
    }
    await h.send(batch(exchanges(1).slice(0, 2), [{ ...mark("t1", 2), git: { ...git, changes: { repos: [{ path: ".", diff: ref, untracked: [] }] } } }]));
    h.open(true);
    const slice = h.service.gitBlobSlice(DEV.userId, READ_ALL, { turnId: "t1", sha256: ref.sha256, offset: 1, length: ref.size })!;
    expect(slice.length).toBe(4 * MiB);
    expect(Buffer.from(slice.data, "base64").equals(large.subarray(1, 1 + 4 * MiB))).toBe(true);
  });

  it("reads the rows of a turn in steps of at most 4 MB", async () => {
    const h = make();
    h.open(false);
    // Nine rows of about 600 KiB each as they are stored: six fit in a step of 4 MiB. A batch takes one of them.
    const rows = exchanges(1, 3).map((r) => ({ ...r, raw: randomBytes(600 * 1024).toString("base64") }));
    for (const [i, row] of rows.entries()) await h.send(batch([row], i === rows.length - 1 ? [mark("big", rows.length)] : []));
    h.open(true);
    const db = h.store.connection();
    const clock = vi.spyOn(performance, "now").mockReturnValue(0);
    const prepare = db.prepare.bind(db);
    let bodies = 0;
    db.prepare = ((sql: string) => {
      const statement = prepare(sql);
      if (sql.startsWith("SELECT body FROM other.device_capture_rows")) {
        const get = statement.get.bind(statement);
        statement.get = ((...args: never[]) => (bodies++, get(...args))) as typeof statement.get;
      }
      return statement;
    }) as typeof db.prepare;
    const turn = h.store.turnOfKey({ deviceId: DEV.deviceId, streamId: STREAM, turnId: "big", agentKey: AGENT } as never)!;
    try {
      const reading = h.store.rowsOfTurn(turn, turn.startSeq);
      // What runs before other work can is the list and the first step.
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(bodies).toBe(6);
      expect(await reading).toHaveLength(rows.length);
      expect(bodies).toBe(rows.length);
    } finally {
      clock.mockRestore();
    }
  });
});

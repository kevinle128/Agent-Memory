/** The session route reads the turns of one team in steps, and says when turns of the session before the start have no record. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { captureDbPath, DeviceCaptureStore, type TurnRecord } from "../device-capture/store.js";
import { sessionTurnsOfTeam } from "../device-capture/test-support.js";
import { makeSkillLoadRouteTable } from "./skill-load-handlers.js";

const T = Date.parse("2026-12-09T04:00:00Z");
const AUTH = { serviceId: "default", apiKey: "key" };

const meta = {
  isConfiguredMemorySystemUserKey: () => false,
  verifyAuth: async () => ({ user_id: "admin", user_type: "normal" }),
  getTeamMember: async () => ({ role: "admin", status: "active" }),
  getTeamById: async () => ({ owner_user_id: "owner" }),
};

let dir: string;
let store: DeviceCaptureStore;
let open: boolean;

/** A start of Core: `loadsFrom` is the clock at which skill loads are turned on, or null while the setting is off. */
function start(sessionsFile: boolean, loadsFrom: number | null) {
  store = new DeviceCaptureStore(captureDbPath(path.join(dir, "metadata.db")), { sessionsFile });
  store.init();
  open = true;
  if (loadsFrom !== null) store.enableSkillLoads(loadsFrom);
}
function close() {
  if (open) store.close();
  open = false;
}
function restart(sessionsFile: boolean, loadsFrom: number | null) {
  close();
  start(sessionsFile, loadsFrom);
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "session-route-"));
});
afterEach(() => {
  vi.restoreAllMocks();
  close();
  rmSync(dir, { recursive: true, force: true });
});

interface Turn {
  turn: string;
  session: string;
  endedAt: number;
  user?: string;
  team?: string;
  stream?: string;
  complete?: 0 | 1;
}

/** A turn, stored as it is in the file that takes the writes. */
function add(t: Turn) {
  store.connection()
    .prepare(
      `INSERT INTO device_capture_turns (device_id, stream_id, turn_id, user_id, session_id, tool, end_seq, ended_at, complete, timeline_done, l0_done, langfuse_done, team_id, resolved)
       VALUES ('dev-a', ?, ?, ?, ?, 'claude', 1, ?, ?, 1, 1, 1, ?, 1)`,
    )
    .run(t.stream ?? "s1", t.turn, t.user ?? "user-a", t.session, t.endedAt, t.complete ?? 1, t.team ?? "team-1");
}
function addMany(count: number, t: (i: number) => Turn) {
  store.connection().exec("BEGIN");
  for (let i = 0; i < count; i++) add(t(i));
  store.connection().exec("COMMIT");
}

/** A load of a turn; the load tables lie in the sessions file, which takes the writes here. */
function load(turn: string, name: string, at: number, stream = "s1") {
  store.connection()
    .prepare("INSERT INTO main.device_capture_skill_loads (device_id, stream_id, turn_id, item_key, call_id, how, skill_name, skill_path, partial, edited, sha256, loaded_at) VALUES ('dev-a', ?, ?, ?, NULL, 'read', ?, NULL, 0, 0, NULL, ?)")
    .run(stream, turn, `${name}.0`, name, at);
}

/** Turns of the time before the sessions file, then the sessions file without skill loads, then loads. */
async function world() {
  start(false, null);
  add({ turn: "h1", session: "old-in-history", endedAt: T - 5000 });
  add({ turn: "h2", session: "old-in-other-team", endedAt: T - 4000, team: "team-2" });
  add({ turn: "h3", session: "old-then-new", endedAt: T - 3000 });
  add({ turn: "h4", session: "old-not-finished", endedAt: T - 2000, complete: 0 });
  add({ turn: "h5", session: "old-of-another-user", endedAt: T - 2000, user: "user-b" });
  add({ turn: "h6", session: "old-only-in-other-team", endedAt: T - 1000, team: "team-2" });
  restart(true, null);
  add({ turn: "m9", session: "old-only-in-other-team", endedAt: T + 500, complete: 0 });
  add({ turn: "m1", session: "old-in-sessions", endedAt: T - 100 });
  add({ turn: "m2", session: "old-then-new", endedAt: T + 1000 });
  add({ turn: "m3", session: "old-in-other-team", endedAt: T + 1000 });
  add({ turn: "m4", session: "new", endedAt: T + 2000 });
  add({ turn: "m5", session: "new", endedAt: T + 3000, stream: "s2" });
  add({ turn: "m6", session: "new", endedAt: T + 4000, stream: "s3" });
  add({ turn: "m7", session: "new-in-other-team", endedAt: T + 1000, team: "team-2" });
  load("m4", "beta", T + 1900);
  load("m4", "alpha", T + 1500);
  load("m5", "gamma", T + 1500, "s2");
  load("m7", "delta", T + 900);
}

const SESSIONS = ["new", "old-in-history", "old-in-sessions", "old-then-new", "old-in-other-team", "old-not-finished", "old-of-another-user", "new-in-other-team", "unknown", "arrives-late", "old-only-in-other-team"];

const ask = async (session: string) => {
  const handler = makeSkillLoadRouteTable()["/v3/session-history/skill-loads/session"]!;
  const out = (await handler({ user_key: "k", team_id: "team-1", user_id: "user-a", session_id: session }, AUTH, "r", { getSkillLoadStore: () => store, getMetadataService: async () => meta })) as { code: number; data: any };
  expect(out.code).toBe(0);
  return out.data;
};

/** The answer as the statements that the other readers use give it. */
async function expected(session: string) {
  const since = store.skillLoadsStartedAt();
  const turns = await sessionTurnsOfTeam(store, "user-a", "team-1", session);
  return {
    loads: store.skillLoadsOfSession("user-a", "team-1", session, turns).map((l) => [l.load.name, l.turn.turnId, l.turn.streamId]),
    before: since !== null && turns.some((t) => t.endedAt < since),
  };
}

/** Each step of a read takes one turn, because the clock is past its time at once. */
const oneTurnPerStep = () => {
  let now = 0;
  return vi.spyOn(performance, "now").mockImplementation(() => (now += 1000));
};

/** Runs `fn` in the first pause after the first read of turns. */
function inFirstPause(fn: () => void) {
  const db = store.connection();
  const prepare = db.prepare.bind(db);
  let armed = true;
  return vi.spyOn(db, "prepare").mockImplementation((s) => {
    if (armed && s.includes("ORDER BY ended_at, rowid")) (armed = false), setTimeout(fn, 0);
    return prepare(s);
  });
}

/** Asks each session, and checks the answer, that other work ran while its turns were read, and that no statement read them all. */
async function answersAsNow() {
  const want = Object.fromEntries(await Promise.all(SESSIONS.map(async (s) => [s, await expected(s)] as const)));
  const spy = vi.spyOn(store, "skillLoadsOfSession");
  oneTurnPerStep();
  let ran = 0;
  const other = setInterval(() => ran++, 1);
  const got: typeof want = {};
  for (const s of SESSIONS) {
    const at = ran;
    const data = await ask(s);
    expect(ran).toBeGreaterThan(at);
    got[s] = { loads: data.loads.map((l: any) => [l.name, l.turn_id, l.stream_id]), before: "no_record_before" in data };
    if (data.no_record_before) expect(data.no_record_before).toBe(data.recording_since);
  }
  clearInterval(other);
  expect(got).toEqual(want);
  expect(spy).not.toHaveBeenCalled();
  return want;
}

const before = (want: Record<string, { before: boolean }>) => Object.keys(want).filter((s) => want[s]!.before);
const OLD = ["old-in-history", "old-in-sessions", "old-then-new"];

describe("the session route, for turns that ended before the start", () => {
  it("says so for a session that the team had before the start", async () => {
    await world();
    restart(true, T);
    const want = await answersAsNow();
    expect(before(want)).toEqual(OLD);
    expect(want.new!.loads).toEqual([["alpha", "m4", "s1"], ["gamma", "m5", "s2"], ["beta", "m4", "s1"]]);
  });

  it("when skill loads are off after they were on", async () => {
    await world();
    restart(true, T);
    restart(true, null);
    add({ turn: "late", session: "arrives-late", endedAt: T - 10 });
    expect(before(await answersAsNow())).toEqual([...OLD, "arrives-late"]);
  });

  it("when the sessions file is off after it was on, and the history file got turns since then", async () => {
    await world();
    restart(true, T);
    restart(false, T);
    add({ turn: "h9", session: "new", endedAt: T - 10 });
    expect(before(await answersAsNow())).toEqual(["new", ...OLD]);
  });

  it("gives the loads of the later turns of such a session", async () => {
    await world();
    restart(true, T);
    load("m2", "epsilon", T + 1000);
    expect(await ask("old-then-new")).toMatchObject({ loads: [{ name: "epsilon", turn_id: "m2" }], no_record_before: new Date(T).toISOString() });
  });
});

describe("the read of the session route", () => {
  // A turn moves from the file that takes no writes to the one that does, so the read takes that file first.
  it.each([["the history file to the sessions file", true], ["the sessions file to the history file", false]])(
    "gives each load one time when its turn moves from %s during a pause",
    async (_, on) => {
      start(!on, on ? null : T);
      add({ turn: "old-file", session: "moves", endedAt: T + 1000 });
      const loads = () => (load("old-file", "alpha", T + 900), load("new-file", "beta", T + 1900));
      if (!on) loads();
      restart(on, T);
      add({ turn: "new-file", session: "moves", endedAt: T + 2000 });
      if (on) loads();
      const turn = store.turnsOf("user-a", 1, 0, { turnId: "old-file" })[0]!;
      const moved = () => !!store.connection().prepare("SELECT 1 FROM main.device_capture_turns WHERE turn_id = 'old-file'").get();
      expect(moved()).toBe(false);
      oneTurnPerStep();
      let move: Promise<void> | undefined;
      inFirstPause(() => (move = store.prepareMoves([turn]).then(() => store.setLangfuseDone(turn))));
      const data = await ask("moves");
      await move;
      expect(moved()).toBe(true);
      expect(data.loads.map((l: any) => [l.name, l.turn_id])).toEqual([["alpha", "old-file"], ["beta", "new-file"]]);
    },
  );

  it("lets other work run between the loads of a session with many loaded turns", async () => {
    start(true, T);
    addMany(5, (i) => ({ turn: `t${i}`, session: "long", endedAt: T + i }));
    for (let i = 0; i < 5; i++) load(`t${i}`, `skill-${i}`, T + i);
    const db = store.connection();
    const prepare = db.prepare.bind(db);
    let ran = 0;
    const at: number[] = [];
    vi.spyOn(db, "prepare").mockImplementation((s) => (s.includes("l.device_id = ?") && at.push(ran), prepare(s)));
    oneTurnPerStep();
    const other = setInterval(() => ran++, 1);
    expect((await ask("long")).loads).toHaveLength(5);
    clearInterval(other);
    expect(at).toHaveLength(5);
    expect(new Set(at).size).toBe(5);
  });

  it("gives one request at a time a step, when several run", async () => {
    await world();
    restart(true, T);
    restart(false, T);
    const db = store.connection();
    const prepare = db.prepare.bind(db);
    let ran = 0;
    const steps: [number, unknown][] = [];
    vi.spyOn(db, "prepare").mockImplementation((s) => {
      const statement = prepare(s);
      if (s.includes("ORDER BY ended_at, rowid")) {
        const iterate = statement.iterate.bind(statement);
        statement.iterate = ((...args: (string | number)[]) => (steps.push([ran, args[0]]), iterate(...args))) as typeof statement.iterate;
      }
      return statement;
    });
    oneTurnPerStep();
    const other = setInterval(() => ran++, 1);
    await Promise.all(["new", "old-then-new", "unknown"].map(ask));
    clearInterval(other);
    expect(steps.length).toBeGreaterThan(6);
    const shared = steps.filter(([at, session]) => steps.some(([a, s]) => a === at && s !== session));
    expect(shared).toEqual([]);
  });

  // The interval above runs between two steps that are back to back, so this one takes real time and reads the real clock.
  it("leaves a pause after the step of one request before the step of another", async () => {
    start(true, T);
    for (const s of ["a", "b"]) for (let i = 0; i < 3; i++) (add({ turn: s + i, session: s, endedAt: T + i }), load(s + i, "alpha", T + i));
    const db = store.connection();
    const prepare = db.prepare.bind(db);
    const started: number[] = [];
    vi.spyOn(db, "prepare").mockImplementation((s) => {
      if (s.includes("l.device_id = ?")) {
        started.push(Date.now());
        while (Date.now() - started.at(-1)! < 20);
      }
      return prepare(s);
    });
    oneTurnPerStep();
    await Promise.all(["a", "b"].map(ask));
    expect(started).toHaveLength(6);
    expect(Math.min(...started.slice(1).map((at, i) => at - started[i]!))).toBeGreaterThan(30);
  });

  it("answers the next request after a request whose read failed", async () => {
    await world();
    restart(true, T);
    const want = await ask("new");
    const db = store.connection();
    const prepare = db.prepare.bind(db);
    let fail = true;
    vi.spyOn(db, "prepare").mockImplementation((s) => {
      if (fail && s.includes("ORDER BY ended_at, rowid")) {
        fail = false;
        throw new Error("read failed");
      }
      return prepare(s);
    });
    oneTurnPerStep();
    const [failed, next] = await Promise.allSettled([ask("new"), ask("new")]);
    expect(failed).toMatchObject({ status: "rejected", reason: { message: "read failed" } });
    expect(next).toEqual({ status: "fulfilled", value: want });
  });

  const delta = { itemKey: "delta.0", callId: null, how: "read" as const, name: "delta", path: null, partial: false, edited: false, sha256: null, ts: T + 900 };
  it.each([
    ["ends", ["alpha", "beta", "gamma"], (turn: TurnRecord) => void store.markComplete(turn, 0)],
    ["gets other loads", ["delta", "beta", "gamma"], (turn: TurnRecord) => void store.setTimeline(turn, [], undefined, [delta])],
  ])("gives each load one time when a turn that stays in its file %s during a pause", async (what, names, write) => {
    start(true, T);
    for (const [i, name] of ["alpha", "beta", "gamma"].entries()) {
      add({ turn: `t${i}`, session: "written", endedAt: T + 1000 + i });
      load(`t${i}`, name, T + 900 + i);
    }
    const turn = store.turnsOf("user-a", 1, 0, { turnId: "t0" })[0]!;
    if (what === "ends") store.connection().exec("UPDATE device_capture_turns SET complete = 0 WHERE turn_id = 't0'");
    oneTurnPerStep();
    let wrote = false;
    inFirstPause(() => (write(turn), (wrote = true)));
    const data = await ask("written");
    expect(wrote).toBe(true);
    expect(data.loads.map((l: any) => [l.name, l.turn_id])).toEqual(names.map((name, i) => [name, `t${i}`]));
  });

  // The time of an answer must not tell the caller whether a session of another team exists.
  it("reads the same turns for an unknown session and for a session of another team", async () => {
    await world();
    add({ turn: "h7", session: "only-old-in-other-team", endedAt: T - 900, team: "team-2" });
    restart(true, T);
    const db = store.connection();
    const prepare = db.prepare.bind(db);
    let walks: string[] = [];
    vi.spyOn(db, "prepare").mockImplementation((s) => {
      const statement = prepare(s);
      if (s.includes("ORDER BY ended_at, rowid")) {
        const iterate = statement.iterate.bind(statement);
        // Without the session id in front, and without the place reached at the end.
        statement.iterate = ((...args: (string | number)[]) => (walks.push(JSON.stringify([s, args.slice(1, -2)])), iterate(...args))) as typeof statement.iterate;
      }
      return statement;
    });
    const read = async (session: string) => {
      walks = [];
      expect(await ask(session)).toMatchObject({ loads: [] });
      return walks;
    };
    const unknown = await read("unknown");
    // Each file, by team from the start and then before it.
    expect(unknown).toHaveLength(4);
    expect(await read("new-in-other-team")).toEqual(unknown);
    expect(await read("only-old-in-other-team")).toEqual(unknown);
  });

  it("ends with an error when the store closes during a pause", async () => {
    await world();
    restart(true, T);
    const clock = oneTurnPerStep();
    inFirstPause(close);
    await expect(ask("new")).rejects.toThrow();
    const asked = clock.mock.calls.length;
    await new Promise<void>((r) => setTimeout(r, 50));
    expect(clock.mock.calls.length).toBe(asked);
  });

  it("reads the turns of the person in one team only, in the order of its index, so a step reads no more than it visits", async () => {
    await world();
    restart(true, T);
    restart(false, T);
    const db = store.connection();
    const prepare = db.prepare.bind(db);
    const sql = new Set<string>();
    vi.spyOn(db, "prepare").mockImplementation((s) => (sql.add(s), prepare(s)));
    await ask("new");
    vi.restoreAllMocks();
    // One statement for each of the two files, run from the start and before it.
    const walks = [...sql].filter((s) => s.includes("ORDER BY ended_at, rowid"));
    expect(walks).toHaveLength(2);
    for (const s of walks) {
      const plan = prepare(`EXPLAIN QUERY PLAN ${s}`).all(...Array(s.split("?").length - 1).fill("x")).map((r) => String(r.detail)).join("\n");
      expect(plan).toContain("USING INDEX device_capture_turns_user_team (user_id=? AND team_id=?");
      expect(plan).not.toContain("TEMP B-TREE");
    }
  });
});

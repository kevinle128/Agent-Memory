/**
 * The first start on a database that an earlier version wrote: what counts as read, which sessions run again and when.
 */

import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { OTHER_SUMMARY, running, scripted, splitByQuestion, SUMMARY } from "./run-test-support.js";
import { SkillSuggestionStore } from "./store.js";
import { setup, T0 } from "./test-support.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** The time the search was first turned on, and the time of the first start of this version. */
const START = T0 - 100 * HOUR;
const NOW = T0;

/** The tables as the earlier version made them. */
const EARLIER = `
  CREATE TABLE skill_suggestion_start (id INTEGER PRIMARY KEY CHECK (id = 1), started_at INTEGER NOT NULL);
  CREATE TABLE skill_suggestion_sessions (
    user_id TEXT NOT NULL, session_id TEXT NOT NULL, agent_key TEXT,
    first_turn_end INTEGER NOT NULL, last_turn_end INTEGER NOT NULL, covered_turn_end INTEGER,
    status TEXT NOT NULL, reason TEXT NOT NULL DEFAULT '', tries INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, session_id)
  );
  CREATE INDEX skill_suggestion_sessions_due ON skill_suggestion_sessions (next_at) WHERE status = 'waiting';
  CREATE TABLE skill_suggestion_tasks (
    task_id TEXT PRIMARY KEY, team_id TEXT NOT NULL, user_id TEXT NOT NULL, session_id TEXT NOT NULL, root_session TEXT NOT NULL,
    label TEXT NOT NULL, item_ranges TEXT NOT NULL, parent_task_id TEXT, status TEXT NOT NULL, work_kind TEXT NOT NULL,
    model_calls INTEGER, summary TEXT, summary_tries INTEGER, vector_work_kind BLOB, vector_summary BLOB
  );
  CREATE INDEX skill_suggestion_tasks_session ON skill_suggestion_tasks (user_id, session_id, team_id);
  CREATE TABLE skill_suggestion_steps (
    task_id TEXT NOT NULL, step INTEGER NOT NULL, status TEXT NOT NULL, reason TEXT NOT NULL, at INTEGER NOT NULL,
    model TEXT NOT NULL, prompt_version TEXT NOT NULL, data TEXT,
    PRIMARY KEY (task_id, step)
  );
  CREATE TABLE skill_suggestion_parent_links (
    team_id TEXT NOT NULL, user_id TEXT NOT NULL, child_agent_key TEXT NOT NULL, parent_session_id TEXT NOT NULL,
    PRIMARY KEY (team_id, user_id, child_agent_key)
  );
  CREATE TABLE skill_suggestion_groups (
    group_id TEXT PRIMARY KEY, team_id TEXT NOT NULL, sessions INTEGER NOT NULL,
    title TEXT, reason TEXT, skill TEXT, skill_state TEXT, skill_reason TEXT, skill_by_name INTEGER
  );
  CREATE TABLE skill_suggestion_group_members (task_id TEXT PRIMARY KEY, group_id TEXT NOT NULL, team_id TEXT NOT NULL);
  CREATE TABLE skill_suggestion_work (
    user_id TEXT NOT NULL, session_id TEXT NOT NULL, team_id TEXT NOT NULL, digest TEXT NOT NULL,
    stored INTEGER NOT NULL DEFAULT 0, answers TEXT, fault_at INTEGER, fault_reason TEXT,
    PRIMARY KEY (user_id, session_id, team_id)
  );
  CREATE INDEX skill_suggestion_work_team ON skill_suggestion_work (team_id);
  CREATE TABLE skill_suggestion_owed (
    user_id TEXT NOT NULL, session_id TEXT NOT NULL, team_id TEXT NOT NULL,
    PRIMARY KEY (user_id, session_id, team_id)
  );
  CREATE INDEX skill_suggestion_owed_team ON skill_suggestion_owed (team_id);
  CREATE TABLE skill_suggestion_providers (
    provider TEXT PRIMARY KEY, model TEXT, ok_at INTEGER, step TEXT, reason TEXT, since INTEGER, next_at INTEGER
  );
  CREATE INDEX skill_suggestion_sessions_failed ON skill_suggestion_sessions (user_id, session_id) WHERE status = 'failed';
`;

interface Session {
  status: string;
  reason?: string;
  tries?: number;
  first?: number;
  last?: number;
  covered?: number | null;
  next?: number;
}

/** A database of the earlier version, with the rows that a test puts into it. */
function earlier(db: DatabaseSync = new DatabaseSync(":memory:")) {
  db.exec(EARLIER);
  db.prepare("INSERT INTO skill_suggestion_start (id, started_at) VALUES (1, ?)").run(START);
  return {
    db,
    session(id: string, s: Session) {
      const first = s.first ?? NOW - 10 * HOUR;
      const last = s.last ?? NOW - 5 * HOUR;
      db.prepare(`INSERT INTO skill_suggestion_sessions (user_id, session_id, first_turn_end, last_turn_end, covered_turn_end, status, reason, tries, next_at)
        VALUES ('user-a', ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, first, last, s.covered === undefined ? last : s.covered, s.status, s.reason ?? "", s.tries ?? 0, s.next ?? NOW - HOUR);
    },
    /** A stored task with the record of its split, made at `at`. */
    task(session: string, team: string, at: number, id = `${session}-${team}`) {
      db.prepare(`INSERT INTO skill_suggestion_tasks (task_id, team_id, user_id, session_id, root_session, label, item_ranges, status, work_kind)
        VALUES (?, ?, 'user-a', ?, ?, 'a task', '[]', 'done', 'work')`).run(id, team, session, session);
      db.prepare("INSERT INTO skill_suggestion_steps (task_id, step, status, reason, at, model, prompt_version) VALUES (?, 1, 'passed', '', ?, 'm', 'v')").run(id, at);
    },
    work(session: string, team: string, w: { stored: number; answers?: string; faultAt?: number }) {
      db.prepare("INSERT INTO skill_suggestion_work (user_id, session_id, team_id, digest, stored, answers, fault_at, fault_reason) VALUES ('user-a', ?, ?, 'd', ?, ?, ?, ?)")
        .run(session, team, w.stored, w.answers ?? null, w.faultAt ?? null, w.faultAt === undefined ? null : "model_call_failed provider=model step=split");
    },
    owed(session: string, team: string) {
      db.prepare("INSERT INTO skill_suggestion_owed (user_id, session_id, team_id) VALUES ('user-a', ?, ?)").run(session, team);
    },
  };
}

type Db = ReturnType<typeof earlier>;

const start = (f: Db, now = NOW) => new SkillSuggestionStore(f.db).init({ now });
const row = (f: Db, session: string) => f.db.prepare("SELECT * FROM skill_suggestion_sessions WHERE session_id = ?").get(session) as Record<string, unknown>;
const readBefore = (f: Db, session: string, team = "team-1") =>
  (f.db.prepare("SELECT read_before FROM skill_suggestion_work WHERE session_id = ? AND team_id = ?").get(session, team) as { read_before: number | null } | undefined)?.read_before;
const dump = (f: Db) =>
  ["sessions", "tasks", "steps", "work", "owed", "read_turns"].map((t) => f.db.prepare(`SELECT * FROM skill_suggestion_${t} ORDER BY rowid`).all());

const SPLIT_AT = NOW - 7 * HOUR;
const COVERED = NOW - 5 * HOUR;

describe("what counts as read at the first start", () => {
  it("is all up to the covered end for a team with stored tasks, and the session stays done", () => {
    const f = earlier();
    f.session("s1", { status: "done", covered: COVERED });
    f.task("s1", "team-1", SPLIT_AT);
    f.work("s1", "team-1", { stored: 1 });
    start(f);
    expect(readBefore(f, "s1")).toBe(COVERED);
    expect(row(f, "s1")).toMatchObject({ status: "done", covered_turn_end: COVERED, unread_from: null, part_from: null, part_end: null });
  });

  it("is all up to the newest split when a turn came after the stored tasks", () => {
    const f = earlier();
    f.session("s1", { status: "waiting", covered: null });
    f.task("s1", "team-1", SPLIT_AT - HOUR, "old");
    f.task("s1", "team-1", SPLIT_AT, "new");
    f.work("s1", "team-1", { stored: 1 });
    start(f);
    expect(readBefore(f, "s1")).toBe(SPLIT_AT);
    expect(row(f, "s1")).toMatchObject({ status: "waiting", unread_from: NOW - 10 * HOUR, part_from: null });
  });

  it("is all up to the covered end for a split that gave no task", () => {
    const f = earlier();
    f.session("s1", { status: "done", covered: COVERED });
    f.work("s1", "team-1", { stored: 1 });
    start(f);
    expect(readBefore(f, "s1")).toBe(COVERED);
  });

  it("gets a work row for stored tasks that have none", () => {
    const f = earlier();
    f.session("s1", { status: "done", covered: COVERED });
    f.task("s1", "team-1", SPLIT_AT);
    f.session("s2", { status: "waiting", covered: null });
    f.task("s2", "team-1", SPLIT_AT);
    start(f);
    expect([readBefore(f, "s1"), readBefore(f, "s2")]).toEqual([COVERED, SPLIT_AT]);
  });

  it("is nothing for a cut split with no task, and its answers stay", () => {
    const f = earlier();
    f.session("s1", { status: "waiting", covered: null });
    f.work("s1", "team-1", { stored: 0, answers: '{"version":"v","windows":[]}' });
    start(f);
    expect(readBefore(f, "s1")).toBeNull();
    expect(f.db.prepare("SELECT answers FROM skill_suggestion_work").get()).toEqual({ answers: '{"version":"v","windows":[]}' });
  });

  it("is all up to the earlier split when a newer one was cut off", () => {
    const f = earlier();
    f.session("s1", { status: "waiting", covered: null });
    f.task("s1", "team-1", SPLIT_AT);
    f.work("s1", "team-1", { stored: 0, answers: '{"version":"v","windows":[]}' });
    start(f);
    expect(readBefore(f, "s1")).toBe(SPLIT_AT);
  });

  it("is set for each team by itself: an owed team with no task is read when it is on again", () => {
    const f = earlier();
    f.session("s1", { status: "skipped", reason: "team_off", covered: COVERED });
    f.task("s1", "team-1", SPLIT_AT);
    f.work("s1", "team-1", { stored: 1 });
    f.owed("s1", "team-2");
    start(f);
    expect(readBefore(f, "s1", "team-1")).toBe(COVERED);
    expect(readBefore(f, "s1", "team-2")).toBeUndefined();
    expect(row(f, "s1")).toMatchObject({ status: "skipped", reason: "team_off" });
  });

  it("of an owed team with earlier tasks ends at its newest split, not at the covered end of the other team", () => {
    const f = earlier();
    f.session("s1", { status: "skipped", reason: "team_off", covered: COVERED });
    f.task("s1", "team-1", SPLIT_AT);
    f.work("s1", "team-1", { stored: 1 });
    f.owed("s1", "team-1");
    start(f);
    expect(readBefore(f, "s1")).toBe(SPLIT_AT);
  });
});

describe("the sessions at the first start", () => {
  it("spreads the waiting ones over three hours in the order they were due, not before their first hour", () => {
    const f = earlier();
    for (let i = 0; i < 130; i++) f.session(`w${i}`, { status: "waiting", covered: null, next: NOW - (130 - i) * MINUTE });
    f.session("young", { status: "waiting", covered: null, first: NOW - MINUTE, last: NOW - MINUTE, next: NOW - 200 * MINUTE });
    f.session("finished", { status: "done", next: NOW - 300 * MINUTE });
    start(f);
    const n = 131;
    expect(row(f, "young").next_at).toBe(NOW - MINUTE + HOUR);
    for (const i of [0, 64, 129]) expect(row(f, `w${i}`).next_at).toBe(NOW + Math.floor(((i + 1) * 3 * HOUR) / n));
    expect(row(f, "finished")).toMatchObject({ status: "done", next_at: NOW - 300 * MINUTE });
    expect(new SkillSuggestionStore(f.db).takeDue(NOW)).toBeUndefined();
  });

  it("takes up the sessions that the earlier version left out, when a turn of them counts", () => {
    const f = earlier();
    f.session("began-before", { status: "skipped", reason: "before_start", first: START - HOUR, covered: null });
    f.session("off-then", { status: "skipped", reason: "team_off", covered: null });
    f.session("all-before", { status: "skipped", reason: "before_start", first: START - 2 * HOUR, last: START - HOUR, covered: null });
    f.session("no-team", { status: "skipped", reason: "no_team", covered: null });
    start(f);
    expect(row(f, "began-before")).toMatchObject({ status: "waiting", reason: "", unread_from: START - HOUR });
    expect(row(f, "off-then")).toMatchObject({ status: "waiting", reason: "" });
    expect(row(f, "all-before")).toMatchObject({ status: "skipped", reason: "before_start" });
    expect(row(f, "no-team")).toMatchObject({ status: "skipped", reason: "no_team" });
  });

  it("keeps the tries, the fault and the reason of a session that waits for a provider", () => {
    const f = earlier();
    f.session("s1", { status: "waiting", tries: 2, reason: "provider_quota provider=model step=split", covered: null });
    f.task("s1", "team-1", SPLIT_AT);
    f.work("s1", "team-1", { stored: 1, faultAt: NOW - HOUR });
    start(f);
    expect(row(f, "s1")).toMatchObject({ status: "waiting", tries: 2, reason: "provider_quota provider=model step=split" });
    expect(f.db.prepare("SELECT fault_at FROM skill_suggestion_work").get()).toEqual({ fault_at: NOW - HOUR });
  });

  it("lets a failed session stay, with its turns in a part", () => {
    const f = earlier();
    f.session("s1", { status: "failed", tries: 3, covered: null });
    start(f);
    expect(row(f, "s1")).toMatchObject({ status: "failed", tries: 3, unread_from: null, part_from: NOW - 10 * HOUR, part_end: NOW - 5 * HOUR });
  });

  it("counts one try for a run that Core stopped, after the columns are there", () => {
    const f = earlier();
    f.session("again", { status: "running", covered: null });
    f.session("spent", { status: "running", tries: 2, covered: null });
    start(f);
    new SkillSuggestionStore(f.db).recover(NOW, 2 * MINUTE);
    expect(row(f, "again")).toMatchObject({ status: "waiting", tries: 1, reason: "core_stopped" });
    expect(row(f, "spent")).toMatchObject({ status: "failed", tries: 3, unread_from: null });
  });

  it("changes nothing at a second start", () => {
    const f = earlier();
    f.session("s1", { status: "waiting", covered: null });
    f.session("s2", { status: "done", covered: COVERED });
    f.task("s2", "team-1", SPLIT_AT);
    f.session("s3", { status: "failed", covered: null });
    start(f);
    const before = dump(f);
    start(f, NOW + 10 * HOUR);
    expect(dump(f)).toEqual(before);
  });
});

describe("a session of the earlier version after the first start", () => {
  const cleanups: (() => void)[] = [];
  afterEach(() => cleanups.splice(0).forEach((c) => c()));

  it("sends only the turns after its stored split", async () => {
    const h = setup();
    cleanups.push(h.cleanup);
    const f = earlier(h.store.connection());
    const turn = (id: string, text: string, endedAt: number) => {
      f.db.prepare(`INSERT INTO device_capture_turns (device_id, stream_id, turn_id, user_id, session_id, tool, end_seq, ended_at, complete, l0_done, timeline_done, resolved, team_id)
        VALUES ('dev-a', ?, ?, 'user-a', 's1', 'claude', 1, ?, 1, 1, 1, 1, 'team-1')`).run(id, id, endedAt);
      f.db.prepare("INSERT INTO device_capture_items (device_id, stream_id, turn_id, idx, item) VALUES ('dev-a', ?, ?, 0, ?)")
        .run(id, id, JSON.stringify({ id: "s1.0", ts: endedAt, type: "user_message", text }));
    };
    turn("t0", "split before", NOW - 6 * HOUR);
    turn("t1", "came after", NOW - 4 * HOUR);
    f.session("s1", { status: "waiting", first: NOW - 6 * HOUR, last: NOW - 4 * HOUR, covered: null });
    f.task("s1", "team-1", NOW - 5 * HOUR);
    f.work("s1", "team-1", { stored: 1 });

    const worker = h.start();
    cleanups.unshift(() => worker.stop());
    h.clock.now = NOW + 3 * HOUR;
    await worker.runDue();

    // The task of the earlier version has open steps, so a second run does them; only the read is looked at here.
    expect(h.runs.filter((r) => r.splitOnly).map((r) => r.teams.map((t) => t.items.map((i) => (i as { text: string }).text)))).toEqual([[["came after"]]]);
  });
});

describe("an open task of the earlier version", () => {
  /** A split whose one task goes on with the stored one. */
  const goOn = () => scripted({ split: (p) => splitByQuestion(p.prompt, { continues: "k1" }) });
  /** The state that the earlier version could leave: a task that is open, with no times. */
  const leaveOpen = (h: ReturnType<typeof running>, taskId: string) =>
    h.store.connection().prepare("UPDATE skill_suggestion_tasks SET status = 'ongoing', first_at = NULL, last_at = NULL WHERE task_id = ?").run(taskId);

  it("gets a new id and new results when new lines finish it, and its old group counts again", async () => {
    const h = running();
    for (const agent of ["ag1", "ag2", "ag3"]) {
      await h.turns([["A fix the failing build", 10]], agent);
      await h.due();
    }
    const old = h.task("ag1");
    expect([old.summary, old.steps.get(7)?.status, h.rows("groups")[0]!.sessions]).toEqual([SUMMARY, "passed", 3]);
    leaveOpen(h, old.taskId);
    const model = goOn();
    h.use(model);

    // The new work is another kind, so the finished task does not join the group again.
    await h.turns([["A tune the database", 10]], "ag1");
    await h.due();

    const now = h.task("ag1");
    expect(now.taskId).not.toBe(old.taskId);
    expect(now).toMatchObject({ status: "done", summary: OTHER_SUMMARY });
    expect(model.of("summary")).toHaveLength(1);
    expect(h.rows("group_members").map((m) => m.task_id).sort()).toEqual([h.task("ag2").taskId, h.task("ag3").taskId].sort());
    expect(h.rows("groups")).toEqual([expect.objectContaining({ sessions: 2 })]);
    expect(h.task("ag2").steps.get(6)).toMatchObject({ status: "stopped", reason: "fewer_than_3_sessions" });
    expect(h.task("ag2").steps.get(7)).toBeUndefined();
  });

  it("keeps its id when it has no step after its split", async () => {
    const h = running(scripted({ split: (p) => splitByQuestion(p.prompt, { status: "ongoing" }) }));
    await h.turns([["A fix the failing build", 10]], "ag1");
    await h.due();
    const old = h.task("ag1");
    leaveOpen(h, old.taskId);
    h.use(goOn());

    await h.turns([["A and the rest", 10]], "ag1");
    await h.due();

    expect(h.task("ag1")).toMatchObject({ taskId: old.taskId, status: "done", summary: SUMMARY });
  });
});

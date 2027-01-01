/**
 * A statement that reads the history file finds its rows through an index on the stream, the user or the hash, so its cost does
 * not grow with the size of that file. A step also stays in order over both files.
 */

import { DatabaseSync, type StatementSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { READ_ALL } from "./read-access.js";
import { AGENT, batch, DEV, exchanges, mark, rig, STREAM, T0, type Rig } from "./sessions-test-support.js";
import type { TurnStep } from "./store.js";

const rigs: Rig[] = [];
const make = () => (rigs.push(rig()), rigs.at(-1)!);
afterEach(() => {
  for (const r of rigs.splice(0)) r.remove();
});

const STEPS: TurnStep[] = ["timeline", "task", "l0", "langfuse"];
const turnOf = (turnId: string) => ({ deviceId: DEV.deviceId, streamId: STREAM, turnId, agentKey: AGENT });
/** Puts every turn of a file back to waiting for every step, as a file from before the steps ran. */
function waiting(file: string): void {
  const db = new DatabaseSync(file);
  db.exec("UPDATE device_capture_turns SET timeline_done = 0, resolved = 0, l0_done = 0, langfuse_done = 0, recorded = 1");
  db.close();
}

describe("a step over two capture files", () => {
  it.each(["t1", "t2"])("takes up the first turn of the stream when %s is the one that moved", async (moved) => {
    const h = make();
    h.open(false);
    await h.send(batch(exchanges(1), [mark("t1", 3)]));
    await h.send(batch(exchanges(4), [mark("t2", 6)]));
    h.close();
    waiting(h.old);
    const before = new DatabaseSync(h.old);
    before.exec(`DELETE FROM device_capture_l1_outbox;
      INSERT INTO device_capture_l1_outbox (device_id, stream_id, turn_id, round_total, rounds, team_id, agent_id) VALUES
        ('${DEV.deviceId}', '${STREAM}', 't1', 1, 1, 'team-1', 'a'), ('${DEV.deviceId}', '${STREAM}', 't2', 2, 1, 'team-1', 'a')`);
    before.close();
    h.open(true);
    // A wait of no length marks the turn, so it moves and still waits.
    const turn = h.store.turnOfKey({ ...turnOf(moved), endSeq: 0 } as never)!;
    await h.store.prepareMoves([turn]);
    h.store.deferLangfuse(turn, 0);
    expect(h.query(h.sessions, "SELECT turn_id FROM device_capture_turns")).toEqual([{ turn_id: moved }]);
    // The earlier turn holds back the later one, whichever file each is in: at each step and for the notices.
    for (const step of ["timeline", "task"] as const) expect(h.store.headTurns(step, 10).map((t) => t.turnId), step).toEqual(["t1"]);
    expect(h.store.nextNotices(10).map((n) => n.turnId)).toEqual(["t1"]);
    // The L0 step takes a turn once its timeline and its task are there.
    for (const file of [h.old, h.sessions]) {
      const db = new DatabaseSync(file);
      db.exec("UPDATE device_capture_turns SET timeline_done = 1, resolved = 1");
      db.close();
    }
    expect(h.store.headTurns("l0", 10).map((t) => t.turnId)).toEqual(["t1"]);
    expect(h.store.headTurns("langfuse", 10, { teamId: "team-1", now: T0 }).map((t) => t.turnId)).toEqual(["t1"]);
  });
});

/** Every statement the store prepares on its connection from now on. */
function record(h: Rig): Set<string> {
  const db = h.store.connection();
  const seen = new Set<string>();
  const prepare = db.prepare.bind(db);
  db.prepare = ((sql: string): StatementSync => (seen.add(sql), prepare(sql))) as typeof db.prepare;
  return seen;
}

/** Lines of a plan that walk a capture table of the history file without an index that narrows it. */
function badLines(h: Rig, sql: string): string[] {
  const db = h.store.connection();
  const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...Array<number>(sql.split("?").length - 1).fill(1)) as { detail: string }[];
  return plan
    .map((p) => p.detail)
    .filter((d) => {
      if (/^SCAN /.test(d)) return !/^SCAN (\(subquery|pids\b|requests\b|CONSTANT ROW|[\w.]+ USING (COVERING )?INDEX (device_capture_turns_waiting_\w+|device_capture_l1_outbox_unsent)\b)/.test(d);
      // The pids of one key, which the statement holds itself.
      if (/^SEARCH pids\b/.test(d)) return false;
      // A search must name the stream, the user or the hash; a walk over streams is a page of its own.
      // The waiting turns of one team are a part of the index of all waiting turns, which the export may walk.
      if (/USING INDEX device_capture_turns_waiting_langfuse_team \(team_id=\?\)/.test(d)) return false;
      return /^SEARCH (?!\(subquery)/.test(d) && !/device_id=\? AND stream_id=\?|\(device_id,stream_id\)>|user_id=\?|sha256=\?|device_id=\? AND batch_id=\?|type=|state=\?|step=\?/.test(d) && !/device_id=\?\)/.test(d);
    });
}

describe("the statements on the history file", () => {
  it.each([false, true])("search it by the stream, the user or the hash, conversations %s", async (conversations) => {
    const h = make();
    h.identityDown = true;
    h.open(false);
    await h.send(batch(exchanges(1).slice(0, 2), [mark("t1", 2)]));
    await h.send(batch(exchanges(3, 2), [mark("t3", 8)]));
    h.identityDown = false;
    h.sender = { send: async () => ({ outcome: "sent" }) };
    h.open(true, { conversations });
    const seen = record(h);
    await h.send(batch([{ ...exchanges(1)[2]!, seq: 9 }]));
    await h.send(batch(exchanges(10), [mark("t2", 5)]));
    await h.send(batch(exchanges(13, 2), [mark("t4", 18)]));
    for (let i = 0; i < 10; i++) await h.send(batch(exchanges(22 + 3 * i)));
    await h.send(batch(exchanges(19)));
    await h.drain();
    await h.read();
    h.store.turnsOf(DEV.userId, 10, 0, { scope: READ_ALL });
    await h.store.sessionTurns(DEV.userId, "session-1", 0, T0 * 2);
    h.store.teamIdsOf(DEV.userId);
    h.store.oldestTurnAt(DEV.userId, READ_ALL);
    h.store.gitBlobSlice("0".repeat(64), 0, 10);
    for (const step of STEPS) h.store.headTurns(step as "langfuse", 10, { teamId: "team-1", now: T0 });
    if (conversations) h.store.dueTurns(10, { after: { deviceId: DEV.deviceId, streamId: STREAM } });

    const onHistory = [...seen].filter((sql) => /\bother\./.test(sql) && /^\s*(SELECT|WITH|INSERT|UPDATE|DELETE)/i.test(sql));
    expect(onHistory.length).toBeGreaterThan(20);
    expect(onHistory.flatMap((sql) => badLines(h, sql).map((line) => `${line} <- ${sql.replace(/\s+/g, " ").slice(0, 100)}`))).toEqual([]);

    // The list of the rows of a turn walks the requests of each file once, and that walk finds the late replies of both files.
    const rowLists = onHistory.filter((sql) => / late INDEXED BY /.test(sql));
    expect(rowLists.length).toBeGreaterThan(0);
    const db = h.store.connection();
    for (const sql of rowLists) {
      const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...Array<number>(sql.split("?").length - 1).fill(1)) as { detail: string }[];
      // A file without a row of the turn is left out of the statement.
      const walks = sql.split("requests(ex) AS MATERIALIZED").length - 1;
      expect(plan.filter((p) => p.detail.startsWith("SEARCH q USING INDEX device_capture_rows_key "))).toHaveLength(walks);
    }
  });

  it("finds a waiting head past 50,000 turns that moved", { timeout: 60_000 }, async () => {
    const h = make();
    h.open(false);
    await h.send(batch(exchanges(1), [mark("t1", 3)]));
    h.close();
    waiting(h.old);
    h.open(true);
    await h.send(batch(exchanges(4)));
    h.close();
    // The history file holds 50,000 copies that still wait for a step; the copies that replaced them in the sessions file are done.
    const fill = `WITH RECURSIVE n(i) AS (VALUES (1) UNION ALL SELECT i + 1 FROM n WHERE i < 50000)
      INSERT INTO device_capture_turns (device_id, stream_id, turn_id, user_id, session_id, tool, agent_key, start_seq, end_seq, ended_at, complete, recorded, resolved, timeline_done, l0_done, langfuse_done, rev)
      SELECT '${DEV.deviceId}', '${STREAM}', 'm' || i, '${DEV.userId}', 's', 'claude', '${AGENT}', i, i + 1, i`;
    for (const [file, done, rev] of [[h.old, 0, 0], [h.sessions, 1, 1]] as const) {
      const db = new DatabaseSync(file);
      db.exec(`${fill}, 1, 1, ${done}, ${done}, ${done}, ${done}, ${rev} FROM n`);
      db.close();
    }
    // One turn that waits comes after all of them, so the head query has to pass every stale copy.
    const db = new DatabaseSync(h.old);
    db.exec("UPDATE device_capture_turns SET l0_done = 1 WHERE turn_id = 't1'");
    db.exec(`INSERT INTO device_capture_turns (device_id, stream_id, turn_id, user_id, session_id, tool, agent_key, start_seq, end_seq, ended_at, complete, recorded, resolved, timeline_done, l0_done)
      VALUES ('${DEV.deviceId}', '${STREAM}', 'last', '${DEV.userId}', 's', 'claude', '${AGENT}', 60000, 60001, 60001, 1, 1, 1, 1, 0)`);
    db.close();
    h.open(true);
    const at = performance.now();
    const heads = h.store.headTurns("l0", 10);
    const ms = Math.round(performance.now() - at);
    process.stdout.write(`head past 50,000 moved turns: ${ms} ms\n`);
    expect(heads.map((t) => t.turnId)).toEqual(["last"]);
    expect(ms).toBeLessThan(5_000);
  });
});

describe("the statements of the reads over all owners", () => {
  it("never scan the turns or the items, in either file", async () => {
    const h = make();
    h.open(false);
    await h.send(batch(exchanges(1), [mark("t1", 3)]));
    h.open(true);
    await h.send(batch(exchanges(4), [mark("t2", 6)]));
    await h.drain();
    h.now = T0 * 2;
    // The viewer has a task in team-2; another owner has turns that the admin rule and the task rule reach.
    for (const file of [h.old, h.sessions]) {
      const db = new DatabaseSync(file);
      db.exec("UPDATE device_capture_turns SET team_id = 'team-2', task_id = 'task-1'");
      db.exec(`INSERT INTO device_capture_turns (device_id, stream_id, turn_id, user_id, session_id, tool, end_seq, ended_at, complete, team_id, task_id)
        SELECT device_id, stream_id, 'b-' || turn_id, 'user-b', session_id, tool, end_seq, ended_at, 1, 'team-2', 'task-1' FROM device_capture_turns`);
      db.close();
    }
    const seen = record(h);
    const roles: Record<string, "admin" | "member"> = { "team-1": "admin", "team-2": "member" };
    const deps = { teamsOf: async () => Object.keys(roles), roleOf: async (teamId: string) => roles[teamId] ?? null, usernameOf: async (id: string) => id };
    const list = (q: object) => h.service.sessionsFor(DEV.userId, deps, { limit: 1, ...q });
    const first = await list({});
    expect(first.next).not.toBeNull();
    for (const q of [{ after: first.next! }, { sessionContains: "sess" }, { user: "user-b" }, { teamId: "team-1" }, { teamId: "team-2" }, { taskId: "task-1" }, { teamId: "team-2", taskId: "task-1" }]) await list(q);
    const page = await h.service.sessionFor(DEV.userId, deps, { sessionId: "session-1", user: "user-b", limit: 1 });
    expect(page).toMatchObject({ status: "ok" });
    await h.service.sessionFor(DEV.userId, deps, { sessionId: "session-1", user: "user-b", limit: 1, from: (page as { next: { ended_at: number; stream_id: string; turn_id: string } }).next });

    const read = [...seen].filter((sql) => /device_capture_(turns|items)/.test(sql) && /^\s*(SELECT|WITH)/i.test(sql));
    expect(read.some((sql) => /\bother\.device_capture_turns/.test(sql))).toBe(true);
    expect(read.some((sql) => /\bmain\.device_capture_turns/.test(sql))).toBe(true);
    expect(read.some((sql) => /device_capture_turns_user_team/.test(sql))).toBe(true);
    expect(read.some((sql) => /device_capture_turns_user_task/.test(sql))).toBe(true);
    const db = h.store.connection();
    const plans = read.flatMap((sql) => (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...Array<number>(sql.split("?").length - 1).fill(1)) as { detail: string }[]).map((p) => `${p.detail} <- ${sql.replace(/\s+/g, " ").slice(0, 120)}`));
    // A walk is allowed only over a result set: a subquery, or the recursive table `o` of the owners.
    expect(plans.filter((line) => /^SCAN (?!\(subquery|o\b|CONSTANT ROW)/.test(line))).toEqual([]);
    // Every search names the user, or the whole key of one turn.
    expect(plans.filter((line) => /^SEARCH (t|c|device_capture)\b/.test(line) && !/\(user_id[=>]\?|device_id=\? AND stream_id=\? AND turn_id=\?/.test(line))).toEqual([]);
  });
});

describe("the statement that reads one conversation", () => {
  // Else it can read all calls of the conversation once for each of its pieces, which holds Core for seconds.
  it("goes from the calls to the piece of each by its key", () => {
    const h = make();
    h.open(true, { conversations: true });
    const db = h.store.connection();
    db.exec("INSERT INTO device_capture_conversations (user_id, team_id, tool, session_id, subagent_id, started_at, current_cursor) VALUES ('u', 't', 'claude', 's', '', 0, 1)");
    const seen = record(h);
    h.store.conversationVersion(1);
    const sql = [...seen].find((s) => s.includes("device_capture_conversation_pieces"))!;
    const plan = (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(1, 0, 1) as { detail: string }[]).map((p) => p.detail);
    expect(plan[0]).toContain("SEARCH t USING INDEX device_capture_turn_calls_conversation (conversation=?)");
    expect(plan[1]).toContain("(conversation=? AND n=?)");
  });
});

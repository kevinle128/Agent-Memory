/**
 * The durable state of the search for repeated tasks, in tables of its own in the capture database, on the connection of the
 * capture store. A state row is one session of one user: when it is due and how its last run ended. It holds keys, times and
 * codes only, because a session can hold turns of several teams. Tasks, the records of their steps, parent links and groups
 * belong to one team, and every read of them is bound to it. A work row holds what one team of a session has paid for but
 * not stored as tasks, and a provider row holds the stop of a provider for all sessions.
 *
 * A session is split while it runs, a part at a time. `unread_from` is the oldest turn end with work that no run has taken,
 * `part_from` and `part_end` are the turn ends that a run reads, and a read row holds the items of a turn that a split has
 * stored: only those are not sent again.
 *
 * No method awaits: a transaction that stayed open across a model call would fail the capture write that shares the connection.
 */

import type { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import type { TurnChange } from "../device-capture/store.js";
import { createJudgeTable, rowedLoads, storeUses, type UseOwner } from "../skill-judge/store.js";
import type { NewUse } from "../skill-judge/uses.js";
import type { GroupName } from "./check.js";
import { providerOf, type Provider, type Step } from "./model.js";
import type { Checked } from "./split.js";

export type SessionStatus = "waiting" | "running" | "done" | "failed" | "skipped";
export type StepStatus = "passed" | "stopped" | "waiting" | "failed";

/** Owner limit: a kind of work is worth a skill when this many different sessions did it. */
export const MIN_GROUP_SESSIONS = 3;
/** A probability of "yes" from which two tasks are the same kind of work. */
export const SAME_KIND = 0.5;
/** A session is failed after this many tries at the same step. */
export const MAX_TRIES = 3;
/** The first run of a session comes this long after the end of its first turn. */
export const FIRST_RUN_MS = 60 * 60_000;
/** A session that runs is split again at these steps after its last run, not after each turn. */
export const RUN_EVERY_MS = 3 * 60 * 60_000;

/** The first of these steps after the time of the two parameters, counted from the time the row was due. */
const NEXT_STEP = `CASE WHEN next_at > ? THEN next_at ELSE next_at + (CAST((? - next_at) / ${RUN_EVERY_MS} AS INTEGER) + 1) * ${RUN_EVERY_MS} END`;
/** Puts the part of a row back to what no run has taken. */
const GIVE_BACK = "unread_from = MIN(COALESCE(unread_from, part_from), COALESCE(part_from, unread_from)), part_from = NULL, part_end = NULL";
/** The tasks of one team in one session, with `t` for the task table. */
const OF_SESSION = "t.user_id = ? AND t.session_id = ? AND t.team_id = ?";
/**
 * A finished task whose steps have not ended: a step of it waits, or no step stopped or failed it and its skill check has not
 * passed. A step that waits counts also beside a stopped one, which another session can write.
 */
const OPEN_STEPS = `t.status = 'done' AND (EXISTS (SELECT 1 FROM skill_suggestion_steps e WHERE e.task_id = t.task_id AND e.status = 'waiting')
  OR NOT EXISTS (SELECT 1 FROM skill_suggestion_steps e WHERE e.task_id = t.task_id AND (e.status IN ('stopped', 'failed') OR (e.step = 7 AND e.status = 'passed'))))`;

export interface TeamSessions {
  done: number;
  waiting: number;
  failed: number;
}

export interface SessionRow {
  userId: string;
  sessionId: string;
  agentKey: string | null;
  firstTurnEnd: number;
  lastTurnEnd: number;
  /** The turn ends that this run reads. */
  partFrom: number;
  partEnd: number;
  /** When the run took the row. */
  takenAt: number;
  tries: number;
}

/** What a work row keeps until its split is stored. */
interface Answers {
  version: string;
  windows: (Checked | null)[];
}

export interface StepRecord {
  status: StepStatus;
  /** A fixed code, empty when there is nothing to say. */
  reason: string;
  at: number;
  model: string;
  promptVersion: string;
  /** What the step found. A record that is written without it keeps what it had. */
  data?: StepData;
}

export interface StepData {
  /** The tasks that came close to this one, with their scores. */
  candidates?: { taskId: string; score: number }[];
  /** Each answer about a pair of this task and another, the "no" answers too. */
  answers?: { taskId: string; probability: number; model?: string }[];
  /** The answers about the group of this task and the task itself. */
  guide?: number;
  fit?: number;
  skill?: number;
  /** The model that gave `guide`, `fit` and `skill`; the model of the record of this step named the group. */
  judge?: string;
  /** The paid name of the group, until its check is written. */
  name?: GroupName & { digest: string };
}

/** A task as a run leaves it: a new one, or a stored one with what the lines of a part add to it. */
export interface TaskWrite {
  /** The stored task that the lines go on with; null for a new one. */
  taskId: string | null;
  label: string;
  /** All the captured items of the task, as runs of first and last item key. */
  itemRanges: [string, string][];
  /** The position of the parent in the same list, or a stored task. */
  parent: number | string | null;
  status: string;
  workKind: string;
  /** The user said something in the new lines: what a finished task held may be wrong now. */
  byUser: boolean;
  /** The ends of the first and the last turn that gave it lines; null when not known. */
  firstAt: number | null;
  lastAt: number | null;
  /** The record of the split step. */
  split: StepRecord;
  /** The skill uses of the task, for the judge; absent when this run does not look at them. */
  uses?: NewUse[];
}

/** The items of one turn that a split has read. */
export interface TurnRead {
  deviceId: string;
  streamId: string;
  turnId: string;
  items: string[];
}

export interface TeamSplit {
  teamId: string;
  tasks: readonly TaskWrite[];
  read: readonly TurnRead[];
  on?: boolean;
}

export interface Task {
  taskId: string;
  label: string;
  itemRanges: [string, string][];
  parentTaskId: string | null;
  status: string;
  workKind: string;
  modelCalls: number | null;
  summary: string | null;
  summaryTries: number | null;
  firstAt: number | null;
  lastAt: number | null;
  /** By step number. */
  steps: Map<number, StepRecord>;
}

/** What the comparison of two tasks reads of each. */
export interface TaskRef {
  taskId: string;
  teamId: string;
  userId: string;
  sessionId: string;
  /** The session at the top of the parent chain: tasks of one root are one piece of work. */
  root: string;
  workKind: string;
  summary: string;
}

export interface Vectors {
  workKind: Float32Array;
  summary: Float32Array;
}

interface PeerVector extends TaskRef {
  stepRowid: number;
  vectors: Vectors;
}

// Only vectors of one model compare, the search record names its model, and the own root is excluded.
const PEER_FILTER = `e.step = 4 AND e.model = ? AND t.team_id = ? AND t.vector_work_kind IS NOT NULL
  AND NOT (t.user_id = ? AND t.root_session = ?)`;
// CROSS JOIN makes SQLite read tasks first, so the closing list touches only pages that the parts have read.
const PEER_FROM = "FROM skill_suggestion_tasks t CROSS JOIN skill_suggestion_steps e ON e.task_id = t.task_id";
// This window limits row numbers read, not rows that match the filters.
export const PEER_WINDOW = 50;

export interface GroupSkill {
  title: string;
  reason: string;
  skill: string | null;
  /** "checked": the decision provider agreed. "not_checked": a skill was found, but its name may not be sent. Null: no skill. */
  skillState: "checked" | "not_checked" | null;
  skillReason: string | null;
  /** The skill is known by name only, from a machine of a member. */
  skillByName: boolean;
}

/** One root of one user, as a key: two users can have the same session id. */
export const rootKey = (t: Pick<TaskRef, "userId" | "root">): string => JSON.stringify([t.userId, t.root]);

/**
 * A task counts under the root of its session, and the root comes from the parent links of the team of the task only: one
 * session can be a helper for one team and not for another.
 */
const TASK_REF = `SELECT t.task_id, t.team_id, t.user_id, t.session_id, t.root_session AS root, t.work_kind, t.summary`;

const toRef = (r: Record<string, unknown>): TaskRef => ({
  taskId: String(r.task_id), teamId: String(r.team_id), userId: String(r.user_id), sessionId: String(r.session_id), root: String(r.root),
  workKind: String(r.work_kind), summary: String(r.summary ?? ""),
});

/** node:sqlite gives bytes at any offset; a copy is aligned for floats. */
const toVector = (blob: unknown): Float32Array => new Float32Array(Uint8Array.from(blob as Uint8Array).buffer);
const toBlob = (v: Float32Array): Uint8Array => new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
const toPeerVector = (r: Record<string, unknown>): PeerVector => ({
  ...toRef(r), stepRowid: Number(r.step_rowid),
  vectors: { workKind: toVector(r.vector_work_kind), summary: toVector(r.vector_summary) },
});

export class SkillSuggestionStore {
  constructor(private readonly db: DatabaseSync) {}

  /**
   * Creates and widens the tables of the search only: no capture table is altered or read. `judge`: the table of the
   * judgements may be made. `now`: the time of a first start on the tables of an earlier version.
   */
  init(o: { judge?: boolean; now?: number } = {}): void {
    if (o.judge) createJudgeTable(this.db);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS skill_suggestion_start (id INTEGER PRIMARY KEY CHECK (id = 1), started_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS skill_suggestion_sessions (
        user_id TEXT NOT NULL, session_id TEXT NOT NULL, agent_key TEXT,
        first_turn_end INTEGER NOT NULL, last_turn_end INTEGER NOT NULL, covered_turn_end INTEGER,
        status TEXT NOT NULL, reason TEXT NOT NULL DEFAULT '', tries INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL,
        unread_from INTEGER, part_from INTEGER, part_end INTEGER,
        PRIMARY KEY (user_id, session_id)
      );
      CREATE TABLE IF NOT EXISTS skill_suggestion_read_turns (
        device_id TEXT NOT NULL, stream_id TEXT NOT NULL, turn_id TEXT NOT NULL, items TEXT NOT NULL,
        PRIMARY KEY (device_id, stream_id, turn_id)
      );
      CREATE INDEX IF NOT EXISTS skill_suggestion_sessions_due ON skill_suggestion_sessions (next_at) WHERE status = 'waiting';
      CREATE TABLE IF NOT EXISTS skill_suggestion_tasks (
        task_id TEXT PRIMARY KEY, team_id TEXT NOT NULL, user_id TEXT NOT NULL, session_id TEXT NOT NULL, root_session TEXT NOT NULL,
        label TEXT NOT NULL, item_ranges TEXT NOT NULL, parent_task_id TEXT, status TEXT NOT NULL, work_kind TEXT NOT NULL,
        model_calls INTEGER, summary TEXT, summary_tries INTEGER, vector_work_kind BLOB, vector_summary BLOB,
        first_at INTEGER, last_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS skill_suggestion_tasks_session ON skill_suggestion_tasks (user_id, session_id, team_id);
      CREATE TABLE IF NOT EXISTS skill_suggestion_steps (
        task_id TEXT NOT NULL, step INTEGER NOT NULL, status TEXT NOT NULL, reason TEXT NOT NULL, at INTEGER NOT NULL,
        model TEXT NOT NULL, prompt_version TEXT NOT NULL, data TEXT,
        PRIMARY KEY (task_id, step)
      );
      CREATE TABLE IF NOT EXISTS skill_suggestion_parent_links (
        team_id TEXT NOT NULL, user_id TEXT NOT NULL, child_agent_key TEXT NOT NULL, parent_session_id TEXT NOT NULL,
        PRIMARY KEY (team_id, user_id, child_agent_key)
      );
      CREATE TABLE IF NOT EXISTS skill_suggestion_groups (
        group_id TEXT PRIMARY KEY, team_id TEXT NOT NULL, sessions INTEGER NOT NULL,
        title TEXT, reason TEXT, skill TEXT, skill_state TEXT, skill_reason TEXT, skill_by_name INTEGER
      );
      CREATE TABLE IF NOT EXISTS skill_suggestion_group_members (task_id TEXT PRIMARY KEY, group_id TEXT NOT NULL, team_id TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS skill_suggestion_work (
        user_id TEXT NOT NULL, session_id TEXT NOT NULL, team_id TEXT NOT NULL, digest TEXT NOT NULL,
        stored INTEGER NOT NULL DEFAULT 0, answers TEXT, fault_at INTEGER, fault_reason TEXT, read_before INTEGER,
        PRIMARY KEY (user_id, session_id, team_id)
      );
      CREATE INDEX IF NOT EXISTS skill_suggestion_work_team ON skill_suggestion_work (team_id);
      CREATE TABLE IF NOT EXISTS skill_suggestion_owed (
        user_id TEXT NOT NULL, session_id TEXT NOT NULL, team_id TEXT NOT NULL,
        PRIMARY KEY (user_id, session_id, team_id)
      );
      CREATE INDEX IF NOT EXISTS skill_suggestion_owed_team ON skill_suggestion_owed (team_id);
      CREATE TABLE IF NOT EXISTS skill_suggestion_providers (
        provider TEXT PRIMARY KEY, model TEXT, ok_at INTEGER, step TEXT, reason TEXT, since INTEGER, next_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS skill_suggestion_sessions_failed ON skill_suggestion_sessions (user_id, session_id) WHERE status = 'failed';
    `);
    if (!this.db.prepare("SELECT 1 FROM pragma_table_info('skill_suggestion_sessions') WHERE name = 'unread_from'").get()) {
      this.tx(() => this.firstStart(o.now ?? Date.now()));
    }
  }

  /**
   * Adds the columns to the tables of an earlier version, which split each session once as a whole, and says what of each
   * session is read already. It runs in one transaction, so a second start finds the columns and changes nothing.
   */
  private firstStart(now: number): void {
    const add = (table: string, ...columns: string[]) => columns.forEach((c) => this.db.exec(`ALTER TABLE skill_suggestion_${table} ADD COLUMN ${c} INTEGER`));
    add("sessions", "unread_from", "part_from", "part_end");
    add("work", "read_before");
    add("tasks", "first_at", "last_at");
    const owed = (s: string) => `EXISTS (SELECT 1 FROM skill_suggestion_owed o WHERE o.user_id = ${s}.user_id AND o.session_id = ${s}.session_id`;
    this.db.exec(`
      INSERT INTO skill_suggestion_work (user_id, session_id, team_id, digest, stored)
        SELECT DISTINCT user_id, session_id, team_id, '', 1 FROM skill_suggestion_tasks WHERE TRUE ON CONFLICT DO NOTHING;
      -- A stored split that is not cut off covers its team up to the covered end. Else the newest split of the team tells it: a
      -- run was dropped when a turn arrived before its store, so each turn up to that split was read.
      UPDATE skill_suggestion_work AS w SET read_before = (SELECT CASE
          WHEN w.stored = 1 AND s.covered_turn_end IS NOT NULL AND NOT ${owed("w")} AND o.team_id = w.team_id) THEN s.covered_turn_end
          ELSE (SELECT MAX(e.at) FROM skill_suggestion_tasks t JOIN skill_suggestion_steps e ON e.task_id = t.task_id AND e.step = 1
            WHERE t.user_id = w.user_id AND t.session_id = w.session_id AND t.team_id = w.team_id)
        END FROM skill_suggestion_sessions s WHERE s.user_id = w.user_id AND s.session_id = w.session_id);
    `);
    this.db
      .prepare(`UPDATE skill_suggestion_sessions AS s SET status = 'waiting', reason = '', tries = 0
        WHERE status = 'skipped' AND (reason = 'before_start' OR (reason = 'team_off' AND NOT ${owed("s")})))
          AND last_turn_end >= (SELECT started_at FROM skill_suggestion_start WHERE id = 1)`)
      .run();
    // A failed or cut run keeps its turns in a part; a row that waits takes them at its next run.
    this.db.exec(`
      UPDATE skill_suggestion_sessions AS s SET unread_from = first_turn_end
        WHERE covered_turn_end IS NULL AND (status = 'waiting' OR (status = 'skipped' AND reason = 'team_off' AND ${owed("s")})));
      UPDATE skill_suggestion_sessions SET part_from = first_turn_end, part_end = last_turn_end
        WHERE covered_turn_end IS NULL AND status IN ('failed', 'running');
    `);
    // The sessions that wait are spread over one step, so that the first start does not split them all at once.
    const waiting = this.db.prepare("SELECT rowid AS id FROM skill_suggestion_sessions WHERE status = 'waiting' ORDER BY next_at").all() as { id: number }[];
    const at = this.db.prepare("UPDATE skill_suggestion_sessions SET next_at = MAX(first_turn_end + ?, ?) WHERE rowid = ?");
    waiting.forEach(({ id }, rank) => at.run(FIRST_RUN_MS, now + Math.floor((rank * RUN_EVERY_MS) / waiting.length), id));
  }

  /**
   * Takes the start row over from the other capture file, when the write file has none. Without it, every session that began
   * before the switch of files would count as one from before the search was turned on. The rest of the state stays there.
   */
  carryStart(): void {
    if (!this.db.prepare("SELECT 1 FROM pragma_database_list WHERE name = 'other'").get()) return;
    if (!this.db.prepare("SELECT 1 FROM other.sqlite_master WHERE type = 'table' AND name = 'skill_suggestion_start'").get()) return;
    this.db.exec("INSERT OR IGNORE INTO main.skill_suggestion_start (id, started_at) SELECT id, started_at FROM other.skill_suggestion_start WHERE id = 1");
  }

  /** The time the search was first turned on. It is written once: a restart, or off and on again, keeps the first value. */
  startedAt(now: number): number {
    this.db.prepare("INSERT OR IGNORE INTO skill_suggestion_start (id, started_at) VALUES (1, ?)").run(now);
    return Number((this.db.prepare("SELECT started_at FROM skill_suggestion_start WHERE id = 1").get() as { started_at: number }).started_at);
  }

  /** The time the search was first turned on; null when it never ran. */
  firstStartedAt(): number | null {
    const r = this.db.prepare("SELECT started_at FROM skill_suggestion_start WHERE id = 1").get() as { started_at: number } | undefined;
    return r ? Number(r.started_at) : null;
  }

  /**
   * The turn ends that a session spans, and whether its stored splits cover them all for a team: when they do, no split is to
   * come. A team that is owed a split is not covered.
   */
  turnSpan(userId: string, sessionId: string, teamId: string): { first: number; last: number; covered: boolean } | undefined {
    const r = this.sessionFor(userId, sessionId, teamId);
    return r && { first: Number(r.first_turn_end), last: Number(r.last_turn_end), covered: r.covered_turn_end != null && !r.owed };
  }

  /** How the last run of a session stands for a team. `covered`: its stored tasks come from all the turns of the session. */
  runState(userId: string, sessionId: string, teamId: string): { status: SessionStatus; reason: string; covered: boolean; owed: boolean } | undefined {
    const r = this.sessionFor(userId, sessionId, teamId);
    return r && { status: r.status, reason: r.reason, covered: r.covered_turn_end != null && !r.owed, owed: !!r.owed };
  }

  private sessionFor(userId: string, sessionId: string, teamId: string) {
    return this.db
      .prepare(`SELECT first_turn_end, last_turn_end, covered_turn_end, status, reason,
        EXISTS (SELECT 1 FROM skill_suggestion_owed o WHERE o.user_id = s.user_id AND o.session_id = s.session_id AND o.team_id = ?) AS owed
        FROM skill_suggestion_sessions s WHERE user_id = ? AND session_id = ?`)
      .get(teamId, userId, sessionId) as
      | { first_turn_end: number; last_turn_end: number; covered_turn_end: number | null; status: SessionStatus; reason: string; owed: number }
      | undefined;
  }

  /**
   * Notes the oldest turn end that each session has to read now. A session that waits or runs keeps its time; one that rests
   * runs again at its next step. It runs inside the capture write, so it stays small. A new or reopened turn makes what a run
   * covered stale.
   */
  noteTurns(turns: TurnChange[], now: number, firstWaitMs: number): void {
    const sessions = new Map<string, TurnChange & { firstEnd: number }>();
    for (const t of turns) {
      const key = JSON.stringify([t.userId, t.sessionId]);
      const have = sessions.get(key);
      if (!have) sessions.set(key, { ...t, firstEnd: t.endedAt });
      else {
        have.firstEnd = Math.min(have.firstEnd, t.endedAt);
        have.endedAt = Math.max(have.endedAt, t.endedAt);
      }
    }
    const state = this.db.prepare("SELECT status FROM skill_suggestion_sessions WHERE user_id = ? AND session_id = ?");
    // A row that failed gives its part back: the next part is a larger one, with new text for the model.
    const up = this.db.prepare(`
      INSERT INTO skill_suggestion_sessions (user_id, session_id, agent_key, first_turn_end, last_turn_end, status, next_at, unread_from)
      VALUES (?, ?, ?, ?, ?, 'waiting', ?, ?)
      ON CONFLICT (user_id, session_id) DO UPDATE SET
        agent_key = COALESCE(excluded.agent_key, agent_key),
        first_turn_end = MIN(first_turn_end, excluded.first_turn_end),
        last_turn_end = MAX(last_turn_end, excluded.last_turn_end),
        covered_turn_end = NULL,
        unread_from = MIN(excluded.unread_from, COALESCE(unread_from, excluded.unread_from),
          CASE status WHEN 'failed' THEN COALESCE(part_from, excluded.unread_from) ELSE excluded.unread_from END),
        part_from = CASE status WHEN 'failed' THEN NULL ELSE part_from END,
        part_end = CASE status WHEN 'failed' THEN NULL ELSE part_end END,
        status = CASE WHEN status IN ('waiting', 'running') THEN status ELSE 'waiting' END,
        reason = CASE WHEN status IN ('waiting', 'running') THEN reason ELSE '' END,
        tries = CASE WHEN status IN ('waiting', 'running') THEN tries ELSE 0 END,
        next_at = CASE WHEN status IN ('waiting', 'running') THEN next_at ELSE ${NEXT_STEP} END`);
    for (const s of sessions.values()) {
      const before = (state.get(s.userId, s.sessionId) as { status: SessionStatus } | undefined)?.status;
      up.run(s.userId, s.sessionId, s.agentKey, s.firstEnd, s.endedAt, s.firstEnd + firstWaitMs, s.firstEnd, now, now);
      if (before === "failed") this.retryFailed(s);
      else if (before === "done" || before === "skipped") this.clearFaults(s);
    }
  }

  /** The faults and the failed steps of a session get new tries, as when a model changes. */
  private retryFailed(s: Pick<SessionRow, "userId" | "sessionId">): void {
    this.db
      .prepare(`UPDATE skill_suggestion_steps SET status = 'waiting' WHERE status = 'failed'
        AND task_id IN (SELECT task_id FROM skill_suggestion_tasks WHERE user_id = ? AND session_id = ?)`)
      .run(s.userId, s.sessionId);
    this.clearFaults(s);
  }

  /** A run that a restart cut off counts one try, and runs again after the wait of that try. */
  recover(now: number, backoffMs: number): void {
    const spent = this.db
      .prepare("SELECT user_id AS userId, session_id AS sessionId FROM skill_suggestion_sessions WHERE status = 'running' AND tries + 1 >= ? AND unread_from IS NOT NULL")
      .all(MAX_TRIES) as { userId: string; sessionId: string }[];
    // A turn that arrived during the run gets a larger part: no try is left for the old one only.
    for (const s of spent) this.tx(() => void (this.settle(s, `status = 'waiting', reason = '', tries = 0, next_at = ${NEXT_STEP}, ${GIVE_BACK}`, now, now) && this.retryFailed(s)));
    this.db
      .prepare(`UPDATE skill_suggestion_sessions SET status = CASE WHEN tries + 1 >= ? THEN 'failed' ELSE 'waiting' END,
        tries = tries + 1, reason = 'core_stopped', next_at = ? + ? * (1 << tries) WHERE status = 'running'`)
      .run(MAX_TRIES, now, backoffMs);
  }

  /**
   * The session that has been due the longest, now marked running. A row without a part gets one: from the oldest turn that no
   * run has taken to the newest turn. A row that kept its part runs it again. `split` names the sessions whose split is
   * stored, as JSON of user and session: with `ofSplit` only one of those is taken, without it only another one.
   */
  takeDue(now: number, split: readonly string[] = [], ofSplit = false): SessionRow | undefined {
    const r = this.db
      .prepare(`UPDATE skill_suggestion_sessions SET status = 'running',
          part_from = CASE WHEN part_end IS NULL THEN COALESCE(unread_from, first_turn_end) ELSE part_from END,
          unread_from = CASE WHEN part_end IS NULL THEN NULL ELSE unread_from END,
          part_end = COALESCE(part_end, last_turn_end)
        WHERE rowid = (
          SELECT rowid FROM skill_suggestion_sessions INDEXED BY skill_suggestion_sessions_due WHERE status = 'waiting' AND next_at <= ?
            AND (user_id, session_id) ${ofSplit ? "IN" : "NOT IN"} (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?))
          ORDER BY next_at LIMIT 1
        ) RETURNING user_id, session_id, agent_key, first_turn_end, last_turn_end, part_from, part_end, tries`)
      .get(now, JSON.stringify(split)) as { user_id: string; session_id: string; agent_key: string | null; first_turn_end: number; last_turn_end: number; part_from: number; part_end: number; tries: number } | undefined;
    if (!r) return undefined;
    return {
      userId: r.user_id, sessionId: r.session_id, agentKey: r.agent_key, firstTurnEnd: Number(r.first_turn_end), lastTurnEnd: Number(r.last_turn_end),
      partFrom: Number(r.part_from), partEnd: Number(r.part_end), takenAt: now, tries: Number(r.tries),
    };
  }

  /** False once the run has ended. A turn that arrives during a run leaves it running: the next part takes the turn. */
  isRunning(s: Pick<SessionRow, "userId" | "sessionId">): boolean {
    return !!this.db.prepare("SELECT 1 FROM skill_suggestion_sessions WHERE user_id = ? AND session_id = ? AND status = 'running'").get(s.userId, s.sessionId);
  }

  /** The end of the part that a waiting row keeps; undefined when the row does not wait or has no part. */
  waitingPart(s: Pick<SessionRow, "userId" | "sessionId">): number | undefined {
    const r = this.db.prepare("SELECT part_end FROM skill_suggestion_sessions WHERE user_id = ? AND session_id = ? AND status = 'waiting'").get(s.userId, s.sessionId) as
      | { part_end: number | null }
      | undefined;
    return r?.part_end ?? undefined;
  }

  /** The writes of a run change only a row that is still `running`. False when the run no longer owns the row. */
  private settle(s: Pick<SessionRow, "userId" | "sessionId">, set: string, ...args: (string | number)[]): boolean {
    const sql = `UPDATE skill_suggestion_sessions SET ${set} WHERE user_id = ? AND session_id = ? AND status = 'running'`;
    return Number(this.db.prepare(sql).run(...args, s.userId, s.sessionId).changes) > 0;
  }

  defer(s: SessionRow, nextAt: number): void {
    this.settle(s, "status = 'waiting', next_at = ?", nextAt);
  }

  /** A run that waits for a provider. It counts no try, so a long wait loses no session. */
  wait(s: SessionRow, reason: string, nextAt: number): void {
    this.settle(s, "status = 'waiting', reason = ?, next_at = ?", reason, nextAt);
  }

  // Each end below writes `waiting` when a turn arrived during the run: else that turn would wait for one more turn.

  /** The end of a run that left nothing of its part out. */
  finish(s: SessionRow): void {
    this.tx(() => {
      const set = `status = CASE WHEN unread_from IS NULL THEN 'done' ELSE 'waiting' END, reason = '', tries = 0,
        covered_turn_end = CASE WHEN unread_from IS NULL THEN part_end END, part_from = NULL, part_end = NULL, next_at = ?`;
      if (this.settle(s, set, s.takenAt + RUN_EVERY_MS)) this.writeOwed(s, []);
    });
  }

  /**
   * The end of a run that searched no team that is off. `owed`: those of them that have turns to read. The part goes back, so
   * that its turns are found when the team is on again.
   */
  finishOff(s: SessionRow, owed: readonly string[]): void {
    this.tx(() => {
      const set = `status = CASE WHEN unread_from IS NULL THEN 'skipped' ELSE 'waiting' END,
        reason = CASE WHEN unread_from IS NULL THEN 'team_off' ELSE '' END,
        next_at = CASE WHEN unread_from IS NULL THEN next_at ELSE ? END, covered_turn_end = NULL, ${GIVE_BACK}`;
      if (this.settle(s, set, s.takenAt + RUN_EVERY_MS)) this.writeOwed(s, owed);
    });
  }

  /** A part with too little work goes back, and the session waits one step more for it to grow. */
  tooSmall(s: SessionRow, now: number): void {
    this.settle(s, `status = 'waiting', reason = '', next_at = ${NEXT_STEP}, covered_turn_end = NULL, ${GIVE_BACK}`, now, now);
  }

  /** Whether a team of the session had work before this run. */
  hasWork(s: Pick<SessionRow, "userId" | "sessionId">): boolean {
    return !!this.db.prepare("SELECT 1 FROM skill_suggestion_work WHERE user_id = ? AND session_id = ? LIMIT 1").get(s.userId, s.sessionId);
  }

  private writeOwed(s: Pick<SessionRow, "userId" | "sessionId">, teamIds: readonly string[]): void {
    this.db.prepare("DELETE FROM skill_suggestion_owed WHERE user_id = ? AND session_id = ?").run(s.userId, s.sessionId);
    const add = this.db.prepare("INSERT INTO skill_suggestion_owed (user_id, session_id, team_id) VALUES (?, ?, ?)");
    for (const teamId of teamIds) add.run(s.userId, s.sessionId, teamId);
  }

  /** The teams, each with the person of the session, that a session which was skipped as off owes a split. */
  owedTeams(): { teamId: string; userId: string }[] {
    return this.db
      .prepare(`SELECT DISTINCT o.team_id AS teamId, o.user_id AS userId FROM skill_suggestion_owed o
        JOIN skill_suggestion_sessions s ON s.user_id = o.user_id AND s.session_id = o.session_id
        WHERE s.status = 'skipped' AND s.reason = 'team_off'`)
      .all() as { teamId: string; userId: string }[];
  }

  /** Makes the skipped sessions of this person that owe this team due now, with no tries. */
  reopenOwed({ teamId, userId }: { teamId: string; userId: string }, now: number): void {
    this.db
      .prepare(`UPDATE skill_suggestion_sessions SET status = 'waiting', reason = '', tries = 0, next_at = ?
        WHERE status = 'skipped' AND reason = 'team_off'
          AND (user_id, session_id) IN (SELECT user_id, session_id FROM skill_suggestion_owed WHERE team_id = ? AND user_id = ?)`)
      .run(now, teamId, userId);
  }

  /** The sessions that the search has taken for a team, by how they stand for it; of these persons only when a list is given. */
  teamSessions(teamId: string, userIds?: readonly string[]): TeamSessions {
    // A session has one state for all its teams: after a skip for a team that is off, only what a team is owed tells them apart.
    // A run opens no work row for a team that is off, so such a session is only in what the team is owed.
    const rows = this.db
      .prepare(`SELECT CASE
          WHEN s.status IN ('done', 'failed') THEN s.status
          WHEN s.status IN ('waiting', 'running') THEN 'waiting'
          WHEN s.reason = 'team_off' THEN CASE WHEN EXISTS (SELECT 1 FROM skill_suggestion_owed o
            WHERE o.user_id = t.user_id AND o.session_id = t.session_id AND o.team_id = t.team_id) THEN 'waiting' ELSE 'done' END
        END AS state, COUNT(*) AS n
        FROM (SELECT user_id, session_id, team_id FROM skill_suggestion_work WHERE team_id = ?
          UNION SELECT user_id, session_id, team_id FROM skill_suggestion_owed WHERE team_id = ?) t
        JOIN skill_suggestion_sessions s ON s.user_id = t.user_id AND s.session_id = t.session_id
        ${userIds ? `WHERE t.user_id IN (${userIds.map(() => "?").join(", ")})` : ""}
        GROUP BY state`)
      .all(teamId, teamId, ...(userIds ?? [])) as { state: keyof TeamSessions | null; n: number }[];
    const counts: TeamSessions = { done: 0, waiting: 0, failed: 0 };
    for (const row of rows) if (row.state) counts[row.state] = Number(row.n);
    return counts;
  }

  skip(s: SessionRow, reason: string): void {
    this.tx(() => {
      const set = `status = CASE WHEN unread_from IS NULL THEN 'skipped' ELSE 'waiting' END, reason = CASE WHEN unread_from IS NULL THEN ? ELSE '' END,
        next_at = CASE WHEN unread_from IS NULL THEN next_at ELSE ? END, part_from = NULL, part_end = NULL`;
      if (this.settle(s, set, reason, s.takenAt + RUN_EVERY_MS)) this.writeOwed(s, []);
    });
  }

  tries(s: Pick<SessionRow, "userId" | "sessionId">): number {
    const r = this.db.prepare("SELECT tries FROM skill_suggestion_sessions WHERE user_id = ? AND session_id = ?").get(s.userId, s.sessionId) as { tries: number } | undefined;
    return Number(r?.tries ?? 0);
  }

  /** One failed try, or the end at once when no further try can help. The wait doubles with each try. Gives the number of tries. */
  fail(s: SessionRow, reason: string, now: number, backoffMs: number, final: boolean): number {
    const tries = final ? MAX_TRIES : this.tries(s) + 1;
    const retryAt = now + backoffMs * 2 ** (tries - 1);
    this.tx(() => {
      if (tries < MAX_TRIES) return void this.settle(s, "status = 'waiting', tries = ?, reason = ?, next_at = ?", tries, reason, retryAt);
      // A turn that arrived during the run gets a larger part, with new tries.
      const again = `status = 'waiting', tries = 0, reason = '', next_at = ?, ${GIVE_BACK}`;
      const arrived = "user_id = ? AND session_id = ? AND unread_from IS NOT NULL";
      if (this.db.prepare(`SELECT 1 FROM skill_suggestion_sessions WHERE ${arrived}`).get(s.userId, s.sessionId)) {
        if (this.settle(s, again, s.takenAt + RUN_EVERY_MS)) this.retryFailed(s);
      } else this.settle(s, "status = 'failed', tries = ?, reason = ?, next_at = ?", tries, reason, retryAt);
    });
    return tries;
  }

  // ── Unfinished work of a session ──

  /** The kept work of one team for this history and prompt. */
  openWork(s: Pick<SessionRow, "userId" | "sessionId">, teamId: string, digest: string, version: string): { stored: boolean; windows: (Checked | null)[] } {
    return this.tx(() => {
      const nothing = { stored: false, windows: [] };
      if (!this.isRunning(s)) return nothing;
      const key = [s.userId, s.sessionId, teamId];
      const where = "user_id = ? AND session_id = ? AND team_id = ?";
      const row = this.db.prepare(`SELECT digest, stored, answers FROM skill_suggestion_work WHERE ${where}`).get(...key) as
        | { digest: string; stored: number; answers: string | null }
        | undefined;
      if (!row) {
        this.db.prepare("INSERT INTO skill_suggestion_work (user_id, session_id, team_id, digest) VALUES (?, ?, ?, ?)").run(...key, digest);
        return nothing;
      }
      if (row.digest !== digest) {
        this.db.prepare(`UPDATE skill_suggestion_work SET digest = ?, stored = 0, answers = NULL, fault_at = NULL, fault_reason = NULL WHERE ${where}`).run(digest, ...key);
        return nothing;
      }
      const answers = row.answers ? (JSON.parse(row.answers) as Answers) : undefined;
      return { stored: !!row.stored, windows: answers?.version === version ? answers.windows : [] };
    });
  }

  /** Whether a split of the session holds windows that were paid for and are not stored yet. */
  hasPaidWindows(s: Pick<SessionRow, "userId" | "sessionId">): boolean {
    return !!this.db.prepare("SELECT 1 FROM skill_suggestion_work WHERE user_id = ? AND session_id = ? AND answers IS NOT NULL LIMIT 1").get(s.userId, s.sessionId);
  }

  /** A finished window of a split, kept at once. Of its errors only the codes: their texts quote the answer. */
  keepWindow(s: Pick<SessionRow, "userId" | "sessionId">, teamId: string, version: string, index: number, window: Checked): void {
    this.tx(() => {
      if (!this.progress(s, teamId)) return;
      const where = "user_id = ? AND session_id = ? AND team_id = ?";
      const key = [s.userId, s.sessionId, teamId];
      const row = this.db.prepare(`SELECT answers FROM skill_suggestion_work WHERE ${where}`).get(...key) as { answers: string | null } | undefined;
      const have = row?.answers ? (JSON.parse(row.answers) as Answers) : undefined;
      const answers: Answers = have?.version === version ? have : { version, windows: [] };
      answers.windows[index] = { ...window, errors: window.errors.map(({ code }) => ({ code, text: code })) };
      this.db.prepare(`UPDATE skill_suggestion_work SET answers = ? WHERE ${where}`).run(JSON.stringify(answers), ...key);
    });
  }

  /** A paid result of a team is stored: the tries count from none again. False when the run no longer owns the session. */
  progress(s: Pick<SessionRow, "userId" | "sessionId">, teamId: string): boolean {
    if (!this.settle(s, "tries = 0")) return false;
    this.clearFaults(s, teamId);
    return true;
  }

  /** The faults of one team, or of every team of the session. */
  private clearFaults(s: Pick<SessionRow, "userId" | "sessionId">, teamId?: string): void {
    this.db
      .prepare(`UPDATE skill_suggestion_work SET fault_at = NULL, fault_reason = NULL WHERE user_id = ? AND session_id = ?${teamId === undefined ? "" : " AND team_id = ?"}`)
      .run(s.userId, s.sessionId, ...(teamId === undefined ? [] : [teamId]));
  }

  /** A fault that becomes a try once its provider answers again. */
  noteFault(s: Pick<SessionRow, "userId" | "sessionId">, teamId: string, reason: string, at: number): void {
    if (!this.isRunning(s)) return;
    this.db
      .prepare("UPDATE skill_suggestion_work SET fault_at = ?, fault_reason = ? WHERE user_id = ? AND session_id = ? AND team_id = ?")
      .run(at, reason, s.userId, s.sessionId, teamId);
  }

  /** Counts a try for each fault whose provider answered after it. Gives the reason of the last try, to fail without a call. */
  countFaults(s: Pick<SessionRow, "userId" | "sessionId">): string | undefined {
    if (!this.isRunning(s)) return undefined;
    const faults = this.db
      .prepare("SELECT team_id, fault_at, fault_reason FROM skill_suggestion_work WHERE user_id = ? AND session_id = ? AND fault_at IS NOT NULL")
      .all(s.userId, s.sessionId) as { team_id: string; fault_at: number; fault_reason: string }[];
    for (const fault of faults) {
      const provider = providerOf(/ step=(\S+)/.exec(fault.fault_reason)?.[1] ?? "");
      const ok = this.db.prepare("SELECT ok_at FROM skill_suggestion_providers WHERE provider = ?").get(provider) as { ok_at: number | null } | undefined;
      if (ok?.ok_at == null || ok.ok_at <= fault.fault_at) continue;
      this.tx(() => {
        this.settle(s, "tries = tries + 1");
        this.clearFaults(s, fault.team_id);
      });
      if (this.tries(s) >= MAX_TRIES) return fault.fault_reason;
    }
    return undefined;
  }

  // ── What is read ──

  /** The items of a turn that a split has stored; undefined when none were. */
  readItems(turn: Pick<TurnRead, "deviceId" | "streamId" | "turnId">): Set<string> | undefined {
    const r = this.db
      .prepare("SELECT items FROM skill_suggestion_read_turns WHERE device_id = ? AND stream_id = ? AND turn_id = ?")
      .get(turn.deviceId, turn.streamId, turn.turnId) as { items: string } | undefined;
    return r && new Set(JSON.parse(r.items) as string[]);
  }

  /** The turn end up to which an earlier version read every turn of the team in this session; null when it read none. */
  readBefore(userId: string, sessionId: string, teamId: string): number | null {
    const r = this.db.prepare("SELECT read_before FROM skill_suggestion_work WHERE user_id = ? AND session_id = ? AND team_id = ?").get(userId, sessionId, teamId) as
      | { read_before: number | null }
      | undefined;
    return r?.read_before ?? null;
  }

  // ── Stopped providers ──

  stopOf(provider: Provider | "judge" | "group" | "author"): { step: Step; reason: string; since: number; nextAt: number } | undefined {
    const r = this.db.prepare("SELECT step, reason, since, next_at FROM skill_suggestion_providers WHERE provider = ? AND next_at IS NOT NULL").get(provider) as
      | { step: Step; reason: string; since: number; next_at: number }
      | undefined;
    return r && { step: r.step, reason: r.reason, since: Number(r.since), nextAt: Number(r.next_at) };
  }

  /** A stop that is already there keeps its step, its start and, unless `newReason`, its reason, and gets the new time of its next test. */
  stopProvider(provider: Provider | "judge" | "group" | "author", step: Step, reason: string, at: number, nextAt: number, newReason = false, model?: string): void {
    this.db
      .prepare(`INSERT INTO skill_suggestion_providers (provider, step, reason, since, next_at, model) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT (provider) DO UPDATE SET model = COALESCE(excluded.model, model), step = CASE WHEN next_at IS NULL THEN excluded.step ELSE step END,
          reason = CASE WHEN next_at IS NULL OR ? THEN excluded.reason ELSE reason END,
          since = CASE WHEN next_at IS NULL THEN excluded.since ELSE since END, next_at = excluded.next_at`)
      .run(provider, step, reason, at, nextAt, model ?? null, newReason ? 1 : 0);
  }

  /** A good answer of a provider: it ends its stop. */
  answered(provider: Provider | "judge" | "group" | "author", at: number): void {
    this.db
      .prepare(`INSERT INTO skill_suggestion_providers (provider, ok_at) VALUES (?, ?)
        ON CONFLICT (provider) DO UPDATE SET ok_at = excluded.ok_at, step = NULL, reason = NULL, since = NULL, next_at = NULL`)
      .run(provider, at);
  }

  /** Ends a stop without a good answer of a call: `ok_at` stays, so that no waiting fault becomes a try. */
  endStop(provider: Provider | "judge" | "group" | "author"): void {
    this.db.prepare("UPDATE skill_suggestion_providers SET step = NULL, reason = NULL, since = NULL, next_at = NULL WHERE provider = ?").run(provider);
  }

  /** The time of the last good answer of a provider. */
  answeredAt(provider: Provider | "judge" | "group" | "author"): number | null {
    const r = this.db.prepare("SELECT ok_at FROM skill_suggestion_providers WHERE provider = ?").get(provider) as { ok_at: number | null } | undefined;
    return r?.ok_at ?? null;
  }

  /** A model name that differs from the last one gives every failed session new tries. A null name is not compared. */
  noteModels(models: Partial<Record<Provider, string | null>>, now: number): void {
    this.tx(() => {
      let changed = false;
      for (const [provider, model] of Object.entries(models)) {
        if (!model) continue;
        const have = this.db.prepare("SELECT model FROM skill_suggestion_providers WHERE provider = ?").get(provider) as { model: string | null } | undefined;
        if (have?.model === model) continue;
        changed ||= !!have?.model;
        this.db
          .prepare("INSERT INTO skill_suggestion_providers (provider, model) VALUES (?, ?) ON CONFLICT (provider) DO UPDATE SET model = excluded.model")
          .run(provider, model);
      }
      if (!changed) return;
      const failed = "FROM skill_suggestion_sessions AS s INDEXED BY skill_suggestion_sessions_failed WHERE s.status = 'failed'";
      this.db
        .prepare(`UPDATE skill_suggestion_steps SET status = 'waiting' WHERE status = 'failed' AND task_id IN (
          SELECT t.task_id FROM skill_suggestion_tasks t WHERE (t.user_id, t.session_id) IN (SELECT s.user_id, s.session_id ${failed}))`)
        .run();
      this.db.prepare(`UPDATE skill_suggestion_work SET fault_at = NULL, fault_reason = NULL WHERE (user_id, session_id) IN (SELECT s.user_id, s.session_id ${failed})`).run();
      this.db
        .prepare("UPDATE skill_suggestion_sessions INDEXED BY skill_suggestion_sessions_failed SET status = 'waiting', tries = 0, reason = '', next_at = ? WHERE status = 'failed'")
        .run(now);
    });
  }

  // ── Tasks of one team and the records of their steps ──

  /** The tasks of a team in a session, in the order of the split: that is the order they were inserted in. */
  tasks(teamId: string, userId: string, sessionId: string): Task[] {
    return this.readTasks(OF_SESSION, userId, sessionId, teamId);
  }

  task(taskId: string): Task | undefined {
    return this.readTasks("t.task_id = ?", taskId)[0];
  }

  /** The finished tasks whose steps have not ended: only these does a run take up. */
  openTasks(teamId: string, userId: string, sessionId: string): Task[] {
    return this.readTasks(`${OF_SESSION} AND ${OPEN_STEPS}`, userId, sessionId, teamId);
  }

  private readTasks(where: string, ...args: string[]): Task[] {
    const rows = this.db.prepare(`SELECT * FROM skill_suggestion_tasks t WHERE ${where} ORDER BY t.rowid`).all(...args) as Record<string, unknown>[];
    const steps = this.db.prepare("SELECT * FROM skill_suggestion_steps WHERE task_id = ?");
    return rows.map((r) => ({
      taskId: String(r.task_id),
      label: String(r.label),
      itemRanges: JSON.parse(String(r.item_ranges)) as [string, string][],
      parentTaskId: (r.parent_task_id as string | null) ?? null,
      status: String(r.status),
      workKind: String(r.work_kind),
      modelCalls: r.model_calls == null ? null : Number(r.model_calls),
      summary: (r.summary as string | null) ?? null,
      summaryTries: r.summary_tries == null ? null : Number(r.summary_tries),
      firstAt: r.first_at == null ? null : Number(r.first_at),
      lastAt: r.last_at == null ? null : Number(r.last_at),
      steps: new Map((steps.all(String(r.task_id)) as Record<string, unknown>[]).map((x) => [
        Number(x.step),
        {
          status: x.status as StepStatus, reason: String(x.reason), at: Number(x.at), model: String(x.model), promptVersion: String(x.prompt_version),
          ...(x.data == null ? {} : { data: JSON.parse(String(x.data)) as StepData }),
        },
      ])),
    }));
  }

  /** The loads of a session that have a judgement row for this team now. */
  rowedLoads(owner: UseOwner): Set<string> {
    return rowedLoads(this.db, owner);
  }

  /**
   * Adds the split of a part to the tasks of each team, marks its items as read, and marks the turns as covered when none is
   * left, all at once. A run that is cut off before this splits the same part again. False when the run no longer owns the
   * session.
   */
  storeSplits(session: Pick<SessionRow, "userId" | "sessionId">, splits: readonly TeamSplit[], at: number): boolean {
    return this.tx(() => {
      if (!this.settle(session, "covered_turn_end = CASE WHEN unread_from IS NULL THEN part_end END")) return false;
      const { userId, sessionId } = session;
      const read = this.db.prepare(`INSERT INTO skill_suggestion_read_turns (device_id, stream_id, turn_id, items) VALUES (?, ?, ?, ?)
        ON CONFLICT (device_id, stream_id, turn_id) DO UPDATE SET items = excluded.items`);
      for (const split of splits) {
        const { ids, renamed } = this.storeTasks(split.teamId, userId, sessionId, split.tasks, at);
        const uses = split.tasks.flatMap((t, i) => (t.uses ?? []).map((use) => ({ ...use, taskId: ids[i]! })));
        const judged = ids.filter((_, i) => split.tasks[i]!.uses);
        storeUses(this.db, { teamId: split.teamId, userId, sessionId }, { ids: judged, renamed }, uses, split.on ?? false, at);
        for (const t of split.read) read.run(t.deviceId, t.streamId, t.turnId, JSON.stringify(t.items));
        this.db
          .prepare("UPDATE skill_suggestion_work SET stored = 1, answers = NULL WHERE user_id = ? AND session_id = ? AND team_id = ?")
          .run(userId, sessionId, split.teamId);
      }
      return true;
    });
  }

  /**
   * Writes the tasks that a part adds to: new ones, and stored ones that it goes on with. No other task of the session is
   * touched. Gives the ids in the order of the tasks, and the ids that changed.
   */
  private storeTasks(teamId: string, userId: string, sessionId: string, tasks: readonly TaskWrite[], at: number): { ids: string[]; renamed: [string, string][] } {
    const stored = this.db.prepare("SELECT status FROM skill_suggestion_tasks WHERE task_id = ?");
    const later = this.db.prepare("SELECT 1 FROM skill_suggestion_steps WHERE task_id = ? AND step > 1 LIMIT 1");
    const before = tasks.map((t) => (t.taskId === null ? undefined : (stored.get(t.taskId) as { status: string }).status));
    const renamed = new Map<string, string>();
    const ids = tasks.map((t, i) => {
      if (t.taskId === null) return `skill-task-${randomUUID()}`;
      // New lines make it another content, and what was found about the old one does not stand. Only a finished task keeps
      // its result, when the user said nothing about it.
      if ((before[i] === "done" && !t.byUser) || !later.get(t.taskId)) return t.taskId;
      const next = `skill-task-${randomUUID()}`;
      this.renew(t.taskId, next, at);
      renamed.set(t.taskId, next);
      return next;
    });
    const add = this.db.prepare(`INSERT INTO skill_suggestion_tasks
      (task_id, team_id, user_id, session_id, root_session, label, item_ranges, parent_task_id, status, work_kind, first_at, last_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const root = this.rootOf(teamId, userId, sessionId);
    const named = (t: TaskWrite) => (typeof t.parent === "number" ? ids[t.parent]! : t.parent && (renamed.get(t.parent) ?? t.parent));
    // The new tasks of the part are not stored yet when a task before them is written.
    const added = new Map(tasks.flatMap((t, i) => (t.taskId === null ? [[ids[i]!, named(t)] as const] : [])));
    const parentOf = this.db.prepare("SELECT parent_task_id AS parent FROM skill_suggestion_tasks WHERE task_id = ?");
    const above = (id: string) => (added.has(id) ? added.get(id)! : ((parentOf.get(id) as { parent: string | null } | undefined)?.parent ?? null));
    // A parent that has the task above it would close a loop.
    const loops = (own: string, parent: string) => {
      const seen = new Set<string>();
      for (let at: string | null = parent; at !== null && !seen.has(at); at = above(at)) {
        if (at === own) return true;
        seen.add(at);
      }
      return false;
    };
    tasks.forEach((t, i) => {
      const ranges = JSON.stringify(t.itemRanges);
      // A finished task keeps its result: a part without the user's word adds its lines only.
      if (before[i] === "done" && !t.byUser) {
        this.db.prepare("UPDATE skill_suggestion_tasks SET item_ranges = ?, first_at = ?, last_at = ? WHERE task_id = ?").run(ranges, t.firstAt, t.lastAt, ids[i]!);
        return;
      }
      if (t.taskId === null) {
        add.run(ids[i]!, teamId, userId, sessionId, root, t.label, ranges, named(t), t.status, t.workKind, t.firstAt, t.lastAt);
      } else {
        // The known tasks shown to the model have no parent, so no parent in the answer keeps the stored one.
        const given = named(t);
        const parent = given && !loops(ids[i]!, given) ? given : null;
        this.db
          .prepare("UPDATE skill_suggestion_tasks SET item_ranges = ?, status = ?, work_kind = ?, first_at = ?, last_at = ?, parent_task_id = COALESCE(?, parent_task_id) WHERE task_id = ?")
          .run(ranges, t.status, t.workKind, t.firstAt, t.lastAt, parent, ids[i]!);
      }
      this.writeStep(ids[i]!, 1, t.split);
    });
    return { ids, renamed: [...renamed] };
  }

  /**
   * Gives a task a new id in its row. It leaves its group, which counts again, and its steps, summary and vectors go. Its
   * children follow it.
   */
  private renew(taskId: string, next: string, at: number): void {
    const groups = this.db.prepare("SELECT group_id FROM skill_suggestion_group_members WHERE task_id = ?").all(taskId) as { group_id: string }[];
    this.db.prepare("DELETE FROM skill_suggestion_group_members WHERE task_id = ?").run(taskId);
    for (const g of groups) this.recount(g.group_id, at);
    this.db.prepare("DELETE FROM skill_suggestion_steps WHERE task_id = ?").run(taskId);
    this.db
      .prepare("UPDATE skill_suggestion_tasks SET task_id = ?, model_calls = NULL, summary = NULL, summary_tries = NULL, vector_work_kind = NULL, vector_summary = NULL WHERE task_id = ?")
      .run(next, taskId);
    this.db.prepare("UPDATE skill_suggestion_tasks SET parent_task_id = ? WHERE parent_task_id = ?").run(next, taskId);
  }

  recordStep(taskId: string, step: number, record: StepRecord): void {
    this.writeStep(taskId, step, record);
  }

  /** The result of the filter step and its record, together. */
  recordModelCalls(taskId: string, modelCalls: number, record: StepRecord): void {
    this.tx(() => {
      this.db.prepare("UPDATE skill_suggestion_tasks SET model_calls = ? WHERE task_id = ?").run(modelCalls, taskId);
      this.writeStep(taskId, 2, record);
    });
  }

  /** The result of the summary step and its record, together. */
  recordSummary(taskId: string, summary: string, tries: number, record: StepRecord): void {
    this.tx(() => {
      this.db.prepare("UPDATE skill_suggestion_tasks SET summary = ?, summary_tries = ? WHERE task_id = ?").run(summary, tries, taskId);
      this.writeStep(taskId, 3, record);
    });
  }

  private writeStep(taskId: string, step: number, r: StepRecord): void {
    this.db
      .prepare(`INSERT INTO skill_suggestion_steps (task_id, step, status, reason, at, model, prompt_version, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (task_id, step) DO UPDATE SET status = excluded.status, reason = excluded.reason, at = excluded.at,
          model = COALESCE(NULLIF(excluded.model, ''), model), prompt_version = excluded.prompt_version, data = COALESCE(excluded.data, data)`)
      .run(taskId, step, r.status, r.reason, r.at, r.model, r.promptVersion, r.data ? JSON.stringify(r.data) : null);
  }

  step(taskId: string, step: number): { status: StepStatus; data: StepData } | undefined {
    const r = this.db.prepare("SELECT status, data FROM skill_suggestion_steps WHERE task_id = ? AND step = ?").get(taskId, step) as
      | { status: StepStatus; data: string | null }
      | undefined;
    return r && { status: r.status, data: r.data ? (JSON.parse(r.data) as StepData) : {} };
  }

  // ── Parents ──

  /**
   * Stores the helpers that the calls of a session started, for one team. The tasks of that team in a helper that already ran
   * move under the root of this session at once, and so do those of its own helpers.
   */
  storeLinks(session: Pick<SessionRow, "userId" | "sessionId" | "agentKey">, teamId: string, childAgentKeys: readonly string[], at: number): void {
    this.tx(() => {
      for (const child of childAgentKeys) {
        if (child === session.agentKey) continue;
        const added = this.db
          .prepare("INSERT OR IGNORE INTO skill_suggestion_parent_links (team_id, user_id, child_agent_key, parent_session_id) VALUES (?, ?, ?, ?)")
          .run(teamId, session.userId, child, session.sessionId).changes;
        if (!Number(added)) continue;
        const known = this.db.prepare("SELECT session_id FROM skill_suggestion_sessions WHERE user_id = ? AND agent_key = ? AND session_id <> ?");
        for (const r of known.all(session.userId, child, session.sessionId) as { session_id: string }[]) this.reroot(teamId, session.userId, r.session_id, at);
      }
    });
  }

  /** Gives the stored tasks of a session, and those under it, the root that the links of each of its teams lead to. */
  setRoot(session: Pick<SessionRow, "userId" | "sessionId">, teamIds: readonly string[], at: number): void {
    this.tx(() => {
      for (const teamId of teamIds) this.reroot(teamId, session.userId, session.sessionId, at);
    });
  }

  /** One team: the tasks of the session and of the sessions under it get its root; the groups that hold them count again. */
  private reroot(teamId: string, userId: string, sessionId: string, at: number): void {
    const root = this.rootOf(teamId, userId, sessionId);
    const under = "t.team_id = ? AND t.user_id = ? AND (t.session_id = ? OR t.root_session = ?)";
    const args = [teamId, userId, sessionId, sessionId];
    const groups = this.db
      .prepare(`SELECT DISTINCT m.group_id FROM skill_suggestion_tasks t JOIN skill_suggestion_group_members m ON m.task_id = t.task_id WHERE ${under}`)
      .all(...args) as { group_id: string }[];
    this.db.prepare(`UPDATE skill_suggestion_tasks AS t SET root_session = ? WHERE ${under}`).run(root, ...args);
    for (const g of groups) this.recount(g.group_id, at);
  }

  /** Follows the links of one team from a session to the last parent that is known. */
  private rootOf(teamId: string, userId: string, sessionId: string): string {
    const up = this.db.prepare(`SELECT l.parent_session_id AS parent FROM skill_suggestion_sessions s
      JOIN skill_suggestion_parent_links l ON l.team_id = ? AND l.user_id = s.user_id AND l.child_agent_key = s.agent_key
      WHERE s.user_id = ? AND s.session_id = ?`);
    const seen = new Set([sessionId]);
    let at = sessionId;
    for (;;) {
      const next = (up.get(teamId, userId, at) as { parent: string } | undefined)?.parent;
      if (next === undefined || seen.has(next)) return at;
      seen.add(next);
      at = next;
    }
  }

  // ── Similar tasks and groups ──

  /** A task with what a comparison reads of it; undefined once a later split replaced it. */
  ref(taskId: string): TaskRef | undefined {
    const r = this.db.prepare(`${TASK_REF} FROM skill_suggestion_tasks t WHERE t.task_id = ?`).get(taskId) as Record<string, unknown> | undefined;
    return r && toRef(r);
  }

  /** Reads one bounded part of the peers in task row order. */
  peerPart(task: TaskRef, model: string, afterTaskRowid: number): PeerVector[] {
    const rows = this.db
      .prepare(`${TASK_REF}, e.rowid AS step_rowid, t.vector_work_kind, t.vector_summary
        ${PEER_FROM}
        WHERE ${PEER_FILTER} AND t.rowid > ? AND t.rowid <= ? + ${PEER_WINDOW}`)
      .all(model, task.teamId, task.userId, task.root, afterTaskRowid, afterTaskRowid) as Record<string, unknown>[];
    return rows.map((r) => toPeerVector(r));
  }

  /** Returns the table tail without filters because windows bound row numbers and the closing list applies peer filters. */
  peerEndRowid(): number {
    const row = this.db.prepare("SELECT COALESCE(MAX(rowid), 0) AS rowid FROM skill_suggestion_tasks").get() as { rowid: number };
    return Number(row.rowid);
  }

  /** Lists the peers that are still present after all vector parts are read. */
  peerIds(task: TaskRef, model: string): string[] {
    const rows = this.db
      .prepare(`SELECT e.task_id ${PEER_FROM}
        WHERE ${PEER_FILTER}`)
      .all(model, task.teamId, task.userId, task.root) as { task_id: string }[];
    return rows.map((r) => r.task_id);
  }

  /** Reads vectors for peers that no part returned. */
  peerVectors(task: TaskRef, model: string, taskIds: readonly string[]): PeerVector[] {
    if (!taskIds.length) return [];
    const rows = this.db
      .prepare(`${TASK_REF}, e.rowid AS step_rowid, t.vector_work_kind, t.vector_summary
        ${PEER_FROM}
        WHERE ${PEER_FILTER} AND t.task_id IN (${taskIds.map(() => "?").join(", ")})`)
      .all(model, task.teamId, task.userId, task.root, ...taskIds) as Record<string, unknown>[];
    return rows.map((r) => toPeerVector(r));
  }

  /** The vectors of a task, the record of the search, and the same candidates on the other side of each pair. */
  recordSimilar(taskId: string, vectors: Vectors, record: StepRecord, candidates: readonly { taskId: string; score: number }[]): void {
    this.tx(() => {
      this.db
        .prepare("UPDATE skill_suggestion_tasks SET vector_work_kind = ?, vector_summary = ? WHERE task_id = ?")
        .run(toBlob(vectors.workKind), toBlob(vectors.summary), taskId);
      this.writeStep(taskId, 4, { ...record, data: { candidates: [...candidates] } });
      for (const c of candidates) {
        const other = this.step(c.taskId, 4);
        const rest = (other?.data.candidates ?? []).filter((x) => x.taskId !== taskId);
        // A step of the other task that still waits for its own run keeps waiting.
        const status = other?.status === "waiting" ? "waiting" : "passed";
        this.writeStep(c.taskId, 4, { ...record, status, reason: "", data: { candidates: [...rest, { taskId, score: c.score }] } });
      }
    });
  }

  /** Each answer about a pair is kept on both of its tasks, but not on one that a later split replaced during the call. */
  recordAnswers(pairs: readonly { a: string; b: string; probability: number }[], record: StepRecord): void {
    this.tx(() => {
      for (const { a, b, probability } of pairs) {
        for (const [taskId, other] of [[a, b], [b, a]] as const) {
          if (!this.ref(taskId)) continue;
          const have = this.step(taskId, 5);
          const answers = [...(have?.data.answers ?? []).filter((x) => x.taskId !== other), { taskId: other, probability, model: record.model }];
          const yes = answers.some((x) => x.probability >= SAME_KIND);
          const status = have?.status === "waiting" ? "waiting" : yes ? "passed" : "stopped";
          this.writeStep(taskId, 5, { ...record, status, reason: status === "stopped" ? "no_same_task" : "", data: { answers } });
        }
      }
    });
  }

  taskCount(teamId: string, userId: string, sessionId: string): number {
    const sql = "SELECT COUNT(*) AS n FROM skill_suggestion_tasks WHERE user_id = ? AND session_id = ? AND team_id = ?";
    return Number((this.db.prepare(sql).get(userId, sessionId, teamId) as { n: number }).n);
  }

  /** A group as it is now: a session that joined later is counted. */
  group(groupId: string): (GroupSkill & { sessions: number }) | undefined {
    const r = this.db
      .prepare("SELECT sessions, title, reason, skill, skill_state, skill_reason, skill_by_name FROM skill_suggestion_groups WHERE group_id = ?")
      .get(groupId) as Record<string, unknown> | undefined;
    return r && {
      sessions: Number(r.sessions), title: (r.title as string | null) ?? "", reason: (r.reason as string | null) ?? "",
      skill: (r.skill as string | null) ?? null, skillState: (r.skill_state as GroupSkill["skillState"]) ?? null,
      skillReason: (r.skill_reason as string | null) ?? null, skillByName: !!r.skill_by_name,
    };
  }

  groupOf(taskId: string): string | undefined {
    return (this.db.prepare("SELECT group_id FROM skill_suggestion_group_members WHERE task_id = ?").get(taskId) as { group_id: string } | undefined)?.group_id;
  }

  members(groupId: string): TaskRef[] {
    const rows = this.db
      .prepare(`${TASK_REF} FROM skill_suggestion_group_members m JOIN skill_suggestion_tasks t ON t.task_id = m.task_id WHERE m.group_id = ? ORDER BY m.rowid`)
      .all(groupId) as Record<string, unknown>[];
    return rows.map(toRef);
  }

  /** Puts two tasks of one team, with the groups they are in, into one group. */
  join(teamId: string, a: string, b: string, at: number): void {
    this.tx(() => {
      const [ga, gb] = [this.groupOf(a), this.groupOf(b)];
      if (ga && ga === gb) return;
      const into = ga ?? gb ?? `skill-group-${randomUUID()}`;
      if (!ga && !gb) this.db.prepare("INSERT INTO skill_suggestion_groups (group_id, team_id, sessions) VALUES (?, ?, 0)").run(into, teamId);
      const add = this.db.prepare("INSERT INTO skill_suggestion_group_members (task_id, group_id, team_id) VALUES (?, ?, ?)");
      if (!ga) add.run(a, into, teamId);
      if (!gb) add.run(b, into, teamId);
      if (ga && gb) {
        this.db.prepare("UPDATE skill_suggestion_group_members SET group_id = ? WHERE group_id = ?").run(into, gb);
        this.db.prepare("DELETE FROM skill_suggestion_groups WHERE group_id = ?").run(gb);
      }
      this.recount(into, at);
    });
  }

  /** The group step of a task after its pairs are dealt with: the state of its group, or that it is in none. */
  settleGrouping(taskId: string, at: number): void {
    this.tx(() => {
      const group = this.groupOf(taskId);
      if (group) this.recount(group, at, taskId);
      else this.writeStep(taskId, 6, { status: "stopped", reason: "no_group", at, model: "", promptVersion: "" });
    });
  }

  /**
   * Counts the different sessions of a group again and writes the group step of its members. Every change of a group goes
   * through here, in the transaction of the change. A group that is too small holds no result of the skill check.
   * A group step that waits has pairs left to ask about: only the run of its own task, named by `own`, settles it.
   */
  private recount(groupId: string, at: number, own?: string): void {
    const members = this.members(groupId);
    const sessions = new Set(members.map(rootKey)).size;
    const enough = sessions >= MIN_GROUP_SESSIONS;
    for (const m of members) {
      if (m.taskId === own || this.step(m.taskId, 6)?.status !== "waiting") {
        this.writeStep(m.taskId, 6, { status: enough ? "passed" : "stopped", reason: enough ? "" : "fewer_than_3_sessions", at, model: "", promptVersion: "" });
      }
      if (!enough) this.db.prepare("DELETE FROM skill_suggestion_steps WHERE task_id = ? AND step = 7").run(m.taskId);
    }
    if (members.length < 2) {
      this.db.prepare("DELETE FROM skill_suggestion_group_members WHERE group_id = ?").run(groupId);
      this.db.prepare("DELETE FROM skill_suggestion_groups WHERE group_id = ?").run(groupId);
      return;
    }
    this.db.prepare("UPDATE skill_suggestion_groups SET sessions = ? WHERE group_id = ?").run(sessions, groupId);
    if (!enough) {
      this.db.prepare("UPDATE skill_suggestion_groups SET title = NULL, reason = NULL, skill = NULL, skill_state = NULL, skill_reason = NULL, skill_by_name = NULL WHERE group_id = ?").run(groupId);
    }
  }

  /** The result of the skill check of a group and the record of each of its tasks, together. */
  recordCheck(groupId: string, result: GroupSkill, records: readonly { taskId: string; record: StepRecord }[]): void {
    this.tx(() => {
      this.db
        .prepare("UPDATE skill_suggestion_groups SET title = ?, reason = ?, skill = ?, skill_state = ?, skill_reason = ?, skill_by_name = ? WHERE group_id = ?")
        .run(result.title, result.reason, result.skill, result.skillState, result.skillReason, result.skillByName ? 1 : 0, groupId);
      for (const r of records) this.writeStep(r.taskId, 7, r.record);
    });
  }

  private tx<T>(write: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const out = write();
      this.db.exec("COMMIT");
      return out;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
}

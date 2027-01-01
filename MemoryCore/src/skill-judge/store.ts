/**
 * The judgements of skill uses, in a table of their own in the capture database, on the connection of the capture store.
 * A row is one state of one use: the load that shows it, the task that holds it, and the digest of that task. A replaced row
 * is history: nothing reads its answer again. No method awaits. Only `judgeAgain` opens a transaction.
 */

import type { DatabaseSync } from "node:sqlite";
import { MAX_TRIES } from "../skill-suggestions/store.js";
import type { NewUse } from "./uses.js";

const TABLE = "skill_use_judgements";

/** The columns that name one load: the use of a row. */
const LOAD = "device_id, stream_id, turn_id, item_key";

export function createJudgeTable(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${TABLE} (
      id INTEGER PRIMARY KEY, team_id TEXT NOT NULL, user_id TEXT NOT NULL, session_id TEXT NOT NULL,
      device_id TEXT NOT NULL, stream_id TEXT NOT NULL, turn_id TEXT NOT NULL, item_key TEXT NOT NULL,
      task_id TEXT, digest TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'waiting', reason TEXT NOT NULL DEFAULT '', tries INTEGER NOT NULL DEFAULT 0,
      next_at INTEGER NOT NULL, asked_at INTEGER, fault_at INTEGER,
      goal TEXT, follow TEXT, note TEXT, problem_step TEXT, problem_text TEXT, correction TEXT, evidence TEXT,
      source_name TEXT, model TEXT, thinking TEXT, prompt_version TEXT, judged_at INTEGER,
      tokens_in INTEGER, tokens_out INTEGER, replaced_at INTEGER
    );
    CREATE UNIQUE INDEX IF NOT EXISTS ${TABLE}_use ON ${TABLE} (user_id, session_id, team_id, ${LOAD}) WHERE replaced_at IS NULL;
    -- The queue holds the rows that wait, and the stopped ones are few: each index holds only those.
    CREATE INDEX IF NOT EXISTS ${TABLE}_due ON ${TABLE} (next_at) WHERE status = 'waiting' AND replaced_at IS NULL;
    CREATE INDEX IF NOT EXISTS ${TABLE}_stopped ON ${TABLE} (status) WHERE status = 'stopped' AND replaced_at IS NULL;
  `);
}

/** Only the file that takes the writes counts: a table of the other capture file is left as it is. */
export const hasJudgeTable = (db: DatabaseSync): boolean => !!db.prepare("SELECT 1 FROM main.sqlite_master WHERE type = 'table' AND name = ?").get(TABLE);

export const loadId = (l: { deviceId: string; streamId: string; turnId: string; itemKey: string }): string => JSON.stringify([l.deviceId, l.streamId, l.turnId, l.itemKey]);

export interface UseOwner {
  teamId: string;
  userId: string;
  sessionId: string;
}

interface LiveRow {
  id: number;
  device_id: string;
  stream_id: string;
  turn_id: string;
  item_key: string;
  digest: string;
  task_id: string | null;
}

function liveRows(db: DatabaseSync, o: UseOwner): Map<string, LiveRow> {
  const rows = db
    .prepare(`SELECT id, ${LOAD}, digest, task_id FROM main.${TABLE} WHERE user_id = ? AND session_id = ? AND team_id = ? AND replaced_at IS NULL`)
    .all(o.userId, o.sessionId, o.teamId) as unknown as LiveRow[];
  return new Map(rows.map((r) => [loadId({ deviceId: r.device_id, streamId: r.stream_id, turnId: r.turn_id, itemKey: r.item_key }), r]));
}

/** The loads of a session that have a row for this team now. */
export const rowedLoads = (db: DatabaseSync, o: UseOwner): Set<string> => new Set(hasJudgeTable(db) ? liveRows(db, o).keys() : []);

/**
 * Puts the uses of the tasks `ids` in the place of their rows; rows of other tasks stay as they are. The same content keeps
 * its row. New content of a team that is on gets a new row; a team that is off gets none, and its row stays for a split while
 * it is on. `renamed`: tasks that have a new id now.
 */
export function storeUses(
  db: DatabaseSync, owner: UseOwner, { ids, renamed }: { ids: readonly string[]; renamed: readonly (readonly [string, string])[] },
  uses: readonly (NewUse & { taskId: string })[], on: boolean, at: number,
): void {
  if (!hasJudgeTable(db)) return;
  const rename = db.prepare(`UPDATE ${TABLE} SET task_id = ? WHERE task_id = ? AND replaced_at IS NULL`);
  for (const [was, now] of renamed) rename.run(now, was);
  const rows = liveRows(db, owner);
  const move = db.prepare(`UPDATE ${TABLE} SET task_id = ? WHERE id = ?`);
  // A replaced row names no task: nothing reads it again.
  const replace = db.prepare(`UPDATE ${TABLE} SET replaced_at = ?, task_id = NULL WHERE id = ?`);
  const add = db.prepare(`INSERT INTO ${TABLE} (team_id, user_id, session_id, ${LOAD}, task_id, digest, next_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const use of uses) {
    const key = loadId(use);
    const row = rows.get(key);
    rows.delete(key);
    if (row && (row.digest === use.digest || !on)) {
      move.run(use.taskId, row.id);
      continue;
    }
    if (row) replace.run(at, row.id);
    if (on) add.run(owner.teamId, owner.userId, owner.sessionId, use.deviceId, use.streamId, use.turnId, use.itemKey, use.taskId, use.digest, at);
  }
  const judged = new Set(ids);
  for (const gone of rows.values()) if (gone.task_id && judged.has(gone.task_id)) replace.run(at, gone.id);
}

/** The version whose judgements read the text of other skills and saw no command of a Codex session. */
export const FAULTY_VERSION = "6d16cc915bd3";

/** The version whose judge saw no whole report and no brief, and called a step that was hidden from it a break. */
export const GUESSING_VERSION = "c50234a9b32b";

/** The version whose judge called a step broken that the packet could not show. */
export const UNPROVEN_VERSION = "f308cea25b05";

const LOADS = "device_capture_skill_loads";

/** The file that has the loads: the one that takes the writes, else the attached one; every statement names it. */
function loadsFile(db: DatabaseSync): "main" | "other" | undefined {
  const open = (db.prepare("SELECT name FROM pragma_database_list").all() as { name: string }[]).map((r) => r.name);
  return (["main", "other"] as const).find((file) => open.includes(file) && db.prepare(`SELECT 1 FROM ${file}.sqlite_master WHERE type = 'table' AND name = ?`).get(LOADS));
}

/**
 * True for a judged row `row` whose answer is not kept: all of the faulty version, of the guessing version those that
 * are negative, or are "full" for a skill that was read only in part, and of the unproven version those that are "broken".
 * It is never NULL, so it can be turned round.
 */
export function notKept(db: DatabaseSync, row: string): string {
  const file = loadsFile(db);
  const ofLoad = LOAD.split(", ").map((column) => `l.${column} = ${row}.${column}`).join(" AND ");
  const partial = file ? ` OR (${row}.follow IS 'full' AND EXISTS (SELECT 1 FROM ${file}.${LOADS} l WHERE ${ofLoad} AND l.partial = 1))` : "";
  return `(${row}.prompt_version IS '${FAULTY_VERSION}' OR (${row}.prompt_version IS '${GUESSING_VERSION}' AND (${row}.follow IS 'broken' OR ${row}.follow IS 'unknown'${partial})) OR (${row}.prompt_version IS '${UNPROVEN_VERSION}' AND ${row}.follow IS 'broken'))`;
}

/** Each live judgement that is not kept becomes history, and a new row of the same use waits for the judge. */
function judgeAgain(db: DatabaseSync, at: number): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    const old = db.prepare(`SELECT id, task_id FROM ${TABLE} r WHERE status = 'judged' AND replaced_at IS NULL AND ${notKept(db, "r")}`).all() as { id: number; task_id: string | null }[];
    // The new row is added while the old one still names the task, and after the old one left the index of the live rows.
    const replace = db.prepare(`UPDATE ${TABLE} SET replaced_at = ? WHERE id = ?`);
    const add = db.prepare(`INSERT INTO ${TABLE} (team_id, user_id, session_id, ${LOAD}, task_id, digest, next_at)
      SELECT team_id, user_id, session_id, ${LOAD}, task_id, digest, ? FROM ${TABLE} WHERE id = ?`);
    const leave = db.prepare(`UPDATE ${TABLE} SET task_id = NULL WHERE id = ?`);
    for (const row of old) {
      replace.run(at, row.id);
      if (row.task_id !== null) add.run(at, row.id);
      leave.run(row.id);
    }
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

/** A cited item of an answer as it is stored: its key, and the turn that holds it. */
export interface CitedItem {
  key: string;
  deviceId: string;
  streamId: string;
  turnId: string;
}

/** One row as a read route needs it. */
export interface ReadRow {
  status: "waiting" | "judged" | "stopped";
  reason: string;
  taskLabel: string | null;
  goal: string | null;
  follow: string | null;
  note: string | null;
  problemStep: string | null;
  problemText: string | null;
  correction: string | null;
  evidence: string | null;
  sourceName: string | null;
  model: string | null;
  thinking: string | null;
  promptVersion: string | null;
  judgedAt: number | null;
}

export type RowReader = (o: UseOwner, l: { deviceId: string; streamId: string; turnId: string; itemKey: string }) => ReadRow | undefined;

/**
 * Reads the row of a load as it is now; undefined when the load is no use, or while the judge has no table. The table is
 * looked up and the statement made once, for a request that reads the rows of many loads.
 */
export function rowReader(db: DatabaseSync): RowReader {
  if (!hasJudgeTable(db)) return () => undefined;
  const row = db.prepare(`SELECT j.status, j.reason, t.label AS taskLabel, j.goal, j.follow, j.note, j.problem_step AS problemStep, j.problem_text AS problemText,
      j.correction, j.evidence, j.source_name AS sourceName, j.model, j.thinking, j.prompt_version AS promptVersion, j.judged_at AS judgedAt
    FROM main.${TABLE} j LEFT JOIN main.skill_suggestion_tasks t ON t.task_id = j.task_id
    WHERE j.user_id = ? AND j.session_id = ? AND j.team_id = ? AND j.device_id = ? AND j.stream_id = ? AND j.turn_id = ? AND j.item_key = ? AND j.replaced_at IS NULL`);
  return (o, l) => row.get(o.userId, o.sessionId, o.teamId, l.deviceId, l.streamId, l.turnId, l.itemKey) as unknown as ReadRow | undefined;
}

/** One row as the worker reads it. */
export interface UseRow {
  id: number;
  teamId: string;
  userId: string;
  sessionId: string;
  deviceId: string;
  streamId: string;
  turnId: string;
  itemKey: string;
  taskId: string;
  digest: string;
  tries: number;
  /** The code of the last fault, empty when there is nothing to say. */
  reason: string;
  /** A fault that becomes a try once the source gives a good answer after it. */
  faultAt: number | null;
}

/** Who gave, or gives, the answer of a row. */
export interface JudgedBy {
  sourceName: string;
  model: string;
  thinking: string;
  promptVersion: string;
}

export interface Judgement {
  goal: string;
  follow: string;
  reason: string;
  note?: string;
  problemStep?: string;
  problemText?: string;
  correction?: string;
  evidence?: string;
}

/** The wait after the first failed try of a use; it doubles with each try. */
const RETRY_BACKOFF_MS = 2 * 60_000;
const USE_ROW = `id, team_id AS teamId, user_id AS userId, session_id AS sessionId, device_id AS deviceId, stream_id AS streamId,
  turn_id AS turnId, item_key AS itemKey, task_id AS taskId, digest, tries, reason, fault_at AS faultAt`;
/** The judge can take a use of this row, now or later: a task that is not finished is not judged. */
export const taskFinished = (row: string) => `NOT EXISTS (SELECT 1 FROM skill_suggestion_tasks t WHERE t.task_id = ${row}.task_id AND t.status <> 'done')`;
/** A row that a call holds is not due: `asked_at` is set before the call and cleared after it. */
const DUE = `status = 'waiting' AND replaced_at IS NULL AND asked_at IS NULL AND next_at <= ? AND ${taskFinished(TABLE)}`;
/** Only a row that still waits takes a change: a new split can replace it at any time. */
const WAITS = "id = ? AND status = 'waiting' AND replaced_at IS NULL";

/** A person in one team: what the switch is asked for. */
export interface Member {
  teamId: string;
  userId: string;
}

/**
 * Matches the rows of these persons. A JSON array cannot give one value for two different pairs, and as one value it is an
 * ordinary `IN` list to the query planner. The parameters are the two ids of each person in turn.
 */
export const ofMembers = (columns: string, count: number): string =>
  `json_array(${columns}) IN (${Array(count).fill("json_array(?, ?)").join(", ")})`;
export const memberParams = (members: readonly Member[]): string[] => members.flatMap((m) => [m.teamId, m.userId]);

/** The queue of the judge: the rows that wait, and what became of each. */
export class JudgeStore {
  constructor(private readonly db: DatabaseSync) {}

  /** The persons that have a row that is due. */
  dueMembers(now: number): Member[] {
    return this.db.prepare(`SELECT DISTINCT team_id AS teamId, user_id AS userId FROM ${TABLE} WHERE ${DUE}`).all(now) as unknown as Member[];
  }

  /** The row of these persons that has been due the longest. */
  nextDue(members: readonly Member[], now: number): UseRow | undefined {
    if (members.length === 0) return undefined;
    return this.db
      .prepare(`SELECT ${USE_ROW} FROM ${TABLE} WHERE ${DUE} AND ${ofMembers("team_id, user_id", members.length)} ORDER BY next_at, id LIMIT 1`)
      .get(now, ...memberParams(members)) as unknown as UseRow | undefined;
  }

  /** The task that holds the use of a row now; null once the row is replaced. */
  taskOf(id: number): string | null {
    const r = this.db.prepare(`SELECT task_id FROM ${TABLE} WHERE id = ?`).get(id) as { task_id: string | null } | undefined;
    return r?.task_id ?? null;
  }

  /** The work of a start: the old judgements wait again, and a row that a stop of Core left in a call counts one try. */
  recover(now: number): void {
    judgeAgain(this.db, now);
    const rows = this.db.prepare(`SELECT ${USE_ROW} FROM ${TABLE} WHERE status = 'waiting' AND replaced_at IS NULL AND asked_at IS NOT NULL`).all() as unknown as UseRow[];
    for (const row of rows) this.tried(row, "core_stopped", now);
  }

  hasStopped(): boolean {
    return !!this.db.prepare(`SELECT 1 FROM ${TABLE} WHERE status = 'stopped' AND replaced_at IS NULL LIMIT 1`).get();
  }

  /** A stopped row of another source, model or level than the one of now gets new tries. */
  reopen(by: Omit<JudgedBy, "promptVersion">, now: number): void {
    this.db
      .prepare(`UPDATE ${TABLE} SET status = 'waiting', tries = 0, reason = '', fault_at = NULL, next_at = ?
        WHERE status = 'stopped' AND replaced_at IS NULL AND (source_name IS NOT ? OR model IS NOT ? OR thinking IS NOT ?)`)
      .run(now, by.sourceName, by.model, by.thinking);
  }

  /** Takes the digest of now for a row whose tasks no split is going to replace. */
  redigest(use: UseRow, digest: string): boolean {
    const done = this.db.prepare(`UPDATE ${TABLE} SET digest = ? WHERE ${WAITS} AND digest = ?`).run(digest, use.id, use.digest);
    if (!Number(done.changes)) return false;
    use.digest = digest;
    return true;
  }

  /** For a try that ends before its call: a stopped row holds the source, model and level of its last try. */
  note(use: UseRow, by: Omit<JudgedBy, "promptVersion">): void {
    this.db.prepare(`UPDATE ${TABLE} SET source_name = ?, model = ?, thinking = ? WHERE ${WAITS}`).run(by.sourceName, by.model, by.thinking, use.id);
  }

  /** The claim of the one call for this state of the use. False when another writer holds or changed the row. */
  claim(use: UseRow, by: JudgedBy, at: number): boolean {
    return Number(this.db
      .prepare(`UPDATE ${TABLE} SET asked_at = ?, source_name = ?, model = ?, thinking = ?, prompt_version = ? WHERE ${WAITS} AND digest = ? AND asked_at IS NULL`)
      .run(at, by.sourceName, by.model, by.thinking, by.promptVersion, use.id, use.digest).changes) > 0;
  }

  /** The counts of one call go to the row whatever became of it: they are paid for. */
  addTokens(id: number, tokens: { in?: number; out?: number } | undefined): void {
    if (tokens?.in === undefined && tokens?.out === undefined) return;
    this.db
      .prepare(`UPDATE ${TABLE} SET tokens_in = COALESCE(tokens_in + ?, tokens_in, ?), tokens_out = COALESCE(tokens_out + ?, tokens_out, ?) WHERE id = ?`)
      .run(tokens.in ?? null, tokens.in ?? null, tokens.out ?? null, tokens.out ?? null, id);
  }

  /** The row waits, and the wait is no try. Without a time it stays due when it was. */
  later(use: UseRow, reason: string, nextAt?: number): void {
    this.db.prepare(`UPDATE ${TABLE} SET reason = ?, next_at = COALESCE(?, next_at), asked_at = NULL WHERE ${WAITS}`).run(reason, nextAt ?? null, use.id);
  }

  faulted(use: UseRow, reason: string, at: number, nextAt: number): void {
    this.db.prepare(`UPDATE ${TABLE} SET reason = ?, fault_at = ?, next_at = ?, asked_at = NULL WHERE ${WAITS}`).run(reason, at, nextAt, use.id);
  }

  /** One try. The third one stops the row with its reason. Gives the number of tries. */
  tried(use: UseRow, reason: string, now: number, nextAt = now + RETRY_BACKOFF_MS * 2 ** use.tries): number {
    const tries = use.tries + 1;
    this.db
      .prepare(`UPDATE ${TABLE} SET status = ?, tries = ?, reason = ?, next_at = ?, asked_at = NULL, fault_at = NULL WHERE ${WAITS}`)
      .run(tries >= MAX_TRIES ? "stopped" : "waiting", tries, reason, nextAt, use.id);
    return tries;
  }

  /** The answer of a row. Only a row that still waits with this digest takes it, so two answers never count. */
  judged(use: UseRow, j: Judgement, at: number): void {
    this.db
      .prepare(`UPDATE ${TABLE} SET status = 'judged', reason = ?, goal = ?, follow = ?, note = ?, problem_step = ?, problem_text = ?,
        correction = ?, evidence = ?, judged_at = ?, asked_at = NULL, fault_at = NULL WHERE ${WAITS} AND digest = ?`)
      .run(j.reason, j.goal, j.follow, j.note ?? null, j.problemStep ?? null, j.problemText ?? null, j.correction ?? null, j.evidence ?? null, at, use.id, use.digest);
  }
}

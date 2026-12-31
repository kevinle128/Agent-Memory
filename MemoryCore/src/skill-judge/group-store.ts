/**
 * The group of each judged problem, in a table of its own beside the judgements. A link waits until it has a group. Its
 * team, user, session, step and text are those of its judgement. No method awaits and none opens a transaction.
 */

import type { DatabaseSync } from "node:sqlite";
import { MAX_TRIES } from "../skill-suggestions/store.js";

import { memberParams, ofMembers, type Member } from "./store.js";

const TABLE = "skill_problem_links";
const JUDGEMENTS = "skill_use_judgements";

/** A pass looks this far behind the newest judgement it saw, so that equal times and a clock that goes back lose no use. */
const OVERLAP_MS = 24 * 60 * 60_000;
/** The wait after the first failed try of a link; it doubles with each try. */
const RETRY_BACKOFF_MS = 2 * 60_000;
/** The same words as the index, or SQLite does not use it. */
const PROBLEM = "status = 'judged' AND replaced_at IS NULL AND problem_text IS NOT NULL";

export function createGroupTable(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${TABLE} (
      judgement_id INTEGER PRIMARY KEY, group_id INTEGER,
      status TEXT NOT NULL DEFAULT 'waiting', reason TEXT NOT NULL DEFAULT '', tries INTEGER NOT NULL DEFAULT 0,
      next_at INTEGER NOT NULL, asked_at INTEGER, fault_at INTEGER,
      source_name TEXT, model TEXT, prompt_version TEXT, at INTEGER
    );
    CREATE INDEX IF NOT EXISTS ${TABLE}_due ON ${TABLE} (next_at) WHERE status = 'waiting';
    CREATE INDEX IF NOT EXISTS ${TABLE}_stopped ON ${TABLE} (status) WHERE status = 'stopped';
    CREATE INDEX IF NOT EXISTS ${JUDGEMENTS}_problem ON ${JUDGEMENTS} (judged_at) WHERE ${PROBLEM};
  `);
}

export const hasGroupTable = (db: DatabaseSync): boolean => !!db.prepare("SELECT 1 FROM main.sqlite_master WHERE type = 'table' AND name = ?").get(TABLE);

/** Who gave the answer that put a link into its group. Empty when no call was needed. */
export interface GroupedBy {
  sourceName: string;
  model: string;
  promptVersion: string;
}

/** A link that waits, with what a call needs of its judgement. */
export interface LinkRow {
  id: number;
  teamId: string;
  userId: string;
  sessionId: string;
  deviceId: string;
  streamId: string;
  turnId: string;
  itemKey: string;
  problemStep: string;
  problemText: string;
  tries: number;
  /** The code of the last fault, empty when there is nothing to say. */
  reason: string;
  /** A fault that becomes a try once the source gives a good answer after it. */
  faultAt: number | null;
}

const LINK_ROW = `l.judgement_id AS id, j.team_id AS teamId, j.user_id AS userId, j.session_id AS sessionId, j.device_id AS deviceId,
  j.stream_id AS streamId, j.turn_id AS turnId, j.item_key AS itemKey, j.problem_step AS problemStep, j.problem_text AS problemText,
  l.tries, l.reason, l.fault_at AS faultAt`;
/** CROSS JOIN keeps the order: the few waiting links are read first, and each judgement by its key. */
const LINKED = `${TABLE} l CROSS JOIN ${JUDGEMENTS} j ON j.id = l.judgement_id AND j.replaced_at IS NULL`;
/** A link that a call holds is not due: `asked_at` is set before the call and cleared after it. */
const DUE = "l.status = 'waiting' AND l.asked_at IS NULL AND l.next_at <= ?";
/** Only a link that still waits takes a change. */
const WAITS = "judgement_id = ? AND status = 'waiting'";
const LIVE = `EXISTS (SELECT 1 FROM ${JUDGEMENTS} j WHERE j.id = judgement_id AND j.replaced_at IS NULL)`;

export class GroupStore {
  /** Held in memory only: a start of Core reads all judgements again, and the key of a link lets none count twice. */
  private newest = 0;

  constructor(private readonly db: DatabaseSync) {}

  /** A waiting link for each new judged problem; the waiting link of a use that is judged again is deleted. */
  takeOver(now: number): void {
    const since = this.newest - OVERLAP_MS;
    const seen = this.db.prepare(`SELECT MAX(judged_at) AS at FROM ${JUDGEMENTS} WHERE ${PROBLEM} AND judged_at >= ?`).get(since) as { at: number | null };
    this.db.prepare(`INSERT OR IGNORE INTO ${TABLE} (judgement_id, next_at) SELECT id, ? FROM ${JUDGEMENTS} WHERE ${PROBLEM} AND judged_at >= ?`).run(now, since);
    this.db
      .prepare(`DELETE FROM ${TABLE} WHERE status = 'waiting' AND EXISTS (SELECT 1 FROM ${JUDGEMENTS} j WHERE j.id = judgement_id AND j.replaced_at IS NOT NULL)`)
      .run();
    this.newest = Math.max(this.newest, seen.at ?? 0);
  }

  /** The persons that have a link that is due. */
  dueMembers(now: number): Member[] {
    return this.db.prepare(`SELECT DISTINCT j.team_id AS teamId, j.user_id AS userId FROM ${LINKED} WHERE ${DUE}`).all(now) as unknown as Member[];
  }

  /** The link of these persons that has been due the longest. */
  nextDue(members: readonly Member[], now: number): LinkRow | undefined {
    if (members.length === 0) return undefined;
    return this.db
      .prepare(`SELECT ${LINK_ROW} FROM ${LINKED} WHERE ${DUE} AND ${ofMembers("j.team_id, j.user_id", members.length)} ORDER BY l.next_at, l.judgement_id LIMIT 1`)
      .get(now, ...memberParams(members)) as unknown as LinkRow | undefined;
  }

  /** The link as it is now; undefined once it does not wait or its use is judged again. */
  read(judgementId: number): LinkRow | undefined {
    return this.db.prepare(`SELECT ${LINK_ROW} FROM ${LINKED} WHERE l.judgement_id = ? AND l.status = 'waiting'`).get(judgementId) as unknown as LinkRow | undefined;
  }

  /** A link that a stop of Core left in a call counts one try. */
  recover(now: number): void {
    const rows = this.db.prepare(`SELECT ${LINK_ROW} FROM ${LINKED} WHERE l.status = 'waiting' AND l.asked_at IS NOT NULL`).all() as unknown as LinkRow[];
    for (const row of rows) this.tried(row, "core_stopped", now);
  }

  hasStopped(): boolean {
    return !!this.db.prepare(`SELECT 1 FROM ${TABLE} WHERE status = 'stopped' LIMIT 1`).get();
  }

  /** A stopped link of another source or model than the one of now gets new tries. */
  reopen(by: { sourceName: string; model: string }, now: number): void {
    this.db
      .prepare(`UPDATE ${TABLE} SET status = 'waiting', tries = 0, reason = '', fault_at = NULL, next_at = ?
        WHERE status = 'stopped' AND (source_name IS NOT ? OR model IS NOT ?)`)
      .run(now, by.sourceName, by.model);
  }

  /** For a try that ends before its call: a stopped link holds the source and model of its last try. */
  note(judgementId: number, by: { sourceName: string; model: string }): void {
    this.db.prepare(`UPDATE ${TABLE} SET source_name = ?, model = ? WHERE ${WAITS}`).run(by.sourceName, by.model, judgementId);
  }

  /** The claim of the one call for a link. False when another writer holds or changed it, or its use is judged again. */
  claim(judgementId: number, by: GroupedBy, at: number): boolean {
    return Number(this.db
      .prepare(`UPDATE ${TABLE} SET asked_at = ?, source_name = ?, model = ?, prompt_version = ? WHERE ${WAITS} AND asked_at IS NULL AND ${LIVE}`)
      .run(at, by.sourceName, by.model, by.promptVersion, judgementId).changes) > 0;
  }

  /** The link waits, and the wait is no try. Without a time it stays due when it was. */
  later(judgementId: number, reason: string, nextAt?: number): void {
    this.db.prepare(`UPDATE ${TABLE} SET reason = ?, next_at = COALESCE(?, next_at), asked_at = NULL WHERE ${WAITS}`).run(reason, nextAt ?? null, judgementId);
  }

  faulted(judgementId: number, reason: string, at: number, nextAt: number): void {
    this.db.prepare(`UPDATE ${TABLE} SET reason = ?, fault_at = ?, next_at = ?, asked_at = NULL WHERE ${WAITS}`).run(reason, at, nextAt, judgementId);
  }

  /** One try. The third one stops the link with its reason. Gives the number of tries. */
  tried(row: Pick<LinkRow, "id" | "tries">, reason: string, now: number, nextAt = now + RETRY_BACKOFF_MS * 2 ** row.tries): number {
    const tries = row.tries + 1;
    this.db
      .prepare(`UPDATE ${TABLE} SET status = ?, tries = ?, reason = ?, next_at = ?, asked_at = NULL, fault_at = NULL WHERE ${WAITS}`)
      .run(tries >= MAX_TRIES ? "stopped" : "waiting", tries, reason, nextAt, row.id);
    return tries;
  }

  /** Only a link that waits and whose use is still live takes a group: the use can be judged again during the call. */
  group(judgementId: number, groupId: number, by: GroupedBy, at: number): void {
    this.db
      .prepare(`UPDATE ${TABLE} SET group_id = ?, status = 'grouped', reason = '', source_name = ?, model = ?, prompt_version = ?, at = ?, asked_at = NULL, fault_at = NULL
        WHERE ${WAITS} AND ${LIVE}`)
      .run(groupId, by.sourceName, by.model, by.promptVersion, at, judgementId);
  }
}

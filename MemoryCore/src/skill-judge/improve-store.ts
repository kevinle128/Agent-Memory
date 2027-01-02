/** The queue of the step that writes suggestions, in a table of its own beside the judgements. It holds no text of a session. No method awaits. */

import type { DatabaseSync } from "node:sqlite";
import { MAX_TRIES } from "../skill-suggestions/store.js";
import { memberParams, notKept, ofMembers, taskFinished, type Member } from "./store.js";

const TABLE = "skill_improvements";
const LINKS = "skill_problem_links";
const JUDGEMENTS = "skill_use_judgements";

/** A pass looks this far behind the newest row it saw, so that equal times and a clock that goes back lose no use. */
const OVERLAP_MS = 24 * 60 * 60_000;
/** The wait after the first failed try of a row; it doubles with each try. */
const RETRY_BACKOFF_MS = 2 * 60_000;
/** A problem that has its group, and a correction that has no problem: the same words as the indexes, or SQLite does not use them. */
const GROUPED = "status = 'grouped'";
const CORRECTED = "status = 'judged' AND replaced_at IS NULL AND correction IS NOT NULL AND problem_text IS NULL";

export function createImproveTable(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${TABLE} (
      judgement_id INTEGER PRIMARY KEY,
      status TEXT NOT NULL DEFAULT 'waiting', reason TEXT NOT NULL DEFAULT '', tries INTEGER NOT NULL DEFAULT 0,
      next_at INTEGER NOT NULL, asked_at INTEGER, fault_at INTEGER,
      skill_id TEXT, version INTEGER, uses TEXT, kind TEXT, proposal_id TEXT,
      source_name TEXT, model TEXT, prompt_version TEXT, at INTEGER
    );
    CREATE INDEX IF NOT EXISTS ${TABLE}_due ON ${TABLE} (next_at) WHERE status = 'waiting';
    CREATE INDEX IF NOT EXISTS ${TABLE}_stopped ON ${TABLE} (status) WHERE status = 'stopped';
    CREATE INDEX IF NOT EXISTS ${TABLE}_calls ON ${TABLE} (skill_id) WHERE uses IS NOT NULL;
    CREATE INDEX IF NOT EXISTS ${TABLE}_asked ON ${TABLE} (skill_id) WHERE asked_at IS NOT NULL;
    CREATE INDEX IF NOT EXISTS ${LINKS}_grouped ON ${LINKS} (at) WHERE ${GROUPED};
    CREATE INDEX IF NOT EXISTS ${JUDGEMENTS}_correction ON ${JUDGEMENTS} (judged_at) WHERE ${CORRECTED};
  `);
}

/** A row that waits, with what names its use. */
export interface ImproveRow {
  id: number;
  teamId: string;
  userId: string;
  sessionId: string;
  deviceId: string;
  streamId: string;
  turnId: string;
  itemKey: string;
  tries: number;
  /** The code of the last fault, empty when there is nothing to say. */
  reason: string;
  /** A fault that becomes a try once the source gives a good answer after it. */
  faultAt: number | null;
}

/** What a call saw of the judged uses, and which of them its answer names. */
export interface SeenUses {
  seen: number[];
  named: number[];
}

/** One judged use as the input of a call needs it. */
export interface UseDetail {
  id: number;
  sessionId: string;
  at: number;
  taskLabel: string;
  goal: string | null;
  problemStep: string | null;
  problemText: string | null;
  note: string;
  correction: string | null;
  evidence: string | null;
}

const ROW = `i.judgement_id AS id, j.team_id AS teamId, j.user_id AS userId, j.session_id AS sessionId, j.device_id AS deviceId,
  j.stream_id AS streamId, j.turn_id AS turnId, j.item_key AS itemKey, i.tries, i.reason, i.fault_at AS faultAt`;
/** CROSS JOIN keeps the order: the few waiting rows are read first, and each judgement by its key. */
const JOINED = `${TABLE} i CROSS JOIN ${JUDGEMENTS} j ON j.id = i.judgement_id AND j.replaced_at IS NULL`;
/** A row that a call holds is not due: `asked_at` is set before the call and cleared after it. */
const DUE = "i.status = 'waiting' AND i.asked_at IS NULL AND i.next_at <= ?";
/** Only a row that still waits takes a change. */
const WAITS = "judgement_id = ? AND status = 'waiting'";
/** A change before the call of a row must not take away the claim of another worker on it. */
const FREE = `${WAITS} AND asked_at IS NULL`;
const REPLACED = `EXISTS (SELECT 1 FROM ${JUDGEMENTS} j WHERE j.id = judgement_id AND j.replaced_at IS NOT NULL)`;
/** Changes with each answer that another row of a skill got. */
const STAMP = `SELECT COUNT(*) || ':' || TOTAL(o.at) FROM ${TABLE} o WHERE o.skill_id = ? AND o.uses IS NOT NULL AND o.judgement_id != ?`;
const marks = (ids: readonly unknown[]) => ids.map(() => "?").join(", ");
/** Two judgements `u` and `s` of the same load: a use that is judged again is the same use. */
const SAME_USE = `s.user_id = u.user_id AND s.session_id = u.session_id AND s.team_id = u.team_id AND s.device_id = u.device_id
  AND s.stream_id = u.stream_id AND s.turn_id = u.turn_id AND s.item_key = u.item_key`;

/** A suggestion that a call made, with the uses that its answer names. */
export interface MadeSuggestion {
  skillId: string;
  proposalId: string;
  named: number[];
  teamId: string;
  userId: string;
}

/** What names the load of a judgement, replaced or not. */
export type NamedLoad = Pick<ImproveRow, "id" | "sessionId" | "deviceId" | "streamId" | "turnId" | "itemKey">;

/** A row that ended without a call because a suggestion of its copy waited; none for the copy of an older row. */
export interface PassedOver {
  id: number;
  skillId: string | null;
  teamId: string;
}

/** A judged use that ends without a call keeps no `uses`: it can wait again. */
const PASSED = "i.status = 'done' AND i.reason = 'open_suggestion' AND i.uses IS NULL";

/** A judged use with what names its load, as a list of suggestions shows it. */
export interface LiveUse {
  id: number;
  teamId: string;
  userId: string;
  sessionId: string;
  deviceId: string;
  streamId: string;
  turnId: string;
  itemKey: string;
  taskLabel: string;
  goal: string | null;
  follow: string | null;
  problemStep: string | null;
  problemText: string | null;
  note: string;
  correction: string | null;
  groupId: number | null;
}

export class ImproveStore {
  /** Held in memory only: a start of Core reads all rows again, and the key of a row lets none count twice. */
  private grouped = 0;
  private corrected = 0;

  constructor(private readonly db: DatabaseSync) {}

  /** A waiting row for each new grouped problem and each new lone correction; the waiting row of a use that is judged again goes. */
  takeOver(now: number): void {
    const links = this.grouped - OVERLAP_MS;
    const uses = this.corrected - OVERLAP_MS;
    const linked = this.db.prepare(`SELECT MAX(at) AS at FROM ${LINKS} WHERE ${GROUPED} AND at >= ?`).get(links) as { at: number | null };
    const lone = this.db.prepare(`SELECT MAX(judged_at) AS at FROM ${JUDGEMENTS} WHERE ${CORRECTED} AND judged_at >= ?`).get(uses) as { at: number | null };
    this.db.prepare(`INSERT OR IGNORE INTO ${TABLE} (judgement_id, next_at) SELECT judgement_id, ? FROM ${LINKS} WHERE ${GROUPED} AND at >= ?`).run(now, links);
    this.db.prepare(`INSERT OR IGNORE INTO ${TABLE} (judgement_id, next_at) SELECT id, ? FROM ${JUDGEMENTS} WHERE ${CORRECTED} AND judged_at >= ?`).run(now, uses);
    // A row in a call stays, and one with seen uses keeps them: its uses must not be paid again.
    this.db.prepare(`UPDATE ${TABLE} SET status = 'done', reason = 'judged_again' WHERE status = 'waiting' AND asked_at IS NULL AND uses IS NOT NULL AND ${REPLACED}`).run();
    this.db.prepare(`DELETE FROM ${TABLE} WHERE status = 'waiting' AND asked_at IS NULL AND uses IS NULL AND ${REPLACED}`).run();
    this.grouped = Math.max(this.grouped, linked.at ?? 0);
    this.corrected = Math.max(this.corrected, lone.at ?? 0);
  }

  /** The persons that have a row that is due. */
  dueMembers(now: number): Member[] {
    return this.db.prepare(`SELECT DISTINCT j.team_id AS teamId, j.user_id AS userId FROM ${JOINED} WHERE ${DUE}`).all(now) as unknown as Member[];
  }

  /** The row of these persons that has been due the longest. */
  nextDue(members: readonly Member[], now: number): ImproveRow | undefined {
    if (members.length === 0) return undefined;
    return this.db
      .prepare(`SELECT ${ROW} FROM ${JOINED} WHERE ${DUE} AND ${ofMembers("j.team_id, j.user_id", members.length)} ORDER BY i.next_at, i.judgement_id LIMIT 1`)
      .get(now, ...memberParams(members)) as unknown as ImproveRow | undefined;
  }

  /** The row as it is now; undefined once it does not wait or its use is judged again. */
  read(judgementId: number): ImproveRow | undefined {
    return this.db.prepare(`SELECT ${ROW} FROM ${JOINED} WHERE i.judgement_id = ? AND i.status = 'waiting'`).get(judgementId) as unknown as ImproveRow | undefined;
  }

  /** A row that a stop of Core left in a call counts one try. */
  recover(now: number): void {
    // A row whose use was judged again takes no other try: its end frees the skill.
    this.db.prepare(`UPDATE ${TABLE} SET status = 'done', reason = 'judged_again', asked_at = NULL WHERE status = 'waiting' AND asked_at IS NOT NULL AND ${REPLACED}`).run();
    const rows = this.db.prepare(`SELECT ${ROW} FROM ${JOINED} WHERE i.status = 'waiting' AND i.asked_at IS NOT NULL`).all() as unknown as ImproveRow[];
    for (const row of rows) this.tried(row, "core_stopped", now);
  }

  hasStopped(): boolean {
    return !!this.db.prepare(`SELECT 1 FROM ${TABLE} WHERE status = 'stopped' LIMIT 1`).get();
  }

  /** A stopped row of another source or model than the one of now gets new tries. */
  reopen(by: { sourceName: string; model: string }, now: number): void {
    this.db
      .prepare(`UPDATE ${TABLE} SET status = 'waiting', tries = 0, reason = '', fault_at = NULL, next_at = ?
        WHERE status = 'stopped' AND (source_name IS NOT ? OR model IS NOT ?)`)
      .run(now, by.sourceName, by.model);
  }

  /** For a try that ends before its call: a stopped row holds the source and model of its last try. */
  note(judgementId: number, by: { sourceName: string; model: string }): void {
    this.db.prepare(`UPDATE ${TABLE} SET source_name = ?, model = ? WHERE ${WAITS}`).run(by.sourceName, by.model, judgementId);
  }

  /** What `claim` compares: taken before the calls of the skill are read. */
  callsStamp(skillId: string, besides: number): string {
    return Object.values(this.db.prepare(STAMP).get(skillId, besides) as Record<string, string>)[0]!;
  }

  /**
   * The claim of the one call for a row, in one statement so that two workers cannot both pass. False while another worker
   * holds the row, while another row of the skill is in a call, or once another row got an answer after `stamp` was taken.
   */
  claim(judgementId: number, by: { sourceName: string; model: string; promptVersion: string; skillId: string; version: number; stamp: string }, at: number): boolean {
    return Number(this.db
      .prepare(`UPDATE ${TABLE} SET asked_at = ?, source_name = ?, model = ?, prompt_version = ?, skill_id = ?, version = ? WHERE ${FREE}
          AND NOT EXISTS (SELECT 1 FROM ${TABLE} o WHERE o.skill_id = ? AND o.asked_at IS NOT NULL AND o.judgement_id != ?)
          AND (${STAMP}) = ?`)
      .run(at, by.sourceName, by.model, by.promptVersion, by.skillId, by.version, judgementId, by.skillId, judgementId, by.skillId, judgementId, by.stamp).changes) > 0;
  }

  /** `later` before a call: a row that another worker holds stays as it is. */
  hold(judgementId: number, reason: string, nextAt: number): void {
    this.db.prepare(`UPDATE ${TABLE} SET reason = ?, next_at = ? WHERE ${FREE}`).run(reason, nextAt, judgementId);
  }

  /** `end` before a call: a row that another worker holds stays as it is. */
  drop(judgementId: number, reason: string, more: { kind?: string; proposalId?: string; skillId?: string } = {}): void {
    this.db.prepare(`UPDATE ${TABLE} SET status = 'done', reason = ?, kind = ?, proposal_id = ?, skill_id = COALESCE(?, skill_id), fault_at = NULL WHERE ${FREE}`)
      .run(reason, more.kind ?? null, more.proposalId ?? null, more.skillId ?? null, judgementId);
  }

  /** The suggestions that the calls of each copy made. Which one waits is not told by their times: a clock can go back. */
  suggestions(): MadeSuggestion[][] {
    const rows = this.db
      .prepare(`SELECT i.skill_id AS skillId, i.proposal_id AS proposalId, i.uses, j.team_id AS teamId, j.user_id AS userId
        FROM ${TABLE} i CROSS JOIN ${JUDGEMENTS} j ON j.id = i.judgement_id
        WHERE i.skill_id IS NOT NULL AND i.uses IS NOT NULL AND i.proposal_id IS NOT NULL`)
      .all() as unknown as (Omit<MadeSuggestion, "named"> & { uses: string })[];
    const copies = new Map<string, MadeSuggestion[]>();
    for (const { uses, ...row } of rows) {
      const made = copies.get(row.skillId) ?? [];
      copies.set(row.skillId, made);
      made.push({ ...row, named: (JSON.parse(uses) as SeenUses).named });
    }
    return [...copies.values()];
  }

  /** True when one of these judgements was judged again. */
  replacedAny(ids: readonly number[]): boolean {
    return ids.length > 0 && !!this.db.prepare(`SELECT 1 FROM ${JUDGEMENTS} WHERE id IN (${marks(ids)}) AND replaced_at IS NOT NULL LIMIT 1`).get(...ids);
  }

  /** True when the user corrected the agent in one of these judgements. */
  correctedAny(ids: readonly number[]): boolean {
    return ids.length > 0 && !!this.db.prepare(`SELECT 1 FROM ${JUDGEMENTS} WHERE id IN (${marks(ids)}) AND correction IS NOT NULL LIMIT 1`).get(...ids);
  }

  judgeable(ids: readonly number[]): boolean {
    return ids.length > 0 && !!this.db.prepare(`SELECT 1 FROM ${JUDGEMENTS} j WHERE j.id IN (${marks(ids)}) AND ${taskFinished("j")} LIMIT 1`).get(...ids);
  }

  /** The suggestion of this call was withdrawn, so that the uses that it saw can count again. */
  markWithdrawn(skillId: string, proposalId: string): void {
    this.db.prepare(`UPDATE ${TABLE} SET reason = 'withdrawn' WHERE skill_id = ? AND uses IS NOT NULL AND proposal_id = ?`).run(skillId, proposalId);
  }

  /** True while one of these judged uses has a problem whose group is not found yet. */
  ungrouped(ids: readonly number[]): boolean {
    return ids.length > 0 && !!this.db
      .prepare(`SELECT 1 FROM ${JUDGEMENTS} j LEFT JOIN ${LINKS} l ON l.judgement_id = j.id
        WHERE j.id IN (${marks(ids)}) AND j.status = 'judged' AND j.problem_text IS NOT NULL AND (l.judgement_id IS NULL OR l.status = 'waiting') LIMIT 1`)
      .get(...ids);
  }

  loadsOf(ids: readonly number[]): NamedLoad[] {
    if (!ids.length) return [];
    return this.db
      .prepare(`SELECT id, session_id AS sessionId, device_id AS deviceId, stream_id AS streamId, turn_id AS turnId, item_key AS itemKey
        FROM ${JUDGEMENTS} WHERE id IN (${marks(ids)})`)
      .all(...ids) as unknown as NamedLoad[];
  }

  /**
   * Changes with each judgement or link of this owner that is new, answered, grouped, replaced or waiting again. The counts and sums of the
   * states are there because a change can carry the same time as the newest one.
   */
  ownerStamp(teamId: string, userId: string): string {
    return Object.values(this.db
      .prepare(`SELECT
        (SELECT COUNT(*) || ':' || TOTAL(id) || ':' || IFNULL(MAX(id), 0) || ':' || TOTAL(status = 'judged') || ':' || TOTAL(status = 'waiting') || ':' || TOTAL(judged_at)
          FROM ${JUDGEMENTS} WHERE user_id = ? AND team_id = ? AND replaced_at IS NULL)
        || '/' ||
        (SELECT COUNT(*) || ':' || TOTAL(l.${GROUPED}) || ':' || TOTAL(l.status = 'waiting') || ':' || TOTAL(l.group_id) || ':' || IFNULL(MAX(l.at), 0)
          FROM ${LINKS} l CROSS JOIN ${JUDGEMENTS} j ON j.id = l.judgement_id AND j.replaced_at IS NULL WHERE j.user_id = ? AND j.team_id = ?)`)
      .get(userId, teamId, userId, teamId) as Record<string, string>)[0]!;
  }

  /** The rows of live judgements that wait for a suggestion to end. */
  passedOver(): PassedOver[] {
    return this.db
      .prepare(`SELECT i.judgement_id AS id, i.skill_id AS skillId, j.team_id AS teamId
        FROM ${TABLE} i CROSS JOIN ${JUDGEMENTS} j ON j.id = i.judgement_id AND j.replaced_at IS NULL WHERE ${PASSED}`)
      .all() as unknown as PassedOver[];
  }

  /** A row that made no call waits again at once. */
  wake(judgementId: number, now: number): void {
    this.db.prepare(`UPDATE ${TABLE} AS i SET status = 'waiting', reason = '', next_at = ? WHERE judgement_id = ? AND ${PASSED}`).run(now, judgementId);
  }

  /** True while a worker holds the row. */
  held(judgementId: number): boolean {
    return !!this.db.prepare(`SELECT 1 FROM ${TABLE} WHERE ${WAITS} AND asked_at IS NOT NULL`).get(judgementId);
  }

  /** The row waits, and the wait is no try. Without a time it stays due when it was. */
  later(judgementId: number, reason: string, nextAt?: number): void {
    this.db.prepare(`UPDATE ${TABLE} SET reason = ?, next_at = COALESCE(?, next_at), asked_at = NULL WHERE ${WAITS}`).run(reason, nextAt ?? null, judgementId);
  }

  faulted(judgementId: number, reason: string, at: number, nextAt: number): void {
    this.db.prepare(`UPDATE ${TABLE} SET reason = ?, fault_at = ?, next_at = ?, asked_at = NULL WHERE ${WAITS}`).run(reason, at, nextAt, judgementId);
  }

  /** One try. The third one stops the row with its reason. Gives the number of tries. */
  tried(row: Pick<ImproveRow, "id" | "tries">, reason: string, now: number, nextAt = now + RETRY_BACKOFF_MS * 2 ** row.tries): number {
    const tries = row.tries + 1;
    this.db
      .prepare(`UPDATE ${TABLE} SET status = ?, tries = ?, reason = ?, next_at = ?, asked_at = NULL, fault_at = NULL WHERE ${WAITS}`)
      .run(tries >= MAX_TRIES ? "stopped" : "waiting", tries, reason, nextAt, row.id);
    return tries;
  }

  /** A call of this row got an answer: its uses are seen, whatever becomes of the row. */
  answered(judgementId: number, uses: SeenUses, at: number, kind?: string): void {
    this.db.prepare(`UPDATE ${TABLE} SET uses = ?, at = ?, kind = ? WHERE judgement_id = ?`).run(JSON.stringify(uses), at, kind ?? null, judgementId);
  }

  /** The row is done: no later pass takes it. */
  end(judgementId: number, reason: string, more: { kind?: string; proposalId?: string } = {}): void {
    this.db
      .prepare(`UPDATE ${TABLE} SET status = 'done', reason = ?, kind = ?, proposal_id = ?, asked_at = NULL, fault_at = NULL WHERE ${WAITS}`)
      .run(reason, more.kind ?? null, more.proposalId ?? null, judgementId);
  }

  /** `end` together with the uses that the call saw, in one statement, so that no stop of Core parts them. */
  endSeen(judgementId: number, reason: string, seen: number[], at: number): void {
    this.db
      .prepare(`UPDATE ${TABLE} SET status = 'done', reason = ?, uses = ?, at = ?, kind = NULL, asked_at = NULL, fault_at = NULL WHERE ${WAITS}`)
      .run(reason, JSON.stringify({ seen, named: [] } satisfies SeenUses), at, judgementId);
  }

  /** Runs writes that hold no `await` in one transaction: all of them are kept, or none. */
  together(write: () => void): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      write();
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  /** The call of a row whose stored answer names uses: only such a call can have made a suggestion. */
  callOf(judgementId: number): { version: number; kind: string | null } | undefined {
    const row = this.db.prepare(`SELECT version, kind, uses FROM ${TABLE} WHERE judgement_id = ? AND uses IS NOT NULL`)
      .get(judgementId) as { version: number; kind: string | null; uses: string } | undefined;
    return row && (JSON.parse(row.uses) as SeenUses).named.length ? row : undefined;
  }

  /** The calls of a skill that got an answer, those of one row left out. */
  callsOf(skillId: string, besides: number): { uses: SeenUses; at: number; proposalId: string | null; version: number; reason: string }[] {
    const rows = this.db.prepare(`SELECT uses, at, version, reason, proposal_id AS proposalId FROM ${TABLE} WHERE skill_id = ? AND uses IS NOT NULL AND judgement_id != ?`)
      .all(skillId, besides) as { uses: string; at: number; proposalId: string | null; version: number; reason: string }[];
    return rows.map((r) => ({ ...r, uses: JSON.parse(r.uses) as SeenUses }));
  }

  /**
   * Those of `ids` that show the same load as one of `seen`: a use that is judged again is the same use. A seen judgement
   * whose answer is not kept does not count: what a call saw of it was wrong.
   */
  sameUses(ids: readonly number[], seen: readonly number[]): Set<number> {
    if (!ids.length || !seen.length) return new Set();
    const rows = this.db
      .prepare(`SELECT DISTINCT u.id FROM ${JUDGEMENTS} u JOIN ${JUDGEMENTS} s ON s.id IN (${marks(seen)}) AND ${SAME_USE}
        WHERE u.id IN (${marks(ids)}) AND NOT ${notKept(this.db, "s")}`)
      .all(...seen, ...ids) as { id: number }[];
    return new Set(rows.map((r) => r.id));
  }

  /** The groups that these judgements were put into, also when they were judged again since. */
  groupsOf(ids: readonly number[]): Set<number> {
    if (!ids.length) return new Set();
    const rows = this.db.prepare(`SELECT DISTINCT group_id AS id FROM ${LINKS} WHERE judgement_id IN (${marks(ids)}) AND group_id IS NOT NULL`)
      .all(...ids) as { id: number }[];
    return new Set(rows.map((r) => r.id));
  }

  /**
   * The groups of the problem that a call saw: those of its judgements, and each group that the uses of these groups have
   * now, since a new judging can put them into other groups.
   */
  problemOf(seen: readonly number[]): Set<number> {
    if (!seen.length) return new Set();
    const rows = this.db
      .prepare(`WITH old AS (SELECT group_id FROM ${LINKS} WHERE judgement_id IN (${marks(seen)}) AND group_id IS NOT NULL)
        SELECT group_id AS id FROM old
        UNION SELECT n.group_id FROM ${LINKS} l CROSS JOIN ${JUDGEMENTS} s ON s.id = l.judgement_id
          CROSS JOIN ${JUDGEMENTS} u ON ${SAME_USE} AND u.replaced_at IS NULL CROSS JOIN ${LINKS} n ON n.judgement_id = u.id
          WHERE l.group_id IN (SELECT group_id FROM old) AND n.group_id IS NOT NULL`)
      .all(...seen) as { id: number }[];
    return new Set(rows.map((r) => r.id));
  }

  /** The ids of the uses that the answer behind a suggestion of a skill names; none without the table. */
  namedBy(skillId: string, proposalId: string): number[] {
    if (!this.db.prepare("SELECT 1 FROM main.sqlite_master WHERE type = 'table' AND name = ?").get(TABLE)) return [];
    const row = this.db.prepare(`SELECT uses FROM ${TABLE} WHERE skill_id = ? AND uses IS NOT NULL AND proposal_id = ?`).get(skillId, proposalId) as { uses: string } | undefined;
    return row ? (JSON.parse(row.uses) as SeenUses).named : [];
  }

  /** The judgements as they are now of the uses of `ids`, which can be of judgements that were replaced since. */
  liveUses(ids: readonly number[]): LiveUse[] {
    if (!ids.length) return [];
    return this.db
      .prepare(`SELECT DISTINCT u.id, u.team_id AS teamId, u.user_id AS userId, u.session_id AS sessionId, u.device_id AS deviceId,
          u.stream_id AS streamId, u.turn_id AS turnId, u.item_key AS itemKey, COALESCE(t.label, '') AS taskLabel, u.goal, u.follow,
          u.problem_step AS problemStep, u.problem_text AS problemText, COALESCE(u.note, '') AS note, u.correction, l.group_id AS groupId
        FROM ${JUDGEMENTS} s JOIN ${JUDGEMENTS} u ON ${SAME_USE} AND u.replaced_at IS NULL
          LEFT JOIN skill_suggestion_tasks t ON t.task_id = u.task_id LEFT JOIN ${LINKS} l ON l.judgement_id = u.id
        WHERE s.id IN (${marks(ids)})`)
      .all(...ids) as unknown as LiveUse[];
  }

  /** The live judgements of these uses. */
  details(ids: readonly number[]): UseDetail[] {
    if (!ids.length) return [];
    return this.db
      .prepare(`SELECT j.id, j.session_id AS sessionId, j.judged_at AS at, COALESCE(t.label, '') AS taskLabel, j.goal, j.problem_step AS problemStep,
          j.problem_text AS problemText, COALESCE(j.note, '') AS note, j.correction, j.evidence
        FROM ${JUDGEMENTS} j LEFT JOIN skill_suggestion_tasks t ON t.task_id = j.task_id
        WHERE j.id IN (${marks(ids)}) AND j.replaced_at IS NULL`)
      .all(...ids) as unknown as UseDetail[];
  }
}

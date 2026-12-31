/**
 * The judged uses of one skill, read from the loads of its short name. Which stored skill a load is, is found here and not
 * stored, so a problem of a skill is always the pair of the resolved skill and its group.
 */

import type { DeviceCaptureStore, StoredSkillLoad } from "../device-capture/store.js";
import { hasGroupTable } from "./group-store.js";
import type { Problem } from "./group.js";
import { hasJudgeTable } from "./store.js";

/** A call gets at most this many known problems, the most recently used ones. */
const MAX_GROUPS = 50;
/** Loads that are worked without a pause: this runs on the thread of the gateway. */
const LOADS_PER_PART = 100;
/** The values of `follow` that the score counts. */
const SCORED = new Set(["full", "broken", "not_used"]);

/** Finds the stored skill and version of a load, as the read routes of skill loads do, and the names its loads have. */
export type Resolve = ((stored: StoredSkillLoad) => Promise<{ skill: { kind: string }; version: number | string }>) & {
  namesOf?: (skill: object, name: string) => Promise<string[]>;
};

export interface SkillReads {
  capture: Pick<DeviceCaptureStore, "connection" | "skillLoadsByName">;
  resolve: Resolve;
}

interface JudgedRow {
  id: number;
  status: string;
  follow: string | null;
  problemStep: string | null;
  problemText: string | null;
  groupId: number | null;
  at: number | null;
}

type SkillUse = JudgedRow & { userId: string; sessionId: string; version: number | string };

/**
 * The live judged uses of one skill that the caller needs, the oldest load first. Uses of another skill of the same name are
 * dropped here, before anything is made of the list.
 */
async function usesOfSkill({ capture, resolve }: SkillReads, teamId: string, name: string, skill: object, needs: (row: JudgedRow) => boolean): Promise<SkillUse[]> {
  const db = capture.connection();
  if (!hasJudgeTable(db) || !hasGroupTable(db)) return [];
  const read = db.prepare(`SELECT j.id, j.status, j.follow, j.problem_step AS problemStep, j.problem_text AS problemText, l.group_id AS groupId, l.at
    FROM main.skill_use_judgements j LEFT JOIN main.skill_problem_links l ON l.judgement_id = j.id
    WHERE j.user_id = ? AND j.session_id = ? AND j.team_id = ? AND j.device_id = ? AND j.stream_id = ? AND j.turn_id = ? AND j.item_key = ? AND j.replaced_at IS NULL`);
  const keys = Object.keys(skill).sort();
  const want = JSON.stringify(skill, keys);
  const out: SkillUse[] = [];
  const names = (await resolve.namesOf?.(skill, name)) ?? [name];
  for (const [i, stored] of capture.skillLoadsByName(teamId, ...names).entries()) {
    if (i % LOADS_PER_PART === LOADS_PER_PART - 1) await new Promise((done) => setImmediate(done));
    const { turn, load } = stored;
    if (load.edited) continue;
    const row = read.get(turn.userId, turn.sessionId, teamId, turn.deviceId, turn.streamId, turn.turnId, load.itemKey) as unknown as JudgedRow | undefined;
    if (!row || !needs(row)) continue;
    const found = await resolve(stored);
    if (JSON.stringify(found.skill, keys) === want) out.push({ ...row, userId: turn.userId, sessionId: turn.sessionId, version: found.version });
  }
  return out;
}

/** The known problems of a skill for the input of a call: one text for each group, that of its oldest use, with whose session it is. */
export async function knownProblems(reads: SkillReads, teamId: string, name: string, skill: object): Promise<(Problem & { groupId: number; userId: string; sessionId: string })[]> {
  const uses = await usesOfSkill(reads, teamId, name, skill, (row) => row.groupId !== null && row.problemText !== null);
  const groups = new Map<number, { first: SkillUse; newest: number }>();
  for (const use of uses) {
    const group = groups.get(use.groupId!);
    if (group) group.newest = Math.max(group.newest, use.at!);
    else groups.set(use.groupId!, { first: use, newest: use.at! });
  }
  return [...groups]
    .sort(([a, x], [b, y]) => y.newest - x.newest || b - a)
    .slice(0, MAX_GROUPS)
    .map(([groupId, { first }]) => ({ groupId, step: (JSON.parse(first.problemStep!) as { line: string }).line, text: first.problemText!, userId: first.userId, sessionId: first.sessionId }));
}

/** For each group and known version of a stored skill: how many sessions and uses had the problem, of how many judged uses. */
export async function problemCounts(reads: SkillReads, teamId: string, name: string, skill: { kind: string }) {
  if (skill.kind === "unknown") return [];
  const uses = await usesOfSkill(reads, teamId, name, skill, (row) => row.status === "judged");
  const judged = new Map<number | string, number>();
  const problems = new Map<string, { groupId: number; version: number | string; uses: number; sessions: Set<string> }>();
  for (const use of uses) {
    if (use.version === "unknown") continue;
    if (SCORED.has(use.follow!)) judged.set(use.version, (judged.get(use.version) ?? 0) + 1);
    if (use.groupId === null) continue;
    const key = JSON.stringify([use.groupId, use.version]);
    const problem = problems.get(key) ?? { groupId: use.groupId, version: use.version, uses: 0, sessions: new Set<string>() };
    problems.set(key, problem);
    problem.uses++;
    problem.sessions.add(JSON.stringify([use.userId, use.sessionId]));
  }
  return [...problems.values()]
    .sort((a, b) => a.groupId - b.groupId || String(a.version).localeCompare(String(b.version), "en", { numeric: true }))
    .map(({ groupId, version, uses, sessions }) => ({ groupId, version, sessions: sessions.size, uses, judged: judged.get(version)!, rate: uses / judged.get(version)! }));
}

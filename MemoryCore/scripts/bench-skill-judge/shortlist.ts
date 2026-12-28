/** The candidates of the own search that a model sorts: chosen by a fixed rule from ids, counts and signals only. */

import { SafeError } from "./inventory.js";

export interface OwnCandidate {
  id: string;
  session: string;
  /** A hash of the skill name. */
  skill: string;
  signals: { interrupted: boolean; correction: boolean; unmatchedSteps: number; steps: number };
}

/** A skill with at most this many candidates is rare. */
const RARE = 3;
/** The least number of candidates with a weak or no user signal. */
const WEAK = 10;

export const hasSignal = (c: OwnCandidate) => c.signals.interrupted || c.signals.correction;
const share = (c: OwnCandidate) => (c.signals.steps ? c.signals.unmatchedSteps / c.signals.steps : 0);

export function shortlist(candidates: readonly OwnCandidate[], limit: number) {
  const perSkill = new Map<string, number>();
  for (const c of candidates) perSkill.set(c.skill, (perSkill.get(c.skill) ?? 0) + 1);
  const picks = new Map<string, string>();
  const sessions = new Map<string, number>();
  const take = (c: OwnCandidate, why: string) => {
    if (picks.has(c.id)) return;
    picks.set(c.id, why);
    sessions.set(c.session, (sessions.get(c.session) ?? 0) + 1);
  };
  // Fewer picks of the session first, then more steps with no matching action, then the id.
  const best = (list: readonly OwnCandidate[]) =>
    list.filter((c) => !picks.has(c.id)).sort((a, b) => (sessions.get(a.session) ?? 0) - (sessions.get(b.session) ?? 0) || share(b) - share(a) || a.id.localeCompare(b.id));

  for (const c of candidates) if (hasSignal(c)) take(c, "user signal");
  for (const c of candidates) if (perSkill.get(c.skill)! <= RARE) take(c, "rare skill");
  if (picks.size > limit) throw new SafeError(`the user signals and the rare skills are ${picks.size} candidates, over the limit of ${limit}`);

  /** One candidate of each skill in turn, until `done`. */
  const inTurn = (pool: readonly OwnCandidate[], why: string, done: () => boolean) => {
    const skills = [...new Set(pool.map((c) => c.skill))].sort();
    let added = true;
    while (added && !done()) {
      added = false;
      for (const skill of skills) {
        if (done()) break;
        const next = best(pool.filter((c) => c.skill === skill))[0];
        if (!next) continue;
        take(next, why);
        added = true;
      }
    }
  };
  const weak = candidates.filter((c) => !hasSignal(c));
  inTurn(weak, "weak signal", () => picks.size >= limit || weak.filter((c) => picks.has(c.id)).length >= WEAK);
  inTurn(candidates, "fill", () => picks.size >= limit);

  return {
    rule: `all candidates with an interruption or a correction; all candidates of a skill with at most ${RARE} candidates; at least ${WEAK} with no user signal; then one of each skill in turn, the session with fewer picks first, then the higher share of steps with no matching action, then the id; at most ${limit}`,
    picks: [...picks].map(([id, why]) => ({ id, why })),
  };
}

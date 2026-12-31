/**
 * What the search for repeated tasks stored about one session, as one team sees it. Turns, tasks and groups of another team
 * are never read into the answer.
 */

import type { DeviceCaptureStore } from "../device-capture/store.js";
import type { SessionSkillSuggestions } from "../gateway/session-history-schemas.js";
import { historyLines } from "./split.js";
import type { SessionStatus, SkillSuggestionStore } from "./store.js";
import { countsFor, itemsByTeam } from "./worker.js";

/** The stores that the read routes use. Null while the feature is off: then the routes answer as if it did not exist. */
export interface SkillReader {
  capture: DeviceCaptureStore;
  store: SkillSuggestionStore;
  team: (teamId: string, userId: string) => Promise<{ wasOn: (time: number) => boolean }>;
}

/** The code of a stored reason and the provider it names. The place in our own code that a reason can hold stays here. */
function reasonOf(stored: string): { reason: string; provider?: string } {
  const provider = / provider=(\S+)/.exec(stored)?.[1];
  return { reason: stored.split(" ")[0]!, ...(provider ? { provider } : {}) };
}

export async function readSkillSuggestions(
  { capture, store, team }: SkillReader, userId: string, teamId: string, sessionId: string,
): Promise<SessionSkillSuggestions> {
  const turns = capture.teamSessionTurns(userId, teamId, sessionId);
  const tasks = store.tasks(teamId, userId, sessionId);
  // The place of each item in the history of this team, numbered as the split read it.
  const places = new Map<string, number>();
  // The state of a run is one for all teams of the session, so it says nothing to a team that has no captured turn in it.
  const span = turns.length ? store.turnSpan(userId, sessionId, teamId) : undefined;
  let run: { status: SessionStatus; reason: string; covered: boolean } | undefined;
  if (span) {
    const own = await team(teamId, userId);
    if (tasks.length) {
      const [found] = await itemsByTeam(capture, turns, () => false, span.first, async () => own);
      historyLines(found?.items ?? []).forEach((line, i) => places.set(line.item.key, i + 1));
    }
    const state = store.runState(userId, sessionId, teamId)!;
    // A team learns from the state of the session only what concerns its own turns.
    if (!turns.some((t) => countsFor(own.wasOn, span.first, t.endedAt))) run = { status: "skipped", reason: "team_off", covered: false };
    else if (state.reason === "team_off" && !state.owed) run = { status: "done", reason: "", covered: state.covered };
    else run = state;
  }
  const startedAt = store.firstStartedAt();
  return {
    started_at: startedAt === null ? null : new Date(startedAt).toISOString(),
    tools: [...new Set(turns.map((t) => t.tool))],
    run: run ? { status: run.status, covered: run.covered, ...reasonOf(run.reason) } : null,
    tasks: tasks.map((task) => {
      const groupId = store.groupOf(task.taskId);
      const group = groupId ? store.group(groupId) : undefined;
      return {
        task_id: task.taskId,
        label: task.label,
        work_kind: task.workKind,
        model_calls: task.modelCalls,
        summary: task.summary,
        items: task.itemRanges.flatMap(([a, b]): [number, number][] => {
          const [from, to] = [places.get(a), places.get(b)];
          return from && to ? [[from, to]] : [];
        }),
        steps: [...task.steps].sort(([a], [b]) => a - b).map(([step, r]) => ({
          step,
          status: r.status,
          ...reasonOf(r.reason),
          at: new Date(r.at).toISOString(),
          model: r.model,
          prompt_version: r.promptVersion,
          ...(r.data?.candidates ? { scores: r.data.candidates.map((c) => c.score) } : {}),
          ...(r.data?.answers ? { probabilities: r.data.answers.map((a) => a.probability) } : {}),
          ...(r.data?.guide === undefined ? {} : { guide: r.data.guide }),
          ...(r.data?.fit === undefined ? {} : { fit: r.data.fit }),
          ...(r.data?.skill === undefined ? {} : { skill: r.data.skill }),
        })),
        group: group
          ? {
            sessions: group.sessions, title: group.title, reason: group.reason, skill: group.skill, skill_state: group.skillState,
            skill_reason: group.skillReason, skill_by_name: group.skillByName,
          }
          : null,
      };
    }),
  };
}

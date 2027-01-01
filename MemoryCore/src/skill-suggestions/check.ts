/**
 * Names a group that enough sessions did, finds a skill that the team already has for it, and lets the model of the pair
 * question check the group, each of its tasks and the skill. The questions and limits were measured on captured sessions.
 */

import { createHash } from "node:crypto";
import type { CatalogEntry } from "./catalog.js";
import { sessionsOf, sides } from "./compare.js";
import type { Judge } from "./judge.js";
import { ask, CallError, jsonObject, WaitError, type Model } from "./model.js";
import { internalNames } from "./names.js";
import { NAME_PROMPT } from "./prompts.js";
import { MIN_GROUP_SESSIONS, rootKey, type SkillSuggestionStore, type StepRecord, type TaskRef } from "./store.js";

/** Owner limits of the check of a group. That of the guide question belongs to the kind of answer, see `judge.ts`. */
export const FIT_MIN = 0.5;
export const SKILL_MIN = 0.5;

export const GUIDE_QUESTION =
  "Would one short how-to guide, specific to this kind of work and not general software practice, help with most of these tasks?";
export const TASK_QUESTION = (n: number) =>
  `Is task ${n} the same specific kind of work as most other tasks in this group? Sharing only a topic, a product or a generic process is not enough.`;
export const SKILL_QUESTION = (name: string) => `Judging by its name, was the skill '${name}' made for this specific kind of work?`;

export interface CheckDeps {
  store: SkillSuggestionStore;
  model: Model;
  judge: Judge;
  /** Null when the skills of the team cannot be read at all. */
  catalog: (teamId: string) => Promise<CatalogEntry[] | null>;
  record: (status: "passed" | "stopped" | "waiting", reason: string) => StepRecord;
  /** The task of this run: a paid name is kept on its record until the check is written. */
  taskId: string;
  /** Told when a paid answer is stored. */
  kept: () => void;
}

export interface GroupName {
  title: string;
  why: string;
  skill: string;
}

async function nameGroup(model: Model, listing: string, members: readonly TaskRef[]): Promise<GroupName> {
  const shown = members.slice(0, 5);
  const groups = JSON.stringify([{ id: 0, tasks: shown.map((m) => m.summary) }]);
  const answer = await ask(model, "name", { systemPrompt: NAME_PROMPT, prompt: `<catalog>\n${listing}\n</catalog>\n<groups>\n${groups}\n</groups>`, sessions: sessionsOf(shown) });
  let row: Record<string, unknown> | undefined;
  try {
    row = (jsonObject(answer).groups as Record<string, unknown>[] | undefined)?.[0];
  } catch {
    row = undefined;
  }
  if (typeof row?.title !== "string" || !row.title.trim()) throw new CallError("model_output_invalid", "name", model.provider);
  return { title: row.title.trim(), why: typeof row.why === "string" ? row.why.trim() : "", skill: typeof row.skill === "string" ? row.skill : "" };
}

const enough = (members: readonly TaskRef[]): boolean => new Set(members.map(rootKey)).size >= MIN_GROUP_SESSIONS;
const asKey = (members: readonly TaskRef[]): string => JSON.stringify(members.map((m) => [m.taskId, m.userId, m.root]));

/**
 * Checks the group of a task and writes the result on the group and on each of its tasks. A split of another session can change
 * the group while a call is open: then the check starts again, so that a result is of the members of now.
 */
export async function checkGroup(deps: CheckDeps, groupId: string, teamId: string, current: () => boolean): Promise<void> {
  const members = deps.store.members(groupId);
  if (!enough(members)) return;
  const was = asKey(members);
  const changed = () => asKey(deps.store.members(groupId)) !== was;
  const again = () => checkGroup(deps, deps.store.groupOf(deps.taskId) ?? groupId, teamId, current);
  const entries = await deps.catalog(teamId);
  if (!entries) throw new WaitError("provider_missing", "catalog", "skill_catalog");
  if (!current()) return;
  if (changed()) return again();
  const listing = entries.map((e) => (e.description ? `${e.name}: ${e.description.slice(0, 220)}` : e.name)).join("\n");
  const digest = createHash("sha256").update(JSON.stringify([members.map((m) => m.summary), listing])).digest("hex");
  let name: GroupName | undefined = members.map((m) => deps.store.step(m.taskId, 7)?.data.name).find((kept) => kept?.digest === digest);
  if (!name) {
    name = await nameGroup(deps.model, listing, members);
    if (!current()) return;
    // The paid name is kept also when the group changed: it is used again when the summaries are the same. A group that is too
    // small now holds no record of the check.
    if (enough(deps.store.members(groupId))) {
      const data = { ...deps.store.step(deps.taskId, 7)?.data, name: { digest, ...name } };
      deps.store.recordStep(deps.taskId, 7, { ...deps.record("waiting", ""), data });
      deps.kept();
    }
    if (changed()) return again();
  }
  // A name that is not in the catalog is no skill.
  const skill = entries.find((e) => e.name === name.skill);
  // Only the name goes to the judge, and not one that points at a machine, a person or a ticket.
  const sendable = !!skill && internalNames(skill.name).length === 0;
  const evidence = { group_id: groupId };
  const questions = [
    { id: "guide", instructions: GUIDE_QUESTION, evidence },
    ...members.map((m, n) => ({ id: `task_${n}`, instructions: TASK_QUESTION(n), evidence: { ...evidence, task_id: m.taskId } })),
    ...(sendable ? [{ id: "skill", instructions: SKILL_QUESTION(skill.name), evidence }] : []),
  ];
  const { probabilities: answers, model, guideMin } = await deps.judge("skill-suggestion-group/v1", { tasks: members.map((m, index) => ({ index, ...sides(m) })) }, questions, sessionsOf(members));
  if (!current()) return;
  // No wait from here to the write.
  if (changed()) return again();

  const guide = answers[0]!;
  const fits = answers.slice(1, members.length + 1);
  const skillAnswer = sendable ? answers[members.length + 1]! : undefined;
  const fitting = new Set(members.filter((_, n) => fits[n]! >= FIT_MIN).map(rootKey)).size;
  const reasonOfGroup = guide < guideMin ? "too_general" : fitting < MIN_GROUP_SESSIONS ? "fewer_than_3_sessions" : "";
  // A skill of the team for a group that holds: confirmed, or found with a name that may not be sent.
  const found = !reasonOfGroup && skill && (skillAnswer === undefined || skillAnswer >= SKILL_MIN) ? skill : undefined;
  deps.store.recordCheck(
    groupId,
    {
      title: name.title,
      reason: name.why,
      skill: found?.name ?? null,
      skillState: found ? (sendable ? "checked" : "not_checked") : null,
      skillReason: found && !sendable ? "internal_name" : null,
      skillByName: !!found?.byName,
    },
    members.map((m, n) => {
      const reason = reasonOfGroup || (fits[n]! < FIT_MIN ? "not_same_kind" : "");
      const data = { guide, fit: fits[n]!, ...(skillAnswer === undefined ? {} : { skill: skillAnswer }), judge: model };
      return { taskId: m.taskId, record: { ...deps.record(reason ? "stopped" : "passed", reason), data } };
    }),
  );
  deps.kept();
}

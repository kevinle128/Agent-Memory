/** Which skill uses the tasks of a split hold, and the digest that tells when the content of a task has changed. */

import { createHash } from "node:crypto";
import type { StoredSkillLoad } from "../device-capture/store.js";
import type { SessionItem } from "../skill-suggestions/worker.js";
import { inOrder, placeOf } from "./use-packet.js";

export interface NewUse {
  deviceId: string;
  streamId: string;
  turnId: string;
  /** The key of the load that shows the use: the first one of its skill in its task. */
  itemKey: string;
  digest: string;
}

type Ranges = readonly (readonly [string, string])[];

/** The items of a task: everything from the first to the last item of each of its runs. */
export function taskItems(ranges: Ranges, items: readonly SessionItem[]): SessionItem[] {
  const at = new Map(items.map((item, i) => [item.key, i]));
  return ranges.flatMap(([a, b]) => items.slice(at.get(a) ?? items.length, (at.get(b) ?? -1) + 1));
}

/** The ranges of a task and each turn in them at its revision: a rebuilt turn has another revision. */
export function taskDigest(ranges: Ranges, items: readonly SessionItem[]): string {
  const turns = [...new Set(taskItems(ranges, items).map((item) => item.turn))];
  return createHash("sha256").update(JSON.stringify([ranges, turns])).digest("hex");
}

/** The task of each item, by its place among the items. */
function tasksByPlace(tasks: readonly Ranges[], items: readonly SessionItem[]): Map<number, number> {
  const at = new Map(items.map((item, i) => [item.key, i]));
  const taskAt = new Map<number, number>();
  tasks.forEach((ranges, task) => {
    for (const [a, b] of ranges) for (let i = at.get(a) ?? items.length; i <= (at.get(b) ?? -1); i++) taskAt.set(i, task);
  });
  return taskAt;
}

/** The loads that one task holds, by the same rule as its uses. */
export function loadsOfTask(ranges: Ranges, items: readonly SessionItem[], loads: readonly StoredSkillLoad[]): StoredSkillLoad[] {
  const taskAt = tasksByPlace([ranges], items);
  return loads.filter((l) => taskAt.has(placeOf(items, l) - 1));
}

/**
 * The uses of each task, in the order of the tasks: one for each skill that a task used. `items` are those of the whole
 * session for one team, and `counts` says which loads can be a use at all.
 */
export function usesOfTasks(tasks: readonly Ranges[], items: readonly SessionItem[], loads: readonly StoredSkillLoad[], counts: (load: StoredSkillLoad) => boolean): NewUse[][] {
  const taskAt = tasksByPlace(tasks, items);
  const uses: NewUse[][] = tasks.map(() => []);
  const seen = new Set<string>();
  for (const stored of [...loads].sort((a, b) => inOrder(a.load, b.load))) {
    const { turn, load } = stored;
    const skill = load.name.slice(load.name.indexOf(":") + 1);
    // A name with a variable in it names no skill.
    if (load.edited || !skill || /[$%]/.test(load.name) || !counts(stored)) continue;
    // The item before the place of the load: its call, or what a slash command was typed in. A key alone can name either.
    const task = taskAt.get(placeOf(items, stored) - 1);
    if (task === undefined || seen.has(`${task}/${skill}`)) continue;
    seen.add(`${task}/${skill}`);
    uses[task]!.push({ deviceId: turn.deviceId, streamId: turn.streamId, turnId: turn.turnId, itemKey: load.itemKey, digest: taskDigest(tasks[task]!, items) });
  }
  return uses;
}

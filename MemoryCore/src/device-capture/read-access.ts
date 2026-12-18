/**
 * Who may read whose capture history. The answer is a filter on the turn rows, built from the turn's own stored
 * team and checked task, so a turn without a team (or without a checked task) is never reached through a team or task.
 */

import type { TeamRole } from "../metadata/types.js";

/** Every turn of the owner, or the turns of the owner inside these teams / this task (the task only inside its teams). */
export type ReadScope = { all: true } | { teams: string[]; task: { id: string; teams: string[] } | null };

export const READ_ALL: ReadScope = { all: true };

export interface Viewer {
  userId: string;
  isSystemAdmin: boolean;
}

export interface ReadAccessDeps {
  /** The role of a user in a team while the membership is active; null for no membership or a removed one. */
  roleOf(teamId: string, userId: string): Promise<TeamRole | null>;
  /** The teams of the user's turns, all of them or only those with this checked task. */
  teamIdsOf(userId: string, taskId?: string): string[];
}

/**
 * The turns of `ownerId` that `viewer` may read, or "forbidden". Membership is read on every call, so a removed
 * member loses the team's history at once, task history included.
 */
export async function readScope(viewer: Viewer, ownerId: string, taskId: string, deps: ReadAccessDeps): Promise<ReadScope | "forbidden"> {
  if (viewer.isSystemAdmin || viewer.userId === ownerId) return READ_ALL;
  const teams: string[] = [];
  for (const teamId of deps.teamIdsOf(ownerId)) if ((await deps.roleOf(teamId, viewer.userId)) === "admin") teams.push(teamId);
  // On the task: the viewer has a checked turn on it, in a team the viewer still belongs to. Only turns of that task and team are opened.
  const taskTeams: string[] = [];
  if (taskId) for (const teamId of deps.teamIdsOf(viewer.userId, taskId)) if (await deps.roleOf(teamId, viewer.userId)) taskTeams.push(teamId);
  if (teams.length === 0 && taskTeams.length === 0) return "forbidden";
  return { teams, task: taskTeams.length > 0 ? { id: taskId, teams: taskTeams } : null };
}

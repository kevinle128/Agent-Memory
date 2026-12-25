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

/** What one viewer may read over all owners. A turn is open when any of the three holds. */
export interface ViewerScope {
  /** Their own turns, always. */
  userId: string;
  /** Every turn of these teams. */
  adminTeams: string[];
  /** The turns with this checked task in this team. */
  tasks: { id: string; teamId: string }[];
}

export interface ViewerDeps {
  /** The teams of the user's memberships, all of them. An admin can have no turn, so the turns do not tell. */
  teamsOf(userId: string): Promise<string[]>;
  roleOf: ReadAccessDeps["roleOf"];
  usernameOf(userId: string): Promise<string>;
}

/**
 * The scope of `userId` as a viewer. It has no input for a system admin: that right does not open these reads.
 * Membership is read on every call, so a removed member loses a team at once.
 */
export async function viewerScope(
  userId: string,
  deps: Pick<ViewerDeps, "teamsOf" | "roleOf"> & {
    /** The (task, team) pairs of the user's own complete turns. */
    tasksOf(userId: string): ViewerScope["tasks"];
  },
): Promise<ViewerScope> {
  const adminTeams: string[] = [];
  for (const teamId of await deps.teamsOf(userId)) if ((await deps.roleOf(teamId, userId)) === "admin") adminTeams.push(teamId);
  const own = deps.tasksOf(userId);
  const member = new Set<string>();
  for (const teamId of new Set(own.map((t) => t.teamId))) if (await deps.roleOf(teamId, userId)) member.add(teamId);
  return { userId, adminTeams, tasks: own.filter((t) => member.has(t.teamId)) };
}

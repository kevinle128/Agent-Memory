/**
 * Who a captured turn belongs to for L0: the task its session was bound to when the turn ended, the team, and the agent.
 * Core never asks Plane; a device names a task and Core accepts it only when its own binding history agrees.
 */

import { DEFAULT_TASK_SENTINEL } from "../metadata/types.js";
import type { MetadataService } from "../metadata/service/metadata-service.js";

/** What of the metadata service this file reads. */
export type IdentityMeta = Pick<
  MetadataService,
  "sessionBindingAt" | "userSessionDefault" | "getTeamMember" | "getTeamById" | "getAgentById" | "getTaskById" | "listTeamsByUser" | "listAgentsByTeam" | "ensureChatMemoryAsset"
>;

export interface TurnIdentity {
  teamId: string;
  agentId: string;
  taskId: string;
}

/** The team is set whenever it is known, also when the user has no agent in it yet. */
export interface IdentityResult {
  teamId: string | null;
  identity: TurnIdentity | null;
  reason: string | null;
}

export interface TaskClaim {
  sessionId: string;
  userId: string;
  endedAt: number;
  claim: string | null;
  /** `id`: the mark named a task; `none`: the pane had no task; `absent`: an older plugin sent no field. */
  kind: "id" | "none" | "absent";
}

export interface IdentityLog {
  warn(msg: string): void;
}

const noIdentity = (teamId: string | null, reason: string): IdentityResult => ({ teamId, identity: null, reason });

export function createIdentityResolver(getMeta: () => Promise<IdentityMeta>, log: IdentityLog) {
  /** The user's newest own active agent in the team; two created at the same time give the smaller id. */
  async function newestAgent(teamId: string, userId: string) {
    const meta = await getMeta();
    const page = await meta.listAgentsByTeam(teamId, { limit: 100, offset: 0 }, { owner_user_id: userId, status: "active" });
    const sorted = [...page.items].sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : a.agent_id < b.agent_id ? -1 : 1));
    return sorted[0] ?? null;
  }

  /** The user's teams that are active and where the user is an active member. */
  async function activeTeams(userId: string): Promise<string[]> {
    const meta = await getMeta();
    const page = await meta.listTeamsByUser(userId, { limit: 100, offset: 0 });
    const out: string[] = [];
    for (const t of page.items) {
      if (t.status !== "active") continue;
      const member = await meta.getTeamMember(t.team_id, userId);
      if (member && member.status === "active") out.push(t.team_id);
    }
    return out;
  }

  /** Recall of this (team, agent) reads the chat-memory asset; the proxy path makes sure it exists before it writes. Idempotent. */
  async function withAsset(teamId: string, agentId: string, taskId: string): Promise<IdentityResult> {
    const meta = await getMeta();
    await meta.ensureChatMemoryAsset({ team_id: teamId, agent_id: agentId }).catch((e: Error) => log.warn(`device-capture: chat-memory asset failed: ${e.name}`));
    return { teamId, identity: { teamId, agentId, taskId }, reason: null };
  }

  /** The session default when it passes today's checks, in the team asked for (any team when none is asked for). */
  async function validDefault(userId: string, inTeam: string | null) {
    const meta = await getMeta();
    const def = await meta.userSessionDefault.get(userId, userId);
    if (!def || (inTeam && def.team_id !== inTeam)) return null;
    // The default is checked when it is set, not when a team or agent changes later: the team, membership and access are read now.
    const team = await meta.getTeamById(def.team_id);
    if (!team || team.status !== "active") return null;
    const member = await meta.getTeamMember(def.team_id, userId);
    if (!member || member.status !== "active") return null;
    const agent = await meta.getAgentById(def.agent_id);
    if (!agent || agent.team_id !== def.team_id || agent.status !== "active") return null;
    if (agent.owner_user_id !== userId && agent.visibility !== "team") return null;
    if (def.task_id !== DEFAULT_TASK_SENTINEL) {
      const task = await meta.getTaskById(def.task_id);
      if (!task || task.team_id !== def.team_id || task.status !== "running") return null;
    }
    return def;
  }

  return {
    activeTeams,
    newestAgent,

    /** The task the turn may carry (checked against the binding history) and its team, or no task and the reason a claim was refused. */
    async checkTask(c: TaskClaim): Promise<{ taskId: string | null; teamId: string | null; refused: boolean }> {
      const meta = await getMeta();
      if (c.kind === "none") return { taskId: null, teamId: null, refused: false };
      // Strict compare: `endedAt` is the device clock and the binding times are Core's.
      const bound = await meta.sessionBindingAt(c.sessionId, c.userId, c.endedAt);
      if (c.kind === "absent") return bound ? { taskId: bound.task_id, teamId: bound.team_id, refused: false } : { taskId: null, teamId: null, refused: false };
      if (bound && bound.task_id === c.claim) return { taskId: bound.task_id, teamId: bound.team_id, refused: false };
      return { taskId: null, teamId: null, refused: true };
    },

    /** `taskTeamId` is the team of the turn's checked task or the team the turn is stored under, or null when none is known. */
    async resolve(userId: string, taskTeamId: string | null): Promise<IdentityResult> {
      const meta = await getMeta();
      if (taskTeamId) {
        const member = await meta.getTeamMember(taskTeamId, userId);
        const team = await meta.getTeamById(taskTeamId);
        if (!member || member.status !== "active" || !team || team.status !== "active") return noIdentity(taskTeamId, "not_member");
        const def = await validDefault(userId, taskTeamId);
        if (def) return withAsset(taskTeamId, def.agent_id, DEFAULT_TASK_SENTINEL);
        const agent = await newestAgent(taskTeamId, userId);
        return agent ? withAsset(taskTeamId, agent.agent_id, DEFAULT_TASK_SENTINEL) : noIdentity(taskTeamId, "no_agent");
      }
      // A turn without a checked task carries no task: the default's task is not the binding at the turn's end.
      const def = await validDefault(userId, null);
      if (def) return withAsset(def.team_id, def.agent_id, DEFAULT_TASK_SENTINEL);
      const teams = await activeTeams(userId);
      if (teams.length === 0) return noIdentity(null, "no_team");
      if (teams.length > 1) return noIdentity(null, "several_teams");
      const agent = await newestAgent(teams[0]!, userId);
      return agent ? withAsset(teams[0]!, agent.agent_id, DEFAULT_TASK_SENTINEL) : noIdentity(teams[0]!, "no_agent");
    },
  };
}

export type IdentityResolver = ReturnType<typeof createIdentityResolver>;

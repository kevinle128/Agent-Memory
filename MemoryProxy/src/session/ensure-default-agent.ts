/**
 * Auto-provision a user's default agent when session init finds the user owns
 * no active agent in a team. Provisioning itself lives in the Panel (the same
 * routine an admin triggers by adding a member); this module only calls it,
 * then re-reads the agent list so init continues on real data.
 */

import type { AgentEntity, MetadataClient } from "../meta/client.js";
import type { TeamOption } from "./types.js";

const TAG = "[session-init:ensure-agent]";

/** Provisioning imports default skills too, so it needs more than a metadata read. */
const ENSURE_TIMEOUT_MS = 15_000;

// One proxy replica: sharing the in-flight call per (user, team) stops two
// concurrent sessions from provisioning twice. The Panel's find-by-name check
// covers anything that slips past (for example a second replica).
const inFlight = new Map<string, Promise<AgentEntity[] | null>>();

let warnedUnconfigured = false;

export function toAgentOptions(agentsRaw: AgentEntity[]): TeamOption["agents"] {
  return agentsRaw.map((a) => ({
    agent_id: a.agent_id,
    agent_name: a.name,
    description: a.description ?? undefined,
  }));
}

/**
 * Give a team the user's default agent when the user owns none in it. Fills
 * `team.agents` in place, so every holder of the team object (cached teams in
 * session state included) sees the new agent.
 *
 * @returns true when the team has at least one agent afterwards. false means
 *   the Panel is not configured or the call failed — the caller then bypasses.
 */
export async function ensureTeamAgents(
  team: TeamOption,
  metadataClient: MetadataClient,
  panelBaseUrl: string | undefined,
  userId: string,
): Promise<boolean> {
  if (team.agents.length > 0) return true;
  const agents = await ensureDefaultAgent(metadataClient, panelBaseUrl, userId, team.team_id);
  if (!agents) return false;
  team.agents = toAgentOptions(agents);
  return true;
}

function ensureDefaultAgent(
  metadataClient: MetadataClient,
  panelBaseUrl: string | undefined,
  userId: string,
  teamId: string,
): Promise<AgentEntity[] | null> {
  if (!panelBaseUrl) {
    if (!warnedUnconfigured) {
      warnedUnconfigured = true;
      console.warn(`${TAG} sessionInit.panelBaseUrl is not set; users without an agent keep bypassing session init`);
    }
    return Promise.resolve(null);
  }

  const key = `${userId}:${teamId}`;
  const pending = inFlight.get(key);
  if (pending) return pending;

  const run = (async () => {
    try {
      const agentId = await metadataClient.ensureDefaultAgent(panelBaseUrl, teamId, ENSURE_TIMEOUT_MS);
      const agents = await metadataClient.listAgents(teamId, userId);
      console.log(`${TAG} user=${userId} team=${teamId} agent=${agentId} provisioned (agents=${agents.length})`);
      return agents.length > 0 ? agents : null;
    } catch (err) {
      console.warn(
        `${TAG} user=${userId} team=${teamId} provisioning failed, bypassing: ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    } finally {
      inFlight.delete(key);
    }
  })();
  inFlight.set(key, run);
  return run;
}

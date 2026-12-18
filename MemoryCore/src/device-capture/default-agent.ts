/**
 * Makes a user's default agent through the Panel, as the proxy does when a session starts: the Panel provisions it for the
 * caller only, with the caller's own key. Core holds the key for the call alone.
 */

import type { IdentityResolver } from "./identity.js";

const CALL_TIMEOUT_MS = 15_000;

export interface Provisioner {
  /** For each team in `taskTeamIds` and the user's only team, makes the default agent when the user owns none there. */
  run(o: { userId: string; taskTeamIds: string[]; userKey: string; serviceId: string }): Promise<void>;
}

export function createProvisioner(o: {
  panelUrl: string;
  identity: Pick<IdentityResolver, "activeTeams" | "newestAgent">;
  log: { info(msg: string): void; warn(msg: string): void };
  call?: typeof fetch;
}): Provisioner {
  const call = o.call ?? fetch;
  let reportedNoPanel = false;
  /** One call per user and team while it runs: a second job for the same pair joins it. */
  const running = new Map<string, Promise<void>>();

  async function ensure(teamId: string, userKey: string, serviceId: string): Promise<void> {
    const resp = await call(`${o.panelUrl.replace(/\/$/, "")}/api/v1/meta/agent/ensure-default`, {
      method: "POST",
      headers: { "x-tdai-service-id": serviceId, "x-tdai-user-key": userKey, "Content-Type": "application/json" },
      body: JSON.stringify({ team_id: teamId }),
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const env = (await resp.json()) as { code?: number; data?: { agent_id?: string } };
    if (env.code !== 0 || !env.data?.agent_id) throw new Error(`envelope ${env.code}`);
  }

  return {
    async run({ userId, taskTeamIds, userKey, serviceId }) {
      if (!o.panelUrl) {
        if (!reportedNoPanel) o.log.warn("device-capture: no Panel address (PANEL_BASE_URL); default agents are not made");
        reportedNoPanel = true;
        return;
      }
      const only = await o.identity.activeTeams(userId);
      const teams = new Set([...taskTeamIds, ...(only.length === 1 ? only : [])]);
      for (const teamId of teams) {
        if (await o.identity.newestAgent(teamId, userId)) continue;
        const id = `${userId}\u0000${teamId}`;
        let p = running.get(id);
        if (!p) {
          p = ensure(teamId, userKey, serviceId).finally(() => running.delete(id));
          running.set(id, p);
        }
        // A refusal or a slow Panel leaves the turns without an agent; the reason is logged when their L0 is tried.
        await p.catch((e: Error) => o.log.warn(`device-capture: default agent of user=${userId} team=${teamId} was not made: ${e.message}`));
      }
    },
  };
}

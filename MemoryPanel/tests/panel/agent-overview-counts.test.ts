import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { registerAgentOverviewRoutes } from '../../src/panel/http/routes/agent-overview.js';
import type { PanelDeps } from '../../src/panel/panel-deps.js';

const ok = (data: unknown) => ({ code: 0, message: 'ok', request_id: 'req', data });
const list = (items: unknown[]) => ok({ items, total: items.length });
const zero = { skill: 0, code_graph: 0, llm_wiki: 0, chat_memory: 0 };

/** Core for a member of team-a. It answers zero counts for the agent of a team that the caller may not read. */
function coreAnswer(action: string, body: { agent_ids?: string[] }) {
  if (action === 'auth/verify') return ok({ valid: true, user: { user_id: 'u1' } });
  if (action === 'team-member/get') return ok({ team_id: 'team-a', user_id: 'u1', role: 'member', status: 'active' });
  if (action === 'agent/list') return list([{ agent_id: 'agt-own', team_id: 'team-a', owner_user_id: 'u1', status: 'active' }]);
  if (action === 'agent-fixed-asset/summary-by-agents') {
    return ok({
      items: body.agent_ids!.map((agent_id) => ({
        agent_id,
        counts: agent_id === 'agt-own' ? { ...zero, code_graph: 2 } : zero,
        total: agent_id === 'agt-own' ? 2 : 0,
      })),
      total: body.agent_ids!.length,
    });
  }
  return list([]);
}

describe('agent overview counts', () => {
  it('shows zero counts for an agent that Core counts as zero', async () => {
    const deps = {
      instanceRegistry: { resolve: () => ({ instance_id: 'default', gateway_endpoint: 'http://core.invalid', api_key: 'k' }) },
      metaKernel: { invoke: async (action: string, body: { agent_ids?: string[] }) => coreAnswer(action, body) },
      skillKernel: { invoke: async () => ok({ items: [] }) },
    } as unknown as PanelDeps;
    const api = new Hono();
    registerAgentOverviewRoutes(api, deps);

    const res = await api.request('/agent-overview/bootstrap', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-tdai-service-id': 'default', 'x-tdai-user-key': 'key' },
      body: JSON.stringify({ team_id: 'team-a', agent_ids: ['agt-own', 'agt-other-team'] }),
    });

    expect(res.status).toBe(200);
    const reply = (await res.json()) as { data: { counts: Record<string, unknown> } };
    expect(reply.data.counts).toEqual({
      'agt-own': { skills: 0, code_graph: 2, llm_wiki: 0, chat_memory: 1 },
      'agt-other-team': { skills: 0, code_graph: 0, llm_wiki: 0, chat_memory: 0 },
    });
  });
});

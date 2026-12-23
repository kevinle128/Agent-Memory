/**
 * Who may use a skill through the Panel. The Panel decides here, before it sends
 * a skill request to Core. The team and the owner agent come from the stored
 * skill or agent, never from the request.
 */
import type { PanelDeps } from '../../../panel-deps.js';
import type { MetaCallContext } from '../../../kernel/types.js';
import type { MetaEnvelope } from '../../../kernel/envelope.js';
import type { SkillAction } from '../../../api/skill-actions.js';
import { resolveTeamRole, type TeamRole } from '../../../authz/team-role.js';
import { fetchAllMetaListItems } from '../knowledge/common.js';
import type { SignedInUser } from '../team-admin.js';

/** Largest page of the Core skill list, and of a Core search. */
const SKILL_PAGE = 1000;
const SEARCH_PAGE = 50;

/** `open`: the key check is all that the Panel asks for. */
type Rule = 'read' | 'write' | 'create' | 'list' | 'search' | 'listing' | 'open';

const RULES: Record<SkillAction, Rule> = {
  get: 'read',
  versions: 'read',
  'versions/diff': 'read',
  'files/read': 'read',
  export: 'read',
  update: 'write',
  patch: 'write',
  delete: 'write',
  rollback: 'write',
  promote: 'write',
  'files/write': 'write',
  'files/remove': 'write',
  create: 'create',
  extract: 'create',
  'conversation/add': 'create',
  list: 'list',
  search: 'search',
  listing: 'listing',
  settings: 'open',
  // The proposal actions carry the signed-in user, and Core decides with it.
  'proposals/list': 'open',
  'proposals/approve': 'open',
  'proposals/reject': 'open',
  // These carry the signed-in key, and Core decides with it.
  'local-inventory/replace': 'open',
  'local-inventory/list': 'open',
  'team-skills/list': 'open',
  'skill-copy/request': 'open',
  'skill-copy/list': 'open',
  'skill-copy/send': 'open',
  'skill-copy/get': 'open',
  'skill-copy/close': 'open',
  'team-catalog/upsert': 'open',
  'team-catalog/delete': 'open',
  'team-catalog/list': 'open',
  'team-catalog/get': 'open',
  'team-catalog/history/list': 'open',
  'team-catalog/history/get': 'open',
  'team-catalog/request/submit': 'open',
  'team-catalog/request/list': 'open',
  'team-catalog/request/get': 'open',
  'team-catalog/request/approve': 'open',
  'team-catalog/request/reject': 'open',
  'team-catalog/request/withdraw': 'open',
  'usage/record': 'open',
  'usage/list': 'open',
};

interface Skill {
  skill_id: string;
  team_id: string;
  owner_agent_id: string;
  score?: number;
}

interface Agent {
  team_id: string;
  owner_user_id: string;
}

export type SkillAccess =
  /** Send this body to Core. */
  | { send: Record<string, unknown> }
  /** The answer is complete; Core gets no further call. */
  | { answer: MetaEnvelope }
  | { refused: 'skill' | 'agent' };

const text = (v: unknown): string => (typeof v === 'string' ? v : '');
const record = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === 'object' ? (v as Record<string, unknown>) : {};
const intIn = (v: unknown, def: number, min: number, max: number): number =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max ? v : def;

/** Throws when a check gives no answer, so that no request goes on without one. */
export async function checkSkillAccess(
  deps: PanelDeps,
  ctx: MetaCallContext,
  user: SignedInUser,
  action: SkillAction,
  body: Record<string, unknown>,
): Promise<SkillAccess> {
  const rule = RULES[action];
  if (rule === 'open') return { send: body };

  // Core lets a system admin read every asset (`getAssetForCaller`), also as no member.
  const readsAll = user.userType === 'system_admin';
  const roles = new Map<string, Promise<TeamRole | null>>();
  const agents = new Map<string, Promise<Agent | null>>();

  /** The role in the team; null for a user who is no active member of it. */
  function roleIn(teamId: string): Promise<TeamRole | null> {
    let role = roles.get(teamId);
    if (!role) roles.set(teamId, (role = resolveTeamRole(deps, ctx, user.userId, teamId)));
    return role;
  }

  function agentOf(agentId: string): Promise<Agent | null> {
    if (!agentId) return Promise.resolve(null);
    let agent = agents.get(agentId);
    if (!agent) {
      agent = deps.metaKernel.invoke('agent/get', { agent_id: agentId }, ctx).then((env) => {
        if (env.code >= 500) throw new Error(`agent/get failed with code ${env.code}`);
        return env.code === 0 ? (env.data as Agent) : null;
      });
      agents.set(agentId, agent);
    }
    return agent;
  }

  async function allItems<T>(metaAction: string, query: Record<string, unknown>): Promise<T[]> {
    return fetchAllMetaListItems<T>(deps, ctx, metaAction, query, (env) => {
      throw new Error(`${metaAction} failed with code ${env.code}`);
    });
  }

  async function mayUse(skill: Skill, use: 'read' | 'write'): Promise<boolean> {
    if (use === 'read' && readsAll) return true;
    // Everything else needs an active membership in the team of the stored skill.
    const role = await roleIn(skill.team_id);
    if (!role) return false;
    if (role === 'admin') return true;
    const env = await deps.metaKernel.invoke(
      'acl/check',
      { user_id: user.userId, asset_id: skill.skill_id, action: use },
      ctx,
    );
    if (env.code !== 0) throw new Error(`acl/check failed with code ${env.code}`);
    const verdict = env.data as { allowed?: boolean; reason?: string };
    if (verdict.allowed) return true;
    // A skill without an asset row belongs to the owner of its agent.
    return verdict.reason === 'asset_not_available' && (await agentOf(skill.owner_agent_id))?.owner_user_id === user.userId;
  }

  if (rule === 'read' || rule === 'write') {
    const skillId = text(body.skill_id);
    let skill: Skill | null = null;
    if (skillId) {
      const env = await deps.skillKernel.invoke(
        'get',
        { skill_id: skillId, include_content: false, include_manifest: false },
        ctx,
      );
      if (env.code !== 0 && env.code !== 40401) throw new Error(`skill/get failed with code ${env.code}`);
      if (env.code === 0) skill = env.data as Skill;
    }
    // An unknown id and a skill that the user may not use read the same.
    if (!skill || !(await mayUse(skill, rule))) return { refused: 'skill' };
    const { agent_id: _sent, ...rest } = body;
    return {
      send: {
        ...rest,
        team_id: skill.team_id,
        ...(skill.owner_agent_id ? { agent_id: skill.owner_agent_id } : {}),
        ...(rule === 'write' ? { user_id: user.userId } : {}),
      },
    };
  }

  if (rule === 'create') {
    const agent = await agentOf(text(body.agent_id));
    if (!agent || agent.team_id !== body.team_id || agent.owner_user_id !== user.userId) return { refused: 'agent' };
    if (!(await roleIn(agent.team_id))) return { refused: 'agent' };
    return { send: { ...body, team_id: agent.team_id, user_id: user.userId } };
  }

  if (rule === 'listing') {
    const agent = await agentOf(text(body.agent_id));
    if (!agent) return { refused: 'agent' };
    if (!readsAll) {
      const role = await roleIn(agent.team_id);
      if (!role || (role !== 'admin' && agent.owner_user_id !== user.userId)) return { refused: 'agent' };
    }
    // The listing is of the skills of this agent only, so `mode`, which picks by use, is not sent.
    const { mode: _mode, ...rest } = body;
    return { send: { ...rest, team_id: agent.team_id } };
  }

  const answer = (data: Record<string, unknown>): SkillAccess => ({
    answer: { code: 0, message: 'ok', request_id: ctx.reqId ?? '', data },
  });
  const seesAll = async (teamId: string) => readsAll || (await roleIn(teamId)) === 'admin';
  const seesAny = async (teamId: string) => readsAll || !!(await roleIn(teamId));
  const ownTeams = async () =>
    (await allItems<{ team_id: string }>('team/list', { user_id: user.userId })).map((t) => t.team_id);

  /** A test for the skills of one team that a member, who is no admin, may read. */
  async function readableIn(teamId: string): Promise<(skill: Skill) => Promise<boolean>> {
    const own = await allItems<Agent & { agent_id: string }>('agent/list', {
      team_id: teamId,
      owner_user_id: user.userId,
    });
    for (const agent of own) agents.set(agent.agent_id, Promise.resolve(agent));
    const ownIds = new Set(own.map((a) => a.agent_id));
    const assets = await allItems<{ asset_id: string }>('asset/list-accessible', {
      user_id: user.userId,
      team_id: teamId,
      asset_type: 'skill',
      action: 'read',
    });
    const accessible = new Set(assets.map((a) => a.asset_id));
    // An own agent can hold skills without an asset row, which the list of assets leaves out.
    return async (skill) => accessible.has(skill.skill_id) || (ownIds.has(skill.owner_agent_id) && mayUse(skill, 'read'));
  }

  async function keep(skills: Skill[], readable: ((skill: Skill) => Promise<boolean>) | null): Promise<Skill[]> {
    if (!readable) return skills;
    const kept: Skill[] = [];
    for (const skill of skills) if (await readable(skill)) kept.push(skill);
    return kept;
  }

  if (rule === 'list') {
    const oneAgentId = text(record(body.filters).owner_agent_id) || text(body.agent_id);
    const oneAgent = await agentOf(oneAgentId);
    // The skills of one own agent are all the user's: Core pages and counts them as asked.
    if (oneAgent && oneAgent.owner_user_id === user.userId) {
      if (!(await seesAny(oneAgent.team_id))) return answer({ items: [], total: 0 });
      return { send: { ...body, team_id: oneAgent.team_id, ...(body.agent_id ? { agent_id: oneAgentId } : {}) } };
    }
    const teamId = oneAgent?.team_id ?? text(body.team_id);
    if (teamId && (await seesAll(teamId))) return { send: { ...body, team_id: teamId } };

    const rows: Skill[] = [];
    let data: Record<string, unknown> = {};
    for (const team of teamId ? [teamId] : await ownTeams()) {
      if (!(await seesAny(team))) continue;
      const readable = (await seesAll(team)) ? null : await readableIn(team);
      for (let offset = 0; ; offset += SKILL_PAGE) {
        const env = await deps.skillKernel.invoke(
          'list',
          { ...body, team_id: team, pagination: { limit: SKILL_PAGE, offset } },
          ctx,
        );
        if (env.code !== 0) return { answer: env };
        data = record(env.data);
        const items = (data.items ?? []) as Skill[];
        rows.push(...(await keep(items, readable)));
        if (items.length < SKILL_PAGE) break;
      }
    }
    const paging = record(body.pagination);
    const limit = intIn(paging.limit, 50, 1, SKILL_PAGE);
    const offset = intIn(paging.offset, 0, 0, Number.MAX_SAFE_INTEGER);
    return answer({ ...data, items: rows.slice(offset, offset + limit), total: rows.length });
  }

  const teamId = text(body.team_id);
  if (teamId && (await seesAll(teamId))) return { send: body };
  const hits: Skill[] = [];
  let data: Record<string, unknown> = {};
  for (const team of teamId ? [teamId] : await ownTeams()) {
    if (!(await seesAny(team))) continue;
    const readable = (await seesAll(team)) ? null : await readableIn(team);
    // The largest page of Core, so that the filter leaves as many hits as it can.
    const env = await deps.skillKernel.invoke('search', { ...body, team_id: team, top_k: SEARCH_PAGE }, ctx);
    if (env.code !== 0) return { answer: env };
    data = record(env.data);
    hits.push(...(await keep((data.items ?? []) as Skill[], readable)));
  }
  hits.sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
  return answer({ ...data, items: hits.slice(0, intIn(body.top_k, 10, 1, SEARCH_PAGE)) });
}

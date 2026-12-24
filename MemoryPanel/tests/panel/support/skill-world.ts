/**
 * Fake Core for the permission tests of the skill routes: users, teams, agents,
 * asset rows and skills, with the rules of Core that the routes rely on. The
 * permission order is that of `permission-checker.ts`.
 */

type Role = 'admin' | 'member';
type Visibility = 'private' | 'team' | 'restricted';

export interface FakeSkill {
  skill_id: string;
  team_id: string;
  owner_agent_id: string;
  name: string;
}

const envelope = (data: unknown) => ({ code: 0, message: 'ok', request_id: 'r', data });
const failure = (code: number, message: string) => ({ code, message, request_id: 'r', data: null });

export function createSkillWorld() {
  const users = new Map<string, string>();
  const teams = new Map<string, string>();
  const members = new Map<string, { role: Role; status: 'active' | 'removed' }>();
  const agents = new Map<string, { team_id: string; owner_user_id: string }>();
  const assets = new Map<string, { team_id: string; owner_user_id: string; visibility: Visibility; source_type?: string }>();
  const grants = new Set<string>();
  const skills = new Map<string, FakeSkill>();
  /** Every call to Core, in order: meta actions by name, skill actions with a `skill:` prefix. */
  const calls: string[] = [];
  const skillBodies: Array<{ action: string; body: Record<string, unknown> }> = [];
  const failures = new Map<string, number>();

  const activeRole = (team: string, user: string): Role | null => {
    const m = members.get(`${team}|${user}`);
    return m?.status === 'active' ? m.role : null;
  };

  function permission(user: string, assetId: string, action: string): { allowed: boolean; reason: string } {
    const asset = assets.get(assetId);
    if (!asset) return { allowed: false, reason: 'asset_not_available' };
    if (asset.owner_user_id === user) return { allowed: true, reason: 'owner' };
    const role = activeRole(asset.team_id, user);
    if (!role) return { allowed: false, reason: 'not_team_member' };
    const granted = grants.has(`${assetId}|${user}|${action}`);
    if (asset.visibility === 'private') return { allowed: false, reason: 'visibility_restricted' };
    if (asset.visibility === 'restricted' && role !== 'admin') {
      return granted ? { allowed: true, reason: 'acl' } : { allowed: false, reason: 'visibility_restricted' };
    }
    if (role === 'admin' || action === 'read') return { allowed: true, reason: 'role_default' };
    return granted ? { allowed: true, reason: 'acl' } : { allowed: false, reason: 'no_permission' };
  }

  const page = <T>(rows: T[], body: Record<string, unknown>, fallback: number) => {
    const paging = (body.pagination ?? body) as { limit?: number; offset?: number };
    const limit = paging.limit ?? fallback;
    const offset = paging.offset ?? 0;
    return envelope({ items: rows.slice(offset, offset + limit), total: rows.length });
  };

  function meta(action: string, body: Record<string, unknown>, userKey: string | undefined) {
    calls.push(action);
    const code = failures.get(action);
    if (code) return failure(code, 'upstream detail');
    const caller = userKey?.replace(/^key-/, '') ?? '';
    switch (action) {
      case 'auth/verify': {
        const user = String(body.user_key).replace(/^key-/, '');
        const type = users.get(user);
        return envelope(type ? { valid: true, user: { user_id: user, user_type: type } } : { valid: false, user: null });
      }
      case 'team-member/get': {
        const team = String(body.team_id);
        if (users.get(caller) !== 'system_admin' && !activeRole(team, caller)) return failure(403, 'permission_denied');
        const row = members.get(`${team}|${String(body.user_id)}`);
        return row ? envelope(row) : failure(404, 'member_not_found');
      }
      case 'team/list':
        return page(
          [...teams.keys()].filter((id) => activeRole(id, String(body.user_id))).map((team_id) => ({ team_id })),
          body,
          20,
        );
      case 'acl/check':
        return envelope(permission(String(body.user_id), String(body.asset_id), String(body.action)));
      case 'agent/get': {
        const agent = agents.get(String(body.agent_id));
        return agent ? envelope({ agent_id: body.agent_id, ...agent }) : failure(404, 'agent_not_found');
      }
      case 'agent/archive':
        return envelope({ agent_id: body.agent_id });
      case 'agent/list':
        return page(
          [...agents]
            .filter(([, a]) => a.team_id === body.team_id && (!body.owner_user_id || a.owner_user_id === body.owner_user_id))
            .map(([agent_id, a]) => ({ agent_id, ...a })),
          body,
          20,
        );
      case 'asset/list-accessible': {
        const user = String(body.user_id);
        const team = String(body.team_id);
        const rows = [...assets]
          .filter(([id, a]) => a.team_id === team && !!activeRole(team, user) && permission(user, id, 'read').allowed)
          // Every asset of this world is a skill.
          .filter(([, a]) => (!body.asset_type || body.asset_type === 'skill') && (!body.visibility || a.visibility === body.visibility))
          .map(([asset_id, a]) => ({ asset_id, ...a }));
        return page(rows, body, 20);
      }
      default:
        return failure(404, `unknown action ${action}`);
    }
  }

  /**
   * Core answers a synced copy only to the `user_key` of its owner or of an admin of its team, and to every member
   * for a shared copy. Otherwise the copy reads as an unknown id.
   */
  function closedCopy(skillId: string, userKey: unknown): boolean {
    const asset = assets.get(skillId);
    if (asset?.source_type !== 'machine_sync') return false;
    const user = String(userKey ?? '').replace(/^key-/, '');
    const role = activeRole(asset.team_id, user);
    return !role || (role !== 'admin' && asset.visibility !== 'team' && asset.owner_user_id !== user);
  }

  function skill(action: string, body: Record<string, unknown>) {
    calls.push(`skill:${action}`);
    skillBodies.push({ action, body });
    const code = failures.get(`skill:${action}`);
    if (code) return failure(code, 'upstream detail');
    const filters = (body.filters ?? {}) as { owner_agent_id?: string; name_prefix?: string };
    const agentId = filters.owner_agent_id ?? (body.scope === 'team' ? undefined : (body.agent_id as string | undefined));
    const rows = [...skills.values()]
      .filter((s) => !body.team_id || s.team_id === body.team_id)
      .filter((s) => !agentId || s.owner_agent_id === agentId)
      .filter((s) => !filters.name_prefix || s.name.startsWith(filters.name_prefix));
    if (action !== 'proposals/list' && closedCopy(String(body.skill_id), body.user_key)) {
      return failure(40401, 'SKILL_NOT_FOUND');
    }
    switch (action) {
      case 'get': {
        const found = skills.get(String(body.skill_id));
        return found ? envelope(found) : failure(40401, 'SKILL_NOT_FOUND');
      }
      case 'list':
        return page(rows, body, 50);
      default:
        return envelope({ action });
    }
  }

  return {
    meta,
    skill,
    calls,
    skillBodies,
    /** Makes a call answer with a Core failure code; skill actions take the `skill:` prefix. */
    failWith(action: string, code: number) {
      failures.set(action, code);
    },
    addUser(id: string, type = 'user') {
      users.set(id, type);
    },
    addTeam(id: string, owner: string, withOwnerRow = true) {
      teams.set(id, owner);
      if (withOwnerRow) members.set(`${id}|${owner}`, { role: 'admin', status: 'active' });
    },
    addMember(team: string, user: string, role: Role = 'member') {
      members.set(`${team}|${user}`, { role, status: 'active' });
    },
    removeMember(team: string, user: string) {
      const m = members.get(`${team}|${user}`);
      if (m) m.status = 'removed';
    },
    addAgent(id: string, team_id: string, owner_user_id: string) {
      agents.set(id, { team_id, owner_user_id });
    },
    /** A skill, with its asset row unless `visibility` is null. The owner of the row is the owner of the agent. */
    addSkill(skill_id: string, agentId: string, visibility: Visibility | null, name = skill_id) {
      const agent = agents.get(agentId)!;
      skills.set(skill_id, { skill_id, team_id: agent.team_id, owner_agent_id: agentId, name });
      if (visibility) assets.set(skill_id, { team_id: agent.team_id, owner_user_id: agent.owner_user_id, visibility });
    },
    /** A copy synced from a machine: no owner agent, and an asset of the user who sent it that names the sync. */
    addSyncedSkill(skill_id: string, team_id: string, owner_user_id: string, visibility: Visibility = 'private') {
      skills.set(skill_id, { skill_id, team_id, owner_agent_id: '', name: skill_id });
      assets.set(skill_id, { team_id, owner_user_id, visibility, source_type: 'machine_sync' });
    },
    grant(assetId: string, user: string, ...actions: string[]) {
      for (const action of actions) grants.add(`${assetId}|${user}|${action}`);
    },
  };
}

export type SkillWorld = ReturnType<typeof createSkillWorld>;

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMcpHarness, mcpHeaders, type McpHarness } from '../mcp/support/meta-fixture.js';
import { createSkillWorld, type SkillWorld } from './support/skill-world.js';
import type { PanelDeps } from '../../src/panel/panel-deps.js';

let h: McpHarness;
let world: SkillWorld;

beforeEach(async () => {
  h = await createMcpHarness();
  world = createSkillWorld();
  h.invoke.mockImplementation(async (action: string, body: Record<string, unknown>, ctx: unknown) =>
    world.meta(action, body, (ctx as { userKey?: string }).userKey) as never,
  );
  h.fixture.deps.skillKernel = {
    invoke: async (action: string, body: Record<string, unknown>) => world.skill(action, body),
  } as unknown as PanelDeps['skillKernel'];
  // The audit log looks the user up after the answer; that call is not one of the route.
  vi.spyOn(h.fixture.deps.userIdResolver, 'get').mockReturnValue('audit');

  for (const user of ['ann', 'mia', 'olly', 'gus', 'leo', 'bea', 'oda']) world.addUser(user);
  world.addUser('root', 'system_admin');
  world.addTeam('A', 'ann');
  for (const user of ['mia', 'olly', 'gus', 'leo']) world.addMember('A', user);
  world.addTeam('B', 'bea');
  // Owns team C, but has no member row.
  world.addTeam('C', 'oda', false);
  world.addAgent('agt-mia', 'A', 'mia');
  world.addAgent('agt-olly', 'A', 'olly');
  world.addAgent('agt-leo', 'A', 'leo');
  world.addAgent('agt-bea', 'B', 'bea');
  world.addAgent('agt-oda', 'C', 'oda');
  world.addSkill('s-private', 'agt-olly', 'private');
  world.addSkill('s-team', 'agt-olly', 'team');
  world.addSkill('s-restricted', 'agt-olly', 'restricted');
  world.grant('s-restricted', 'gus', 'read', 'write');
  world.addSkill('s-norow', 'agt-olly', null);
  world.addSkill('s-leo', 'agt-leo', 'private');
  world.addSkill('s-leo-norow', 'agt-leo', null);
  world.addSkill('s-bea', 'agt-bea', 'team');
  world.addSkill('s-oda', 'agt-oda', 'team');
  // Left team A after making both of these.
  world.removeMember('A', 'leo');
});
afterEach(() => {
  vi.restoreAllMocks();
  h.cleanup();
});

async function send(action: string, user: string, body: Record<string, unknown>) {
  const res = await h.app.request(`http://panel.test/api/v1/skill/${action}`, {
    method: 'POST',
    headers: mcpHeaders(`key-${user}`),
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, text, body: JSON.parse(text) as { code: number; message: string; data: any } };
}

/** The calls and bodies of one request. */
async function run(action: string, user: string, body: Record<string, unknown>) {
  world.calls.length = 0;
  world.skillBodies.length = 0;
  const res = await send(action, user, body);
  // The last skill call with this name is the action itself; an earlier `get` is the lookup of the stored skill.
  const sent = [...world.skillBodies].reverse().find((c) => c.action === action)?.body;
  return { ...res, calls: [...world.calls], sent };
}

const READ = ['get', 'versions', 'versions/diff', 'files/read'];
const WRITE = ['rollback'];
const CREATE = ['create', 'conversation/add'];

// skill, user, may read, may write
const CASES: Array<[string, string, boolean, boolean]> = [
  ['s-private', 'olly', true, true],
  ['s-private', 'ann', true, true],
  ['s-private', 'mia', false, false],
  ['s-private', 'gus', false, false],
  ['s-private', 'bea', false, false],
  ['s-private', 'root', true, false],
  ['s-team', 'olly', true, true],
  ['s-team', 'ann', true, true],
  ['s-team', 'mia', true, false],
  ['s-team', 'bea', false, false],
  ['s-team', 'root', true, false],
  ['s-restricted', 'ann', true, true],
  ['s-restricted', 'gus', true, true],
  ['s-restricted', 'mia', false, false],
  ['s-norow', 'olly', true, true],
  ['s-norow', 'ann', true, true],
  ['s-norow', 'mia', false, false],
  ['s-norow', 'gus', false, false],
  ['s-norow', 'root', true, false],
  ['s-leo', 'leo', false, false],
  ['s-leo', 'ann', true, true],
  ['s-leo-norow', 'leo', false, false],
  ['s-oda', 'oda', false, false],
];

describe('one stored skill', () => {
  const outcomes = async (action: string) => {
    const seen: string[] = [];
    for (const [skillId, user] of CASES) {
      const res = await run(action, user, { skill_id: skillId });
      const reached = res.calls.filter((c) => c === `skill:${action}`).length > (action === 'get' ? 1 : 0);
      seen.push(`${skillId} ${user} ${res.status} ${reached ? 'sent' : res.body.message}`);
    }
    return seen;
  };
  const expected = (may: (c: (typeof CASES)[number]) => boolean) =>
    CASES.map((c) => `${c[0]} ${c[1]} ${may(c) ? '200 sent' : '404 SKILL_NOT_FOUND'}`);

  it.each(READ)('asks for the right to read on %s', async (action) => {
    expect(await outcomes(action)).toEqual(expected((c) => c[2]));
  });

  it.each(WRITE)('asks for the right to write on %s', async (action) => {
    expect(await outcomes(action)).toEqual(expected((c) => c[3]));
  });

  it.each([...READ, ...WRITE])('takes the team and the agent of %s from the stored skill', async (action) => {
    const res = await run(action, 'ann', { skill_id: 's-private', team_id: 'B', agent_id: 'agt-bea' });
    expect(res.status).toBe(200);
    expect(res.sent).toMatchObject({ skill_id: 's-private', team_id: 'A', agent_id: 'agt-olly' });
    const refused = await run(action, 'bea', { skill_id: 's-private', team_id: 'B', agent_id: 'agt-bea' });
    expect(refused.status).toBe(404);
  });

  it.each(WRITE)('names the signed-in user on %s', async (action) => {
    const res = await run(action, 'olly', { skill_id: 's-private', user_id: 'ann' });
    expect(res.sent?.user_id).toBe('olly');
  });

  it.each([...READ, ...WRITE])('answers %s the same for an unknown id as for a skill the user may not use', async (action) => {
    const unknown = await run(action, 'mia', { skill_id: 'no-such-skill' });
    const refused = await run(action, 'mia', { skill_id: 's-private' });
    const none = await run(action, 'mia', {});
    for (const res of [unknown, refused, none]) {
      expect(res.status).toBe(404);
      expect(res.body.message).toBe('SKILL_NOT_FOUND');
    }
  });

  it('gives a skill without an asset row to the owner of its agent and to the team admin', async () => {
    for (const action of ['get', 'rollback']) {
      expect((await run(action, 'olly', { skill_id: 's-norow' })).status).toBe(200);
      expect((await run(action, 'ann', { skill_id: 's-norow' })).status).toBe(200);
      expect((await run(action, 'mia', { skill_id: 's-norow' })).status).toBe(404);
    }
  });
});

describe('a copy synced from a machine', () => {
  it.each(READ)('is read with %s by its owner and the team admin only, without an agent', async (action) => {
    world.addSyncedSkill('s-sync', 'A', 'mia');

    for (const user of ['mia', 'ann']) {
      const res = await run(action, user, { skill_id: 's-sync', agent_id: 'agt-olly' });
      expect(res.status).toBe(200);
      expect(res.sent).toMatchObject({ skill_id: 's-sync', team_id: 'A', user_key: `key-${user}` });
      expect(res.sent).not.toHaveProperty('agent_id');
    }
    for (const user of ['olly', 'gus', 'bea', 'leo', 'root']) {
      expect((await run(action, user, { skill_id: 's-sync' })).status).toBe(404);
    }
  });

  it.each(WRITE)('sends %s with the signed-in key for its owner and the team admin', async (action) => {
    world.addSyncedSkill('s-sync', 'A', 'mia');

    for (const user of ['mia', 'ann']) {
      const res = await run(action, user, { skill_id: 's-sync', user_key: 'key-olly' });
      expect(res.sent).toMatchObject({ skill_id: 's-sync', user_key: `key-${user}` });
    }
  });

  it.each(['proposals/list', 'proposals/approve', 'proposals/reject'])(
    'sends %s with the signed-in key, so that Core can apply the read rule of a copy',
    async (action) => {
      const res = await run(action, 'mia', { team_id: 'A', proposal_id: 'prp-1', user_key: 'key-ann' });

      expect(res.sent).toMatchObject({ user_key: 'key-mia' });
    },
  );

  it('sends the rollback of the owner of a private copy with every field that Core checks', async () => {
    world.addSyncedSkill('s-sync', 'A', 'mia');
    const undo = { skill_id: 's-sync', target_version: 2, expected_version: 3, reason: 'back' };

    const res = await run('rollback', 'mia', undo);

    expect(res.status).toBe(200);
    expect(res.sent).toEqual({ ...undo, team_id: 'A', user_id: 'mia', user_key: 'key-mia' });
  });

  it.each(WRITE)('refuses %s to another member, a person of another team and a person who left', async (action) => {
    world.addSyncedSkill('s-sync', 'A', 'mia');

    for (const user of ['olly', 'gus', 'bea', 'leo']) {
      const res = await run(action, user, { skill_id: 's-sync' });
      expect(res.status).toBe(404);
      expect(res.calls).not.toContain(`skill:${action}`);
    }
  });

  it.each(['mia', 'ann', 'olly', 'bea'])('sends sync/merge of %s to Core with the signed-in key and no check of its own', async (user) => {
    world.addSyncedSkill('s-sync', 'A', 'mia');

    const res = await run('sync/merge', user, { team_id: 'A', skill_id: 's-sync', user_key: 'key-ann' });

    expect(res.sent).toEqual({ team_id: 'A', skill_id: 's-sync', user_key: `key-${user}` });
    expect(res.calls.filter((call) => call.startsWith('skill:'))).toEqual(['skill:sync/merge']);
  });

  it('is closed to its owner after the owner leaves the team', async () => {
    world.addSyncedSkill('s-sync', 'A', 'mia');
    world.removeMember('A', 'mia');

    for (const action of ['get', 'rollback']) {
      expect((await run(action, 'mia', { skill_id: 's-sync' })).status).toBe(404);
    }
  });
});

describe('the skill picker of the agent overview', () => {
  beforeEach(() => {
    // A third-party copy is team-visible. A personal copy is private, unless its owner changes that.
    world.addSyncedSkill('s-third', 'A', 'olly', 'team');
    world.addSyncedSkill('s-shown', 'A', 'mia', 'team');
    world.addSyncedSkill('s-own', 'A', 'mia');
  });

  async function picker(user: string) {
    const res = await h.app.request('http://panel.test/api/v1/agent-overview/bootstrap', {
      method: 'POST',
      headers: mcpHeaders(`key-${user}`),
      body: JSON.stringify({ team_id: 'A' }),
    });
    const body = (await res.json()) as { data: { assets: { skills: Array<{ key: string }> } } };
    return body.data.assets.skills.map((s) => s.key);
  }

  it.each(['gus', 'mia', 'olly', 'ann'])('offers %s the team skill and no synced copy', async (user) => {
    expect(await picker(user)).toEqual(['s-team']);
  });

  it('leaves a third-party copy readable to a member', async () => {
    expect((await run('get', 'gus', { skill_id: 's-third' })).status).toBe(200);
  });
});

describe('a person who left the team', () => {
  it('is refused for read, write and list', async () => {
    for (const skillId of ['s-leo', 's-leo-norow']) {
      expect((await run('get', 'leo', { skill_id: skillId })).status).toBe(404);
      expect((await run('rollback', 'leo', { skill_id: skillId })).status).toBe(404);
    }
    for (const body of [{ team_id: 'A' }, { team_id: 'A', filters: { owner_agent_id: 'agt-leo' } }]) {
      const res = await run('list', 'leo', body);
      expect(res.body.data).toEqual({ items: [], total: 0 });
      expect(res.calls).not.toContain('skill:list');
    }
  });

  it('leaves the skill open for a team admin to read and change', async () => {
    for (const action of ['get', 'rollback']) {
      expect((await run(action, 'ann', { skill_id: 's-leo' })).status).toBe(200);
    }
  });

  it('gets the rights back after joining again', async () => {
    world.addMember('A', 'leo');
    for (const action of ['get', 'rollback']) {
      expect((await run(action, 'leo', { skill_id: 's-leo' })).status).toBe(200);
    }
    expect((await run('list', 'leo', { team_id: 'A', filters: { owner_agent_id: 'agt-leo' } })).body.data.total).toBe(2);
  });
});

describe('skill counts of the agent overview', () => {
  beforeEach(() => {
    world.addSkill('s-mia', 'agt-mia', 'private');
    world.addSkill('s-mia-norow', 'agt-mia', null);
  });

  async function counts(user: string) {
    const res = await h.app.request('http://panel.test/api/v1/agent-overview/bootstrap', {
      method: 'POST',
      headers: mcpHeaders(`key-${user}`),
      body: JSON.stringify({ team_id: 'A', agent_ids: ['agt-mia', 'agt-olly', 'agt-leo'] }),
    });
    const body = (await res.json()) as { data: { counts: Record<string, { skills: number }> } };
    const of = (id: string) => body.data.counts[id]!.skills;
    return { status: res.status, skills: { mia: of('agt-mia'), olly: of('agt-olly'), leo: of('agt-leo') } };
  }

  it('counts every skill for a team admin', async () => {
    expect(await counts('ann')).toEqual({ status: 200, skills: { mia: 2, olly: 4, leo: 2 } });
  });

  it('counts every skill for a system admin who is a member', async () => {
    world.addMember('A', 'root');
    expect(await counts('root')).toEqual({ status: 200, skills: { mia: 2, olly: 4, leo: 2 } });
  });

  it('counts for a member all skills of an own agent, and the readable skills of another agent', async () => {
    expect(await counts('mia')).toEqual({ status: 200, skills: { mia: 2, olly: 1, leo: 0 } });
    expect(await counts('olly')).toEqual({ status: 200, skills: { mia: 0, olly: 4, leo: 0 } });
  });

  it('shows no count, and still answers, when the permission check fails', async () => {
    world.failWith('asset/list-accessible', 500);
    expect(await counts('mia')).toEqual({ status: 200, skills: { mia: 0, olly: 0, leo: 0 } });
  });
});

describe('deleting an agent with its skills', () => {
  async function cascade(user: string, agentId: string) {
    world.calls.length = 0;
    const res = await h.app.request('http://panel.test/api/v1/agent/delete-cascade', {
      method: 'POST',
      headers: mcpHeaders(`key-${user}`),
      body: JSON.stringify({ agent_id: agentId }),
    });
    const text = await res.text();
    return { status: res.status, text, body: JSON.parse(text) as { message: string; data: any }, calls: [...world.calls] };
  }
  const CHANGES = ['skill:delete', 'agent/archive'];

  // Core answers agent/get for a person who may not read the team as for an unknown agent.
  it.each([
    ['an owner who left the team', 'leo'],
    ['an admin of another team', 'bea'],
  ])('answers 404 and deletes nothing for %s', async (_label, user) => {
    h.invoke.mockImplementation(async (action: string, body: Record<string, unknown>, ctx: unknown) => {
      if (action === 'agent/get') {
        return { code: 404, message: 'agent_not_found: not found', request_id: 'r', data: null } as never;
      }
      return world.meta(action, body, (ctx as { userKey?: string }).userKey) as never;
    });
    const res = await cascade(user, 'agt-leo');
    expect(res.status).toBe(404);
    expect(res.body.message).toBe('AGENT_NOT_FOUND');
    expect(res.calls.filter((c) => CHANGES.includes(c))).toEqual([]);
  });

  it('deletes the skills and archives the agent for an owner who is a member', async () => {
    const res = await cascade('olly', 'agt-olly');
    expect(res.status).toBe(200);
    expect(res.body.data.deleted_skill_count).toBe(4);
    expect(res.calls.filter((c) => c === 'skill:delete')).toHaveLength(4);
    expect(res.calls.at(-1)).toBe('agent/archive');
  });

  it('answers 502 and deletes nothing when the membership check gets no answer', async () => {
    world.failWith('team-member/get', 500);
    const res = await cascade('olly', 'agt-olly');
    expect(res.status).toBe(502);
    expect(res.body.message).toBe('PERMISSION_CHECK_FAILED');
    expect(res.text).not.toContain('upstream detail');
    expect(res.calls.filter((c) => CHANGES.includes(c))).toEqual([]);
  });

  it('lets a team admin delete the agent and skills of an owner who is no active member', async () => {
    world.skillBodies.length = 0;
    const res = await cascade('ann', 'agt-leo');
    expect(res.status).toBe(200);
    expect(res.body.data.deleted_skill_ids).toEqual(['s-leo', 's-leo-norow']);
    expect(res.calls.filter((c) => CHANGES.includes(c))).toEqual(['skill:delete', 'skill:delete', 'agent/archive']);
    for (const call of world.skillBodies.filter((c) => c.action === 'delete')) {
      expect(call.body).toMatchObject({ user_id: 'ann', team_id: 'A', agent_id: 'agt-leo' });
    }
  });

  it('refuses a team admin for the agent of an active member', async () => {
    const res = await cascade('ann', 'agt-olly');
    expect(res.status).toBe(403);
    expect(res.body.message).toBe('NOT_YOUR_AGENT');
    expect(res.calls.filter((c) => CHANGES.includes(c))).toEqual([]);
  });

  it.each([
    ['a plain member', 'mia'],
    ['a system admin who is no member', 'root'],
  ])('refuses %s for the agent of an owner who left', async (_label, user) => {
    const res = await cascade(user, 'agt-leo');
    expect(res.status).toBe(403);
    expect(res.body.message).toBe('NOT_YOUR_AGENT');
    expect(res.calls.filter((c) => CHANGES.includes(c))).toEqual([]);
  });

  it.each(['ann', 'leo'])('answers 502 for a team admin when the check of %s gets no answer', async (unanswered) => {
    h.invoke.mockImplementation(async (action: string, body: Record<string, unknown>, ctx: unknown) => {
      if (action === 'team-member/get' && body.user_id === unanswered) {
        return { code: 503, message: 'upstream detail', request_id: 'r', data: null } as never;
      }
      return world.meta(action, body, (ctx as { userKey?: string }).userKey) as never;
    });
    const res = await cascade('ann', 'agt-leo');
    expect(res.status).toBe(502);
    expect(res.body.message).toBe('PERMISSION_CHECK_FAILED');
    expect(res.calls.filter((c) => CHANGES.includes(c))).toEqual([]);
  });
});

describe('a new skill', () => {
  it.each(CREATE)('sends %s for an own agent, with the signed-in user', async (action) => {
    const res = await run(action, 'mia', { team_id: 'A', agent_id: 'agt-mia', user_id: 'ann' });
    expect(res.status).toBe(200);
    expect(res.sent).toEqual({ team_id: 'A', agent_id: 'agt-mia', user_id: 'mia' });
  });

  it.each(CREATE)('refuses %s for any other agent', async (action) => {
    const refused: Array<[string, Record<string, unknown>]> = [
      ['mia', { team_id: 'A', agent_id: 'agt-olly' }],
      ['ann', { team_id: 'A', agent_id: 'agt-olly' }],
      ['bea', { team_id: 'A', agent_id: 'agt-bea' }],
      ['mia', { team_id: 'B', agent_id: 'agt-mia' }],
      ['mia', { team_id: 'A', agent_id: 'mia' }],
      ['mia', { team_id: 'A' }],
      ['leo', { team_id: 'A', agent_id: 'agt-leo' }],
      ['root', { team_id: 'A', agent_id: 'agt-olly' }],
    ];
    for (const [user, body] of refused) {
      const res = await run(action, user, body);
      expect([user, res.status, res.body.message]).toEqual([user, 403, 'permission_denied']);
      expect(res.sent).toBeUndefined();
    }
  });
});

const ids = (res: { body: { data: { items: Array<{ skill_id: string }> } } }) => res.body.data.items.map((s) => s.skill_id);
const ALL_OF_A = ['s-private', 's-team', 's-restricted', 's-norow', 's-leo', 's-leo-norow'];

describe('list of a team', () => {
  it.each([
    ['mia', ['s-team']],
    ['olly', ['s-private', 's-team', 's-restricted', 's-norow']],
    ['gus', ['s-team', 's-restricted']],
    ['ann', ALL_OF_A],
    ['root', ALL_OF_A],
  ])('shows %s the skills they may read, and counts those', async (user, readable) => {
    const res = await run('list', user, { team_id: 'A' });
    expect(ids(res)).toEqual(readable);
    expect(res.body.data.total).toBe(readable.length);
  });

  it.each([
    ['leo', 'A'],
    ['bea', 'A'],
    ['oda', 'C'],
  ])('shows %s nothing of team %s and asks Core for no skill', async (user, team) => {
    const res = await run('list', user, { team_id: team });
    expect(res.body.data).toEqual({ items: [], total: 0 });
    expect(res.calls).not.toContain('skill:list');
  });

  it('pages the rows that the user may read', async () => {
    const res = await run('list', 'olly', { team_id: 'A', pagination: { limit: 2, offset: 1 } });
    expect(ids(res)).toEqual(['s-team', 's-restricted']);
    expect(res.body.data.total).toBe(4);
  });

  it('keeps the filters of the request', async () => {
    const res = await run('list', 'olly', { team_id: 'A', filters: { name_prefix: 's-r' } });
    expect(ids(res)).toEqual(['s-restricted']);
    expect(res.body.data.total).toBe(1);
  });

  it('reads every page of Core before it filters', async () => {
    world.addAgent('agt-many', 'A', 'olly');
    for (let i = 0; i < 1000; i++) world.addSkill(`s-many-${i}`, 'agt-many', 'private');
    world.addSkill('s-last', 'agt-many', 'team');
    const res = await run('list', 'mia', { team_id: 'A' });
    expect(ids(res)).toEqual(['s-team', 's-last']);
    expect(res.calls.filter((c) => c === 'skill:list')).toHaveLength(2);
  });

  it('sends the list of one own agent as it is, with the stored team', async () => {
    const res = await run('list', 'olly', {
      team_id: 'B',
      filters: { owner_agent_id: 'agt-olly' },
      pagination: { limit: 2, offset: 2 },
    });
    expect(res.sent).toEqual({ team_id: 'A', filters: { owner_agent_id: 'agt-olly' }, pagination: { limit: 2, offset: 2 } });
    expect(res.body.data.total).toBe(4);
    expect(res.calls).not.toContain('asset/list-accessible');
  });

  it('filters the list of an agent of another user', async () => {
    const res = await run('list', 'mia', { team_id: 'A', filters: { owner_agent_id: 'agt-olly' } });
    expect(ids(res)).toEqual(['s-team']);
  });

  it('joins the teams of the user when the request names no team', async () => {
    world.addMember('B', 'gus');
    const res = await run('list', 'gus', {});
    expect(ids(res)).toEqual(['s-team', 's-restricted', 's-bea']);
    expect(res.body.data.total).toBe(3);
  });
});

describe('a check that gives no answer', () => {
  it.each([
    ['skill:get', 'get', { skill_id: 's-team' }],
    ['team-member/get', 'rollback', { skill_id: 's-team' }],
    ['acl/check', 'rollback', { skill_id: 's-team' }],
    ['agent/get', 'create', { team_id: 'A', agent_id: 'agt-mia' }],
    ['asset/list-accessible', 'list', { team_id: 'A' }],
  ])('answers 502 and sends nothing when %s fails', async (failing, action, body) => {
    world.failWith(failing, 500);
    const res = await run(action, 'mia', body);
    expect(res.status).toBe(502);
    expect(res.body.message).toBe('PERMISSION_CHECK_FAILED');
    expect(res.text).not.toContain('upstream detail');
    const reached = res.calls.filter((c) => c === `skill:${action}`).length;
    expect(reached).toBe(action === 'get' ? 1 : 0);
  });
});

describe('a changes request of a team plugin', () => {
  // Core checks the membership, so the Panel only sets the user key and passes the body on.
  it('sends it to Core with the user key of the header', async () => {
    const res = await run('team-catalog/request/submit-changes', 'mia', { team_id: 'A', user_key: 'key-ann' });
    expect(res.status).toBe(200);
    expect(res.calls).toEqual(['auth/verify', 'skill:team-catalog/request/submit-changes']);
    expect(res.sent).toEqual({ team_id: 'A', user_key: 'key-mia' });
  });
});

describe('one part of a team plugin upload', () => {
  // Core checks the membership, so the Panel only sets the user key and passes the body on.
  it('sends it to Core with the user key of the header', async () => {
    const res = await run('team-catalog/request/upload-part', 'mia', { team_id: 'A', index: 0, data: 'UEs=', user_key: 'key-ann' });
    expect(res.status).toBe(200);
    expect(res.calls).toEqual(['auth/verify', 'skill:team-catalog/request/upload-part']);
    expect(res.sent).toEqual({ team_id: 'A', index: 0, data: 'UEs=', user_key: 'key-mia' });
  });
});

describe('calls to Core for one request', () => {
  it.each<[string, string, string, Record<string, unknown>, string[]]>([
    ['get as team admin', 'get', 'ann', { skill_id: 's-team' }, ['auth/verify', 'skill:get', 'team-member/get', 'skill:get']],
    ['get as member', 'get', 'mia', { skill_id: 's-team' }, ['auth/verify', 'skill:get', 'team-member/get', 'acl/check', 'skill:get']],
    ['rollback without an asset row', 'rollback', 'olly', { skill_id: 's-norow' }, ['auth/verify', 'skill:get', 'team-member/get', 'acl/check', 'agent/get', 'skill:rollback']],
    ['get as system admin', 'get', 'root', { skill_id: 's-private' }, ['auth/verify', 'skill:get', 'skill:get']],
    ['get after leaving', 'get', 'leo', { skill_id: 's-leo' }, ['auth/verify', 'skill:get', 'team-member/get']],
    ['create', 'create', 'mia', { team_id: 'A', agent_id: 'agt-mia' }, ['auth/verify', 'agent/get', 'team-member/get', 'skill:create']],
    ['list as team admin', 'list', 'ann', { team_id: 'A' }, ['auth/verify', 'team-member/get', 'skill:list']],
    ['list of one own agent', 'list', 'olly', { team_id: 'A', filters: { owner_agent_id: 'agt-olly' } }, ['auth/verify', 'agent/get', 'team-member/get', 'skill:list']],
    ['list as member', 'list', 'mia', { team_id: 'A' }, ['auth/verify', 'team-member/get', 'agent/list', 'asset/list-accessible', 'skill:list']],
  ])('%s', async (_name, action, user, body, expected) => {
    expect((await run(action, user, body)).calls).toEqual(expected);
  });

  it('takes one page of 100 accessible assets per call', async () => {
    world.addAgent('agt-many', 'A', 'olly');
    for (let i = 0; i < 200; i++) world.addSkill(`s-many-${i}`, 'agt-many', 'team');
    const res = await run('list', 'mia', { team_id: 'A' });
    expect(res.calls.filter((c) => c === 'asset/list-accessible')).toHaveLength(3);
  });
});

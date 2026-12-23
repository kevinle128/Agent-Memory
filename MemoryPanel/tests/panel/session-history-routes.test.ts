import { writeFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createMcpHarness, mcpHeaders, type McpHarness } from '../mcp/support/meta-fixture.js';
import type { PanelDeps } from '../../src/panel/panel-deps.js';

// The Core side here is a fake data plane that isolates every read by team, user and agent, like Core.

interface Message {
  id: string;
  team_id: string;
  user_id: string;
  agent_id: string;
  session_id: string;
  role: string;
  content: string;
  message_time: string;
}

let h: McpHarness;
let messages: Message[];
let proposals: Array<Record<string, unknown>>;
let l1Records: Array<Record<string, unknown>>;
let listRows: Array<Record<string, unknown>>;
let proposalsFail: boolean;
let proposalsRefusal: { code: number; message: string } | null;
let memoryFails: boolean;
let calls: Array<{ path: string; body: Record<string, unknown> }>;

const ok = (data: unknown) => ({ code: 0, message: 'ok', request_id: 'req', data });

function addSession(team: string, user: string, agent: string, session: string, count: number) {
  for (let i = 1; i <= count; i++) {
    messages.push({
      id: `${team}-${user}-${session}-m${i}`,
      team_id: team,
      user_id: user,
      agent_id: agent,
      session_id: session,
      role: i % 2 ? 'user' : 'assistant',
      content: `${team} message ${i}`,
      message_time: new Date(Date.UTC(2026, 10, 20, 0, 0, i)).toISOString(),
    });
  }
}

function coreRead(path: string, body: Record<string, unknown>) {
  if (path === '/v3/conversation/query') {
    const rows = messages.filter(
      (m) =>
        m.team_id === body.team_id &&
        m.user_id === body.user_id &&
        m.agent_id === body.agent_id &&
        m.session_id === body.session_id,
    );
    const offset = Number(body.offset ?? 0);
    // Core returns at most 100 messages per call.
    const limit = Math.min(Number(body.limit ?? 20), 100);
    return ok({ messages: rows.slice(offset, offset + limit), total: rows.length });
  }
  if (path === '/v3/session-history/list') return ok({ sessions: listRows });
  if (path === '/v3/session-history/get') {
    if (memoryFails) return { code: 501, message: 'no store', request_id: 'req', data: null };
    return ok({ l1_records: l1Records, l1_runs: [], l2_runs: [], l3_run: null, recording_since: null });
  }
  if (path === '/v3/skill/proposals/list') {
    // Answers with every proposal, as a Core without the session filter would.
    if (proposalsRefusal) return { ...proposalsRefusal, request_id: 'req', data: null };
    if (proposalsFail) return { code: 500, message: 'boom', request_id: 'req', data: null };
    const { limit, offset } = body.pagination as { limit: number; offset: number };
    return ok({ items: proposals.slice(offset, offset + limit), total: proposals.length });
  }
  throw new Error(`unexpected Core path ${path}`);
}

beforeEach(async () => {
  h = await createMcpHarness();
  messages = [];
  proposals = [];
  l1Records = [];
  listRows = [{ session_id: 'S', user_id: 'mia' }];
  proposalsFail = false;
  proposalsRefusal = null;
  memoryFails = false;
  calls = [];
  const meta = h.fixture.deps.kernelHttp;
  const postEnvelope = async (path: string, body: Record<string, unknown>, cred: never) => {
    if (path.startsWith('/v3/meta/')) return meta.postEnvelope(path, body, cred);
    calls.push({ path, body });
    return coreRead(path, body);
  };
  h.fixture.deps.kernelHttp = { postEnvelope } as unknown as PanelDeps['kernelHttp'];
  h.fixture.deps.skillKernel = {
    invoke: async (action: string, body: Record<string, unknown>) =>
      postEnvelope(`/v3/skill/${action}`, body, undefined as never),
  } as unknown as PanelDeps['skillKernel'];

  const { world } = h;
  world.addUser('ann');
  world.addTeam('A', 'Alpha', 'ann');
  world.addUser('mia');
  world.addMember('A', 'mia', 'member');
  // Owns a skill of the team, but is no admin of it.
  world.addUser('olly');
  world.addMember('A', 'olly', 'member');
  world.addUser('bea');
  world.addTeam('B', 'Beta', 'bea');
  addSession('A', 'mia', 'agt-a', 'S', 3);
  addSession('B', 'bea', 'agt-b', 'S', 5);
});
afterEach(() => h.cleanup());

async function call(route: string, user: string, body: Record<string, unknown>) {
  const res = await h.app.request(`http://panel.test/api/v1/session-history/${route}`, {
    method: 'POST',
    headers: mcpHeaders(h.world.keyOf(user)),
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as { code: number; message: string; data: any } };
}

const sessionA = { team_id: 'A', user_id: 'mia', agent_id: 'agt-a', session_id: 'S' };

describe('session history access', () => {
  it.each(['list', 'get', 'messages'])('refuses a member, a skill owner and an admin of another team on %s', async (route) => {
    for (const user of ['mia', 'olly', 'bea']) {
      const res = await call(route, user, sessionA);
      expect(res.status).toBe(403);
      expect(res.body.message).toBe('NOT_TEAM_ADMIN');
    }
    expect(calls).toEqual([]);
  });

  it.each(['get', 'messages'])('gives no rows on %s for a session of another team with the same id', async (route) => {
    const res = await call(route, 'ann', { team_id: 'A', user_id: 'bea', agent_id: 'agt-b', session_id: 'S' });
    expect(res.status).toBe(404);
    expect(res.body.data).toBeNull();
    // Core only ever got the team that the caller administers.
    expect(calls.map((c) => c.body.team_id)).toEqual(calls.map(() => 'A'));
    expect(calls.map((c) => c.path)).toEqual(['/v3/conversation/query']);
  });

  it.each(['get', 'messages'])('refuses %s for the team of another admin', async (route) => {
    const res = await call(route, 'ann', { team_id: 'B', user_id: 'bea', agent_id: 'agt-b', session_id: 'S' });
    expect(res.status).toBe(403);
    expect(calls).toEqual([]);
  });

  it.each(['get', 'messages'])('has no %s for the placeholder session id', async (route) => {
    addSession('A', 'mia', 'agt-a', 'default', 2);
    const res = await call(route, 'ann', { ...sessionA, session_id: 'default' });
    expect(res.status).toBe(404);
  });

  it('answers 400 when an id is missing', async () => {
    const { agent_id: _agent, ...noAgent } = sessionA;
    expect((await call('get', 'ann', noAgent)).status).toBe(400);
    expect((await call('messages', 'ann', noAgent)).status).toBe(400);
  });
});

describe('session history list', () => {
  it('sends Core only the named filters of the gated team', async () => {
    const res = await call('list', 'ann', {
      team_id: 'A',
      user_id: 'mia',
      session_id_contains: ' 7c1e ',
      limit: 50,
      offset: 50,
      instance_id: 'other',
    });
    expect(res.status).toBe(200);
    expect(res.body.data.sessions).toHaveLength(1);
    expect(calls[0]).toEqual({
      path: '/v3/session-history/list',
      body: { team_id: 'A', user_id: 'mia', session_id_contains: '7c1e', limit: 50, offset: 50 },
    });
  });

  it('counts the change proposals of each row with one read of the team proposals', async () => {
    listRows = [
      { session_id: 'S', user_id: 'mia' },
      { session_id: 'T', user_id: 'mia' },
      { session_id: 'U', user_id: 'mia' },
      { session_id: 'S', user_id: 'olly' },
    ];
    proposals = [
      { team_id: 'A', source_session_id: 'S', created_by: 'mia' },
      { team_id: 'A', source_session_id: 'S', created_by: 'mia' },
      { team_id: 'A', source_session_id: 'S', created_by: 'olly' },
      { team_id: 'A', source_session_id: 'T', created_by: 'mia' },
      { team_id: 'B', source_session_id: 'U', created_by: 'mia' },
      { team_id: 'A', created_by: 'mia' },
    ];
    const res = await call('list', 'ann', { team_id: 'A' });
    // The same session id of another user is another session.
    expect(res.body.data.sessions.map((s: { proposal_count: number }) => s.proposal_count)).toEqual([2, 1, 0, 1]);
    const reads = calls.filter((c) => c.path === '/v3/skill/proposals/list');
    expect(reads).toHaveLength(1);
    expect(reads[0].body).toEqual({ team_id: 'A', pagination: { limit: 1000, offset: 0 } });
  });

  it('counts past the first page of the team proposals', async () => {
    proposals = Array.from({ length: 1201 }, () => ({ team_id: 'A', source_session_id: 'S', created_by: 'mia' }));
    const res = await call('list', 'ann', { team_id: 'A' });
    expect(res.body.data.sessions[0].proposal_count).toBe(1201);
  });

  it('lists the sessions without a count when the proposals cannot be read', async () => {
    proposalsFail = true;
    const res = await call('list', 'ann', { team_id: 'A' });
    expect(res.status).toBe(200);
    expect(res.body.data.sessions).toEqual([{ session_id: 'S', user_id: 'mia' }]);
  });

  it('refuses a limit or an offset that Core would not accept', async () => {
    expect((await call('list', 'ann', { team_id: 'A', limit: 101 })).status).toBe(400);
    expect((await call('list', 'ann', { team_id: 'A', offset: -1 })).status).toBe(400);
  });
});

describe('session history get', () => {
  it('sends Core only the four ids, which it checks strictly', async () => {
    await call('get', 'ann', { ...sessionA, instance_id: 'other' });
    expect(calls.find((c) => c.path === '/v3/session-history/get')?.body).toEqual(sessionA);
  });

  it('gives the proposals of this session and team only', async () => {
    proposals = [
      { proposal_id: 'mine', team_id: 'A', source_session_id: 'S', created_by: 'mia' },
      { proposal_id: 'other-user', team_id: 'A', source_session_id: 'S', created_by: 'olly' },
      { proposal_id: 'other-session', team_id: 'A', source_session_id: 'T', created_by: 'mia' },
      { proposal_id: 'other-team', team_id: 'B', source_session_id: 'S', created_by: 'mia' },
      { proposal_id: 'no-session', team_id: 'A', created_by: 'mia' },
    ];
    const res = await call('get', 'ann', sessionA);
    expect(res.status).toBe(200);
    expect(res.body.data.proposals.map((p: { proposal_id: string }) => p.proposal_id)).toEqual(['mine']);
    const asked = calls.find((c) => c.path === '/v3/skill/proposals/list')!;
    expect(asked.body).toMatchObject({ team_id: 'A', source_session_id: 'S' });
    // No viewer filter: the gate above already let only a team admin through.
    expect(asked.body.user_id).toBeUndefined();
  });

  it('gives the reason, and no proposal, when the store cannot filter by session', async () => {
    proposals = [{ team_id: 'A', source_session_id: 'S', created_by: 'mia' }];
    proposalsRefusal = { code: 501, message: 'Filtering proposals by source session is not supported' };
    const res = await call('get', 'ann', sessionA);
    expect(res.body.data.proposals).toBeNull();
    expect(res.body.data.proposals_error).toBe(proposalsRefusal.message);
    // No second read without the filter.
    const reads = calls.filter((c) => c.path === '/v3/skill/proposals/list');
    expect(reads.map((c) => c.body.source_session_id)).toEqual(['S']);
  });

  it('keeps the memory data when the proposals cannot be read', async () => {
    proposalsFail = true;
    l1Records = [{ id: 'r1', content: 'a memory' }];
    const res = await call('get', 'ann', sessionA);
    expect(res.status).toBe(200);
    expect(res.body.data.memory.l1_records).toHaveLength(1);
    expect(res.body.data.proposals).toBeNull();
    expect(res.body.data.proposals_error).toBe('boom');
  });

  it('keeps the proposals when the memory runs cannot be read', async () => {
    proposals = [{ proposal_id: 'mine', team_id: 'A', source_session_id: 'S', created_by: 'mia' }];
    memoryFails = true;
    const res = await call('get', 'ann', sessionA);
    expect(res.status).toBe(200);
    expect(res.body.data.memory).toBeNull();
    expect(res.body.data.memory_error).toBe('no store');
    expect(res.body.data.proposals).toHaveLength(1);
  });
});

describe('session history messages', () => {
  it('returns one page of the session in order', async () => {
    const res = await call('messages', 'ann', { ...sessionA, limit: 2, offset: 1 });
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({
      messages: [
        { id: 'A-mia-S-m2', role: 'assistant', content: 'A message 2', time: '2026-11-20T00:00:02.000Z' },
        { id: 'A-mia-S-m3', role: 'user', content: 'A message 3', time: '2026-11-20T00:00:03.000Z' },
      ],
      total: 3,
    });
  });
});

describe('ratings', () => {
  async function feedback(route: 'set' | 'list', body: Record<string, unknown>) {
    const res = await h.app.request(`http://panel.test/api/v1/processing-history/feedback/${route}`, {
      method: 'POST',
      headers: mcpHeaders(h.world.keyOf('ann')),
      body: JSON.stringify({ team_id: 'A', ...body }),
    });
    return { status: res.status, body: (await res.json()) as { data: any } };
  }

  const targets = [
    { target_type: 'injection', target_id: '7:mem-1' },
    { target_type: 'extraction', target_id: 'log-1' },
    { target_type: 'skill', target_id: 'proposal-1' },
    { target_type: 'memory', target_id: 'log-1:0' },
  ];

  it('saves and loads ratings of the four types', async () => {
    for (const t of targets) expect((await feedback('set', { ...t, rating: 'down' })).status).toBe(200);
    const res = await feedback('list', { targets });
    expect(res.body.data.items.map((e: { target_type: string; rating: string }) => `${e.target_type}:${e.rating}`).sort()).toEqual([
      'extraction:down',
      'injection:down',
      'memory:down',
      'skill:down',
    ]);
  });

  it('keeps the rating of one found memory apart from the older rating of its whole request', async () => {
    await feedback('set', { target_type: 'injection', target_id: '7', rating: 'up' });
    await feedback('set', { target_type: 'injection', target_id: '7:mem-1', rating: 'down' });
    const res = await feedback('list', {
      targets: [
        { target_type: 'injection', target_id: '7' },
        { target_type: 'injection', target_id: '7:mem-1' },
      ],
    });
    expect(res.body.data.items.map((e: { target_id: string; rating: string }) => `${e.target_id}=${e.rating}`).sort()).toEqual([
      '7:mem-1=down',
      '7=up',
    ]);
  });

  it('loads a rating file from before the memory type and keeps its ratings', async () => {
    const old = {
      instance_id: 'default',
      team_id: 'A',
      target_type: 'injection',
      target_id: '7',
      rating: 'up',
      note: 'kept',
      user_id: 'ann',
      updated_at: '2026-11-01T00:00:00.000Z',
    };
    writeFileSync(h.fixture.deps.config.processingHistory.feedbackStorePath, JSON.stringify({ version: 1, entries: [old] }));
    await feedback('set', { target_type: 'memory', target_id: 'log-1:0', rating: 'up' });
    const res = await feedback('list', { targets: [{ target_type: 'injection', target_id: '7' }] });
    expect(res.body.data.items).toEqual([old]);
  });
});

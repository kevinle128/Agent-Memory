import { writeFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
/** What Core adds to a session while skill suggestions are on. */
let skillPart: Record<string, unknown>;
/** Core refuses a raw read with this; null when it answers. */
let rawRefusal: { code: number; message: string } | null;
/** Core refuses a read of the skill loads with this; 'none' when it does not answer at all. */
let loadsRefusal: { code: number; message: string } | 'none' | null;
/** Time limit of each Core call, in the order of `calls`. */
let timeouts: number[];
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
    return ok({ l1_records: l1Records, l1_runs: [], l2_runs: [], l3_run: null, recording_since: null, ...skillPart });
  }
  if (path === '/v3/skill/proposals/list') {
    // Answers with every proposal, as a Core without the session filter would.
    if (proposalsRefusal) return { ...proposalsRefusal, request_id: 'req', data: null };
    if (proposalsFail) return { code: 500, message: 'boom', request_id: 'req', data: null };
    const { limit, offset } = body.pagination as { limit: number; offset: number };
    return ok({ items: proposals.slice(offset, offset + limit), total: proposals.length });
  }
  if (path === '/v3/session-history/skill-loads/session') {
    if (loadsRefusal === 'none') throw new Error(`no answer for ${body.user_key}`);
    if (loadsRefusal) return { ...loadsRefusal, request_id: 'req', data: null };
    return ok({ loads: [{ name: 'release-notes' }], recording_since: '2026-12-10T00:00:00.000Z', not_recorded: [] });
  }
  if (path === '/v3/session-history/raw-calls' || path === '/v3/session-history/raw-call') {
    if (rawRefusal) return { ...rawRefusal, request_id: 'req', data: null };
    return path.endsWith('raw-calls')
      ? ok({ calls: [{ id: 'c1', trace_id: 't1' }], next_cursor: 'next' })
      : ok({ request: '{}', response: 'text', cut: false });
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
  skillPart = {};
  rawRefusal = null;
  loadsRefusal = null;
  calls = [];
  timeouts = [];
  const meta = h.fixture.deps.kernelHttp;
  const postEnvelope = async (path: string, body: Record<string, unknown>, cred: never) => {
    if (path.startsWith('/v3/meta/')) return meta.postEnvelope(path, body, cred);
    calls.push({ path, body });
    timeouts.push((cred as { timeoutMs?: number } | undefined)?.timeoutMs ?? 0);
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
afterEach(() => {
  vi.unstubAllGlobals();
  h.cleanup();
});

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
  it.each(['list', 'get', 'messages', 'skill-loads'])('refuses a member, a skill owner and an admin of another team on %s', async (route) => {
    for (const user of ['mia', 'olly', 'bea']) {
      const res = await call(route, user, sessionA);
      expect(res.status).toBe(403);
      expect(res.body.message).toBe('NOT_TEAM_ADMIN');
    }
    expect(calls).toEqual([]);
  });

  it.each(['get', 'messages', 'skill-loads'])('gives no rows on %s for a session of another team with the same id', async (route) => {
    const res = await call(route, 'ann', { team_id: 'A', user_id: 'bea', agent_id: 'agt-b', session_id: 'S' });
    expect(res.status).toBe(404);
    expect(res.body.data).toBeNull();
    // Core only ever got the team that the caller administers.
    expect(calls.map((c) => c.body.team_id)).toEqual(calls.map(() => 'A'));
    expect(calls.map((c) => c.path)).toEqual(['/v3/conversation/query']);
  });

  it.each(['get', 'messages', 'skill-loads'])('refuses %s for the team of another admin', async (route) => {
    const res = await call(route, 'ann', { team_id: 'B', user_id: 'bea', agent_id: 'agt-b', session_id: 'S' });
    expect(res.status).toBe(403);
    expect(calls).toEqual([]);
  });

  it.each(['get', 'messages', 'skill-loads'])('has no %s for the placeholder session id', async (route) => {
    addSession('A', 'mia', 'agt-a', 'default', 2);
    const res = await call(route, 'ann', { ...sessionA, session_id: 'default' });
    expect(res.status).toBe(404);
  });

  it('answers 400 when an id is missing', async () => {
    const { agent_id: _agent, ...noAgent } = sessionA;
    expect((await call('get', 'ann', noAgent)).status).toBe(400);
    expect((await call('messages', 'ann', noAgent)).status).toBe(400);
    expect((await call('skill-loads', 'ann', noAgent)).status).toBe(400);
  });
});

describe('session history skill loads', () => {
  const path = '/v3/session-history/skill-loads/session';

  it('asks Core with the key of the caller and the three ids of the checked key, and nothing of the page body', async () => {
    const res = await call('skill-loads', 'ann', { ...sessionA, user_key: 'other', instance_id: 'other' });
    expect(res.status).toBe(200);
    expect(res.body.data.loads).toEqual([{ name: 'release-notes' }]);
    expect(calls.filter((c) => c.path === path).map((c) => c.body)).toStrictEqual([
      { user_key: h.world.keyOf('ann'), team_id: 'A', user_id: 'mia', session_id: 'S' },
    ]);
    // Core reads an old session in steps, so this read has the long limit.
    expect(timeouts[calls.findIndex((c) => c.path === path)]).toBe(60_000);
  });

  it.each([
    ['refuses', { code: 503, message: 'Device capture is not available' }, 503],
    ['does not answer', 'none' as const, 502],
  ])('gives a fixed code without the key when Core %s', async (_, refusal, status) => {
    loadsRefusal = refusal;
    const res = await call('skill-loads', 'ann', sessionA);
    expect(res.status).toBe(status);
    expect(res.body.message).toBe('SESSION_HISTORY_FETCH_ERROR');
    expect(JSON.stringify(res.body)).not.toContain(h.world.keyOf('ann'));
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

describe('the tasks of skill suggestions', () => {
  it('reach the page as Core gives them: the number in the list and the tasks of a session', async () => {
    listRows = [{ session_id: 'S', user_id: 'mia', task_count: 3 }];
    skillPart = { skill_suggestions: { tasks: [{ task_id: 'skill-task-1' }] } };
    const list = await call('list', 'ann', { team_id: 'A' });
    expect(list.body.data.sessions).toEqual([{ session_id: 'S', user_id: 'mia', task_count: 3, proposal_count: 0 }]);
    const res = await call('get', 'ann', sessionA);
    expect(res.body.data.memory.skill_suggestions).toEqual(skillPart.skill_suggestions);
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
    expect(res.body.data.proposals_error).toBe('STORE_UNSUPPORTED');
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
    expect(res.body.data.proposals_error).toBe('SESSION_HISTORY_FETCH_ERROR');
  });

  it('keeps the proposals when the memory runs cannot be read', async () => {
    proposals = [{ proposal_id: 'mine', team_id: 'A', source_session_id: 'S', created_by: 'mia' }];
    memoryFails = true;
    const res = await call('get', 'ann', sessionA);
    expect(res.status).toBe(200);
    expect(res.body.data.memory).toBeNull();
    expect(res.body.data.memory_error).toBe('STORE_UNSUPPORTED');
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

describe('the text of a failed call', () => {
  const MARKER = 'upstream-detail';
  // What an upstream text could carry: the keys of the request and other keys.
  let secrets: string[];
  let text: string;

  beforeEach(() => {
    secrets = ['sk-abc123def456', 'tok.en-value'];
    text = `${MARKER} ${secrets[0]} Bearer ${secrets[1]}`;
  });

  /** Makes each Core read of `path` fail with a text that names the keys of the call. */
  function failCore(path: string, failure: 'refuse' | 'throw', code = 500, message?: string) {
    const real = h.fixture.deps.kernelHttp;
    const postEnvelope = async (p: string, body: Record<string, unknown>, cred: { apiKey: string; userKey?: string }) => {
      if (p !== path) return real.postEnvelope(p, body, cred as never);
      secrets.push(cred.apiKey, cred.userKey!);
      const full = message ?? `${text} ${cred.apiKey} ${cred.userKey}`;
      if (failure === 'throw') throw new Error(full, { cause: new Error(`cause of ${MARKER}`) });
      return { code, message: full, request_id: 'req', data: null };
    };
    h.fixture.deps.kernelHttp = { postEnvelope } as unknown as PanelDeps['kernelHttp'];
  }

  function expectLoggedOnly(answer: unknown) {
    expect(JSON.stringify(answer)).not.toContain(MARKER);
    // The log line of the failure names the request that got this answer.
    const { request_id } = answer as { request_id: string };
    expect(request_id).toBeTruthy();
    expect(h.fixture.logs.map((l) => l.fields?.reqId)).toContain(request_id);
    const log = JSON.stringify(h.fixture.logs);
    expect(log).toContain(MARKER);
    expect(secrets.filter((s) => s && log.includes(s))).toEqual([]);
  }

  it.each([
    ['list', '/v3/session-history/list'],
    ['get', '/v3/conversation/query'],
    ['messages', '/v3/conversation/query'],
  ])('answers %s with a fixed code when Core refuses the read', async (route, path) => {
    failCore(path, 'refuse', 503);
    const res = await call(route, 'ann', sessionA);
    expect(res.status).toBe(503);
    expect(res.body.message).toBe('SESSION_HISTORY_FETCH_ERROR');
    expectLoggedOnly(res.body);
  });

  it.each([
    ['list', '/v3/session-history/list'],
    ['get', '/v3/session-history/get'],
    ['messages', '/v3/conversation/query'],
  ])('answers %s with a fixed code when the call to Core fails', async (route, path) => {
    failCore(path, 'throw');
    const res = await call(route, 'ann', sessionA);
    expect(res.status).toBe(502);
    expect(res.body.message).toBe('SESSION_HISTORY_FETCH_ERROR');
    expectLoggedOnly(res.body);
    expect(JSON.stringify(h.fixture.logs)).toContain(`cause of ${MARKER}`);
  });

  it('gives a fixed code for the memory part and logs the text of Core', async () => {
    failCore('/v3/session-history/get', 'refuse');
    const res = await call('get', 'ann', sessionA);
    expect(res.status).toBe(200);
    expect(res.body.data.memory_error).toBe('SESSION_HISTORY_FETCH_ERROR');
    expectLoggedOnly(res.body);
  });

  it('keeps the code of Core that has a page text', async () => {
    failCore('/v3/session-history/get', 'refuse', 503, 'GENERATION_LOG_STORE_UNAVAILABLE');
    const res = await call('get', 'ann', sessionA);
    expect(res.body.data.memory_error).toBe('GENERATION_LOG_STORE_UNAVAILABLE');
  });

  it.each(['refuse', 'throw'] as const)('gives a fixed code for the proposals part (%s)', async (failure) => {
    h.fixture.deps.skillKernel = {
      invoke: async (_action: string, _body: unknown, ctx: { gatewayApiKey: string; userKey?: string }) => {
        secrets.push(ctx.gatewayApiKey, ctx.userKey!);
        const full = `${text} ${ctx.gatewayApiKey} ${ctx.userKey}`;
        if (failure === 'throw') throw new Error(full);
        return { code: 500, message: full, request_id: 'req', data: null };
      },
    } as unknown as PanelDeps['skillKernel'];
    const res = await call('get', 'ann', sessionA);
    expect(res.body.data.proposals).toBeNull();
    expect(res.body.data.proposals_error).toBe('SESSION_HISTORY_FETCH_ERROR');
    expectLoggedOnly(res.body);
    // The list still answers, so it names no failed request.
    h.fixture.logs.length = 0;
    const list = await call('list', 'ann', { team_id: 'A' });
    expect(list.status).toBe(200);
    expect(JSON.stringify(list.body)).not.toContain(MARKER);
    const log = JSON.stringify(h.fixture.logs);
    expect(log).toContain(MARKER);
    expect(secrets.filter((s) => s && log.includes(s))).toEqual([]);
  });

  async function history(route: string, body: Record<string, unknown>) {
    const res = await h.app.request(`http://panel.test/api/v1/processing-history/${route}`, {
      method: 'POST',
      headers: mcpHeaders(h.world.keyOf('ann')),
      body: JSON.stringify({ team_id: 'A', ...body }),
    });
    return { status: res.status, body: (await res.json()) as { message: string } };
  }

  it.each([
    ['INJECTION_LOG_ERROR', () => Response.json({ code: 1, message: `${text} proxy-admin-key` }, { status: 500 })],
    ['INJECTION_LOG_BAD_RESPONSE', () => new Response(`<html>${MARKER}</html>`, { status: 500 })],
    [
      'INJECTION_LOG_UNREACHABLE',
      () => {
        throw new Error(`${text} proxy-admin-key`);
      },
    ],
  ])('answers the recall log with %s only', async (code, answer) => {
    const cfg = h.fixture.deps.config.processingHistory;
    cfg.proxyAdminUrl = 'http://proxy.test';
    cfg.proxyAdminApiKey = 'proxy-admin-key';
    secrets.push('proxy-admin-key');
    vi.stubGlobal('fetch', vi.fn(async () => answer()));
    const res = await history('injections', {});
    expect(res.status).toBe(502);
    expect(res.body.message).toBe(code);
    expect(JSON.stringify(res.body)).not.toContain(MARKER);
    const log = JSON.stringify(h.fixture.logs);
    // A body that is not an answer of the proxy is not logged, only its status.
    expect(log).toContain(code === 'INJECTION_LOG_BAD_RESPONSE' ? 'HTTP 500' : MARKER);
    expect(secrets.filter((s) => log.includes(s))).toEqual([]);
  });

  it.each([
    ['list', { targets: [] }],
    ['set', { target_type: 'memory', target_id: 'log-1:0', rating: 'up', note: 'a private note' }],
  ])('answers a failed rating %s with FEEDBACK_STORE_ERROR only', async (action, body) => {
    const fail = () => {
      throw new Error(`${text} ${h.world.keyOf('ann')}`);
    };
    secrets.push(h.world.keyOf('ann'), 'a private note');
    h.fixture.deps.feedbackStore.list = fail;
    h.fixture.deps.feedbackStore.set = fail;
    const res = await history(`feedback/${action}`, body);
    expect(res.status).toBe(500);
    expect(res.body.message).toBe('FEEDBACK_STORE_ERROR');
    expectLoggedOnly(res.body);
  });
});

describe('raw model calls', () => {
  const list = { ...sessionA };
  const one = { ...sessionA, trace_id: 't1', id: 'c1' };
  const routes = [
    ['raw-calls', list],
    ['raw-call', one],
  ] as const;
  const rawReads = () => calls.filter((c) => c.path.includes('/raw-call'));

  it.each(routes)('refuses a member and an admin of another team on %s', async (route, body) => {
    for (const user of ['mia', 'olly', 'bea']) {
      const res = await call(route, user, body);
      expect(res.status).toBe(403);
      expect(res.body.message).toBe('NOT_TEAM_ADMIN');
    }
    expect(calls).toEqual([]);
  });

  it.each(routes)('answers 404 on %s for a session that the team has no message of', async (route, body) => {
    const res = await call(route, 'ann', { ...body, session_id: 'other' });
    expect(res.status).toBe(404);
    expect(res.body.message).toBe('SESSION_NOT_FOUND');
    expect(rawReads()).toEqual([]);
  });

  it.each(routes)('answers 400 on %s when an id of the session is missing', async (route, body) => {
    const { agent_id: _agent, ...noAgent } = body;
    const res = await call(route, 'ann', noAgent);
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('INVALID_SESSION_KEY');
  });

  it('sends Core the three ids of the checked key, and the cursor', async () => {
    const res = await call('raw-calls', 'ann', { ...list, cursor: 'abc', instance_id: 'other', limit: 1000 });
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ calls: [{ id: 'c1', trace_id: 't1' }], next_cursor: 'next' });
    expect(rawReads()).toEqual([
      { path: '/v3/session-history/raw-calls', body: { team_id: 'A', user_id: 'mia', session_id: 'S', cursor: 'abc' } },
    ]);
    calls = [];
    await call('raw-calls', 'ann', list);
    expect(rawReads()[0]!.body).toEqual({ team_id: 'A', user_id: 'mia', session_id: 'S' });
  });

  it('sends Core the trace and call id of one raw call', async () => {
    const res = await call('raw-call', 'ann', { ...one, cursor: 'no', extra: true });
    expect(res.body.data).toEqual({ request: '{}', response: 'text', cut: false });
    expect(rawReads()).toEqual([
      {
        path: '/v3/session-history/raw-call',
        body: { team_id: 'A', user_id: 'mia', session_id: 'S', trace_id: 't1', id: 'c1' },
      },
    ]);
  });

  it.each([
    ['raw-calls', { cursor: 7 }],
    ['raw-calls', { cursor: 'x'.repeat(2001) }],
    ['raw-call', { trace_id: undefined }],
    ['raw-call', { id: '' }],
    ['raw-call', { id: 'x'.repeat(2001) }],
  ])('refuses %s with %j', async (route, part) => {
    const res = await call(route, 'ann', { ...(route === 'raw-call' ? one : list), ...part });
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('INVALID_FILTER');
    expect(calls).toEqual([]);
  });

  it.each([
    [409, 'LANGFUSE_NOT_ENABLED'],
    [422, 'LANGFUSE_KEYS_REFUSED'],
    [503, 'LANGFUSE_UNREACHABLE'],
    [404, 'RAW_CALL_NOT_FOUND'],
  ])('passes status %i and %s of Core to the page', async (code, message) => {
    rawRefusal = { code, message };
    for (const [route, body] of routes) {
      const res = await call(route, 'ann', body);
      expect(res.status).toBe(code);
      expect(res.body.message).toBe(message);
    }
  });

  it('gives a fixed code for any other refusal', async () => {
    rawRefusal = { code: 500, message: 'boom upstream-detail' };
    for (const [route, body] of routes) {
      const res = await call(route, 'ann', body);
      expect(res.status).toBe(500);
      expect(res.body.message).toBe('SESSION_HISTORY_FETCH_ERROR');
    }
  });

  it('waits 60 seconds for a raw read', async () => {
    const real = h.fixture.deps.kernelHttp;
    const waits: Array<number | undefined> = [];
    h.fixture.deps.kernelHttp = {
      postEnvelope: async (path: string, body: Record<string, unknown>, cred: { timeoutMs?: number }) => {
        if (path.includes('/raw-call')) waits.push(cred.timeoutMs);
        return real.postEnvelope(path, body, cred as never);
      },
    } as unknown as PanelDeps['kernelHttp'];
    for (const [route, body] of routes) await call(route, 'ann', body);
    expect(waits).toEqual([60_000, 60_000]);
  });
});

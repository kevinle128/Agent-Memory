import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMcpHarness, mcpHeaders, type McpHarness } from '../mcp/support/meta-fixture.js';
import { SKILL_ACTIONS, SKILL_USER_KEY_ACTIONS } from '../../src/panel/api/skill-actions.js';
import type { PanelDeps } from '../../src/panel/panel-deps.js';

let h: McpHarness;
let skillCalls: ReturnType<typeof vi.fn>;

beforeEach(async () => {
  h = await createMcpHarness();
  skillCalls = vi.fn(async () => ({ code: 0, message: 'ok', request_id: 'r', data: { items: [] } }));
  h.fixture.deps.skillKernel = { invoke: skillCalls } as unknown as PanelDeps['skillKernel'];

  const { world } = h;
  world.addUser('ann');
  world.addTeam('A', 'Alpha', 'ann');
  world.addUser('mia');
  world.addMember('A', 'mia', 'member');
  // Owns a skill of team A, but is no admin of it.
  world.addUser('olly');
  world.addMember('A', 'olly', 'member');
  world.addUser('bea');
  world.addTeam('B', 'Beta', 'bea');
  // A system admin who is a member of no team.
  world.addUser('root', 'system_admin');
});
afterEach(() => h.cleanup());

async function send(action: string, key: string | null, body: unknown, headers: Record<string, string> = {}) {
  const res = await h.app.request(`http://panel.test/api/v1/skill/${action}`, {
    method: 'POST',
    headers: mcpHeaders(key, headers),
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, text, body: JSON.parse(text) as { code: number; message: string } };
}

const sent = () => skillCalls.mock.calls[0]![1] as Record<string, unknown>;
const key = (user: string) => h.world.keyOf(user);

const PROPOSAL_ACTIONS = ['proposals/list', 'proposals/approve', 'proposals/reject'];
const DECISIONS = ['proposals/approve', 'proposals/reject'];
// These look the stored skill up first; `skill-access.test.ts` covers what they send.
const ONE_SKILL_ACTIONS = ['get', 'versions', 'versions/diff', 'files/read', 'rollback'];

describe('skill proxy user of a proposal request', () => {
  it.each(PROPOSAL_ACTIONS)('takes the user from the signed-in key on %s', async (action) => {
    for (const user of ['mia', 'bea']) {
      skillCalls.mockClear();
      const res = await send(action, key(user), { team_id: 'A', user_id: 'ann', proposal_id: 'p1' });
      expect(res.status).toBe(200);
      expect(sent()).toEqual({ team_id: 'A', user_id: user, proposal_id: 'p1', user_key: key(user) });
    }
  });

  it.each(PROPOSAL_ACTIONS)('adds the signed-in user when %s names none', async (action) => {
    await send(action, key('mia'), { team_id: 'A' });
    expect(sent()).toEqual({ team_id: 'A', user_id: 'mia', user_key: key('mia') });
  });

  it.each(['ann', 'root'])('lists with the own id of %s: a team admin, and a system admin who is no member', async (user) => {
    await send('proposals/list', key(user), { team_id: 'A' });
    expect(sent()).toEqual({ team_id: 'A', user_id: user, user_key: key(user) });
  });

  it.each(DECISIONS)('names the team admin on %s', async (action) => {
    await send(action, key('ann'), { team_id: 'A', proposal_id: 'p1' });
    expect(sent()).toEqual({ team_id: 'A', proposal_id: 'p1', user_id: 'ann', user_key: key('ann') });
  });

  it.each(DECISIONS)('passes %s of a skill owner who is no team admin on to Core', async (action) => {
    const res = await send(action, key('olly'), { team_id: 'A', user_id: 'olly', proposal_id: 'p1' });
    expect(res.status).toBe(200);
    const body = { team_id: 'A', user_id: 'olly', proposal_id: 'p1', user_key: key('olly') };
    expect(skillCalls).toHaveBeenCalledWith(action, body, expect.anything());
  });

  // The other actions have their own checks, which `skill-access.test.ts` covers.
  it.each(SKILL_USER_KEY_ACTIONS.filter((a) => !a.startsWith('proposals/') && !ONE_SKILL_ACTIONS.includes(a)))(
    'keeps the user_id of the body on %s',
    async (action) => {
      await send(action, key('mia'), { team_id: 'A', user_id: 'ann' });
      expect(sent()).toEqual({ team_id: 'A', user_id: 'ann', user_key: key('mia') });
    },
  );
});

describe('the list of skill suggestions', () => {
  const body = { team_id: 'A', owner_user_id: 'mia' };

  it('reaches Core with the key of the header, also when the body names the key of another person', async () => {
    const res = await send('improvements/list', key('mia'), { ...body, user_key: key('ann') });

    expect(res.status).toBe(200);
    expect(skillCalls).toHaveBeenCalledWith('improvements/list', { ...body, user_key: key('mia') }, expect.anything());
  });

  // A key that Core does not accept gets 401, which the sign-in check below covers for each action.
  it('is refused without a key in the header, also when the body names one', async () => {
    const res = await send('improvements/list', null, { ...body, user_key: key('mia') });

    expect(res.status).toBe(400);
    expect(res.body.message).toBe('MISSING_USER_KEY');
    expect(skillCalls).not.toHaveBeenCalled();
  });
});

describe('actions that the Panel no longer serves', () => {
  it.each(['promote', 'settings', 'export', 'extract', 'delete', 'update', 'files/write', 'files/remove', 'patch', 'search', 'listing'])(
    'answers 404 on %s before any check or Core call',
    async (action) => {
      const res = await send(action, key('ann'), { team_id: 'A', skill_id: 's' });
      expect(res.status).toBe(404);
      expect(res.body.message).toBe('UNKNOWN_SKILL_ACTION');
      expect(h.invoke).not.toHaveBeenCalled();
      expect(skillCalls).not.toHaveBeenCalled();
    },
  );
});

describe('skill proxy sign-in check', () => {
  it.each(SKILL_ACTIONS)('answers 401 on %s for a key that Core does not accept', async (action) => {
    const res = await send(action, 'no-such-key', { team_id: 'A', user_id: 'ann' });
    expect(res.status).toBe(401);
    expect(res.body.message).toBe('INVALID_USER_KEY');
    expect(skillCalls).not.toHaveBeenCalled();
  });

  it('answers 401 for a revoked key', async () => {
    h.world.setKeyStatus(key('ann'), 'revoked');
    const res = await send('list', key('ann'), { team_id: 'A' });
    expect(res.status).toBe(401);
    expect(skillCalls).not.toHaveBeenCalled();
  });

  it('answers 401 for the key of a removed user', async () => {
    const mine = key('mia');
    h.world.removeUser('mia');
    const res = await send('list', mine, { team_id: 'A' });
    expect(res.status).toBe(401);
    expect(skillCalls).not.toHaveBeenCalled();
  });

  it('does not read the body of a refused request', async () => {
    let pulled = 0;
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulled += 1;
          controller.enqueue(new TextEncoder().encode('{}'));
          controller.close();
        },
      },
      { highWaterMark: 0 },
    );
    const res = await h.app.request('http://panel.test/api/v1/skill/create', {
      method: 'POST',
      headers: mcpHeaders('no-such-key'),
      body: stream,
      duplex: 'half',
    } as RequestInit);
    expect(res.status).toBe(401);
    expect(pulled).toBe(0);
  });

  const upstream = 'upstream detail';
  const answerVerify = (answer: () => unknown) => {
    const real = h.invoke.getMockImplementation()!;
    h.invoke.mockImplementation(async (action: string, body: Record<string, unknown>, ctx: unknown) =>
      action === 'auth/verify' ? (answer() as never) : real(action, body, ctx),
    );
  };

  it.each([
    ['the call fails', () => Promise.reject(new Error(upstream))],
    ['Core answers with an error', () => ({ code: 500, message: upstream, data: null })],
    ['the answer has no user', () => ({ code: 0, message: upstream, data: { valid: true, user: null } })],
    ['the answer has no data', () => ({ code: 0, message: upstream, data: null })],
  ])('answers 502 and makes no skill call when %s', async (_case, answer) => {
    answerVerify(answer);
    const res = await send('rollback', key('ann'), { team_id: 'A', skill_id: 's' });
    expect(res.status).toBe(502);
    expect(res.body.message).toBe('AUTH_VERIFY_FAILED');
    expect(res.text).not.toContain(upstream);
    expect(skillCalls).not.toHaveBeenCalled();
  });
});

describe('skill proxy with an identity provider session', () => {
  const session = (userKey: string) =>
    vi.spyOn(h.fixture.deps.auth, 'resolveSession').mockReturnValue({ userKey, coreUserId: 'mia' } as never);

  it('takes the user of the key that the session holds', async () => {
    session(key('mia'));
    const res = await send('proposals/approve', null, { team_id: 'A', user_id: 'ann', proposal_id: 'p1' }, { cookie: 'x=1' });
    expect(res.status).toBe(200);
    expect(sent().user_id).toBe('mia');
  });

  it('answers 401 when Core does not accept the key of the session', async () => {
    session('no-such-key');
    const res = await send('list', null, { team_id: 'A' }, { cookie: 'x=1' });
    expect(res.status).toBe(401);
    expect(skillCalls).not.toHaveBeenCalled();
  });
});

describe('skill proxy path forms', () => {
  let server: ReturnType<typeof serve>;
  let port: number;

  beforeAll(async () => {
    // The app of the current test, behind a real HTTP server.
    await new Promise<void>((resolve) => {
      server = serve({ fetch: (req, env) => h.app.fetch(req, env), port: 0, hostname: '127.0.0.1' }, (info: AddressInfo) => {
        port = info.port;
        resolve();
      });
    });
  });
  afterAll(() => {
    server.close();
  });

  // The path goes out as written: fetch and URL rewrite it before they send it.
  const post = (path: string, userKey: string) =>
    new Promise<number>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, path, method: 'POST', headers: mcpHeaders(userKey) }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode!));
      });
      req.on('error', reject);
      req.end(JSON.stringify({ team_id: 'A' }));
    });

  it.each([
    '/api/v1/%73kill/list',
    '/api/v1/skill/%6Cist',
    '/api/v1/skill/usage/list/../../list',
    '/api/v1/skill/usage/list/%2e%2e/%2e%2e/list',
    '/api/v1/skill\\list',
    '/api/v1\\skill\\list',
  ])('checks the key on the path form %s', async (path) => {
    expect(await post(path, 'no-such-key')).toBe(401);
    expect(skillCalls).not.toHaveBeenCalled();
    // With a good key the same form arrives at the action, so the refusal above is that of the proxy.
    expect(await post(path, key('ann'))).toBe(200);
    expect(skillCalls.mock.calls.map((c) => c[0])).toEqual(['list']);
  });
});

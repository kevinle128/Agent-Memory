import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeCore } from './fake-core.js';
import { buildVtcApp, cleanupVtcApps, continueRequest, makeUd, ssoNow, startWebLogin } from './vtc-fixtures.js';

afterEach(() => {
  vi.unstubAllEnvs();
  cleanupVtcApps();
});

describe('a Panel session on two Panel processes over one data folder', () => {
  it('signs in on one, is signed in on the other, and signs out for both', async () => {
    vi.stubEnv('TDAI_USER_KEY_MAX_ACTIVE', '20');
    const core = createFakeCore();
    core.seedAdmin();
    const team = core.seedTeam('Team A');
    const user = core.seedUser({ username: 'one', email: 'a.b@vtc.vn', auth_provider: 'vtc-sso', external_id: '10482' });
    core.addMember(team.team_id, user.user_id);

    const first = await buildVtcApp({ core });
    const second = await buildVtcApp({
      core,
      settings: { TDAI_AGENT_TEMPLATE_DIR: join(first.root, 'knowledge', 'agent-templates') },
    });

    const signIn = await continueRequest(first.app, await startWebLogin(first.app), makeUd({ time: ssoNow() }));
    const cookie = signIn.headers.getSetCookie().find((c) => c.startsWith('tdai_idp_session='))!.split(';')[0]!;
    const session = async (app: typeof first.app) =>
      (await app.request('/api/v1/auth/session', { headers: { cookie } })).json();

    expect(await session(second.app)).toMatchObject({ authenticated: true, user_id: user.user_id });
    expect((await second.app.request('/api/v1/auth/logout', { method: 'POST', headers: { cookie } })).status).toBe(200);
    expect(await session(first.app)).toEqual({ authenticated: false });
  });
});

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { registerAuthRoutes } from '../../src/panel/http/routes/auth.js';
import { PanelAuthService } from '../../src/panel/auth/service.js';
import { createPanelFixture, stubMetaKernel, type PanelFixture } from '../extensions/support/panel-fixture.js';

const ADMIN_KEY = 'admin-key-0123456789';
const MEMBER_KEY = 'member-key-0123456789';
const UNKNOWN_KEY = 'unknown-key-0123456789';

let fixture: PanelFixture | undefined;
afterEach(() => {
  fixture?.cleanup();
  fixture = undefined;
  vi.unstubAllEnvs();
});

async function setup(settings: Record<string, string> = {}) {
  fixture = await createPanelFixture(settings);
  const { deps } = fixture;
  const invoke = stubMetaKernel(deps, (action, body) => {
    if (action !== 'auth/verify') return { code: 500, message: `unexpected ${action}` };
    const key = body.user_key;
    if (key === ADMIN_KEY) return { data: { valid: true, user: { user_id: 'usr-admin', user_type: 'system_admin' } } };
    if (key === MEMBER_KEY) return { data: { valid: true, user: { user_id: 'usr-member', user_type: 'user' } } };
    return { data: { valid: false } };
  });
  deps.auth = new PanelAuthService({
    config: deps.config.auth,
    instances: deps.instanceRegistry,
    metaKernel: deps.metaKernel,
    logger: deps.logger,
  });
  const api = new Hono();
  registerAuthRoutes(api, deps);
  const post = (path: string, body: unknown) =>
    api.request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  return { post, invoke };
}

function actionsCalled(invoke: ReturnType<typeof vi.fn>): string[] {
  return invoke.mock.calls.map((call) => call[0] as string);
}

describe('POST /auth/user-key/login', () => {
  it('signs in with the key of an admin account', async () => {
    const { post } = await setup();
    const res = await post('/auth/user-key/login', { instance_id: 'default', user_key: ADMIN_KEY });
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json).toMatchObject({ authenticated: true, user_id: 'usr-admin' });
    expect(json).not.toHaveProperty('created');
  });

  it('refuses the key of an existing non-admin account', async () => {
    const { post } = await setup();
    const res = await post('/auth/user-key/login', { instance_id: 'default', user_key: MEMBER_KEY });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 403, message: 'USER_KEY_ADMIN_ONLY' });
  });

  it('refuses an unknown key and never creates a user', async () => {
    const { post, invoke } = await setup();
    const res = await post('/auth/user-key/login', { instance_id: 'default', user_key: UNKNOWN_KEY });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ message: 'USER_KEY_ADMIN_ONLY' });
    expect(actionsCalled(invoke).every((action) => action === 'auth/verify')).toBe(true);
  });

  it('refuses a key that is too short before it calls Core', async () => {
    const { post, invoke } = await setup();
    const res = await post('/auth/user-key/login', { instance_id: 'default', user_key: 'short' });
    expect(res.status).toBe(400);
    expect(invoke).not.toHaveBeenCalled();
  });

  it('refuses every key when key sign-in is disabled', async () => {
    const { post } = await setup({ PANEL_AUTH_MODE: 'idp', PANEL_AUTH_IDP_ENABLED: 'true' });
    const res = await post('/auth/user-key/login', { instance_id: 'default', user_key: ADMIN_KEY });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ message: 'USER_KEY_LOGIN_DISABLED' });
  });

  it('limits repeated attempts from one client', async () => {
    const { post } = await setup();
    let last = 200;
    for (let i = 0; i < 31; i += 1) {
      last = (await post('/auth/user-key/login', { instance_id: 'default', user_key: UNKNOWN_KEY })).status;
    }
    expect(last).toBe(429);
  });
});

describe('POST /auth/user-key/preview', () => {
  it('shows an admin account', async () => {
    const { post } = await setup();
    const res = await post('/auth/user-key/preview', { instance_id: 'default', user_key: ADMIN_KEY });
    expect(await res.json()).toMatchObject({ exists: true, user_id: 'usr-admin', user_type: 'system_admin' });
  });

  it('reports a non-admin key like an unknown key, so it does not show which keys exist', async () => {
    const { post } = await setup();
    for (const key of [MEMBER_KEY, UNKNOWN_KEY]) {
      const res = await post('/auth/user-key/preview', { instance_id: 'default', user_key: key });
      expect(await res.json()).toEqual({ exists: false });
    }
  });
});

import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MetaEnvelope } from '../../src/panel/kernel/envelope.js';
import type { PanelDeps } from '../../src/panel/panel-deps.js';
import { registerMetaProxyRoutes } from '../../src/panel/http/routes/meta/proxy.js';

// team/create is System Admin only. The Panel must refuse a non-admin before the
// duplicate-name check, so the answer is 403 whether the name is taken or not.

const INSTANCE_ID = 'inst-test';
const CALLER_ID = 'usr-caller';
const EXISTING_NAME = 'team-existing';

function ok(data: unknown): MetaEnvelope<unknown> {
  return { code: 0, message: 'ok', request_id: 'req', data };
}

describe('team/create authorization in the Panel proxy', () => {
  let userType: string;
  let verifyEnvelope: MetaEnvelope<unknown> | null;
  let invoke: ReturnType<typeof vi.fn>;
  let app: Hono;

  beforeEach(() => {
    userType = 'normal';
    verifyEnvelope = null;
    invoke = vi.fn(async (action: string, body: Record<string, unknown>) => {
      switch (action) {
        case 'auth/verify':
          if (verifyEnvelope) return verifyEnvelope;
          return ok({ valid: true, user: { user_id: CALLER_ID, user_type: userType } });
        case 'team/list':
          return ok({
            items: body.name === EXISTING_NAME ? [{ team_id: 'team-1', name: EXISTING_NAME }] : [],
            total: body.name === EXISTING_NAME ? 1 : 0,
          });
        case 'team/create':
          return ok({ team_id: 'team-new', name: body.name });
        default:
          throw new Error(`unexpected action ${action}`);
      }
    });

    const deps = {
      config: { auth: { sessionCookieName: 'sid' } },
      logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
      instanceRegistry: {
        resolve: () => ({ instance_id: INSTANCE_ID, gateway_endpoint: 'http://core', api_key: 'k' }),
      },
      auth: { resolveSession: () => null },
      metaKernel: { invoke },
    } as unknown as PanelDeps;

    app = new Hono();
    registerMetaProxyRoutes(app, deps);
  });

  function createTeam(name: string): Promise<Response> {
    return Promise.resolve(
      app.request('/meta/team/create', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-tdai-service-id': INSTANCE_ID,
          'x-tdai-user-key': 'key-caller',
        },
        body: JSON.stringify({ name, owner_user_id: CALLER_ID }),
      }),
    );
  }

  it.each([EXISTING_NAME, 'team-fresh'])('returns 403 to a non-System Admin for name %s', async (name) => {
    const res = await createTeam(name);
    expect(res.status).toBe(403);
    const actions = invoke.mock.calls.map((call) => call[0]);
    expect(actions).not.toContain('team/list');
    expect(actions).not.toContain('team/create');
  });

  it('lets the System Admin create a team with a fresh name', async () => {
    userType = 'system_admin';
    const res = await createTeam('team-fresh');
    expect(res.status).toBe(200);
    expect(invoke.mock.calls.map((call) => call[0])).toContain('team/create');
  });

  it('still returns 409 to the System Admin for a duplicate name', async () => {
    userType = 'system_admin';
    const res = await createTeam(EXISTING_NAME);
    expect(res.status).toBe(409);
  });

  it('returns 401 for an invalid or revoked user key', async () => {
    verifyEnvelope = ok({ valid: false, user: null });
    const res = await createTeam(EXISTING_NAME);
    expect(res.status).toBe(401);
    const actions = invoke.mock.calls.map((call) => call[0]);
    expect(actions).not.toContain('team/list');
    expect(actions).not.toContain('team/create');
  });

  it('answers 503 CORE_UNAVAILABLE for a Core error from auth/verify, not 403', async () => {
    verifyEnvelope = { code: 503, message: 'core unavailable', request_id: 'req', data: {} };
    const res = await createTeam('team-fresh');
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ message: 'CORE_UNAVAILABLE' });
    const actions = invoke.mock.calls.map((call) => call[0]);
    expect(actions).not.toContain('team/create');
  });
});

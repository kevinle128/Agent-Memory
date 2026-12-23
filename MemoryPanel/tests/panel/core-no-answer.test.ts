/**
 * A 401 makes the web app sign the person out, so a Panel route answers 401 only for a key that Core
 * does not accept. When Core gives no answer about the key, the route answers 503 CORE_UNAVAILABLE.
 * The real Panel app and Core adapters run here; only `fetch` is replaced.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Hono } from 'hono';
import { createPanelFixture, type PanelFixture } from '../extensions/support/panel-fixture.js';

const KEY = 'member-key-0123456789';
const SYSTEM_ADMIN = 'system_admin';

type CoreState = 'up' | 'down' | 'fails' | 'refuses-panel' | 'no-user-row';

const envelope = (code: number, data: unknown = {}, message = code === 0 ? 'ok' : 'error') =>
  new Response(JSON.stringify({ code, message, data }), { status: code === 0 ? 200 : code });

/** A Core where the caller is an active user of no team, and every asset and agent is another user's. */
function fakeCore(state: () => CoreState) {
  return vi.fn(async (input: string, init?: { body?: string }) => {
    if (state() === 'down') throw new TypeError('fetch failed');
    if (state() === 'fails') return envelope(500, {}, 'internal error');
    // The gateway refuses the instance api_key of the Panel. This says nothing about the key of the person.
    if (state() === 'refuses-panel') return envelope(401, {}, 'Unauthorized: invalid token');
    const action = new URL(input).pathname.replace(/^\/v3\/meta\//, '');
    const body = JSON.parse(init?.body ?? '{}') as Record<string, unknown>;
    switch (action) {
      case 'auth/verify':
        if (body.user_key !== KEY) return envelope(0, { valid: false, user: null });
        if (state() === 'no-user-row') return envelope(0, { valid: true, user: null });
        return envelope(0, { valid: true, user: { user_id: 'usr-caller', user_type: 'normal' } });
      case 'team-member/get':
        return envelope(403, {}, 'permission_denied: not a member');
      case 'team/get':
        return envelope(0, { team_id: 'T', owner_user_id: 'usr-other' });
      case 'asset/get':
        return envelope(0, { asset_id: 'wiki-1', team_id: 'T', owner_user_id: 'usr-other' });
      case 'acl/check':
        return envelope(0, { allowed: true });
      case 'agent/get':
        return envelope(0, { agent_id: 'agt-1', team_id: 'T', owner_user_id: 'usr-other' });
      default:
        return envelope(404, {}, `unexpected ${action}`);
    }
  });
}

/** One route for each way the Panel checks the key. `refused` is the answer to a known user with no right. */
const ROUTES: Array<{ check: string; path: string; body: Record<string, unknown>; refused: string }> = [
  { check: 'team admin gate', path: '/processing-history/config', body: { team_id: 'T' }, refused: 'NOT_TEAM_ADMIN' },
  { check: 'team member gate', path: '/knowledge/wiki/list', body: { team_id: 'T' }, refused: 'NOT_TEAM_MEMBER' },
  { check: 'knowledge read gate', path: '/knowledge/wiki/get', body: { wiki_id: 'wiki-1' }, refused: 'NOT_TEAM_MEMBER' },
  { check: 'knowledge agent assets', path: '/knowledge/agent-fixed', body: { agent_id: 'agt-1' }, refused: 'NOT_TEAM_MEMBER' },
  { check: 'chat memory', path: '/chat-memory/set-agent-fixed', body: { agent_id: 'agt-1', team_id: 'T' }, refused: 'NOT_YOUR_AGENT' },
  { check: 'agent delete', path: '/agent/delete-cascade', body: { agent_id: 'agt-1' }, refused: 'NOT_YOUR_AGENT' },
  { check: 'default agent', path: '/meta/agent/ensure-default', body: { team_id: 'T' }, refused: 'NOT_TEAM_MEMBER' },
  { check: 'team create', path: '/meta/team/create', body: { name: 'new' }, refused: 'permission_denied' },
  { check: 'agent overview', path: '/agent-overview/bootstrap', body: { team_id: 'T' }, refused: 'NOT_TEAM_MEMBER' },
];

let fixture: PanelFixture;
let app: Hono;
let state: CoreState;

beforeEach(async () => {
  state = 'up';
  vi.stubGlobal('fetch', fakeCore(() => state));
  fixture = await createPanelFixture({
    PANEL_AUTH_IDP_WOA_ENABLED: '1',
    PANEL_AUTH_WOA_APP_TOKEN: '0123456789abcdef0123456789abcdef',
    PANEL_AUTH_WOA_APP_URL: 'http://panel.test',
    PANEL_AUTH_WOA_SAFE_MODE: '0',
    PANEL_AUTH_WOA_REQUIRE_SIGNATURE: '0',
  });
  const { buildPanelApp } = await import('../../src/panel/http/app.js');
  app = buildPanelApp(fixture.deps);
});

afterEach(() => {
  fixture.cleanup();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

async function post(path: string, body: unknown, key: string | null, headers: Record<string, string> = {}) {
  const res = await app.request(`/api/v1${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-tdai-service-id': 'default',
      ...(key ? { 'x-tdai-user-key': key } : {}),
      ...headers,
    },
    body: JSON.stringify(body),
  });
  const json = (await res.json()) as { code: number; message: string; request_id?: string };
  return { status: res.status, code: json.code, message: json.message, requestId: json.request_id, headers: res.headers };
}

const UNAVAILABLE = { status: 503, code: 503, message: 'CORE_UNAVAILABLE' };

describe.each(ROUTES)('$check ($path)', ({ path, body, refused }) => {
  it.each(['down', 'fails', 'refuses-panel'] as const)('answers 503 and no 401 when Core %s', async (core) => {
    state = core;
    const res = await post(path, body, KEY, { 'x-request-id': 'req-1' });
    expect(res).toMatchObject({ ...UNAVAILABLE, requestId: 'req-1' });
    expect(res.headers.get('x-request-id')).toBe('req-1');
  });

  it('answers 401 to a key that Core does not accept', async () => {
    expect(await post(path, body, 'revoked-key-0123456789')).toMatchObject({ status: 401, message: 'INVALID_USER_KEY' });
  });

  it('answers 400 to a request with no key, before it asks Core', async () => {
    expect(await post(path, body, null)).toMatchObject({ status: 400, message: 'MISSING_USER_KEY' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('keeps the refusal of a known user', async () => {
    expect(await post(path, body, KEY)).toMatchObject({ status: 403, message: refused });
  });
});

it('reads "valid, but no user" as no answer, not as a wrong key', async () => {
  state = 'no-user-row';
  expect(await post('/knowledge/wiki/list', { team_id: 'T' }, KEY)).toMatchObject(UNAVAILABLE);
});

describe('routes that already kept the person signed in', () => {
  it.each([
    ['/skill/list', { team_id: 'T' }],
    ['/meta/agent/get-default-template', { team_id: 'T' }],
  ])('%s still answers 502 AUTH_VERIFY_FAILED when Core is down', async (path, body) => {
    state = 'down';
    expect(await post(path, body, KEY)).toMatchObject({ status: 502, message: 'AUTH_VERIFY_FAILED' });
  });
});

describe('IdP account bind (/auth/idp/woa/bind)', () => {
  const bind = (key: string) => post('/auth/idp/woa/bind', {}, key, { staffid: '1001', staffname: 'person' });

  it.each(['down', 'fails', 'refuses-panel'] as const)('answers 503 and no 401 when Core %s', async (core) => {
    state = core;
    expect(await bind(KEY)).toMatchObject(UNAVAILABLE);
  });

  it('answers 401 to a key that Core does not accept', async () => {
    expect(await bind('revoked-key-0123456789')).toMatchObject({ status: 401, message: 'INVALID_USER_KEY' });
  });
});

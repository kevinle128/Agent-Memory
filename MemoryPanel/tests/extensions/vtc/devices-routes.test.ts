import { afterEach, describe, expect, it, vi } from 'vitest';
import { FAKE_API_KEY, createFakeCore, type FakeCore } from './fake-core.js';
import { buildVtcApp, cleanupVtcApps } from './vtc-fixtures.js';

afterEach(() => {
  vi.unstubAllEnvs();
  cleanupVtcApps();
});

type App = Awaited<ReturnType<typeof buildVtcApp>>;

interface Reply {
  status: number;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  body: { code: number; message: string; data: any };
}

const headersFor = (key: string) => ({ 'X-Tdai-Service-Id': 'default', 'X-Tdai-User-Key': key, 'content-type': 'application/json' });

async function post(app: App['app'], path: string, body: unknown, key: string | null): Promise<Reply> {
  const headers: Record<string, string> = { 'X-Tdai-Service-Id': 'default', 'content-type': 'application/json' };
  if (key) headers['X-Tdai-User-Key'] = key;
  const res = await app.request(`/api/v1/ext/vtc${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as Reply['body'] };
}

const NOW = Date.now();

/** What Core returns for one owner, with fields the browser must never get mixed in. */
function rowsFor(accountId: string, deviceId: string) {
  return {
    accounts: [
      {
        account: accountId, provider: 'claude', label: 'Work', email: 'a@x.com', enabled: true, disabled_reason: '',
        version: 3, access_expires_at: NOW + 3_600_000, state: 'fresh', needs_rotate: false, exhausted_until: 0,
        devices: [{ device_id: deviceId, tool: 'claude' }],
        // Not part of the contract: the Panel must not pass these on.
        blob: { claudeAiOauth: { accessToken: 'sk-ant-oat01-LEAK', refreshToken: 'sk-ant-ort01-LEAK' } },
        access_token: 'LEAK', refresh_token: 'LEAK', key_id: 'LEAK',
      },
      {
        account: `${accountId}-2`, provider: 'codex', label: '', email: 'b@x.com', enabled: false, disabled_reason: 'owner',
        version: 1, access_expires_at: NOW, state: 'needs_login', needs_rotate: true, exhausted_until: NOW + 7_200_000, devices: [],
      },
    ],
    devices: [
      { device_id: deviceId, name: 'laptop', os: 'darwin', last_seen_at: NOW, online: true, accounts: { claude: accountId }, key_value: 'LEAK' },
    ],
  };
}

function seed() {
  const core = createFakeCore();
  core.seedAdmin();
  const alice = core.seedUser({ username: 'alice' });
  const bob = core.seedUser({ username: 'bob' });
  core.seedDevices(alice.user_id, rowsFor('claude:a@x.com', 'key-alice-1'));
  core.seedDevices(bob.user_id, rowsFor('claude:bob@x.com', 'key-bob-1'));
  return { core, alice, bob };
}

const coreCalls = (core: FakeCore, action: string) => core.calls.filter((c) => c.action === action);

describe('Panel account page: overview', () => {
  it("returns the signed-in owner's accounts and devices, and acts for that owner only", async () => {
    const { core, alice } = seed();
    const { app } = await buildVtcApp({ core });
    const reply = await post(app, '/devices/overview', {}, alice.default_key_value);
    expect(reply.status).toBe(200);
    const { accounts, devices } = reply.body.data;
    expect(accounts.map((a: { account: string }) => a.account)).toEqual(['claude:a@x.com', 'claude:a@x.com-2']);
    expect(accounts[0]).toMatchObject({
      provider: 'claude', label: 'Work', email: 'a@x.com', enabled: true, version: 3, state: 'fresh',
      exhausted_until: 0, needs_login: false, devices: [{ device_id: 'key-alice-1', tool: 'claude' }],
    });
    expect(accounts[0].access_expires_at).toBeGreaterThan(NOW);
    expect(accounts[1]).toMatchObject({ enabled: false, state: 'needs_login', needs_login: true });
    expect(accounts[1].exhausted_until).toBeGreaterThan(NOW);
    expect(devices).toEqual([{ device_id: 'key-alice-1', name: 'laptop', os: 'darwin', last_seen_at: NOW, online: true, accounts: { claude: 'claude:a@x.com' } }]);
    // Core is asked as the system user, for this user only.
    const call = coreCalls(core, 'devices/overview')[0]!;
    expect(call.body).toEqual({ acting_user_id: alice.user_id });
    expect(call.userKey).toBe(FAKE_API_KEY);
  });

  it('never sends a token, a blob or a key value to the browser', async () => {
    const { core, alice } = seed();
    const { app } = await buildVtcApp({ core });
    const reply = await post(app, '/devices/overview', {}, alice.default_key_value);
    const text = JSON.stringify(reply.body);
    expect(text).not.toContain('LEAK');
    expect(text).not.toMatch(/sk-ant|blob|access_token|refresh_token|key_value|key_id/i);
    // Only the contract fields are present.
    expect(Object.keys(reply.body.data.accounts[0]).sort()).toEqual([
      'access_expires_at', 'account', 'devices', 'disabled_reason', 'email', 'enabled', 'exhausted_until', 'label', 'needs_login',
      'needs_rotate', 'provider', 'state', 'version',
    ]);
    expect(Object.keys(reply.body.data.devices[0]).sort()).toEqual(['accounts', 'device_id', 'last_seen_at', 'name', 'online', 'os']);
  });

  it('shows each user only their own rows', async () => {
    const { core, bob } = seed();
    const { app } = await buildVtcApp({ core });
    const reply = await post(app, '/devices/overview', {}, bob.default_key_value);
    expect(reply.body.data.accounts.map((a: { account: string }) => a.account)).toEqual(['claude:bob@x.com', 'claude:bob@x.com-2']);
    expect(JSON.stringify(reply.body)).not.toContain('key-alice-1');
  });

  it('requires a signed-in user', async () => {
    const { core } = seed();
    const { app } = await buildVtcApp({ core });
    expect((await post(app, '/devices/overview', {}, null)).status).toBe(401);
    expect((await post(app, '/devices/overview', {}, 'not-a-key')).status).toBe(401);
    expect(coreCalls(core, 'devices/overview')).toHaveLength(0);
  });

  it('answers 502 with a code only when Core cannot answer', async () => {
    const { core, alice } = seed();
    core.setDevicesDown(true);
    const { app } = await buildVtcApp({ core });
    const reply = await post(app, '/devices/overview', {}, alice.default_key_value);
    expect(reply.status).toBe(502);
    expect(reply.body.message).toBe('CORE_ERROR');
    expect(JSON.stringify(reply.body)).not.toContain('key table');
  });
});

describe('Panel account page: enable, disable and revoke', () => {
  it("enables and disables the owner's own account", async () => {
    const { core, alice } = seed();
    const { app } = await buildVtcApp({ core });
    const off = await post(app, '/devices/account', { account: 'claude:a@x.com', enabled: false }, alice.default_key_value);
    expect(off).toMatchObject({ status: 200, body: { code: 0, data: { account: 'claude:a@x.com', enabled: false } } });
    expect(coreCalls(core, 'devices/account')[0]!.body).toEqual({ acting_user_id: alice.user_id, account: 'claude:a@x.com', enabled: false });
    const on = await post(app, '/devices/account', { account: 'claude:a@x.com', enabled: true }, alice.default_key_value);
    expect(on.status).toBe(200);
  });

  it("refuses another user's account and a missing one, and a bad body", async () => {
    const { core, alice } = seed();
    const { app } = await buildVtcApp({ core });
    expect((await post(app, '/devices/account', { account: 'claude:bob@x.com', enabled: false }, alice.default_key_value)).status).toBe(403);
    expect((await post(app, '/devices/account', { account: 'claude:none@x.com', enabled: false }, alice.default_key_value)).status).toBe(404);
    expect((await post(app, '/devices/account', { account: 'claude:a@x.com' }, alice.default_key_value)).status).toBe(400);
    expect((await post(app, '/devices/account', { enabled: true }, alice.default_key_value)).status).toBe(400);
  });

  it("revokes the owner's own device, and refuses another user's", async () => {
    const { core, alice } = seed();
    const { app } = await buildVtcApp({ core });
    const mine = await post(app, '/devices/revoke', { device_id: 'key-alice-1' }, alice.default_key_value);
    expect(mine).toMatchObject({ status: 200, body: { code: 0, data: { revoked: true } } });
    expect(coreCalls(core, 'devices/revoke')[0]!.body).toEqual({ acting_user_id: alice.user_id, device_id: 'key-alice-1' });
    expect(core.deviceRowsOf(alice.user_id)!.devices).toEqual([]);
    expect((await post(app, '/devices/revoke', { device_id: 'key-bob-1' }, alice.default_key_value)).status).toBe(403);
    expect((await post(app, '/devices/revoke', { device_id: 'nope' }, alice.default_key_value)).status).toBe(404);
    expect((await post(app, '/devices/revoke', {}, alice.default_key_value)).status).toBe(400);
  });

  it('requires a signed-in user for every route', async () => {
    const { core } = seed();
    const { app } = await buildVtcApp({ core });
    for (const path of ['/devices/account', '/devices/revoke']) {
      expect((await post(app, path, { account: 'x', enabled: true, device_id: 'x' }, null)).status, path).toBe(401);
    }
    expect(core.calls.filter((c) => c.action.startsWith('devices/'))).toHaveLength(0);
    void headersFor;
  });
});

describe('Panel account page: feature status', () => {
  it('reports whether Core has device logins on', async () => {
    const { core, alice } = seed();
    const { app } = await buildVtcApp({ core });
    expect((await post(app, '/devices/status', {}, alice.default_key_value)).body.data).toEqual({ enabled: true });
    core.setDevicesEnabled(false);
    expect((await post(app, '/devices/status', {}, alice.default_key_value)).body.data).toEqual({ enabled: false });
  });

  it('reports off when Core cannot answer, and needs a signed-in user', async () => {
    const { core, alice } = seed();
    const { app } = await buildVtcApp({ core });
    core.setDevicesDown(true);
    expect((await post(app, '/devices/status', {}, alice.default_key_value)).body.data).toEqual({ enabled: false });
    expect((await post(app, '/devices/status', {}, null)).status).toBe(401);
  });
});

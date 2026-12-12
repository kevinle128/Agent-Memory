import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildVtcApp, cleanupVtcApps, writeExtensionFile } from './vtc-fixtures.js';
import { createFakeCore } from './fake-core.js';

const DAY_MS = 86_400_000;

afterEach(() => {
  vi.useRealTimers();
  cleanupVtcApps();
});

function dueDevice(input: { coreUserId: string; keyId: string; expiresAt: string }) {
  return {
    instanceId: 'default',
    coreUserId: input.coreUserId,
    installId: 'install-mac-01',
    keyId: input.keyId,
    deviceName: 'Mac',
    expiresAt: input.expiresAt,
    lastLoginAt: new Date().toISOString(),
  };
}

describe('vtc extension start', () => {
  it('does not renew or leave a sweep timer when system verify fails', async () => {
    const expiresAt = new Date(Date.now() + 30_000).toISOString();
    const { host, deps } = await buildVtcApp({
      apiKeyUserType: 'normal',
      prepare: (dir) => writeExtensionFile(dir, 'devices', {
        version: 1,
        devices: [dueDevice({ coreUserId: 'usr-due', keyId: 'key-due', expiresAt })],
      }),
    });
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    await host.start();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(host.records()[0]).toMatchObject({ status: 'degraded' });
    const paths = (deps.kernelHttp.postEnvelope as unknown as { mock: { calls: unknown[][] } }).mock.calls.map((call) => call[0]);
    expect(paths.filter((path) => String(path).includes('has-session'))).toEqual([]);
    await host.stop();
  });

  it('recovers a start that failed while Core was not ready and renews a due key', async () => {
    const core = createFakeCore();
    core.seedAdmin();
    const user = core.seedUser({ username: 'one' });
    const expiresAt = new Date(Date.now() + 45_000);
    const key = core.seedKey(user.user_id, { name: 'paseo:mac', expiresAt: expiresAt.toISOString() });
    core.addSession(user.user_id, new Date(expiresAt.getTime() - DAY_MS));
    const { host, app } = await buildVtcApp({
      core,
      prepare: (dir) => writeExtensionFile(dir, 'devices', {
        version: 1,
        devices: [dueDevice({ coreUserId: user.user_id, keyId: key.key_id, expiresAt: expiresAt.toISOString() })],
      }),
    });
    // The first verify fails like an unreachable Core. The next call works.
    core.failNext('auth/verify');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await host.start();
    expect(host.records()[0]).toMatchObject({ status: 'degraded' });
    const before = await (await app.request('/api/v1/extensions')).json();
    expect(before.extensions[0]).toMatchObject({ id: 'vtc', status: 'degraded' });
    await vi.advanceTimersByTimeAsync(5_000);
    vi.useRealTimers();
    await vi.waitFor(() => {
      const held = core.keysOf(user.user_id).find((item) => item.key_id === key.key_id);
      expect(held?.expires_at).toBe(new Date(expiresAt.getTime() + 7 * DAY_MS).toISOString());
    });
    const after = await (await app.request('/api/v1/extensions')).json();
    expect(after.extensions[0]).toMatchObject({ id: 'vtc', status: 'active' });
    await host.stop();
  });

  it('renews a due device key after a successful start', async () => {
    const core = createFakeCore();
    core.seedAdmin();
    const user = core.seedUser({ username: 'one' });
    const expiresAt = new Date(Date.now() + 45_000);
    const key = core.seedKey(user.user_id, { name: 'paseo:mac', expiresAt: expiresAt.toISOString() });
    core.addSession(user.user_id, new Date(expiresAt.getTime() - DAY_MS));
    const { host } = await buildVtcApp({
      core,
      prepare: (dir) => writeExtensionFile(dir, 'devices', {
        version: 1,
        devices: [dueDevice({ coreUserId: user.user_id, keyId: key.key_id, expiresAt: expiresAt.toISOString() })],
      }),
    });
    await host.start();
    await vi.waitFor(() => {
      const held = core.keysOf(user.user_id).find((item) => item.key_id === key.key_id);
      expect(held?.expires_at).toBe(new Date(expiresAt.getTime() + 7 * DAY_MS).toISOString());
    });
    const sessionCalls = core.calls.filter((call) => call.action === 'internal/user/has-session');
    expect(sessionCalls.length).toBeGreaterThan(0);
    expect(sessionCalls.every((call) => call.userKey === undefined)).toBe(true);
    expect(host.records()[0].status).toBe('active');
    await host.stop();
  });

  it('skips overlapping timer ticks while a renew sweep is still running', async () => {
    const core = createFakeCore();
    core.seedAdmin();
    const user = core.seedUser({ username: 'one' });
    const expiresAt = new Date(Date.now() + 45_000);
    const key = core.seedKey(user.user_id, { name: 'paseo:mac', expiresAt: expiresAt.toISOString() });
    core.addSession(user.user_id, new Date(expiresAt.getTime() - DAY_MS));
    const { host, deps } = await buildVtcApp({
      core,
      prepare: (dir) => writeExtensionFile(dir, 'devices', {
        version: 1,
        devices: [dueDevice({ coreUserId: user.user_id, keyId: key.key_id, expiresAt: expiresAt.toISOString() })],
      }),
    });

    let releaseSession!: () => void;
    const sessionGate = new Promise<void>((resolve) => {
      releaseSession = resolve;
    });
    const origPost = deps.kernelHttp.postEnvelope.bind(deps.kernelHttp);
    vi.spyOn(deps.kernelHttp, 'postEnvelope').mockImplementation(async (path, body, cred) => {
      if (path === '/v3/internal/meta/user/has-session') {
        await sessionGate;
      }
      return origPost(path, body, cred);
    });

    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    await host.start();
    // Advance two sweep intervals while the initial sweep is still blocked in has-session.
    await vi.advanceTimersByTimeAsync(120_000);
    const hasSessionCalls = (deps.kernelHttp.postEnvelope as unknown as { mock: { calls: unknown[][] } }).mock.calls.filter(
      (call) => call[0] === '/v3/internal/meta/user/has-session',
    );
    expect(hasSessionCalls).toHaveLength(1);

    releaseSession();
    await vi.waitFor(() => {
      const held = core.keysOf(user.user_id).find((item) => item.key_id === key.key_id);
      expect(held?.expires_at).toBe(new Date(expiresAt.getTime() + 7 * DAY_MS).toISOString());
    });
    await host.stop();
  });
});

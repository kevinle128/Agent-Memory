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
});

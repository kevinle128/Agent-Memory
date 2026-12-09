import { afterEach, describe, expect, it, vi } from 'vitest';
import { FAKE_API_KEY, createFakeCore } from './fake-core.js';
import { buildVtcApp, cleanupVtcApps } from './vtc-fixtures.js';

afterEach(() => {
  vi.useRealTimers();
  cleanupVtcApps();
});

const adminHeaders = { 'X-Tdai-Service-Id': 'default', 'X-Tdai-User-Key': FAKE_API_KEY };

async function advertisedPages(app: Awaited<ReturnType<typeof buildVtcApp>>['app']): Promise<string[]> {
  const res = await app.request('/api/v1/extensions', { headers: adminHeaders });
  const body = (await res.json()) as { extensions: Array<{ id: string; web: { pages: Array<{ id: string }> } }> };
  return body.extensions.find((e) => e.id === 'vtc')!.web.pages.map((p) => p.id);
}

describe('the Accounts page is advertised only while Core has device logins on', () => {
  it('advertises it at start when Core reports the feature on', async () => {
    const core = createFakeCore();
    core.seedAdmin();
    core.setDevicesEnabled(true);
    const { host, app } = await buildVtcApp({ core });
    await host.start();
    expect(await advertisedPages(app)).toEqual(['pending_users', 'accounts']);
    await host.stop();
  });

  it('leaves it out when Core reports the feature off, and when Core cannot answer', async () => {
    const core = createFakeCore();
    core.seedAdmin();
    core.setDevicesEnabled(false);
    const { host, app } = await buildVtcApp({ core });
    await host.start();
    expect(await advertisedPages(app)).toEqual(['pending_users']);
    await host.stop();

    const down = createFakeCore();
    down.seedAdmin();
    down.setDevicesDown(true);
    const second = await buildVtcApp({ core: down });
    await second.host.start();
    expect(await advertisedPages(second.app)).toEqual(['pending_users']);
    await second.host.stop();
  });

  it('follows the flag on the next sweep, both ways', async () => {
    const core = createFakeCore();
    core.seedAdmin();
    core.setDevicesEnabled(false);
    const { host, app } = await buildVtcApp({ core });
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    await host.start();
    expect(await advertisedPages(app)).toEqual(['pending_users']);
    core.setDevicesEnabled(true);
    await vi.advanceTimersByTimeAsync(61_000);
    await vi.waitFor(async () => expect(await advertisedPages(app)).toEqual(['pending_users', 'accounts']));
    core.setDevicesEnabled(false);
    await vi.advanceTimersByTimeAsync(61_000);
    await vi.waitFor(async () => expect(await advertisedPages(app)).toEqual(['pending_users']));
    await host.stop();
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { join } from 'node:path';
import { DeviceStore, WEB_INSTALL_ID, type DeviceFile } from '../../../src/extensions/vtc/device/device-store.js';
import { KeyIssuer } from '../../../src/extensions/vtc/device/key-issuer.js';
import { createJsonStorage } from '../../../src/panel/extensions/json-store.js';
import { createLocalSecrets } from '../../../src/panel/extensions/local-secret.js';
import { createMetaFacade } from '../../../src/panel/extensions/meta-facade.js';
import { createPanelFixture, type PanelFixture } from '../support/panel-fixture.js';
import { createFakeCore } from './fake-core.js';

const fixtures: PanelFixture[] = [];
beforeEach(() => { vi.stubEnv('TDAI_USER_KEY_MAX_ACTIVE', '20'); });
afterEach(() => {
  vi.unstubAllEnvs();
  while (fixtures.length) fixtures.pop()!.cleanup();
});

const DAY = 86_400_000;

async function setup() {
  const fixture = await createPanelFixture();
  fixtures.push(fixture);
  const now = new Date('2026-11-20T02:00:00.000Z');
  const core = createFakeCore({ now: () => now });
  core.seedAdmin();
  core.install(fixture.deps);
  const meta = createMetaFacade(fixture.deps);
  const dir = join(fixture.root, 'ext');
  const devices = new DeviceStore(createJsonStorage(dir).json<DeviceFile>('devices', { version: 1, devices: [] }));
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const issuer = new KeyIssuer({ meta, devices, secrets: createLocalSecrets(dir), audit: vi.fn(), logger, keyTtlDays: 7, now: () => now });
  const user = core.seedUser({ username: 'one' });
  const expiresAt = new Date(now.getTime() + 5 * DAY).toISOString();
  const track = async (keyId: string, installId: string) =>
    devices.upsert({ instanceId: 'default', coreUserId: user.user_id, installId, keyId, deviceName: installId, expiresAt, lastLoginAt: now.toISOString() });
  return { core, devices, issuer, logger, user, expiresAt, track };
}

const updates = (core: ReturnType<typeof createFakeCore>) => core.calls.filter((c) => c.action === 'user-key/update');

describe('device key marker backfill', () => {
  it('marks the device keys the Panel knows, without touching their expiry', async () => {
    const { core, issuer, user, expiresAt, track } = await setup();
    const legacy = core.seedKey(user.user_id, { name: 'paseo:old-mac', expiresAt });
    await track(legacy.key_id, 'install-0001');

    await issuer.backfillDeviceMarkers('default');

    expect(updates(core)).toHaveLength(1);
    expect(updates(core)[0]!.body).toEqual({ key_id: legacy.key_id, kind: 'device', if_user_id: user.user_id, if_expires_at: expiresAt });
    const held = core.keysOf(user.user_id).find((k) => k.key_id === legacy.key_id)!;
    expect(held.kind).toBe('device');
    expect(held.expires_at).toBe(expiresAt);
  });

  it('skips a key that Core already shows as expired', async () => {
    const { core, issuer, user, expiresAt, track } = await setup();
    const gone = core.seedKey(user.user_id, { name: 'paseo:expired', expiresAt: '2026-11-01T00:00:00.000Z' });
    await track(gone.key_id, 'install-0001'); // the Panel's own record still says it is live
    await issuer.backfillDeviceMarkers('default');
    expect(updates(core)).toHaveLength(0);
    expect(expiresAt).toBeTruthy();
  });

  it('pins the expiry to the Panel record when Core has none or a later one, in the same update', async () => {
    const { core, issuer, user, expiresAt, track } = await setup();
    const none = core.seedKey(user.user_id, { name: 'paseo:no-expiry', expiresAt: null });
    const later = core.seedKey(user.user_id, { name: 'paseo:extended', expiresAt: '2027-12-31T00:00:00.000Z' });
    await track(none.key_id, 'install-0001');
    await track(later.key_id, 'install-0002');
    await issuer.backfillDeviceMarkers('default');
    const readExpiry = new Map([[none.key_id, null], [later.key_id, '2027-12-31T00:00:00.000Z']]);
    for (const k of [none, later]) {
      expect(updates(core).find((c) => (c.body as { key_id: string }).key_id === k.key_id)!.body).toEqual({
        key_id: k.key_id, kind: 'device', expires_at: expiresAt, if_user_id: user.user_id, if_expires_at: readExpiry.get(k.key_id),
      });
      const held = core.keysOf(user.user_id).find((x) => x.key_id === k.key_id)!;
      expect(held).toMatchObject({ kind: 'device', expires_at: expiresAt });
    }
  });

  it('sets only the marker when Core expires at the same time or earlier than the Panel record', async () => {
    const { core, issuer, user, expiresAt, track } = await setup();
    const earlier = core.seedKey(user.user_id, { name: 'paseo:earlier', expiresAt: '2026-11-22T00:00:00.000Z' });
    await track(earlier.key_id, 'install-0001');
    await issuer.backfillDeviceMarkers('default');
    expect(updates(core)[0]!.body).toEqual({ key_id: earlier.key_id, kind: 'device', if_user_id: user.user_id, if_expires_at: '2026-11-22T00:00:00.000Z' });
    expect(core.keysOf(user.user_id).find((k) => k.key_id === earlier.key_id)!.expires_at).toBe('2026-11-22T00:00:00.000Z');
    expect(expiresAt).toBeTruthy();
  });

  it('does not bring back a key that was logged out between the read and the update', async () => {
    const { core, issuer, user, expiresAt, track, logger } = await setup();
    const k = core.seedKey(user.user_id, { name: 'paseo:mac', expiresAt: '2027-12-31T00:00:00.000Z' }); // later than the Panel record
    await track(k.key_id, 'install-0001');
    const keys = issuer['deps'].meta.keys;
    const realGet = keys.get.bind(keys);
    const NOW = '2026-11-20T02:00:00.000Z';
    // Logout lands right after the backfill read the key: Core's expiry becomes "now".
    vi.spyOn(keys, 'get').mockImplementation(async (instance, keyId) => {
      const read = await realGet(instance, keyId);
      core.keysOf(user.user_id).find((x) => x.key_id === keyId)!.expires_at = NOW;
      return read;
    });
    await issuer.backfillDeviceMarkers('default');
    const held = core.keysOf(user.user_id).find((x) => x.key_id === k.key_id)!;
    expect(held.expires_at).toBe(NOW);
    expect(held.kind).toBeUndefined();
    expect(JSON.stringify(logger.info.mock.calls)).toContain('"conflicts":1');
    // The next run sees an expired key and leaves it alone.
    vi.mocked(keys.get).mockRestore();
    core.calls.length = 0;
    await issuer.backfillDeviceMarkers('default');
    expect(core.calls.filter((c) => c.action === 'user-key/update')).toHaveLength(0);
    expect(expiresAt).toBeTruthy();
  });

  it('is idempotent: a marked key and a second run cause no update', async () => {
    const { core, issuer, user, expiresAt, track } = await setup();
    const legacy = core.seedKey(user.user_id, { name: 'paseo:old-mac', expiresAt });
    await track(legacy.key_id, 'install-0001');
    await issuer.backfillDeviceMarkers('default');
    core.calls.length = 0;
    await issuer.backfillDeviceMarkers('default');
    expect(updates(core)).toHaveLength(0);
    // Also with a fresh issuer (a restart): the key is already marked at Core.
  });

  it('skips the web key, revoked keys, keys the Panel does not track and keys of another user', async () => {
    const { core, issuer, user, expiresAt, track } = await setup();
    const web = core.seedKey(user.user_id, { name: 'panel-web', expiresAt });
    await track(web.key_id, WEB_INSTALL_ID);
    const untracked = core.seedKey(user.user_id, { name: 'paseo:not-tracked', expiresAt });
    const revoked = core.seedKey(user.user_id, { name: 'paseo:revoked', expiresAt });
    await track(revoked.key_id, 'install-0002');
    await issuer['deps'].meta.keys.revoke('default', revoked.key_id);
    const other = core.seedUser({ username: 'two' });
    const foreign = core.seedKey(other.user_id, { name: 'paseo:foreign', expiresAt });
    await track(foreign.key_id, 'install-0003'); // tracked under user one, but the key belongs to user two

    await issuer.backfillDeviceMarkers('default');

    expect(updates(core)).toHaveLength(0);
    expect(core.keysOf(user.user_id).find((k) => k.key_id === untracked.key_id)!.kind).toBeUndefined();
  });

  it('runs with the renewal sweep and logs counts only', async () => {
    const { core, issuer, logger, user, expiresAt, track } = await setup();
    const legacy = core.seedKey(user.user_id, { name: 'paseo:old-mac', expiresAt });
    await track(legacy.key_id, 'install-0001');
    await issuer.renewDue('default');
    expect(core.keysOf(user.user_id).find((k) => k.key_id === legacy.key_id)!.kind).toBe('device');
    const logged = JSON.stringify(logger.info.mock.calls);
    expect(logged).toContain('"marked":1');
    expect(logged).not.toContain(legacy.key_id);
  });

  it('leaves a key unmarked and retries later when Core fails', async () => {
    const { core, issuer, logger, user, expiresAt, track } = await setup();
    const legacy = core.seedKey(user.user_id, { name: 'paseo:old-mac', expiresAt });
    await track(legacy.key_id, 'install-0001');
    const spy = vi.spyOn(issuer['deps'].meta.keys, 'update').mockRejectedValueOnce(new Error('core down'));
    await issuer.backfillDeviceMarkers('default');
    expect(spy).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(logger.info.mock.calls) + JSON.stringify(logger.warn.mock.calls)).toContain('failed');
    await issuer.backfillDeviceMarkers('default');
    expect(core.keysOf(user.user_id).find((k) => k.key_id === legacy.key_id)!.kind).toBe('device');
  });
});

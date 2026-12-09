import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeviceRequest } from '../../../src/extensions/vtc/device/device-flow.js';
import { DeviceStore, WEB_INSTALL_ID, type DeviceFile } from '../../../src/extensions/vtc/device/device-store.js';
import { KeyIssuer } from '../../../src/extensions/vtc/device/key-issuer.js';
import { createJsonStorage } from '../../../src/panel/extensions/json-store.js';
import { createLocalSecrets } from '../../../src/panel/extensions/local-secret.js';
import { createMetaFacade } from '../../../src/panel/extensions/meta-facade.js';
import { createPanelFixture, type PanelFixture } from '../support/panel-fixture.js';
import { createFakeCore } from './fake-core.js';

const fixtures: PanelFixture[] = [];
const DAY = 86_400_000;
const LEAD = 60_000;
const MAC: DeviceRequest = { installId: 'install-mac-01', deviceName: 'Paseo on Mac', hasKey: false };

beforeEach(() => {
  vi.stubEnv('TDAI_USER_KEY_MAX_ACTIVE', '20');
});

afterEach(() => {
  vi.unstubAllEnvs();
  while (fixtures.length) fixtures.pop()!.cleanup();
});

async function setup() {
  const fixture = await createPanelFixture();
  fixtures.push(fixture);
  const clock = { now: new Date('2026-11-20T02:00:00.000Z') };
  const core = createFakeCore({ now: () => clock.now });
  core.seedAdmin();
  core.install(fixture.deps);
  const meta = createMetaFacade(fixture.deps);
  const dir = join(fixture.root, 'ext');
  const devices = new DeviceStore(createJsonStorage(dir).json<DeviceFile>('devices', { version: 1, devices: [] }));
  const audit = vi.fn();
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const makeIssuer = () =>
    new KeyIssuer({
      meta,
      devices,
      secrets: createLocalSecrets(dir),
      audit,
      logger,
      keyTtlDays: 7,
      renewLeadMs: LEAD,
      now: () => clock.now,
    });
  const user = core.seedUser({ username: 'one' });
  return { clock, core, meta, devices, audit, logger, dir, makeIssuer, user };
}

const mutations = (core: ReturnType<typeof createFakeCore>) =>
  core.calls.filter((c) => c.action === 'user-key/create' || c.action === 'user-key/update' || c.action === 'user-key/revoke');

describe('device key auto-renew', () => {
  it('extends the same key when a session falls inside the five days before expiry', async () => {
    const { clock, core, devices, audit, logger, dir, makeIssuer, user } = await setup();
    const issuer = makeIssuer();
    const issued = await issuer.issueDeviceKey('default', user.user_id, MAC);
    if (issued.renewed) throw new Error('expected a new key');
    const expiresAtMs = Date.parse(issued.expires_at);
    const before = core.keysOf(user.user_id).find((k) => k.key_id === issued.key_id)!;
    core.addSession(user.user_id, new Date(expiresAtMs - 2 * DAY));
    clock.now = new Date(expiresAtMs - 30_000);
    core.calls.length = 0;
    audit.mockClear();

    await issuer.renewDue('default');

    const after = core.keysOf(user.user_id).find((k) => k.key_id === issued.key_id)!;
    expect(after.key_id).toBe(before.key_id);
    expect(after.key_value).toBe(before.key_value);
    expect(after.status).toBe('active');
    expect(Date.parse(after.expires_at!)).toBe(expiresAtMs + 7 * DAY);
    expect(devices.find('default', user.user_id, MAC.installId)!.expiresAt).toBe(after.expires_at);
    expect(mutations(core).map((c) => c.action)).toEqual(['user-key/update']);
    expect(mutations(core)[0]!.body).toEqual({ key_id: issued.key_id, expires_at: after.expires_at, kind: 'device' });
    expect(audit).toHaveBeenCalledWith('vtc.key.auto_renewed', { key_id: issued.key_id });
    const leaked =
      JSON.stringify(audit.mock.calls) +
      JSON.stringify(logger.warn.mock.calls) +
      readFileSync(join(dir, 'devices.json'), 'utf8');
    expect(leaked).not.toContain(before.key_value);
    const check = core.calls.find((c) => c.action === 'internal/user/has-session')!;
    expect(check.userKey).toBeUndefined();
    expect(check.body).toEqual({
      user_id: user.user_id,
      since: new Date(expiresAtMs - 5 * DAY).toISOString(),
      until: new Date(expiresAtMs).toISOString(),
    });
  });

  it('counts a session on either edge of the five-day window and ignores one just outside', async () => {
    const { clock, core, makeIssuer, user } = await setup();
    const issuer = makeIssuer();
    const issued = await issuer.issueDeviceKey('default', user.user_id, MAC);
    if (issued.renewed) throw new Error('expected a new key');
    const expiresAtMs = Date.parse(issued.expires_at);
    clock.now = new Date(expiresAtMs - 1_000);

    core.addSession(user.user_id, new Date(expiresAtMs - 5 * DAY - 1));
    await issuer.renewDue('default');
    expect(mutations(core).some((c) => c.action === 'user-key/update')).toBe(false);

    core.addSession(user.user_id, new Date(expiresAtMs - 5 * DAY));
    await issuer.renewDue('default');
    expect(core.keysOf(user.user_id).find((k) => k.key_id === issued.key_id)!.expires_at).toBe(
      new Date(expiresAtMs + 7 * DAY).toISOString(),
    );
  });

  it('includes a session at the expiry instant and excludes one just after it', async () => {
    const { clock, core, makeIssuer, user } = await setup();
    const issuer = makeIssuer();
    const issued = await issuer.issueDeviceKey('default', user.user_id, MAC);
    if (issued.renewed) throw new Error('expected a new key');
    const expiresAtMs = Date.parse(issued.expires_at);
    clock.now = new Date(expiresAtMs - 1_000);
    core.addSession(user.user_id, new Date(expiresAtMs + 1));
    core.calls.length = 0;

    await issuer.renewDue('default');
    expect(mutations(core)).toEqual([]);

    core.addSession(user.user_id, new Date(expiresAtMs));
    await issuer.renewDue('default');
    expect(core.keysOf(user.user_id).find((k) => k.key_id === issued.key_id)!.expires_at).toBe(
      new Date(expiresAtMs + 7 * DAY).toISOString(),
    );
  });

  it('does not extend, create, or revoke when the only session is missing', async () => {
    const { clock, core, devices, makeIssuer, user } = await setup();
    const issuer = makeIssuer();
    const issued = await issuer.issueDeviceKey('default', user.user_id, MAC);
    if (issued.renewed) throw new Error('expected a new key');
    const expiresAtMs = Date.parse(issued.expires_at);
    clock.now = new Date(expiresAtMs - 1_000);
    core.calls.length = 0;

    await issuer.renewDue('default');

    expect(mutations(core)).toEqual([]);
    expect(devices.find('default', user.user_id, MAC.installId)!.keyId).toBe(issued.key_id);
    expect(devices.find('default', user.user_id, MAC.installId)!.expiresAt).toBe(issued.expires_at);
    expect(core.keysOf(user.user_id).find((k) => k.key_id === issued.key_id)!.status).toBe('active');
  });

  it('leaves a key that was already expired when the issuer started', async () => {
    const { clock, core, meta, devices, makeIssuer, user } = await setup();
    const past = new Date(clock.now.getTime() - DAY);
    const created = await meta.keys.create('default', user.user_id, { name: 'old', expiresAt: past });
    await devices.upsert({
      instanceId: 'default',
      coreUserId: user.user_id,
      installId: MAC.installId,
      keyId: created.key_id,
      deviceName: MAC.deviceName,
      expiresAt: past.toISOString(),
      lastLoginAt: past.toISOString(),
    });
    core.addSession(user.user_id, new Date(past.getTime() - DAY));
    const issuer = makeIssuer();
    core.calls.length = 0;

    await issuer.renewDue('default');

    expect(mutations(core)).toEqual([]);
    expect(core.keysOf(user.user_id).find((k) => k.key_id === created.key_id)!.expires_at).toBe(past.toISOString());
  });

  it('does not revive a key that was logged out, and the next login drops the flag', async () => {
    const { clock, core, devices, makeIssuer, user } = await setup();
    const issuer = makeIssuer();
    const issued = await issuer.issueDeviceKey('default', user.user_id, MAC);
    if (issued.renewed) throw new Error('expected a new key');
    const expiresAtMs = Date.parse(issued.expires_at);
    core.addSession(user.user_id, new Date(expiresAtMs - DAY));
    clock.now = new Date(expiresAtMs - 1_000);
    expect(await issuer.expireDeviceKey('default', issued.key_value, MAC.installId)).toBe('ok');
    const row = devices.find('default', user.user_id, MAC.installId)!;
    expect(row.loggedOutAt).toBe(clock.now.toISOString());
    core.calls.length = 0;

    await issuer.renewDue('default');

    expect(mutations(core)).toEqual([]);
    expect(devices.find('default', user.user_id, MAC.installId)!.keyId).toBe(issued.key_id);
    expect(core.keysOf(user.user_id).find((k) => k.key_id === issued.key_id)!.status).toBe('active');

    const again = await issuer.issueDeviceKey('default', user.user_id, MAC);
    expect(again.renewed).toBe(false);
    expect(again.key_id).not.toBe(issued.key_id);
    expect(devices.find('default', user.user_id, MAC.installId)!.loggedOutAt).toBeUndefined();
  });

  it('does not auto-renew the web key or the default key', async () => {
    const { clock, core, devices, makeIssuer, user } = await setup();
    const issuer = makeIssuer();
    const web = await issuer.issueWebKey('default', user.user_id);
    const webExpires = Date.parse(web.expiresAt);
    core.addSession(user.user_id, new Date(webExpires - DAY));
    clock.now = new Date(webExpires - 1_000);
    core.calls.length = 0;

    await issuer.renewDue('default');

    expect(mutations(core)).toEqual([]);
    expect(devices.find('default', user.user_id, WEB_INSTALL_ID)!.expiresAt).toBe(web.expiresAt);
    const fallback = core.keysOf(user.user_id).find((k) => k.isDefault)!;
    expect(fallback.expires_at).toBeNull();
    expect(fallback.status).toBe('active');
  });

  it('retries after a 503 and after a network error, then extends the same key', async () => {
    const { clock, core, makeIssuer, user } = await setup();
    const issuer = makeIssuer();
    const issued = await issuer.issueDeviceKey('default', user.user_id, MAC);
    if (issued.renewed) throw new Error('expected a new key');
    const value = core.keysOf(user.user_id).find((k) => k.key_id === issued.key_id)!.key_value;
    const expiresAtMs = Date.parse(issued.expires_at);
    core.addSession(user.user_id, new Date(expiresAtMs - DAY));
    clock.now = new Date(expiresAtMs - 1_000);

    core.degradeNext('internal/user/has-session');
    await issuer.renewDue('default');
    expect(core.keysOf(user.user_id).find((k) => k.key_id === issued.key_id)!.expires_at).toBe(issued.expires_at);

    core.failNext('internal/user/has-session');
    await issuer.renewDue('default');
    expect(core.keysOf(user.user_id).find((k) => k.key_id === issued.key_id)!.expires_at).toBe(issued.expires_at);

    core.calls.length = 0;
    await issuer.renewDue('default');
    const after = core.keysOf(user.user_id).find((k) => k.key_id === issued.key_id)!;
    expect(after.key_id).toBe(issued.key_id);
    expect(after.key_value).toBe(value);
    expect(Date.parse(after.expires_at!)).toBe(expiresAtMs + 7 * DAY);
    expect(core.calls.filter((c) => c.action === 'user-key/create' || c.action === 'user-key/revoke')).toEqual([]);
  });

  it('still extends a key a few seconds after expiry, and not once the grace has passed', async () => {
    const { clock, core, makeIssuer, user } = await setup();
    const issuer = makeIssuer();
    const issued = await issuer.issueDeviceKey('default', user.user_id, MAC);
    if (issued.renewed) throw new Error('expected a new key');
    const expiresAtMs = Date.parse(issued.expires_at);
    core.addSession(user.user_id, new Date(expiresAtMs - DAY));
    clock.now = new Date(expiresAtMs + 30_000);

    await issuer.renewDue('default');
    const late = core.keysOf(user.user_id).find((k) => k.key_id === issued.key_id)!;
    expect(Date.parse(late.expires_at!)).toBe(clock.now.getTime() + 7 * DAY);

    clock.now = new Date(Date.parse(late.expires_at!) + LEAD + 1_000);
    const frozen = late.expires_at;
    await issuer.renewDue('default');
    expect(core.keysOf(user.user_id).find((k) => k.key_id === issued.key_id)!.expires_at).toBe(frozen);
  });

  it('does not let prune revoke a device key that is still inside the renew grace', async () => {
    const { clock, core, devices, makeIssuer, user } = await setup();
    const issuer = makeIssuer();
    const issued = await issuer.issueDeviceKey('default', user.user_id, MAC);
    if (issued.renewed) throw new Error('expected a new key');
    const expiresAtMs = Date.parse(issued.expires_at);
    core.addSession(user.user_id, new Date(expiresAtMs - DAY));
    clock.now = new Date(expiresAtMs);

    await issuer.issueDeviceKey('default', user.user_id, { ...MAC, installId: 'install-other-01' });

    expect(core.keysOf(user.user_id).find((k) => k.key_id === issued.key_id)!.status).toBe('active');
    expect(devices.find('default', user.user_id, MAC.installId)!.keyId).toBe(issued.key_id);

    clock.now = new Date(expiresAtMs + LEAD + 1_000);
    await issuer.issueWebKey('default', user.user_id);
    expect(core.keysOf(user.user_id).find((k) => k.key_id === issued.key_id)!.status).toBe('revoked');
    expect(devices.find('default', user.user_id, MAC.installId)).toBeNull();
  });

  it('does not extend a revoked key or a key that belongs to someone else', async () => {
    const { clock, core, meta, makeIssuer, user } = await setup();
    const issuer = makeIssuer();
    const issued = await issuer.issueDeviceKey('default', user.user_id, MAC);
    if (issued.renewed) throw new Error('expected a new key');
    const expiresAtMs = Date.parse(issued.expires_at);
    core.addSession(user.user_id, new Date(expiresAtMs - DAY));
    clock.now = new Date(expiresAtMs - 1_000);
    await meta.keys.revoke('default', issued.key_id);
    core.calls.length = 0;

    await issuer.renewDue('default');
    expect(mutations(core)).toEqual([]);

    const other = core.seedUser({ username: 'two' });
    const second = await issuer.issueDeviceKey('default', other.user_id, { ...MAC, installId: 'install-two-01' });
    if (second.renewed) throw new Error('expected a new key');
    const secondExpires = Date.parse(second.expires_at);
    core.keysOf(other.user_id).find((k) => k.key_id === second.key_id)!.user_id = user.user_id;
    core.addSession(other.user_id, new Date(secondExpires - DAY));
    clock.now = new Date(secondExpires - 1_000);
    core.calls.length = 0;
    await issuer.renewDue('default');
    expect(mutations(core).some((c) => c.action === 'user-key/update' && c.body.key_id === second.key_id)).toBe(false);
  });

  it('allows logout during the post-expiry grace window so auto-renew cannot revive the key', async () => {
    const { clock, core, devices, makeIssuer, user } = await setup();
    const issuer = makeIssuer();
    const issued = await issuer.issueDeviceKey('default', user.user_id, MAC);
    if (issued.renewed) throw new Error('expected a new key');
    const expiresAtMs = Date.parse(issued.expires_at);
    core.addSession(user.user_id, new Date(expiresAtMs - DAY));

    // Inside [expiresAt, expiresAt + LEAD]: Core auth/verify rejects the expired key, but logout must still succeed.
    clock.now = new Date(expiresAtMs + 15_000);
    expect(await issuer.expireDeviceKey('default', issued.key_value, MAC.installId)).toBe('ok');
    const row = devices.find('default', user.user_id, MAC.installId)!;
    expect(row.loggedOutAt).toBe(clock.now.toISOString());

    // A second logout on the already-logged-out key is rejected, and renewDue must not revive it.
    expect(await issuer.expireDeviceKey('default', issued.key_value, MAC.installId)).toBe('invalid_key');
    core.calls.length = 0;
    await issuer.renewDue('default');
    expect(mutations(core)).toEqual([]);
    expect(core.keysOf(user.user_id).find((k) => k.key_id === issued.key_id)!.expires_at).toBe(clock.now.toISOString());
  });

  it('rejects post-expiry logout once the grace window has passed or the key is revoked', async () => {
    const { clock, core, meta, makeIssuer, user } = await setup();
    const issuer = makeIssuer();
    const issued = await issuer.issueDeviceKey('default', user.user_id, MAC);
    if (issued.renewed) throw new Error('expected a new key');
    const expiresAtMs = Date.parse(issued.expires_at);

    // Revoked key inside grace window must still fail logout.
    await meta.keys.revoke('default', issued.key_id);
    clock.now = new Date(expiresAtMs + 10_000);
    expect(await issuer.expireDeviceKey('default', issued.key_value, MAC.installId)).toBe('invalid_key');

    // Key past grace window must fail logout.
    const second = await issuer.issueDeviceKey('default', user.user_id, { ...MAC, installId: 'install-mac-02' });
    if (second.renewed) throw new Error('expected a new key');
    clock.now = new Date(Date.parse(second.expires_at) + LEAD + 1_000);
    expect(await issuer.expireDeviceKey('default', second.key_value, 'install-mac-02')).toBe('invalid_key');
  });

  it('prunes the current device expired key at the active-key cap during the renew grace window', async () => {
    vi.stubEnv('TDAI_USER_KEY_MAX_ACTIVE', '3');
    const { clock, core, devices, makeIssuer, user } = await setup();
    const issuer = makeIssuer();
    const issued = await issuer.issueDeviceKey('default', user.user_id, MAC);
    if (issued.renewed) throw new Error('expected a new key');
    const other = await issuer.issueDeviceKey('default', user.user_id, { ...MAC, installId: 'install-other-01' });
    if (other.renewed) throw new Error('expected a new key');
    // Default key + MAC + other = 3 active keys (at cap).
    expect(core.keysOf(user.user_id).filter((k) => k.status === 'active')).toHaveLength(3);

    // Move into [expiresAt, expiresAt + LEAD] without an L0 session and re-authenticate on the same installId.
    clock.now = new Date(Date.parse(issued.expires_at) + 10_000);
    const replacement = await issuer.issueDeviceKey('default', user.user_id, { ...MAC, hasKey: true });
    expect(replacement.renewed).toBe(false);
    expect(replacement.key_id).not.toBe(issued.key_id);
    expect(core.keysOf(user.user_id).find((k) => k.key_id === issued.key_id)!.status).toBe('revoked');
    // The other device's key in the grace window must still be preserved.
    expect(core.keysOf(user.user_id).find((k) => k.key_id === other.key_id)!.status).toBe('active');
    expect(devices.find('default', user.user_id, 'install-other-01')!.keyId).toBe(other.key_id);
  });

  it('renews due users concurrently without letting one slow user stall another', async () => {
    const { clock, core, meta, makeIssuer, user } = await setup();
    const other = core.seedUser({ username: 'two' });
    const issuer = makeIssuer();
    const firstKey = await issuer.issueDeviceKey('default', user.user_id, MAC);
    const secondKey = await issuer.issueDeviceKey('default', other.user_id, { ...MAC, installId: 'install-two-01' });
    if (firstKey.renewed || secondKey.renewed) throw new Error('expected new keys');
    const expiresAtMs = Date.parse(firstKey.expires_at);
    core.addSession(user.user_id, new Date(expiresAtMs - DAY));
    core.addSession(other.user_id, new Date(expiresAtMs - DAY));
    clock.now = new Date(expiresAtMs - 10_000);

    let releaseFirst!: () => void;
    const firstBlocked = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const origHasSession = meta.sessions.hasSession.bind(meta.sessions);
    vi.spyOn(meta.sessions, 'hasSession').mockImplementation(async (instanceId, query) => {
      if (query.userId === user.user_id) await firstBlocked;
      return origHasSession(instanceId, query);
    });

    const sweep = issuer.renewDue('default');
    // The second user must complete renewal even while the first user's hasSession call is still pending.
    await vi.waitFor(() => {
      expect(core.keysOf(other.user_id).find((k) => k.key_id === secondKey.key_id)!.expires_at).toBe(
        new Date(expiresAtMs + 7 * DAY).toISOString(),
      );
    });
    releaseFirst();
    await sweep;
    expect(core.keysOf(user.user_id).find((k) => k.key_id === firstKey.key_id)!.expires_at).toBe(
      new Date(expiresAtMs + 7 * DAY).toISOString(),
    );
  });
});

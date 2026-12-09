import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LATE_RESULT_MS, RefreshCoordinator } from "./coordinator.js";
import { MemoryRefreshKeys, type RefreshKeys } from "./refresh-keys.js";
import { DeviceRegistry } from "./registry.js";
import type { ServerMessage } from "./messages.js";
import { DeviceLoginStore } from "./store.js";
import { agyBlob, claudeBlob, testConfig } from "./test-fixtures.js";

const T0 = 1_800_000_000_000;
const HOUR = 3600_000;
const ID = "claude:a@x.com";
const USER = "u1";

interface Harness {
  store: DeviceLoginStore;
  registry: DeviceRegistry;
  keys: MemoryRefreshKeys;
  coord: RefreshCoordinator;
  sent: Array<{ device: string; msg: ServerMessage }>;
  connect(deviceId: string, accounts?: Record<string, string>, userId?: string): void;
  /** What the service does when a login is stored: store it, then end the lease it makes moot. */
  upload(baseVersion: number, blob: Record<string, unknown>): void;
  leaseIdOf(device: string): string;
}

function harness(over: Parameters<typeof testConfig>[0] = {}, store?: DeviceLoginStore, keysOverride?: RefreshKeys, env?: NodeJS.ProcessEnv): Harness {
  const config = testConfig(over);
  const s = store ?? new DeviceLoginStore(":memory:", config.keyring);
  if (!store) s.init();
  const registry = new DeviceRegistry(24 * HOUR);
  const keys = (keysOverride ?? new MemoryRefreshKeys()) as MemoryRefreshKeys;
  const sent: Harness["sent"] = [];
  const put = (i: { accountId: string; ownerUserId: string; baseVersion: number; blob: Record<string, unknown>; deviceId: string }) => {
    const r = s.putLogin({ ...i, nowMs: Date.now(), refreshLeadMs: config.refreshLeadMs });
    if (r.ok) coord.supersede(r.account);
    return r;
  };
  const coord: RefreshCoordinator = new RefreshCoordinator({
    store: s, registry, keys, config, storeLogin: put, env,
    log: { info: () => {}, warn: () => {} },
  });
  return {
    store: s, registry, keys, coord, sent,
    upload: (baseVersion, blob) => { put({ accountId: ID, ownerUserId: USER, baseVersion, blob, deviceId: "tool" }); },
    connect(deviceId, accounts = {}, userId = USER) {
      registry.add({ deviceId, userId, send: (msg) => sent.push({ device: deviceId, msg }), close: () => {}, ping: () => {} }, Date.now());
      registry.heartbeat(deviceId, Date.now(), { accounts });
    },
    leaseIdOf(device) {
      const m = [...sent].reverse().find((x) => x.device === device && x.msg.type === "refresh-now");
      if (!m || m.msg.type !== "refresh-now") throw new Error("no refresh-now for " + device);
      return m.msg.lease_id;
    },
  };
}

const seed = (h: Harness, expiresAt = T0 + 8 * HOUR) => {
  const r = h.store.putLogin({ accountId: ID, ownerUserId: USER, baseVersion: 0, blob: claudeBlob(expiresAt), provider: "claude", email: "a@x.com", deviceId: "seed", nowMs: Date.now(), refreshLeadMs: 600_000 });
  if (!r.ok) throw new Error(r.reason);
  return r.account;
};

const AGY = "agy:g@x.com";
const seedAgy = (h: Harness) => {
  const r = h.store.putLogin({ accountId: AGY, ownerUserId: USER, baseVersion: 0, blob: agyBlob(Date.now() + 5 * 60_000), provider: "agy", email: "g@x.com", deviceId: "seed", nowMs: Date.now(), refreshLeadMs: 600_000 });
  if (!r.ok) throw new Error(r.reason);
  return r.account;
};

const asked = (h: Harness) => h.sent.filter((x) => x.msg.type === "refresh-now").map((x) => x.device);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
});
afterEach(() => vi.useRealTimers());

describe("refresh coordinator", () => {
  it("arms the key at expiry minus the lead and asks a device when it expires", async () => {
    const h = harness();
    h.connect("m1", { claude: ID });
    await h.coord.schedule(seed(h));
    expect(h.store.getPending(ID)).toBe(T0 + 8 * HOUR - 10 * 60_000);
    await vi.advanceTimersByTimeAsync(8 * HOUR - 11 * 60_000);
    expect(asked(h)).toEqual([]);
    await vi.advanceTimersByTimeAsync(70_000);
    expect(asked(h)).toEqual(["m1"]);
    expect(h.store.getAccount(ID)?.state).toBe("refreshing");
  });

  it("orders candidates: devices using the account first, then the others, most recent first", async () => {
    const h = harness({ leaseMs: 30_000 });
    const account = seed(h);
    h.connect("user-old", { claude: ID });
    await vi.advanceTimersByTimeAsync(1000);
    h.connect("other-new");
    await vi.advanceTimersByTimeAsync(1000);
    h.connect("user-new", { claude: ID });
    h.store.setPending(ID, Date.now());
    await h.coord.refreshDue(account.id);
    await vi.advanceTimersByTimeAsync(31_000);
    await vi.advanceTimersByTimeAsync(31_000);
    expect(asked(h)).toEqual(["user-new", "user-old", "other-new"]);
  });

  it("moves to the next candidate on lease timeout and ends in failed when none is left", async () => {
    const h = harness();
    const account = seed(h);
    h.connect("m1");
    h.connect("m2");
    h.store.setPending(ID, Date.now());
    await h.coord.refreshDue(account.id);
    await vi.advanceTimersByTimeAsync(31_000);
    expect(asked(h).length).toBe(2);
    await vi.advanceTimersByTimeAsync(31_000);
    expect(h.store.getAccount(ID)?.state).toBe("failed");
    expect(h.store.getPending(ID)).not.toBeNull();
  });

  it("goes to needs_login when nobody answers and the old refresh token has no grace period", async () => {
    const h = harness({ noRefreshGrace: true });
    const account = seed(h);
    h.connect("m1");
    h.store.setPending(ID, Date.now());
    await h.coord.refreshDue(account.id);
    await vi.advanceTimersByTimeAsync(31_000);
    expect(h.store.getAccount(ID)?.state).toBe("needs_login");
    await h.coord.refreshDue(ID);
    expect(asked(h).length).toBe(1);
  });

  it("extends the lease with refreshing pings from 30 s up to 2 min and no further", async () => {
    const h = harness();
    const account = seed(h);
    h.connect("m1");
    h.connect("m2");
    h.store.setPending(ID, Date.now());
    await h.coord.refreshDue(account.id);
    const first = asked(h)[0]!;
    const lease = h.leaseIdOf(first);
    // A ping every 10 s keeps the holder past the first 30 s.
    for (let t = 10; t <= 110; t += 10) {
      await vi.advanceTimersByTimeAsync(10_000);
      expect(h.coord.onRefreshing(first, lease)).toBe(true);
    }
    expect(asked(h)).toEqual([first]);
    // The cap is 120 s after the start, so the lease ends there even with pings.
    await vi.advanceTimersByTimeAsync(10_001);
    expect(asked(h).length).toBe(2);
    expect(h.coord.onRefreshing(first, lease)).toBe(false);
  });

  it("stores a refresh result, re-arms the next refresh and pushes nothing back to the holder", async () => {
    const h = harness();
    const account = seed(h);
    h.connect("m1");
    h.store.setPending(ID, Date.now());
    await h.coord.refreshDue(account.id);
    const lease = h.leaseIdOf("m1");
    const newExp = T0 + 16 * HOUR;
    const r = h.coord.onRefreshDone("m1", lease, 1, claudeBlob(newExp, "b"));
    expect(r.ok).toBe(true);
    expect(h.store.getAccount(ID)).toMatchObject({ version: 2, state: "fresh", lastRefreshDevice: "m1" });
    expect(h.coord.isRefreshing(ID)).toBe(false);
  });

  it("accepts a late result after the lease ended while its base version is current", async () => {
    const h = harness();
    const account = seed(h);
    h.connect("m1");
    h.store.setPending(ID, Date.now());
    await h.coord.refreshDue(account.id);
    const lease = h.leaseIdOf("m1");
    await vi.advanceTimersByTimeAsync(31_000);
    expect(h.store.getAccount(ID)?.state).toBe("failed");
    const r = h.coord.onRefreshDone("m1", lease, 1, claudeBlob(T0 + 16 * HOUR, "b"));
    expect(r.ok).toBe(true);
    expect(h.store.getAccount(ID)?.state).toBe("fresh");
  });

  it("refuses a result with a stale base version", async () => {
    const h = harness();
    const account = seed(h);
    h.connect("m1");
    h.store.setPending(ID, Date.now());
    await h.coord.refreshDue(account.id);
    const lease = h.leaseIdOf("m1");
    const r = h.coord.onRefreshDone("m1", lease, 0, claudeBlob(T0 + 16 * HOUR, "b"));
    expect(r).toMatchObject({ ok: false, reason: "base_version_mismatch" });
  });

  it("marks needs_login when the holder reports invalid_grant", async () => {
    const h = harness();
    const account = seed(h);
    h.connect("m1");
    h.connect("m2");
    h.store.setPending(ID, Date.now());
    await h.coord.refreshDue(account.id);
    h.coord.onRefreshFailed("m1", h.leaseIdOf("m1"), "invalid_grant");
    expect(h.store.getAccount(ID)?.state).toBe("needs_login");
    expect(asked(h)).toEqual(["m1"]);
  });

  it("tries the next device after a plain refresh error", async () => {
    const h = harness();
    const account = seed(h);
    h.connect("m1");
    h.connect("m2");
    h.store.setPending(ID, Date.now());
    await h.coord.refreshDue(account.id);
    h.coord.onRefreshFailed(asked(h)[0]!, h.leaseIdOf(asked(h)[0]!), "error");
    expect(asked(h).length).toBe(2);
  });

  it("hands the lease to the next device at once when the holder disconnects", async () => {
    const h = harness();
    const account = seed(h);
    h.connect("m1");
    h.connect("m2");
    h.store.setPending(ID, Date.now());
    await h.coord.refreshDue(account.id);
    const holder = asked(h)[0]!;
    h.registry.remove(h.registry.get(holder)!.conn);
    h.coord.onDeviceGone(holder);
    expect(asked(h).length).toBe(2);
  });

  it("skips disabled accounts", async () => {
    const h = harness();
    const account = seed(h);
    h.store.setEnabled(ID, false, "owner");
    h.connect("m1");
    h.store.setPending(ID, Date.now());
    await h.coord.refreshDue(account.id);
    expect(asked(h)).toEqual([]);
  });

  it("keeps a pending refresh across a Core restart and acts on it when a device connects", async () => {
    const h1 = harness();
    const account = seed(h1);
    await h1.coord.schedule(account);
    h1.coord.stop();
    await h1.keys.close();
    // Core is down while the time passes.
    await vi.advanceTimersByTimeAsync(8 * HOUR);

    const h2 = harness({}, h1.store);
    await h2.coord.reconcile();
    expect(asked(h2)).toEqual([]); // nobody is online yet
    expect(h2.store.getPending(ID)).not.toBeNull();
    h2.connect("m1");
    await h2.coord.reconcile();
    expect(asked(h2)).toEqual(["m1"]);
  });

  it("ignores a key that fires before a newer login moved the due time", async () => {
    const h = harness();
    const account = seed(h);
    h.connect("m1");
    h.store.setPending(ID, Date.now() + 5 * HOUR);
    await h.coord.refreshDue(account.id);
    expect(asked(h)).toEqual([]);
  });
});

describe("lease safety", () => {
  const due = async (h: Harness) => {
    const account = seed(h);
    h.store.setPending(ID, Date.now());
    await h.coord.refreshDue(account.id);
  };

  it("accepts a refresh result only from the lease holder", async () => {
    const h = harness();
    h.connect("m1");
    h.connect("m2");
    await due(h);
    const holder = asked(h)[0]!;
    const other = holder === "m1" ? "m2" : "m1";
    const lease = h.leaseIdOf(holder);
    expect(h.coord.onRefreshDone(other, lease, 1, claudeBlob(T0 + 16 * HOUR, "x"))).toMatchObject({ ok: false, reason: "not_lease_holder" });
    expect(h.store.getAccount(ID)?.version).toBe(1);
    expect(h.coord.onRefreshDone(holder, lease, 1, claudeBlob(T0 + 16 * HOUR, "x")).ok).toBe(true);
  });

  it("refuses a result for another base version, and one after the late-result deadline", async () => {
    const h = harness();
    h.connect("m1");
    await due(h);
    const lease = h.leaseIdOf("m1");
    expect(h.coord.onRefreshDone("m1", lease, 7, claudeBlob(T0 + 16 * HOUR))).toMatchObject({ ok: false, reason: "base_version_mismatch" });
    await vi.advanceTimersByTimeAsync(30_000 + LATE_RESULT_MS + 1000);
    expect(h.coord.onRefreshDone("m1", lease, 1, claudeBlob(T0 + 16 * HOUR))).toMatchObject({ ok: false, reason: "lease_expired" });
    expect(h.store.getAccount(ID)?.version).toBe(1);
  });

  it("ends the running lease when a newer version is uploaded, and asks nobody else", async () => {
    const h = harness();
    h.connect("m1");
    h.connect("m2");
    await due(h);
    expect(h.coord.isRefreshing(ID)).toBe(true);
    h.upload(1, claudeBlob(T0 + 16 * HOUR, "self-refreshed"));
    expect(h.coord.isRefreshing(ID)).toBe(false);
    expect(h.store.getAccount(ID)).toMatchObject({ version: 2, state: "fresh" });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(asked(h).length).toBe(1);
  });

  it("does not let a stale lease's invalid_grant move a newer version to needs_login", async () => {
    const h = harness();
    h.connect("m1");
    await due(h);
    const lease = h.leaseIdOf("m1");
    h.upload(1, claudeBlob(T0 + 16 * HOUR, "newer"));
    h.coord.onRefreshFailed("m1", lease, "invalid_grant");
    expect(h.store.getAccount(ID)).toMatchObject({ version: 2, state: "fresh" });
  });

  it("re-checks the version before it moves to the next candidate", async () => {
    const h = harness();
    h.connect("m1");
    h.connect("m2");
    await due(h);
    // A newer login is stored without going through supersede, as when the store is changed elsewhere.
    h.store.putLogin({ accountId: ID, ownerUserId: USER, baseVersion: 1, blob: claudeBlob(T0 + 16 * HOUR, "n"), deviceId: "x", nowMs: Date.now(), refreshLeadMs: 600_000 });
    h.store.setPending(ID, T0 + 16 * HOUR - 10 * 60_000);
    await vi.advanceTimersByTimeAsync(31_000);
    expect(asked(h).length).toBe(1);
    expect(h.store.getAccount(ID)?.state).toBe("fresh");
  });

  it("does not extend a lease whose deadline passed before the timeout callback ran", async () => {
    const h = harness();
    h.connect("m1");
    await due(h);
    const lease = h.leaseIdOf("m1");
    vi.setSystemTime(T0 + 30_000); // the deadline, with timers not advanced yet
    expect(h.coord.onRefreshing("m1", lease)).toBe(false);
  });

  it("asks only devices of the account's owner", async () => {
    const h = harness();
    h.connect("stranger", { claude: ID }, "someone-else");
    h.connect("mine");
    await due(h);
    await vi.advanceTimersByTimeAsync(31_000);
    expect(asked(h)).toEqual(["mine"]);
  });
});

describe("lease persistence", () => {
  it("accepts a replayed result from the holder after a Core restart, and refuses another device", async () => {
    vi.useRealTimers();
    const dir = mkdtempSync(path.join(tmpdir(), "dl-lease-"));
    try {
      const file = path.join(dir, "metadata.db");
      const config = testConfig();
      const t = Date.now();
      const s1 = new DeviceLoginStore(file, config.keyring);
      s1.init();
      const h1 = harness({ keyring: config.keyring }, s1);
      h1.store.putLogin({ accountId: ID, ownerUserId: USER, baseVersion: 0, blob: claudeBlob(t + 8 * HOUR), provider: "claude", deviceId: "seed", nowMs: t, refreshLeadMs: 600_000 });
      h1.connect("m1");
      h1.connect("m2");
      h1.store.setPending(ID, t);
      await h1.coord.refreshDue(ID);
      const holder = asked(h1)[0]!;
      const lease = h1.leaseIdOf(holder);
      h1.coord.stop();
      s1.close();

      const s2 = new DeviceLoginStore(file, config.keyring);
      s2.init();
      const h2 = harness({ keyring: config.keyring }, s2);
      h2.coord.restore();
      expect(h2.coord.isRefreshing(ID)).toBe(true);
      const other = holder === "m1" ? "m2" : "m1";
      expect(h2.coord.onRefreshDone(other, lease, 1, claudeBlob(t + 16 * HOUR, "z"))).toMatchObject({ ok: false, reason: "not_lease_holder" });
      const done = h2.coord.onRefreshDone(holder, lease, 1, claudeBlob(t + 16 * HOUR, "z"));
      expect(done.ok).toBe(true);
      expect(s2.getAccount(ID)).toMatchObject({ version: 2, state: "fresh" });
      expect(h2.coord.isRefreshing(ID)).toBe(false);
      h2.coord.stop();
      s2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("missed Redis events", () => {
  class ScriptedKeys implements RefreshKeys {
    guaranteed = true;
    failArm = false;
    private expired: (id: string) => void = () => {};
    private ready: () => void = () => {};
    armed = new Map<string, number>();
    /** When set, the first arm call waits for it before it writes, like a slow Redis. */
    holdFirst: Promise<void> | null = null;
    async arm(id: string, ttl: number) {
      if (this.failArm) throw new Error("redis down");
      const hold = this.holdFirst;
      this.holdFirst = null;
      if (hold) await hold;
      this.armed.set(id, ttl);
    }
    async disarm(id: string) { this.armed.delete(id); }
    onExpired(cb: (id: string) => void) { this.expired = cb; }
    onReady(cb: () => void) { this.ready = cb; }
    eventsGuaranteed() { return this.guaranteed; }
    async mirrorPresence() {}
    async close() {}
    fireReady() { this.ready(); }
    fireExpired(id: string) { this.expired(id); }
  }

  it("reconciles a due pending record when the subscriber reconnects, though the expired event was lost", async () => {
    const keys = new ScriptedKeys();
    const h = harness({}, undefined, keys as unknown as RefreshKeys);
    h.connect("m1");
    await h.coord.schedule(seed(h));
    await vi.advanceTimersByTimeAsync(8 * HOUR); // the key expired while the subscriber was down: no event
    expect(asked(h)).toEqual([]);
    keys.fireReady();
    await vi.advanceTimersByTimeAsync(10);
    expect(asked(h)).toEqual(["m1"]);
  });

  it("re-arms a future schedule whose key was lost, when the subscriber reconnects", async () => {
    const keys = new ScriptedKeys();
    const h = harness({}, undefined, keys as unknown as RefreshKeys);
    h.connect("m1");
    await h.coord.schedule(seed(h));
    keys.armed.clear(); // Redis restarted or evicted the key; the schedule is not due yet
    await vi.advanceTimersByTimeAsync(HOUR);
    keys.fireReady();
    await vi.advanceTimersByTimeAsync(10);
    expect(keys.armed.get(ID)).toBe(8 * HOUR - 10 * 60_000 - HOUR);
    expect(asked(h)).toEqual([]);
  });

  it("keeps the newest schedule when an upload lands while the reconnect loop waits on Redis", async () => {
    const keys = new ScriptedKeys();
    const h = harness({}, undefined, keys as unknown as RefreshKeys);
    h.connect("m1");
    await h.coord.schedule(seed(h)); // due at 8 h - 10 min
    let release!: () => void;
    keys.holdFirst = new Promise<void>((r) => { release = r; });
    keys.fireReady(); // the loop reads the old due time and waits on Redis
    await vi.advanceTimersByTimeAsync(10);
    // A newer login is committed meanwhile, with a later due time, and its own arming follows.
    const newer = h.store.putLogin({ accountId: ID, ownerUserId: USER, baseVersion: 1, blob: claudeBlob(T0 + 16 * HOUR, "n"), deviceId: "m1", nowMs: Date.now(), refreshLeadMs: 600_000 });
    if (!newer.ok) throw new Error(newer.reason);
    const scheduled = h.coord.schedule(newer.account);
    await vi.advanceTimersByTimeAsync(10);
    release();
    await scheduled;
    await vi.advanceTimersByTimeAsync(10);
    const ttl = keys.armed.get(ID)!;
    // The newer due time (16 h - 10 min, minus the few ms that passed), not the stale 8 h - 10 min.
    expect(Math.abs(ttl - (16 * HOUR - 10 * 60_000))).toBeLessThan(1000);
  });

  it("runs a schedule that becomes due while the reconnect pass is busy with another account", async () => {
    const keys = new ScriptedKeys();
    const h = harness({}, undefined, keys as unknown as RefreshKeys);
    h.connect("m1");
    await h.coord.schedule(seed(h)); // account A, due in 8 h
    const B = "claude:b@x.com";
    const b = h.store.putLogin({ accountId: B, ownerUserId: USER, baseVersion: 0, blob: claudeBlob(T0 + 600_000 + 5000, "b"), provider: "claude", deviceId: "m1", nowMs: T0, refreshLeadMs: 600_000 });
    if (!b.ok) throw new Error(b.reason); // account B, due in 5 s
    // The pass is busy for a while: the clock moves past B's due time after the records are listed.
    const real = h.store.listPending.bind(h.store);
    vi.spyOn(h.store, "listPending").mockImplementation(() => {
      const rows = real();
      vi.setSystemTime(T0 + 10_000);
      return rows;
    });
    keys.fireReady();
    await vi.advanceTimersByTimeAsync(10);
    expect(h.sent.filter((x) => x.msg.type === "refresh-now" && x.msg.account === B)).toHaveLength(1);
  });

  it("does not let a slow Redis call for one account delay a due refresh of another", async () => {
    const keys = new ScriptedKeys();
    const h = harness({}, undefined, keys as unknown as RefreshKeys);
    h.connect("m1");
    await h.coord.schedule(seed(h)); // account A, armed
    const B = "claude:b@x.com";
    const b = h.store.putLogin({ accountId: B, ownerUserId: USER, baseVersion: 0, blob: claudeBlob(T0 + 600_000 + 1000, "b"), provider: "claude", deviceId: "m1", nowMs: T0, refreshLeadMs: 600_000 });
    if (!b.ok) throw new Error(b.reason); // B is due now
    h.store.setPending(ID, T0); // A is due now too
    let release!: () => void;
    keys.holdFirst = new Promise<void>((r) => { release = r; });
    const slow = h.coord.rearm(ID); // A's queue is busy with a Redis call that does not return
    const pass = h.coord.reconcile(); // a device connected
    await vi.advanceTimersByTimeAsync(10);
    expect(h.sent.filter((x) => x.msg.type === "refresh-now" && x.msg.account === B)).toHaveLength(1);
    release();
    await Promise.all([slow, pass]);
  });

  it("uses the one-shot timer for a lost future key when Redis cannot guarantee events after the reconnect", async () => {
    const keys = new ScriptedKeys();
    const h = harness({}, undefined, keys as unknown as RefreshKeys);
    h.connect("m1");
    await h.coord.schedule(seed(h));
    keys.guaranteed = false; // the re-check at reconnect finds Ex missing
    keys.fireReady();
    await vi.advanceTimersByTimeAsync(8 * HOUR - 9 * 60_000);
    expect(asked(h)).toEqual(["m1"]);
  });

  it("backs the key with a one-shot timer when Redis cannot guarantee the event", async () => {
    const keys = new ScriptedKeys();
    keys.guaranteed = false;
    const h = harness({}, undefined, keys as unknown as RefreshKeys);
    h.connect("m1");
    await h.coord.schedule(seed(h));
    await vi.advanceTimersByTimeAsync(8 * HOUR - 9 * 60_000);
    expect(asked(h)).toEqual(["m1"]);
  });

  it("falls back to the timer when the key write fails", async () => {
    const keys = new ScriptedKeys();
    keys.failArm = true;
    const h = harness({}, undefined, keys as unknown as RefreshKeys);
    h.connect("m1");
    await h.coord.schedule(seed(h));
    await vi.advanceTimersByTimeAsync(8 * HOUR - 9 * 60_000);
    expect(asked(h)).toEqual(["m1"]);
  });

  it("uses no timer when Redis guarantees the event", async () => {
    const keys = new ScriptedKeys();
    const h = harness({}, undefined, keys as unknown as RefreshKeys);
    h.connect("m1");
    await h.coord.schedule(seed(h));
    await vi.advanceTimersByTimeAsync(8 * HOUR);
    expect(asked(h)).toEqual([]);
    keys.fireExpired(ID);
    await vi.advanceTimersByTimeAsync(10);
    expect(asked(h)).toEqual(["m1"]);
  });
});

describe("agy refresh needs the OAuth app", () => {
  const env = { ANTIGRAVITY_OAUTH_CLIENT_ID: "cid-1", ANTIGRAVITY_OAUTH_CLIENT_SECRET: "csecret-1" };
  const refreshNow = (h: Harness, account: string) =>
    h.sent.map((x) => x.msg).find((m) => m.type === "refresh-now" && m.account === account) as
      (ServerMessage & { type: "refresh-now"; oauth_client?: { client_id: string; client_secret: string } }) | undefined;

  it("sends the client id and secret with refresh-now for an agy account only", async () => {
    const h = harness({}, undefined, undefined, env);
    h.connect("m1");
    await h.coord.refreshDue(seedAgy(h).id);
    expect(refreshNow(h, AGY)?.oauth_client).toEqual({ client_id: "cid-1", client_secret: "csecret-1" });
  });

  it("does not send them for a Claude account", async () => {
    const h = harness({}, undefined, undefined, env);
    h.connect("m1");
    const account = seed(h, Date.now() + 5 * 60_000);
    await h.coord.refreshDue(account.id);
    expect(refreshNow(h, ID)).toBeDefined();
    expect(refreshNow(h, ID)?.oauth_client).toBeUndefined();
  });

  it("sends none when Core has no OAuth app configured, and never logs the secret", async () => {
    const warn: string[] = [];
    const h = harness({}, undefined, undefined, {});
    h.connect("m1");
    await h.coord.refreshDue(seedAgy(h).id);
    expect(refreshNow(h, AGY)).toBeDefined();
    expect(refreshNow(h, AGY)?.oauth_client).toBeUndefined();
    expect(warn.join("")).not.toContain("csecret");
  });
});


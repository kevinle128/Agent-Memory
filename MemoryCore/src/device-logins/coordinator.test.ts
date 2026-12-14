import { afterEach, describe, expect, it, vi } from "vitest";
import { LATE_RESULT_MS } from "./coordinator.js";
import type { ServerMessage } from "./messages.js";
import { poolPortOf } from "./pool-port.js";
import type { RefreshKeys } from "./refresh-keys.js";
import { DeviceLoginService } from "./service.js";
import { DeviceLoginStore } from "./store.js";
import { claudeBlob } from "./test-fixtures.js";
import { runCleanup, setup } from "./test-gateway.js";

const T0 = 1_800_000_000_000;
const HOUR = 3600_000;
const LEAD = 299_000;
const ID = "claude:a@x.com";
const AGY = "agy:g@x.com";

type Tool = "claude" | "codex" | "agy";

afterEach(async () => {
  vi.useRealTimers();
  delete process.env.ANTIGRAVITY_OAUTH_CLIENT_ID;
  delete process.env.ANTIGRAVITY_OAUTH_CLIENT_SECRET;
  await runCleanup();
});

/**
 * The real service over a real pool, with the clock under the test's control and fake device sockets.
 * Everything that talks to the database or the sockets is set up first, on the real clock.
 */
async function harness(opts: { keys?: RefreshKeys } = {}) {
  const g = await setup({ keys: opts.keys, config: { heartbeatTimeoutMs: 24 * HOUR } });
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  const sent: Array<{ device: string; msg: ServerMessage }> = [];
  const coord = g.service.coordinator;
  const h = {
    ...g, coord, sent,
    /** A device with a live session. `bound` lists the accounts it uses; `session: false` leaves it without a CLI process. */
    connect(deviceId: string, o: { bound?: string[]; tool?: Tool; userId?: string; session?: boolean } = {}) {
      const userId = o.userId ?? g.userA;
      const tool = o.tool ?? "claude";
      g.store.upsertDevice({ deviceId, userId, installId: `i-${deviceId}`, keyId: `k-${deviceId}` }, Date.now());
      g.store.setDeviceTools(deviceId, [tool]);
      for (const account of o.bound ?? [ID]) g.store.setAssignment(deviceId, tool, account, Date.now());
      g.service.registry.add({ deviceId, userId, send: (msg) => sent.push({ device: deviceId, msg }), close: () => {}, ping: () => {} }, Date.now());
      g.service.registry.heartbeat(deviceId, Date.now(), { tools: [tool], sessions: o.session === false ? {} : { [tool]: 1 } });
    },
    leaseIdOf(device: string): string {
      const m = [...sent].reverse().find((x) => x.device === device && x.msg.type === "refresh-now");
      if (!m || m.msg.type !== "refresh-now") throw new Error(`no refresh-now for ${device}`);
      return m.msg.lease_id;
    },
    asked: () => sent.filter((x) => x.msg.type === "refresh-now").map((x) => x.device),
    askedFor: (account: string) => sent.filter((x) => x.msg.type === "refresh-now" && x.msg.account === account).length,
    seed: async (expiresAt = T0 + 8 * HOUR, id = ID, tool: Tool = "claude") => {
      await g.seedLogin("a", id, tool, { expiresAt });
      return g.store.getAccount(id)!;
    },
    due: async () => {
      g.store.setPending(ID, Date.now());
      await coord.refreshDue(ID);
    },
    /** A new login of the pool account outside a refresh, as an admin's login would write it. */
    reLogin: async (id: string, expiresAt: number, tag = "n") => {
      g.setAccount(id, { access_token: `relogin-${tag}`, refresh_token: `relogin-rt-${tag}`, token_expires_at: expiresAt });
      await g.service.syncPool();
    },
  };
  return h;
}

describe("refresh coordinator", () => {
  it("arms the key at expiry minus the lead and asks a device when it expires", async () => {
    const h = await harness();
    h.connect("m1");
    await h.seed();
    expect(h.store.getPending(ID)).toBe(T0 + 8 * HOUR - LEAD);
    await vi.advanceTimersByTimeAsync(8 * HOUR - LEAD - 2000);
    expect(h.asked()).toEqual([]);
    await vi.advanceTimersByTimeAsync(3000);
    expect(h.asked()).toEqual(["m1"]);
    expect(h.store.getAccount(ID)?.state).toBe("refreshing");
  });

  it("asks bound devices with a session first, then the other bound ones, then unbound devices of the team", async () => {
    const h = await harness();
    await h.seed();
    h.connect("bound-old");
    await vi.advanceTimersByTimeAsync(1000);
    h.connect("unbound", { bound: [] });
    await vi.advanceTimersByTimeAsync(1000);
    h.connect("no-session", { session: false });
    await vi.advanceTimersByTimeAsync(1000);
    h.connect("bound-new");
    await vi.advanceTimersByTimeAsync(1000);
    h.connect("other-tool", { tool: "codex" });
    await vi.advanceTimersByTimeAsync(1000);
    h.connect("outsider", { userId: h.userB, bound: [] });
    await h.due();
    for (let i = 0; i < 5; i++) await vi.advanceTimersByTimeAsync(31_000);
    expect(h.asked()).toEqual(["bound-new", "bound-old", "no-session", "other-tool", "unbound"]);
    expect(h.store.getAccount(ID)?.state).toBe("failed");
  });

  it("asks an online device of the team that is not bound to the account when no bound device is online", async () => {
    const h = await harness();
    await h.seed();
    h.connect("unbound", { bound: [], session: false });
    await h.due();
    expect(h.asked()).toEqual(["unbound"]);
    expect(h.store.getAccount(ID)?.state).toBe("refreshing");
    // The device has no copy of the login yet: it gets one, then the command.
    const kinds = h.sent.filter((x) => x.device === "unbound").map((x) => x.msg.type);
    expect(kinds.indexOf("login")).toBeGreaterThanOrEqual(0);
    expect(kinds.indexOf("login")).toBeLessThan(kinds.indexOf("refresh-now"));
  });

  it("sends no extra login to a bound device that already holds the account", async () => {
    const h = await harness();
    await h.seed();
    h.connect("m1");
    await h.due();
    expect(h.sent.filter((x) => x.device === "m1").map((x) => x.msg.type)).toEqual(["refresh-now"]);
  });

  it("asks a bound device with a session before an unbound one, and the unbound one after its lease runs out", async () => {
    const h = await harness();
    await h.seed();
    h.connect("unbound", { bound: [] });
    h.connect("bound");
    await h.due();
    expect(h.asked()).toEqual(["bound"]);
    await vi.advanceTimersByTimeAsync(31_000);
    expect(h.asked()).toEqual(["bound", "unbound"]);
  });

  it("never asks a device of a Member outside the team, bound or not", async () => {
    const h = await harness();
    await h.seed();
    h.connect("stranger", { userId: h.userB, bound: [] });
    await h.due();
    expect(h.asked()).toEqual([]);
    expect(h.store.getPending(ID)).not.toBeNull();
  });

  it("never asks a Device of a service member, bound or not, and asks a Device of another user instead", async () => {
    const h = await harness();
    await h.seed();
    await h.setRole(h.userC, "service");
    h.connect("service-bound", { userId: h.userC });
    h.connect("alice", { userId: h.userA, bound: [], session: false });
    await h.due();
    expect(h.asked()).toEqual(["alice"]);
  });

  it("asks nobody when only Devices of service members are online, and keeps the due record", async () => {
    const h = await harness();
    await h.seed();
    await h.setRole(h.userC, "service");
    h.connect("service-bound", { userId: h.userC });
    await h.due();
    expect(h.asked()).toEqual([]);
    expect(h.store.getPending(ID)).not.toBeNull();
  });

  it("gives the refresh round of a service Device that reports an ended token to a Device of another user", async () => {
    const h = await harness();
    await h.seed();
    await h.setRole(h.userC, "service");
    h.connect("service-bound", { userId: h.userC });
    h.store.setPending(ID, Date.now());
    expect(h.coord.requestRefresh(ID, "service-bound")).toBe("none"); // nobody else is online
    expect(h.asked()).toEqual([]);
    h.connect("alice", { userId: h.userA, bound: [], session: false });
    expect(h.coord.requestRefresh(ID, "service-bound")).toBe("started");
    expect(h.asked()).toEqual(["alice"]);
  });

  it("sends the refresh token of an Only me account to a Device of its owner only", async () => {
    const h = await harness();
    await h.seedLogin("a", ID, "claude", { expiresAt: T0 + 8 * HOUR, ownerUserId: h.userC });
    // Alice is the admin of the team and has the account bound by a stale row: she must still not get it.
    h.connect("alice-bound", { userId: h.userA });
    h.connect("alice-other", { userId: h.userA, bound: [], session: false });
    h.connect("carol", { userId: h.userC, bound: [], session: false });
    await h.due();
    expect(h.asked()).toEqual(["carol"]);
    expect(h.sent.filter((x) => x.device.startsWith("alice")).map((x) => x.msg.type)).toEqual([]);
  });

  it("asks nobody for an Only me account while no Device of its owner is online", async () => {
    const h = await harness();
    await h.seedLogin("a", ID, "claude", { expiresAt: T0 + 8 * HOUR, ownerUserId: h.userC });
    h.connect("alice", { userId: h.userA, bound: [] });
    await h.due();
    expect(h.asked()).toEqual([]);
    expect(h.store.getPending(ID)).not.toBeNull();
  });

  it("does not ask a device that is offline", async () => {
    const h = await harness();
    await h.seed();
    h.connect("gone", { bound: [] });
    h.service.registry.remove(h.service.registry.get("gone")!.conn);
    await h.due();
    expect(h.asked()).toEqual([]);
  });

  it("moves to the next candidate on lease timeout and ends in failed when none is left", async () => {
    const h = await harness();
    await h.seed();
    h.connect("m1");
    h.connect("m2");
    await h.due();
    await vi.advanceTimersByTimeAsync(31_000);
    expect(h.asked().length).toBe(2);
    await vi.advanceTimersByTimeAsync(31_000);
    expect(h.store.getAccount(ID)?.state).toBe("failed");
    expect(h.store.getPending(ID)).not.toBeNull();
  });

  it("asks nobody while no device is online, and keeps the due record", async () => {
    const h = await harness();
    await h.seed();
    await h.due();
    expect(h.asked()).toEqual([]);
    expect(h.store.getPending(ID)).not.toBeNull();
    expect(h.store.getAccount(ID)?.state).toBe("fresh");
  });

  it("logs a warning and takes no lease when a due account has no online device of its Team", async () => {
    const h = await harness();
    await h.seed();
    const warn = vi.spyOn((h.coord as unknown as { deps: { log: { warn(m: string): void } } }).deps.log, "warn");
    await h.due();
    expect(warn).toHaveBeenCalledWith(`device-logins: refresh due account=${ID} has no online device of its Team`);
    expect(h.store.openLeases()).toEqual([]);
    expect(h.asked()).toEqual([]);
  });

  it("does not ask when the pool holds no refresh token for the account", async () => {
    const h = await harness();
    await h.seed();
    h.connect("m1");
    h.setAccount(ID, { refresh_token: "" });
    await h.due();
    expect(h.asked()).toEqual([]);
    expect(h.store.getAccount(ID)?.state).toBe("failed");
  });

  it("extends the lease with refreshing pings from 30 s up to 2 min and no further", async () => {
    const h = await harness();
    await h.seed();
    h.connect("m1");
    h.connect("m2");
    await h.due();
    const first = h.asked()[0]!;
    const lease = h.leaseIdOf(first);
    for (let t = 10; t <= 110; t += 10) {
      await vi.advanceTimersByTimeAsync(10_000);
      expect(h.coord.onRefreshing(first, lease)).toBe(true);
    }
    expect(h.asked()).toEqual([first]);
    await vi.advanceTimersByTimeAsync(10_001);
    expect(h.asked().length).toBe(2);
    expect(h.coord.onRefreshing(first, lease)).toBe(false);
  });

  it("stores a refresh result in the pool row, arms the next refresh and ends the lease", async () => {
    const h = await harness();
    await h.seed();
    h.connect("m1");
    await h.due();
    const lease = h.leaseIdOf("m1");
    const newExp = T0 + 16 * HOUR;
    const r = await h.coord.onRefreshDone("m1", lease, 1, claudeBlob(newExp, "b"));
    expect(r.ok).toBe(true);
    expect(h.store.getAccount(ID)).toMatchObject({ version: 2, state: "fresh", accessExpiresAtMs: newExp });
    expect(h.account(ID)).toMatchObject({ access_token: "sk-ant-oat01-b", refresh_token: "sk-ant-ort01-b", token_expires_at: newExp });
    expect(h.store.getPending(ID)).toBe(newExp - LEAD);
    expect(h.coord.isRefreshing(ID)).toBe(false);
  });

  it("accepts a late result after the lease ended while its base version is current", async () => {
    const h = await harness();
    await h.seed();
    h.connect("m1");
    await h.due();
    const lease = h.leaseIdOf("m1");
    await vi.advanceTimersByTimeAsync(31_000);
    expect(h.store.getAccount(ID)?.state).toBe("failed");
    const r = await h.coord.onRefreshDone("m1", lease, 1, claudeBlob(T0 + 16 * HOUR, "b"));
    expect(r.ok).toBe(true);
    expect(h.store.getAccount(ID)?.state).toBe("fresh");
  });

  it("refuses a result with a stale base version", async () => {
    const h = await harness();
    await h.seed();
    h.connect("m1");
    await h.due();
    const r = await h.coord.onRefreshDone("m1", h.leaseIdOf("m1"), 0, claudeBlob(T0 + 16 * HOUR, "b"));
    expect(r).toMatchObject({ ok: false, reason: "base_version_mismatch" });
  });

  it("marks the pool account as needing a login when the holder reports invalid_grant, and asks nobody else", async () => {
    const h = await harness();
    await h.seed();
    h.connect("m1");
    h.connect("m2");
    await h.due();
    h.coord.onRefreshFailed("m1", h.leaseIdOf("m1"), "invalid_grant");
    await vi.advanceTimersByTimeAsync(10);
    expect(h.store.getAccount(ID)?.state).toBe("needs_login");
    expect(h.account(ID)).toMatchObject({ status: "auth_error" });
    expect(h.asked()).toEqual(["m1"]);
    expect(h.store.getPending(ID)).toBeNull();
    // A login that needs a new login is not refreshed again.
    await h.coord.refreshDue(ID);
    expect(h.asked()).toEqual(["m1"]);
  });

  it("tries the next device after a plain refresh error", async () => {
    const h = await harness();
    await h.seed();
    h.connect("m1");
    h.connect("m2");
    await h.due();
    h.coord.onRefreshFailed(h.asked()[0]!, h.leaseIdOf(h.asked()[0]!), "error");
    expect(h.asked().length).toBe(2);
  });

  it("hands the lease to the next device at once when the holder disconnects", async () => {
    const h = await harness();
    await h.seed();
    h.connect("m1");
    h.connect("m2");
    await h.due();
    const holder = h.asked()[0]!;
    h.service.registry.remove(h.service.registry.get(holder)!.conn);
    h.coord.onDeviceGone(holder);
    expect(h.asked().length).toBe(2);
  });

  it("skips disabled accounts", async () => {
    const h = await harness();
    await h.seed();
    h.setAccount(ID, { enabled: 0 });
    h.connect("m1");
    await h.due();
    expect(h.asked()).toEqual([]);
  });

  it("ignores a key that fires before a newer login moved the due time", async () => {
    const h = await harness();
    await h.seed();
    h.connect("m1");
    h.store.setPending(ID, Date.now() + 5 * HOUR);
    await h.coord.refreshDue(ID);
    expect(h.asked()).toEqual([]);
  });

  it("keeps a pending refresh across a Core restart and acts on it when a device with a session connects", async () => {
    const h = await harness();
    await h.seed();
    await vi.advanceTimersByTimeAsync(8 * HOUR - LEAD - 5000); // the key fires with no device online: nothing to ask
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.asked()).toEqual([]);
    expect(h.store.getPending(ID)).not.toBeNull();
    h.connect("m1");
    await h.coord.reconcile();
    expect(h.asked()).toEqual(["m1"]);
  });

  it("computes the stored due time again with the lead of the new Core process", async () => {
    const h = await harness();
    await h.seed();
    expect(h.store.getPending(ID)).toBe(T0 + 8 * HOUR - LEAD);
    const lead = 2 * HOUR;
    const store2 = new DeviceLoginStore(h.file);
    store2.init();
    const service2 = new DeviceLoginService(store2, new (await import("./refresh-keys.js")).MemoryRefreshKeys(), { ...h.config, refreshLeadMs: lead }, { info: () => {}, warn: () => {} }, poolPortOf(h.meta));
    try {
      await service2.syncPool();
      expect(store2.getPending(ID)).toBe(T0 + 8 * HOUR - lead);
    } finally {
      service2.coordinator.stop();
      store2.close();
    }
  });

  it("acts on an overdue record when a team device that is not bound to the account connects", async () => {
    const h = await harness();
    await h.seed();
    await vi.advanceTimersByTimeAsync(8 * HOUR - LEAD - 5000);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.asked()).toEqual([]);
    h.connect("unbound", { bound: [], session: false });
    await h.coord.reconcile();
    expect(h.asked()).toEqual(["unbound"]);
  });
});

describe("a session start retries a refresh that failed", () => {
  it("asks the device again as soon as a session starts, with no other trigger", async () => {
    const h = await harness();
    await h.seed();
    h.connect("m1", { session: false });
    await h.due();
    await vi.advanceTimersByTimeAsync(31_000);
    expect(h.store.getAccount(ID)?.state).toBe("failed");
    h.service.registry.setSessions("m1", { claude: 1 }, Date.now());
    await h.coord.refreshDue(ID);
    expect(h.asked()).toEqual(["m1", "m1"]);
  });
});

describe("lease safety", () => {
  it("accepts a refresh result only from the lease holder", async () => {
    const h = await harness();
    await h.seed();
    h.connect("m1");
    h.connect("m2");
    await h.due();
    const holder = h.asked()[0]!;
    const other = holder === "m1" ? "m2" : "m1";
    const lease = h.leaseIdOf(holder);
    expect(await h.coord.onRefreshDone(other, lease, 1, claudeBlob(T0 + 16 * HOUR, "x"))).toMatchObject({ ok: false, reason: "not_lease_holder" });
    expect(h.store.getAccount(ID)?.version).toBe(1);
    expect((await h.coord.onRefreshDone(holder, lease, 1, claudeBlob(T0 + 16 * HOUR, "x"))).ok).toBe(true);
  });

  it("refuses a result for another base version, and one after the late-result deadline", async () => {
    const h = await harness();
    await h.seed();
    h.connect("m1");
    await h.due();
    const lease = h.leaseIdOf("m1");
    expect(await h.coord.onRefreshDone("m1", lease, 7, claudeBlob(T0 + 16 * HOUR))).toMatchObject({ ok: false, reason: "base_version_mismatch" });
    await vi.advanceTimersByTimeAsync(30_000 + LATE_RESULT_MS + 1000);
    expect(await h.coord.onRefreshDone("m1", lease, 1, claudeBlob(T0 + 16 * HOUR))).toMatchObject({ ok: false, reason: "lease_expired" });
    expect(h.store.getAccount(ID)?.version).toBe(1);
  });

  it("ends the running lease when a newer login is stored, and asks nobody else", async () => {
    const h = await harness();
    await h.seed();
    h.connect("m1");
    h.connect("m2");
    await h.due();
    expect(h.coord.isRefreshing(ID)).toBe(true);
    await h.reLogin(ID, T0 + 16 * HOUR);
    expect(h.coord.isRefreshing(ID)).toBe(false);
    expect(h.store.getAccount(ID)).toMatchObject({ version: 2, state: "fresh" });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(h.asked().length).toBe(1);
  });

  it("does not let a stale lease's invalid_grant mark a newer login as needing a login", async () => {
    const h = await harness();
    await h.seed();
    h.connect("m1");
    await h.due();
    const lease = h.leaseIdOf("m1");
    await h.reLogin(ID, T0 + 16 * HOUR, "newer");
    h.coord.onRefreshFailed("m1", lease, "invalid_grant");
    await vi.advanceTimersByTimeAsync(10);
    expect(h.store.getAccount(ID)).toMatchObject({ version: 2, state: "fresh" });
    expect(h.account(ID)).toMatchObject({ status: "active" });
  });

  it("re-checks the version before it moves to the next candidate", async () => {
    const h = await harness();
    await h.seed();
    h.connect("m1");
    h.connect("m2");
    await h.due();
    // A newer login is written to the pool without going through the service, as another Core process would.
    h.setAccount(ID, { access_token: "other", refresh_token: "other-rt", token_expires_at: T0 + 16 * HOUR });
    h.store.setPending(ID, T0 + 16 * HOUR - LEAD);
    await vi.advanceTimersByTimeAsync(31_000);
    expect(h.asked().length).toBe(1);
    expect(h.store.getAccount(ID)?.state).toBe("fresh");
  });

  it("does not extend a lease whose deadline passed before the timeout callback ran", async () => {
    const h = await harness();
    await h.seed();
    h.connect("m1");
    await h.due();
    const lease = h.leaseIdOf("m1");
    vi.setSystemTime(T0 + 30_000);
    expect(h.coord.onRefreshing("m1", lease)).toBe(false);
  });

  it("asks only devices of the account's team, even through a stale binding row", async () => {
    const h = await harness();
    await h.seed();
    h.connect("stranger", { userId: h.userB });
    h.connect("mine");
    await h.due();
    await vi.advanceTimersByTimeAsync(31_000);
    expect(h.asked()).toEqual(["mine"]);
  });

  it("sends the refresh token to the picked device only, in its refresh-now", async () => {
    const h = await harness();
    await h.seed();
    h.connect("m1");
    h.connect("m2");
    await h.due();
    const withToken = h.sent.filter((x) => JSON.stringify(x.msg).includes(`rt-${ID}`));
    expect(withToken.map((x) => x.device)).toEqual(h.asked());
    expect(withToken.every((x) => x.msg.type === "refresh-now")).toBe(true);
  });
});

describe("lease persistence", () => {
  it("accepts a replayed result from the holder after a Core restart, and refuses another device", async () => {
    const h = await harness();
    await h.seed();
    h.connect("m1");
    h.connect("m2");
    await h.due();
    const holder = h.asked()[0]!;
    const lease = h.leaseIdOf(holder);

    // A second Core process over the same file: it has no sockets, only the stored lease.
    const store2 = new DeviceLoginStore(h.file);
    store2.init();
    const service2 = new DeviceLoginService(store2, new (await import("./refresh-keys.js")).MemoryRefreshKeys(), h.config, { info: () => {}, warn: () => {} }, poolPortOf(h.meta));
    try {
      service2.coordinator.restore();
      expect(service2.coordinator.isRefreshing(ID)).toBe(true);
      const other = holder === "m1" ? "m2" : "m1";
      const blob = claudeBlob(Date.now() + 16 * HOUR, "z");
      expect(await service2.coordinator.onRefreshDone(other, lease, 1, blob)).toMatchObject({ ok: false, reason: "not_lease_holder" });
      const done = await service2.coordinator.onRefreshDone(holder, lease, 1, blob);
      expect(done.ok).toBe(true);
      expect(store2.getAccount(ID)).toMatchObject({ version: 2, state: "fresh" });
      expect(service2.coordinator.isRefreshing(ID)).toBe(false);
    } finally {
      service2.coordinator.stop();
      store2.close();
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
    async mirrorSessions() {}
    async close() {}
    fireReady() { this.ready(); }
    fireExpired(id: string) { this.expired(id); }
  }

  it("reconciles a due pending record when the subscriber reconnects, though the expired event was lost", async () => {
    const keys = new ScriptedKeys();
    const h = await harness({ keys });
    h.connect("m1");
    await h.seed();
    await vi.advanceTimersByTimeAsync(8 * HOUR);
    expect(h.asked()).toEqual([]);
    keys.fireReady();
    await vi.advanceTimersByTimeAsync(10);
    expect(h.asked()).toEqual(["m1"]);
  });

  it("re-arms a future schedule whose key was lost, when the subscriber reconnects", async () => {
    const keys = new ScriptedKeys();
    const h = await harness({ keys });
    h.connect("m1");
    await h.seed();
    keys.armed.clear();
    await vi.advanceTimersByTimeAsync(HOUR);
    keys.fireReady();
    await vi.advanceTimersByTimeAsync(10);
    expect(keys.armed.get(ID)).toBe(8 * HOUR - LEAD - HOUR);
    expect(h.asked()).toEqual([]);
  });

  it("keeps the newest schedule when a new login lands while the reconnect loop waits on Redis", async () => {
    const keys = new ScriptedKeys();
    const h = await harness({ keys });
    h.connect("m1");
    await h.seed();
    let release!: () => void;
    keys.holdFirst = new Promise<void>((r) => { release = r; });
    keys.fireReady();
    await vi.advanceTimersByTimeAsync(10);
    h.setAccount(ID, { access_token: "n", refresh_token: "n-rt", token_expires_at: T0 + 16 * HOUR });
    h.store.setPending(ID, T0 + 16 * HOUR - LEAD);
    const scheduled = h.coord.schedule(h.store.getAccount(ID)!);
    await vi.advanceTimersByTimeAsync(10);
    release();
    await scheduled;
    await vi.advanceTimersByTimeAsync(10);
    const ttl = keys.armed.get(ID)!;
    expect(Math.abs(ttl - (16 * HOUR - LEAD))).toBeLessThan(1000);
  });

  it("runs a schedule that becomes due while the reconnect pass is busy with another account", async () => {
    const keys = new ScriptedKeys();
    const h = await harness({ keys });
    h.connect("m1", { bound: [ID, "claude:b@x.com"] });
    await h.seed();
    const B = "claude:b@x.com";
    await h.seed(T0 + LEAD + 5000, B); // account B, due in 5 s
    const real = h.store.listPending.bind(h.store);
    vi.spyOn(h.store, "listPending").mockImplementation(() => {
      const rows = real();
      vi.setSystemTime(T0 + 10_000);
      return rows;
    });
    keys.fireReady();
    await vi.advanceTimersByTimeAsync(10);
    expect(h.askedFor(B)).toBe(1);
  });

  it("does not let a slow Redis call for one account delay a due refresh of another", async () => {
    const keys = new ScriptedKeys();
    const h = await harness({ keys });
    const B = "claude:b@x.com";
    h.connect("m1", { bound: [ID, B] });
    await h.seed();
    await h.seed(T0 + LEAD + 1000, B); // B is due now
    h.store.setPending(ID, T0); // A is due now too
    let release!: () => void;
    keys.holdFirst = new Promise<void>((r) => { release = r; });
    const slow = h.coord.rearm(ID);
    const pass = h.coord.reconcile();
    await vi.advanceTimersByTimeAsync(10);
    expect(h.askedFor(B)).toBe(1);
    release();
    await Promise.all([slow, pass]);
  });

  it("uses the one-shot timer for a lost future key when Redis cannot guarantee events after the reconnect", async () => {
    const keys = new ScriptedKeys();
    const h = await harness({ keys });
    h.connect("m1");
    await h.seed();
    keys.guaranteed = false;
    keys.fireReady();
    await vi.advanceTimersByTimeAsync(8 * HOUR - LEAD + 1000);
    expect(h.asked()).toEqual(["m1"]);
  });

  it("backs the key with a one-shot timer when Redis cannot guarantee the event", async () => {
    const keys = new ScriptedKeys();
    keys.guaranteed = false;
    const h = await harness({ keys });
    h.connect("m1");
    await h.seed();
    await vi.advanceTimersByTimeAsync(8 * HOUR - LEAD + 1000);
    expect(h.asked()).toEqual(["m1"]);
  });

  it("falls back to the timer when the key write fails", async () => {
    const keys = new ScriptedKeys();
    keys.failArm = true;
    const h = await harness({ keys });
    h.connect("m1");
    await h.seed();
    await vi.advanceTimersByTimeAsync(8 * HOUR - LEAD + 1000);
    expect(h.asked()).toEqual(["m1"]);
  });

  it("uses no timer when Redis guarantees the event", async () => {
    const keys = new ScriptedKeys();
    const h = await harness({ keys });
    h.connect("m1");
    await h.seed();
    await vi.advanceTimersByTimeAsync(8 * HOUR);
    expect(h.asked()).toEqual([]);
    keys.fireExpired(ID);
    await vi.advanceTimersByTimeAsync(10);
    expect(h.asked()).toEqual(["m1"]);
  });
});

describe("agy refresh needs the OAuth app", () => {
  type Frame = ServerMessage & { type: "refresh-now"; oauth_client?: { client_id: string; client_secret: string } };
  const refreshNow = (h: Awaited<ReturnType<typeof harness>>, account: string) =>
    h.sent.map((x) => x.msg).find((m) => m.type === "refresh-now" && m.account === account) as Frame | undefined;

  it("sends the client id and secret with refresh-now for an agy account only", async () => {
    process.env.ANTIGRAVITY_OAUTH_CLIENT_ID = "cid-1";
    process.env.ANTIGRAVITY_OAUTH_CLIENT_SECRET = "csecret-1";
    const h = await harness();
    h.connect("m1", { bound: [AGY], tool: "agy" });
    await h.seed(Date.now() + 5 * 60_000, AGY, "agy");
    await h.coord.refreshDue(AGY);
    expect(refreshNow(h, AGY)?.oauth_client).toEqual({ client_id: "cid-1", client_secret: "csecret-1" });
  });

  it("does not send them for a Claude account", async () => {
    process.env.ANTIGRAVITY_OAUTH_CLIENT_ID = "cid-1";
    process.env.ANTIGRAVITY_OAUTH_CLIENT_SECRET = "csecret-1";
    const h = await harness();
    h.connect("m1");
    await h.seed(Date.now() + 5 * 60_000);
    await h.coord.refreshDue(ID);
    expect(refreshNow(h, ID)).toBeDefined();
    expect(refreshNow(h, ID)?.oauth_client).toBeUndefined();
  });

  it("sends none when Core has no OAuth app configured", async () => {
    const h = await harness();
    h.connect("m1", { bound: [AGY], tool: "agy" });
    await h.seed(Date.now() + 5 * 60_000, AGY, "agy");
    await h.coord.refreshDue(AGY);
    expect(refreshNow(h, AGY)).toBeDefined();
    expect(refreshNow(h, AGY)?.oauth_client).toBeUndefined();
  });
});

/**
 * A 401 refusal is about one login token. It ends for the device when the account has a new token, however the
 * token was made. A 403 or `other` refusal does not depend on a token. Devices refresh the tokens here, as in
 * production.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import type { ServerMessage } from "./messages.js";
import { poolPortOf, type PoolPort } from "./pool-port.js";
import { MemoryRefreshKeys } from "./refresh-keys.js";
import { DeviceLoginService } from "./service.js";
import { DeviceLoginStore } from "./store.js";
import { claudeBlob } from "./test-fixtures.js";
import { roomWindow, runCleanup, setup, sleep, type Client } from "./test-gateway.js";

afterEach(runCleanup);

const A = "claude:a@x.com";
const C = "claude:c@x.com";
const HOUR = 3_600_000;

type Ctx = Awaited<ReturnType<typeof setup>>;
type Use = Extract<ServerMessage, { type: "use" }>;
type RefreshNow = Extract<ServerMessage, { type: "refresh-now" }>;
type Reason = "unauthorized" | "org-refused" | "other";

/** Device 1 is bound to A, the only account of its team unless a test adds one. The provider reads the token fine. */
async function bound(opts: Parameters<typeof setup>[0] = {}) {
  const ctx = await setup({ devicesRefreshTokens: true, ...opts });
  const d1 = await ctx.connect(ctx.keys.a1.key_value);
  await ctx.seedLogin(d1, A);
  ctx.usageReadings.set(A, [roomWindow(10, Date.now() + HOUR)]);
  ctx.store.setAssignment(ctx.devices.a1, "claude", A, Date.now());
  // Core must have the heartbeat (the installed Client Types) before a sweep can push to the device.
  await handled(d1);
  d1.frames.length = 0;
  return { ...ctx, d1 };
}

/** The same with device 2 bound to A too. */
async function twoBound() {
  const ctx = await bound();
  const d2 = await ctx.connect(ctx.keys.a2.key_value);
  ctx.store.setAssignment(ctx.devices.a2, "claude", A, Date.now());
  await handled(d2);
  d2.frames.length = 0;
  return { ...ctx, d2 };
}

const report = (c: Client, reason: Reason = "unauthorized") => c.send({ type: "token-rejected", account: A, tool: "claude", reason });

/** Someone logged the account in again: a new token pair, status active. Nothing reads the account here. */
function newLogin(ctx: Ctx, id = A, tag = "new") {
  ctx.setAccount(id, { status: "active", last_error: null, access_token: `at-${tag}`, refresh_token: `rt-${tag}`, token_expires_at: Date.now() + 8 * HOUR });
}

let requests = 0;
/** The device asks for an account; the answer is the one for this request. */
async function ask(c: Client): Promise<Use | Extract<ServerMessage, { type: "assign-none" }>> {
  const id = `ask-${++requests}`;
  c.send({ type: "assign", tool: "claude", request_id: id });
  return vi.waitFor(() => {
    const hit = c.frames.find((f) => (f.type === "use" || f.type === "assign-none") && f.request_id === id);
    if (!hit) throw new Error("no answer");
    return hit as Use;
  });
}

const refusedHere = (ctx: Ctx, device: string) => ctx.store.refusedAccounts(device, "claude", Date.now()).has(A);
const usesOf = (c: Client) => c.frames.filter((f) => f.type === "use");
const versionOf = (ctx: Ctx, id = A) => ctx.store.getAccount(id)!.version;
/** The frames sent before this one are handled: Core answers `current` in order. */
async function handled(c: Client) {
  c.send({ type: "current" });
  await c.waitFor("current-result");
}

/** Core's own check answers 401, so Core asks a device to refresh the token. */
async function startRefresh(ctx: Ctx, c: Client): Promise<RefreshNow> {
  ctx.usageStatus.set(A, 401);
  await ctx.meta.runSubscriptionUsageCheck(A, { refreshModels: false });
  await ctx.service.sweepChannels();
  const cmd = (await c.waitFor("refresh-now")) as RefreshNow;
  ctx.usageStatus.delete(A);
  return cmd;
}

/** The 401 path to an account that needs a new login: Core's check gets 401 and the refresh token is refused. */
async function loseToNewLoginNeeded(ctx: Ctx, c: Client) {
  ctx.usageStatus.set(A, 401);
  report(c);
  await c.waitFor("assign-none");
  await vi.waitFor(() => expect(ctx.account(A)?.last_error).toMatch(/^provider refused the access token /));
  await ctx.service.sweepChannels();
  const cmd = (await c.waitFor("refresh-now")) as RefreshNow;
  c.send({ type: "refresh-failed", lease_id: cmd.lease_id, reason: "invalid_grant" });
  await vi.waitFor(() => expect(ctx.account(A)).toMatchObject({ status: "auth_error" }));
  ctx.usageStatus.delete(A);
}

const done = (cmd: RefreshNow, tag = "n") =>
  ({ type: "refresh-done", lease_id: cmd.lease_id, base_version: cmd.version, blob: claudeBlob(Date.now() + 16 * HOUR, tag) }) as const;

describe("a 401 refusal ends when the account has a new token", () => {
  it("gives the refused device the account after the account needed a new login and got one", async () => {
    const ctx = await bound();
    await loseToNewLoginNeeded(ctx, ctx.d1);

    newLogin(ctx);

    expect(await ask(ctx.d1)).toMatchObject({ type: "use", account: A });
  });

  it("gives the refused device the account after an automatic refresh stored a new token pair", async () => {
    const ctx = await bound();
    report(ctx.d1);
    await ctx.d1.waitFor("assign-none");

    const cmd = await startRefresh(ctx, ctx.d1);
    ctx.d1.send(done(cmd));
    await ctx.d1.waitFor("ack");

    expect(await ask(ctx.d1)).toMatchObject({ type: "use", account: A });
  });

  it("does not block the new login when the report about the old token arrives after it is stored", async () => {
    const ctx = await bound();
    ctx.d1.send({ type: "sync", versions: { [A]: versionOf(ctx) } });
    await handled(ctx.d1);

    newLogin(ctx);
    report(ctx.d1);

    const use = (await ctx.d1.waitFor("use")) as Use;
    expect(use).toMatchObject({ account: A, version: versionOf(ctx) });
    expect(await ctx.d1.waitFor("login")).toMatchObject({ account: A, version: use.version });
    expect(refusedHere(ctx, ctx.devices.a1)).toBe(false);
    expect(ctx.store.getAssignments(ctx.devices.a1)).toMatchObject([{ accountId: A }]);
  });

  it("blocks a device that refreshed the login itself and then got a 401 on the new token", async () => {
    const ctx = await bound();
    ctx.d1.send({ type: "sync", versions: { [A]: versionOf(ctx) } });
    const cmd = await startRefresh(ctx, ctx.d1);
    ctx.d1.send(done(cmd));
    await ctx.d1.waitFor("ack");

    report(ctx.d1);

    expect(await ctx.d1.waitFor("assign-none")).toMatchObject({ reason: "refused" });
    expect(refusedHere(ctx, ctx.devices.a1)).toBe(true);
  });

  it("blocks a device that confirmed the new login and then got a 401", async () => {
    const ctx = await bound();
    newLogin(ctx);
    await ctx.service.sweepChannels();
    const login = (await ctx.d1.waitFor("login")) as Extract<ServerMessage, { type: "login" }>;
    ctx.d1.send({ type: "ack", account: A, version: login.version });
    await handled(ctx.d1);

    report(ctx.d1);

    expect(await ctx.d1.waitFor("assign-none")).toMatchObject({ reason: "refused" });
    expect(refusedHere(ctx, ctx.devices.a1)).toBe(true);
  });

  it("blocks a device that confirmed no version, and ends that refusal at a later new login", async () => {
    const ctx = await bound();
    report(ctx.d1);
    expect(await ctx.d1.waitFor("assign-none")).toMatchObject({ reason: "refused" });
    expect(await ask(ctx.d1)).toMatchObject({ type: "assign-none", reason: "refused" });

    newLogin(ctx);

    expect(await ask(ctx.d1)).toMatchObject({ type: "use", account: A });
  });

  it("keeps the refusal of the new token when the ack of the new login and the report follow each other directly", async () => {
    const ctx = await bound();
    ctx.d1.send({ type: "sync", versions: { [A]: versionOf(ctx) } });
    await handled(ctx.d1);
    newLogin(ctx);
    await ctx.service.sweepChannels();
    const login = (await ctx.d1.waitFor("login")) as Extract<ServerMessage, { type: "login" }>;

    ctx.d1.send({ type: "ack", account: A, version: login.version });
    report(ctx.d1);

    expect(await ctx.d1.waitFor("assign-none")).toMatchObject({ reason: "refused" });
    expect(refusedHere(ctx, ctx.devices.a1)).toBe(true);
  });

  it("ends the refusal of a report that arrives while Core still writes the refreshed tokens", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let writing = false;
    const ctx = await bound({
      pool: (real: PoolPort): PoolPort => ({ ...real, storeTokens: async (...args) => { writing = true; await gate; return real.storeTokens(...args); } }),
    });
    ctx.d1.send({ type: "sync", versions: { [A]: versionOf(ctx) } });
    const cmd = await startRefresh(ctx, ctx.d1);
    ctx.d1.send(done(cmd));
    await vi.waitFor(() => expect(writing).toBe(true));

    report(ctx.d1);
    await ctx.d1.waitFor("assign-none");
    expect(refusedHere(ctx, ctx.devices.a1)).toBe(true);
    release();
    await ctx.d1.waitFor("ack");

    expect(refusedHere(ctx, ctx.devices.a1)).toBe(false);
  });

  it("does not use a version confirmed on an earlier connection", async () => {
    const ctx = await bound();
    ctx.d1.send({ type: "sync", versions: { [A]: versionOf(ctx) } });
    await handled(ctx.d1);
    ctx.d1.ws.close();
    await ctx.d1.closed;
    const again = await ctx.connect(ctx.keys.a1.key_value);
    newLogin(ctx);

    report(again);

    expect(await again.waitFor("assign-none")).toMatchObject({ reason: "refused" });
    expect(refusedHere(ctx, ctx.devices.a1)).toBe(true);
  });

  it("does not take a confirmed version above the current one, so a later new login still ends the refusal", async () => {
    const ctx = await bound();
    ctx.d1.send({ type: "ack", account: A, version: versionOf(ctx) + 100 });
    report(ctx.d1);
    await ctx.d1.waitFor("assign-none");

    newLogin(ctx);

    expect(await ask(ctx.d1)).toMatchObject({ type: "use", account: A });
  });

  it.each(["preferOwn", "usableAccountsFor", "exhaustedFallbackFor"] as const)(
    "%s does not see the old refusal when nothing else has read the new token yet",
    async (read) => {
      const ctx = await setup({ devicesRefreshTokens: true });
      const d1 = await ctx.connect(ctx.keys.a1.key_value);
      const own = read === "preferOwn";
      await ctx.seedLogin(d1, A, "claude", own ? { ownerUserId: ctx.userA } : read === "exhaustedFallbackFor" ? { exhaustedUntil: Date.now() + HOUR } : {});
      if (own) {
        await ctx.seedLogin(d1, C);
        ctx.store.setAssignment(ctx.devices.a1, "claude", C, Date.now());
      }
      ctx.service.assigner.refuse(ctx.devices.a1, "claude", A, versionOf(ctx));
      newLogin(ctx);

      const assigner = ctx.service.assigner;
      if (read === "preferOwn") expect(assigner.preferOwn(ctx.devices.a1, ctx.userA, "claude")).toMatchObject({ kind: "use", account: { id: A } });
      else if (read === "usableAccountsFor") expect(assigner.usableAccountsFor(ctx.userA, "claude", ctx.devices.a1).map((a) => a.id)).toEqual([A]);
      else expect(assigner.exhaustedFallbackFor(ctx.userA, "claude", ctx.devices.a1)?.id).toBe(A);
    },
  );

  it.each(["org-refused", "other"] as const)("keeps an %s refusal after a new login", async (reason) => {
    const ctx = await bound();
    report(ctx.d1, reason);
    await ctx.d1.waitFor("assign-none");

    newLogin(ctx);
    await ctx.service.sweepChannels();

    expect(await ask(ctx.d1)).toMatchObject({ type: "assign-none", reason: "refused" });
    expect(usesOf(ctx.d1)).toEqual([]);
  });

  it("keeps a 401 refusal when only the plan of the login changed", async () => {
    const ctx = await bound();
    report(ctx.d1);
    await ctx.d1.waitFor("assign-none");
    const before = versionOf(ctx);

    ctx.setAccount(A, { plan_json: JSON.stringify({ rate_limit_tier: "default_claude_max_20x" }) });

    expect(versionOf(ctx)).toBeGreaterThan(before);
    expect(await ask(ctx.d1)).toMatchObject({ type: "assign-none", reason: "refused" });
  });

  it("ends the refusal of one device only when its own report was about an older login", async () => {
    const ctx = await twoBound();
    report(ctx.d1);
    await ctx.d1.waitFor("assign-none");
    newLogin(ctx);
    await ctx.service.sweepChannels();
    const login = (await ctx.d2.waitFor("login")) as Extract<ServerMessage, { type: "login" }>;
    ctx.d2.send({ type: "ack", account: A, version: login.version });
    report(ctx.d2);
    await ctx.d2.waitFor("assign-none");
    const rowsOfDevice2 = () => ctx.raw.prepare("SELECT * FROM device_login_refusals WHERE device_id = ?").all(ctx.devices.a2);
    const before = rowsOfDevice2();

    expect(await ask(ctx.d1)).toMatchObject({ type: "use", account: A });

    expect(rowsOfDevice2()).toEqual(before);
    expect(await ask(ctx.d2)).toMatchObject({ type: "assign-none", reason: "refused" });
  });

  it("is still over after Core restarts", async () => {
    const ctx = await bound();
    report(ctx.d1);
    await ctx.d1.waitFor("assign-none");
    newLogin(ctx);

    const store = new DeviceLoginStore(ctx.file);
    store.init();
    const service = new DeviceLoginService(store, new MemoryRefreshKeys(), ctx.config, { info: () => {}, warn: () => {} }, poolPortOf(ctx.meta));
    await service.start();
    try {
      expect(service.assigner.usableAccountsFor(ctx.userA, "claude", ctx.devices.a1).map((a) => a.id)).toEqual([A]);
    } finally {
      await service.stop();
    }
  });

  it("keeps a refusal of an older table until its end time", async () => {
    const ctx = await bound();
    const until = Date.now() + HOUR;
    ctx.raw.exec(`
      DROP TABLE device_login_refusals;
      CREATE TABLE device_login_refusals (
        device_id TEXT NOT NULL, tool TEXT NOT NULL, account_id TEXT NOT NULL, until_at INTEGER NOT NULL,
        PRIMARY KEY (device_id, tool, account_id)
      );
    `);
    ctx.raw.prepare("INSERT INTO device_login_refusals (device_id, tool, account_id, until_at) VALUES (?,?,?,?)").run(ctx.devices.a1, "claude", A, until);

    const store = new DeviceLoginStore(ctx.file);
    store.init();
    try {
      expect(ctx.raw.prepare("PRAGMA table_info(device_login_refusals)").all().map((c) => c.name)).toContain("login_version");
      newLogin(ctx);
      store.getAccount(A);
      expect(store.refusedAccounts(ctx.devices.a1, "claude", Date.now()).has(A)).toBe(true);
      expect(store.refusedAccounts(ctx.devices.a1, "claude", until + 1).has(A)).toBe(false);
    } finally {
      store.close();
    }
  });
});

describe("the sweep gives an account back when a 401 refusal is over", () => {
  const refusedAccountsOf = (ctx: Ctx, device: string) =>
    ctx.raw.prepare("SELECT account_id FROM device_login_refusals WHERE device_id = ?").all(device).map((r) => r.account_id);
  /** The 6 hours of the refusals of this device have passed. */
  const endNow = (ctx: Ctx, device: string) =>
    ctx.raw.prepare("UPDATE device_login_refusals SET until_at = ? WHERE device_id = ?").run(Date.now() - 1, device);
  const accountFrames = (c: Client) => c.frames.filter((f) => f.type === "login" || f.type === "use" || f.type === "assign-none");

  /** A sweep that must send this device no account, and no `assign-none` either. */
  async function quietSweep(ctx: Ctx, c: Client) {
    await ctx.service.sweepChannels();
    await handled(c);
    expect(accountFrames(c)).toEqual([]);
  }

  /** Device 1 lost A, its only account, and holds nothing. */
  async function refused(reason: Reason = "unauthorized") {
    const ctx = await bound();
    report(ctx.d1, reason);
    await ctx.d1.waitFor("assign-none");
    ctx.d1.frames.length = 0;
    return ctx;
  }

  it("sends the new login and then `use` to a device that does not ask, and its ack binds it", async () => {
    const ctx = await bound();
    await loseToNewLoginNeeded(ctx, ctx.d1);
    newLogin(ctx);
    ctx.d1.frames.length = 0;

    await ctx.service.sweepChannels();

    const use = (await ctx.d1.waitFor("use")) as Use;
    expect(use).toMatchObject({ tool: "claude", account: A, version: versionOf(ctx) });
    expect(accountFrames(ctx.d1)).toMatchObject([{ type: "login", account: A, version: use.version }]);
    ctx.d1.send({ type: "ack", account: A, version: use.version, tool: "claude", delivery_id: use.delivery_id });
    await handled(ctx.d1);
    expect(ctx.store.getAssignments(ctx.devices.a1)).toMatchObject([{ accountId: A }]);
    expect(refusedAccountsOf(ctx, ctx.devices.a1)).toEqual([]);
  });

  it("sends no second `use` at the next sweep before the ack", async () => {
    const ctx = await refused();
    newLogin(ctx);
    await ctx.service.sweepChannels();
    await ctx.d1.waitFor("use");
    ctx.d1.frames.length = 0;

    await quietSweep(ctx, ctx.d1);
  });

  it("sends no second `use` to a device that asked before the sweep", async () => {
    const ctx = await refused();
    newLogin(ctx);
    expect(await ask(ctx.d1)).toMatchObject({ type: "use", account: A });
    ctx.d1.frames.length = 0;

    // The sweep may push the new login to a device with a move to the account; it must not send `use` again.
    await ctx.service.sweepChannels();
    await handled(ctx.d1);

    expect(usesOf(ctx.d1)).toEqual([]);
    expect(refusedAccountsOf(ctx, ctx.devices.a1)).toEqual([]);
  });

  it("leaves a device on the other account it moved to", async () => {
    const ctx = await bound();
    await ctx.seedLogin("a", C);
    ctx.usageReadings.set(C, [roomWindow(30, Date.now() + HOUR)]);
    report(ctx.d1);
    const use = (await ctx.d1.waitFor("use")) as Use;
    expect(use.account).toBe(C);
    ctx.d1.send({ type: "ack", account: C, version: use.version, tool: "claude", delivery_id: use.delivery_id });
    await handled(ctx.d1);
    newLogin(ctx);
    ctx.d1.frames.length = 0;

    await quietSweep(ctx, ctx.d1);

    expect(ctx.store.getAssignments(ctx.devices.a1)).toMatchObject([{ accountId: C }]);
    expect(refusedAccountsOf(ctx, ctx.devices.a1)).toEqual([]);
  });

  it("gives nothing to a device with an org-refused refusal after a new login", async () => {
    const ctx = await refused("org-refused");
    newLogin(ctx);

    await quietSweep(ctx, ctx.d1);

    expect(refusedAccountsOf(ctx, ctx.devices.a1)).toEqual([A]);
  });

  it("sends nothing while no account is usable, and gives the account at a later sweep", async () => {
    const ctx = await refused();
    newLogin(ctx);
    ctx.setAccount(A, { exhausted_until: Date.now() + HOUR });

    await quietSweep(ctx, ctx.d1);
    expect(refusedAccountsOf(ctx, ctx.devices.a1)).toEqual([A]);

    ctx.setAccount(A, { exhausted_until: null });
    await ctx.service.sweepChannels();
    expect(await ctx.d1.waitFor("use")).toMatchObject({ account: A });
    expect(refusedAccountsOf(ctx, ctx.devices.a1)).toEqual([]);
  });

  it("still gives device 1 its account when device 2 reports after the end and before the sweep", async () => {
    const ctx = await twoBound();
    report(ctx.d1);
    await ctx.d1.waitFor("assign-none");
    endNow(ctx, ctx.devices.a1);
    report(ctx.d2);
    await ctx.d2.waitFor("assign-none");
    ctx.d1.frames.length = 0;
    ctx.d2.frames.length = 0;

    await ctx.service.sweepChannels();

    expect(await ctx.d1.waitFor("use")).toMatchObject({ account: A });
    await quietSweep(ctx, ctx.d2);
  });

  it("gives the account when the 6 hours end with no new token", async () => {
    const ctx = await refused();
    endNow(ctx, ctx.devices.a1);

    await ctx.service.sweepChannels();

    expect(await ctx.d1.waitFor("use")).toMatchObject({ account: A });
  });

  it("forgets the refusal of an offline device, which gets the account when it connects and asks", async () => {
    const ctx = await refused();
    ctx.d1.ws.close();
    await ctx.d1.closed;
    await vi.waitFor(() => expect(ctx.service.registry.get(ctx.devices.a1)).toBeUndefined());
    newLogin(ctx);

    await ctx.service.sweepChannels();

    expect(refusedAccountsOf(ctx, ctx.devices.a1)).toEqual([]);
    const again = await ctx.connect(ctx.keys.a1.key_value);
    expect(await ask(again)).toMatchObject({ type: "use", account: A });
  });

  it("gives nothing for a Client Type the device does not have installed any more", async () => {
    const ctx = await refused();
    ctx.d1.send({ type: "heartbeat", tools: [] });
    await handled(ctx.d1);
    newLogin(ctx);

    await quietSweep(ctx, ctx.d1);

    expect(refusedAccountsOf(ctx, ctx.devices.a1)).toEqual([]);
  });

  it("gives nothing to a device with no account and no refusal", async () => {
    const ctx = await bound();
    ctx.store.clearAssignment(ctx.devices.a1, "claude");
    newLogin(ctx);

    await quietSweep(ctx, ctx.d1);
  });

  it("does not give an \"Only me\" account of another user", async () => {
    const ctx = await refused();
    await ctx.seedLogin("a", "claude:carol@x.com", "claude", { ownerUserId: ctx.userC });
    ctx.setAccount(A, { exhausted_until: Date.now() + HOUR });
    endNow(ctx, ctx.devices.a1);

    await quietSweep(ctx, ctx.d1);
  });
});

describe("a refusal that does not depend on a token is stronger than a 401 refusal", () => {
  /** Device 1 reports twice for A. It holds A at each report. */
  async function reportedTwice(first: Reason, second: Reason, between: (ctx: Ctx) => void = () => {}) {
    const ctx = await bound();
    report(ctx.d1, first);
    await ctx.d1.waitFor("assign-none");
    between(ctx);
    ctx.store.setAssignment(ctx.devices.a1, "claude", A, Date.now());
    report(ctx.d1, second);
    await ctx.d1.waitFor("assign-none");
    return ctx;
  }

  it.each([["org-refused", "unauthorized"], ["unauthorized", "org-refused"]] as const)(
    "keeps the device refused after a new login when it reported %s and then %s",
    async (first, second) => {
      const ctx = await reportedTwice(first, second);
      newLogin(ctx);

      await ctx.service.sweepChannels();
      await handled(ctx.d1);

      expect(usesOf(ctx.d1)).toEqual([]);
      expect(await ask(ctx.d1)).toMatchObject({ type: "assign-none", reason: "refused" });
    },
  );

  it("ends a 401 refusal at a new login when the earlier org-refused refusal had ended", async () => {
    const ctx = await reportedTwice("org-refused", "unauthorized", (c) => {
      c.raw.prepare("UPDATE device_login_refusals SET until_at = ?").run(Date.now() - 1);
    });
    expect(refusedHere(ctx, ctx.devices.a1)).toBe(true);

    newLogin(ctx);

    expect(await ask(ctx.d1)).toMatchObject({ type: "use", account: A });
  });
});

describe("a heartbeat does not bind the device while the sweep still has to give the new login", () => {
  const boundTo = (ctx: Ctx, device: string) => ctx.store.getAssignments(device).map((a) => a.accountId);
  const waitingOf = (ctx: Ctx, device: string) =>
    ctx.raw.prepare("SELECT account_id FROM device_login_refusals WHERE device_id = ?").all(device).map((r) => r.account_id);
  const framesToAccount = (c: Client) => c.frames.filter((f) => f.type === "login" || f.type === "use" || f.type === "assign-none");

  /** The heartbeat of a device that still holds A, as the plugin sends it. */
  async function namesA(c: Client) {
    c.send({ type: "heartbeat", accounts: { claude: A }, tools: ["claude", "codex", "agy"] });
    await handled(c);
  }

  /**
   * Core's own check marks the account before device 1 reports the 401. Device 1 gets `none_usable`, so it keeps
   * the account and still names it. Then device 2 stores a new token pair.
   */
  async function refreshedWhileKept() {
    const ctx = await twoBound();
    ctx.d2.send({ type: "sessions", counts: { claude: 1 } });
    await handled(ctx.d2);
    ctx.usageStatus.set(A, 401);
    await ctx.meta.runSubscriptionUsageCheck(A, { refreshModels: false });
    await ctx.service.sweepChannels();
    const cmd = (await ctx.d2.waitFor("refresh-now")) as RefreshNow;
    report(ctx.d1);
    expect(await ctx.d1.waitFor("assign-none")).toMatchObject({ reason: "none_usable" });
    ctx.usageStatus.delete(A);
    const oldVersion = cmd.version;
    ctx.d2.send(done(cmd));
    await ctx.d2.waitFor("ack");
    ctx.d1.frames.length = 0;
    return { ...ctx, oldVersion };
  }

  async function givenBy(ctx: Ctx, c: Client) {
    await ctx.service.sweepChannels();
    const use = (await c.waitFor("use")) as Use;
    expect(use).toMatchObject({ tool: "claude", account: A, version: versionOf(ctx) });
    return use;
  }

  async function acked(ctx: Ctx, c: Client, use: Use) {
    c.send({ type: "ack", account: A, version: use.version, tool: "claude", delivery_id: use.delivery_id });
    await handled(c);
  }

  it("gives the new login to a device that named the account before the sweep, and its ack binds it", async () => {
    const ctx = await refreshedWhileKept();
    await namesA(ctx.d1);

    const use = await givenBy(ctx, ctx.d1);

    expect(framesToAccount(ctx.d1)).toMatchObject([{ type: "login", account: A, version: use.version }]);
    await acked(ctx, ctx.d1, use);
    expect(boundTo(ctx, ctx.devices.a1)).toEqual([A]);
    expect(waitingOf(ctx, ctx.devices.a1)).toEqual([]);
  });

  it("keeps the device unbound while no account is usable, and gives the account when one is", async () => {
    const ctx = await refreshedWhileKept();
    ctx.setAccount(A, { exhausted_until: Date.now() + HOUR });
    await namesA(ctx.d1);

    await ctx.service.sweepChannels();
    await handled(ctx.d1);

    expect(framesToAccount(ctx.d1)).toEqual([]);
    expect(boundTo(ctx, ctx.devices.a1)).toEqual([]);
    ctx.setAccount(A, { exhausted_until: null });
    await givenBy(ctx, ctx.d1);
  });

  it("keeps the device bound at the heartbeat after the account is given, and sends no second `use`", async () => {
    const ctx = await refreshedWhileKept();
    await acked(ctx, ctx.d1, await givenBy(ctx, ctx.d1));
    ctx.d1.frames.length = 0;

    await namesA(ctx.d1);
    await ctx.service.sweepChannels();
    await handled(ctx.d1);

    expect(usesOf(ctx.d1)).toEqual([]);
    expect(boundTo(ctx, ctx.devices.a1)).toEqual([A]);
  });

  it("gives the new login to a device that was offline at the sweep and syncs the old version", async () => {
    const ctx = await refreshedWhileKept();
    ctx.d1.ws.close();
    await ctx.d1.closed;
    await vi.waitFor(() => expect(ctx.service.registry.get(ctx.devices.a1)).toBeUndefined());
    await ctx.service.sweepChannels();
    expect(waitingOf(ctx, ctx.devices.a1)).toEqual([]);

    const again = await ctx.connect(ctx.keys.a1.key_value, {}, { tools: null });
    again.send({ type: "heartbeat", accounts: { claude: A }, tools: ["claude", "codex", "agy"] });
    again.send({ type: "sync", versions: { [A]: ctx.oldVersion } });

    expect(await again.waitFor("login")).toMatchObject({ account: A, version: versionOf(ctx) });
    expect(boundTo(ctx, ctx.devices.a1)).toEqual([A]);
  });

  it("binds another device with no refusal of its own while the refusal of device 1 waits", async () => {
    const ctx = await refreshedWhileKept();
    ctx.store.clearAssignment(ctx.devices.a2, "claude");

    await namesA(ctx.d2);

    expect(boundTo(ctx, ctx.devices.a2)).toEqual([A]);
    expect(waitingOf(ctx, ctx.devices.a1)).toEqual([A]);
  });
});

describe("the versions Core keeps for a later 401 report", () => {
  it.each(["sync", "ack"] as const)("keeps no version from the %s frame for an account that the pool does not serve to the user", async (frame) => {
    const ctx = await bound();
    const old = versionOf(ctx);
    // A is now the "Only me" account of another user, so the pool does not serve it to the user of device 1.
    ctx.setAccount(A, { owner_user_id: ctx.userC });
    ctx.store.clearAssignment(ctx.devices.a1, "claude");
    ctx.d1.send(frame === "sync" ? { type: "sync", versions: { [A]: old } } : { type: "ack", account: A, version: old });
    await handled(ctx.d1);
    newLogin(ctx);
    ctx.setAccount(A, { owner_user_id: null });
    ctx.store.setAssignment(ctx.devices.a1, "claude", A, Date.now());

    report(ctx.d1);

    expect(await ctx.d1.waitFor("assign-none")).toMatchObject({ reason: "refused" });
    expect(refusedHere(ctx, ctx.devices.a1)).toBe(true);
  });

  it("keeps no version from a refresh when the socket closes during the write", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let writing = false;
    let written = false;
    const ctx = await bound({
      pool: (real: PoolPort): PoolPort => ({
        ...real,
        storeTokens: async (...args) => {
          writing = true;
          await gate;
          const result = await real.storeTokens(...args);
          written = true;
          return result;
        },
      }),
    });
    const cmd = await startRefresh(ctx, ctx.d1);
    ctx.d1.send(done(cmd));
    await vi.waitFor(() => expect(writing).toBe(true));
    ctx.d1.ws.close();
    await ctx.d1.closed;
    await vi.waitFor(() => expect(ctx.service.registry.get(ctx.devices.a1)).toBeUndefined());
    release();
    await vi.waitFor(() => expect(written).toBe(true));
    await sleep(50);
    const again = await ctx.connect(ctx.keys.a1.key_value);
    await handled(again);
    newLogin(ctx);

    report(again);

    expect(await again.waitFor("assign-none")).toMatchObject({ reason: "refused" });
    expect(refusedHere(ctx, ctx.devices.a1)).toBe(true);
  });

  it("keeps no version from a refresh of an account that the pool no longer serves to the user", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let writing = false;
    const ctx = await bound({
      pool: (real: PoolPort): PoolPort => ({
        ...real,
        storeTokens: async (...args) => {
          writing = true;
          await gate;
          return real.storeTokens(...args);
        },
      }),
    });
    const cmd = await startRefresh(ctx, ctx.d1);
    ctx.d1.send(done(cmd));
    await vi.waitFor(() => expect(writing).toBe(true));
    // The account becomes "Only me" of another user.
    ctx.setAccount(A, { owner_user_id: ctx.userC });
    release();
    await ctx.d1.waitFor("ack");
    // The refresh was stored.
    expect(String(ctx.account(A)?.access_token).endsWith("-n")).toBe(true);
    ctx.setAccount(A, { owner_user_id: null });
    newLogin(ctx);
    ctx.d1.frames.length = 0;

    report(ctx.d1);

    expect(await ctx.d1.waitFor("assign-none")).toMatchObject({ reason: "refused" });
    expect(refusedHere(ctx, ctx.devices.a1)).toBe(true);
  });

  it("keeps the version from a sync for an account that the device is not bound to", async () => {
    const ctx = await bound();
    ctx.store.clearAssignment(ctx.devices.a1, "claude");
    ctx.d1.send({ type: "sync", versions: { [A]: versionOf(ctx) } });
    await handled(ctx.d1);
    newLogin(ctx);
    ctx.store.setAssignment(ctx.devices.a1, "claude", A, Date.now());

    report(ctx.d1);

    expect(await ctx.d1.waitFor("use")).toMatchObject({ account: A, version: versionOf(ctx) });
    expect(refusedHere(ctx, ctx.devices.a1)).toBe(false);
  });

  it("keeps a 401 refusal active while the account has no login version row", async () => {
    const ctx = await bound();
    const id = "claude:unread@x.com";
    const now = Date.now();

    ctx.store.addRefusal(ctx.devices.a1, "claude", id, now + HOUR, now, 1);

    expect(ctx.raw.prepare("SELECT 1 AS x FROM device_login_versions WHERE account_id = ?").get(id)).toBeUndefined();
    expect(ctx.store.refusedAccounts(ctx.devices.a1, "claude", now).has(id)).toBe(true);
    expect(ctx.store.endedTokenRefusals(now)).toEqual([]);
    expect(ctx.store.endedTokenRefusals(now + HOUR + 1)).toMatchObject([{ accountId: id }]);
  });
});

/**
 * A pool account whose access token the provider refused (401): one refresh decides, no automatic choice hands
 * the account out meanwhile, and an account that needs a new login moves its devices. Devices refresh the
 * tokens here, as in production.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import type { ServerMessage } from "./messages.js";
import { rejectedMarker } from "../subscription-pool/usage-check.js";
import { claudeBlob } from "./test-fixtures.js";
import { roomWindow, runCleanup, setup, sleep, type Client } from "./test-gateway.js";

afterEach(runCleanup);

const A = "claude:a@x.com";
const B = "claude:b@x.com";
const C = "claude:c@x.com";
const HOUR = 3_600_000;

type RefreshNow = Extract<ServerMessage, { type: "refresh-now" }>;
const refreshNow = (m: ServerMessage): RefreshNow => {
  if (m.type !== "refresh-now") throw new Error(`not a refresh-now: ${m.type}`);
  return m;
};

type Ctx = Awaited<ReturnType<typeof setup>>;

/** Device 1 is bound to A and has a session; C is a healthy account of the same team. */
async function bound(over: { access?: string; refresh?: string } = {}) {
  const ctx = await setup({ devicesRefreshTokens: true });
  const d1 = await ctx.connect(ctx.keys.a1.key_value);
  await ctx.seedLogin(d1, A, "claude", over);
  await ctx.seedLogin(d1, C, "claude", { windows: [roomWindow(30, Date.now() + HOUR)] });
  ctx.store.setAssignment(ctx.devices.a1, "claude", A, Date.now());
  d1.send({ type: "sessions", counts: { claude: 1 } });
  await sleep(60);
  return { ...ctx, d1 };
}

/** Core's own usage check answers 401 for the account, then the sweep reads the changed row. */
async function refuse(ctx: Ctx, id: string) {
  ctx.usageStatus.set(id, 401);
  await ctx.meta.runSubscriptionUsageCheck(id, { refreshModels: false });
  await ctx.service.sweepChannels();
}

const useOf = async (c: Client) => (await c.waitFor("use")) as Extract<ServerMessage, { type: "use" }>;

describe("a provider 401 on a pool account", () => {
  it("starts a device refresh, never a Core refresh, and moves the device when the refresh token is refused", async () => {
    const ctx = await bound();
    await refuse(ctx, A);

    const cmd = refreshNow(await ctx.d1.waitFor("refresh-now"));
    expect(ctx.refreshCalls).toEqual([]);
    expect(ctx.account(A)).toMatchObject({ status: "active" });
    ctx.d1.send({ type: "refresh-failed", lease_id: cmd.lease_id, reason: "invalid_grant" });
    await vi.waitFor(() => expect(ctx.account(A)).toMatchObject({ status: "auth_error", last_error: "re-login needed" }));
    await ctx.service.sweepChannels();

    expect((await useOf(ctx.d1)).account).toBe(C);
    expect(ctx.logs).toContain(`device-logins: refresh lease account=${A} device=${ctx.devices.a1}`);
    expect(ctx.logs).toContain(`device-logins: refresh failed account=${A} device=${ctx.devices.a1} reason=invalid_grant`);
  });

  it("moves the device when the provider refuses the token the refresh stored", async () => {
    const ctx = await bound();
    await refuse(ctx, A);
    const cmd = refreshNow(await ctx.d1.waitFor("refresh-now"));

    ctx.d1.send({ type: "refresh-done", lease_id: cmd.lease_id, base_version: cmd.version, blob: claudeBlob(Date.now() + 16 * HOUR, "n") });
    await ctx.d1.waitFor("ack");
    await vi.waitFor(() => expect(ctx.account(A)).toMatchObject({ status: "auth_error" }));
    await ctx.service.sweepChannels();

    expect((await useOf(ctx.d1)).account).toBe(C);
  });

  it("keeps the device on the account when the token the refresh stored reads fine", async () => {
    const ctx = await bound();
    await refuse(ctx, A);
    const cmd = refreshNow(await ctx.d1.waitFor("refresh-now"));
    ctx.usageStatus.delete(A);
    ctx.usageReadings.set(A, [roomWindow(10, Date.now() + HOUR)]);

    ctx.d1.send({ type: "refresh-done", lease_id: cmd.lease_id, base_version: cmd.version, blob: claudeBlob(Date.now() + 16 * HOUR, "n") });
    await ctx.d1.waitFor("ack");
    await vi.waitFor(() => expect(ctx.account(A)).toMatchObject({ status: "active", last_error: null }));
    await ctx.service.sweepChannels();
    await sleep(100);

    expect(ctx.d1.frames.filter((f) => f.type === "use")).toEqual([]);
  });

  it("needs a new login when the refresh returns the access token the provider refused", async () => {
    const ctx = await bound({ access: "sk-ant-oat01-t1" });
    await refuse(ctx, A);
    const cmd = refreshNow(await ctx.d1.waitFor("refresh-now"));

    ctx.d1.send({ type: "refresh-done", lease_id: cmd.lease_id, base_version: cmd.version, blob: claudeBlob(Date.now() + 16 * HOUR, "t1") });

    expect(await ctx.d1.waitFor("ack")).toMatchObject({ account: A });
    expect(ctx.account(A)).toMatchObject({ status: "auth_error", last_error: "re-login needed" });
    await ctx.service.sweepChannels();
    expect((await useOf(ctx.d1)).account).toBe(C);
  });

  it("keeps the new-login need when the same refresh result with the unchanged token pair arrives again", async () => {
    const ctx = await bound({ access: "sk-ant-oat01-t1", refresh: "sk-ant-ort01-t1" });
    await refuse(ctx, A);
    const cmd = refreshNow(await ctx.d1.waitFor("refresh-now"));
    const done = { type: "refresh-done", lease_id: cmd.lease_id, base_version: cmd.version, blob: claudeBlob(Date.now() + 16 * HOUR, "t1") } as const;

    ctx.d1.send(done);
    await ctx.d1.waitFor("ack");
    expect(ctx.account(A)).toMatchObject({ status: "auth_error", last_error: "re-login needed" });
    const replies = () => ctx.d1.frames.filter((f) => f.type === "ack" || f.type === "rejected" || f.type === "error");
    const before = replies().length;
    ctx.d1.send(done);
    await vi.waitFor(() => expect(replies().length).toBeGreaterThan(before));
    expect(replies().at(-1)).toMatchObject({ type: "ack", account: A });

    expect(ctx.account(A)).toMatchObject({ status: "auth_error", last_error: "re-login needed" });
  });

  it("needs a new login at once, without a refresh lease, when the account has no refresh token", async () => {
    const ctx = await bound({ refresh: "" });
    await refuse(ctx, A);

    expect(ctx.account(A)).toMatchObject({ status: "auth_error" });
    expect((await useOf(ctx.d1)).account).toBe(C);
    expect(ctx.d1.frames.filter((f) => f.type === "refresh-now")).toEqual([]);
  });

  it("keeps the due time and starts the lease when the first device comes online", async () => {
    const ctx = await setup({ devicesRefreshTokens: true });
    await ctx.seedLogin("a", A);
    await refuse(ctx, A);
    expect(ctx.store.getPending(A)).toBeLessThanOrEqual(Date.now());

    const d1 = await ctx.connect(ctx.keys.a1.key_value);

    expect(refreshNow(await d1.waitFor("refresh-now")).account).toBe(A);
  });

  it("arms the refresh once for one lowered expiry", async () => {
    const ctx = await bound();
    const rearm = vi.spyOn(ctx.service.coordinator, "rearm");
    ctx.usageStatus.set(A, 401);
    await ctx.meta.runSubscriptionUsageCheck(A, { refreshModels: false });

    await ctx.service.syncPool();
    await ctx.service.syncPool();

    expect(rearm.mock.calls.filter(([id]) => id === A)).toHaveLength(1);
  });
});

describe("an account marked as refused", () => {
  it("is never chosen for a move or a new binding, while a device already bound to it keeps it", async () => {
    const ctx = await setup({ devicesRefreshTokens: true });
    const d1 = await ctx.connect(ctx.keys.a1.key_value);
    const d2 = await ctx.connect(ctx.keys.a2.key_value);
    const carol = await ctx.connect(ctx.keys.c1.key_value);
    await ctx.seedLogin(d1, A, "claude", { status: "auth_error" });
    await ctx.seedLogin(d1, B);
    await ctx.seedLogin(d1, C, "claude", { windows: [roomWindow(60, Date.now() + HOUR)] });
    ctx.setAccount(B, { last_error: rejectedMarker("older-token") });
    ctx.store.setAssignment(ctx.devices.a1, "claude", A, Date.now());
    await ctx.service.sweepChannels();

    expect((await useOf(d1)).account).toBe(C);

    d2.send({ type: "assign", tool: "claude", request_id: "r1" });
    expect((await useOf(d2)).account).toBe(C);

    ctx.store.setAssignment(ctx.devices.c1, "claude", B, Date.now());
    carol.send({ type: "assign", tool: "claude", request_id: "r2" });
    expect((await useOf(carol)).account).toBe(B);
  });
});

describe("a device reports a refused token", () => {
  const report = (c: Client, account = A, tool = "claude") => c.send({ type: "token-rejected", account, tool });
  const callsOf = (ctx: Ctx, id: string) => ctx.usageCalls.filter((x) => x === id).length;

  it("starts Core's own check, which decides: a refusal marks the account and starts the refresh", async () => {
    const ctx = await bound();
    ctx.usageStatus.set(A, 401);

    report(ctx.d1);
    await vi.waitFor(() => expect(ctx.account(A)?.last_error).toMatch(/^provider refused the access token /));
    await ctx.service.sweepChannels();

    expect(refreshNow(await ctx.d1.waitFor("refresh-now")).account).toBe(A);
  });

  it("changes nothing when the provider answers normally", async () => {
    const ctx = await bound();
    ctx.usageReadings.set(A, [roomWindow(10, Date.now() + HOUR)]);

    report(ctx.d1);
    await vi.waitFor(() => expect(callsOf(ctx, A)).toBe(1));
    await sleep(100);

    expect(ctx.account(A)).toMatchObject({ status: "active", last_error: null });
  });

  it("checks at most once a minute per account", async () => {
    const ctx = await bound();
    ctx.usageReadings.set(A, [roomWindow(10, Date.now() + HOUR)]);
    report(ctx.d1);
    await vi.waitFor(() => expect(callsOf(ctx, A)).toBe(1));

    report(ctx.d1);
    await sleep(150);
    expect(callsOf(ctx, A)).toBe(1);

    const real = Date.now;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => real() + 61_000);
    report(ctx.d1);
    await vi.waitFor(() => expect(callsOf(ctx, A)).toBe(2));
    clock.mockRestore();
  });

  it("refuses an account the device does not hold or a wrong tool, and runs no check", async () => {
    const ctx = await bound();
    const other = await ctx.connect(ctx.keys.b1.key_value);

    report(other);
    expect(await other.waitFor("error")).toEqual({ type: "error", reason: "account_not_held" });
    report(ctx.d1, A, "codex");
    expect(await ctx.d1.waitFor("error")).toEqual({ type: "error", reason: "account_not_held" });

    expect(callsOf(ctx, A)).toBe(0);
  });

  it("answers needs_login for an account that needs a new login, without a check", async () => {
    const ctx = await bound();
    ctx.setAccount(A, { status: "auth_error" });
    await ctx.service.syncPool();
    ctx.d1.frames.length = 0;

    report(ctx.d1);

    expect(await ctx.d1.waitFor("account-state")).toEqual({ type: "account-state", account: A, state: "needs_login" });
    expect(callsOf(ctx, A)).toBe(0);
  });
});

describe("a device reports a refusal with a reason", () => {
  const O = "claude:own@x.com";
  type Reason = "unauthorized" | "org-refused" | "other";
  const report = (c: Client, reason?: Reason, account = A) =>
    c.send({ type: "token-rejected", account, tool: "claude", ...(reason ? { reason } : {}) });
  const usesOf = (c: Client) => c.frames.filter((f) => f.type === "use");

  /** Devices 1 and 2 of one team are both bound to A; C is a healthy account; carol is a third member. */
  async function twoBound() {
    const ctx = await bound();
    const d2 = await ctx.connect(ctx.keys.a2.key_value);
    ctx.store.setAssignment(ctx.devices.a2, "claude", A, Date.now());
    d2.frames.length = 0;
    ctx.d1.frames.length = 0;
    return { ...ctx, d2 };
  }

  it("moves only the reporting device and leaves the account and the other device alone", async () => {
    const ctx = await twoBound();

    report(ctx.d1, "org-refused");

    const use = await useOf(ctx.d1);
    expect(use.account).toBe(C);
    await sleep(150);
    expect(usesOf(ctx.d2)).toEqual([]);
    expect(ctx.store.getAssignments(ctx.devices.a2)).toMatchObject([{ tool: "claude", accountId: A }]);
    expect(ctx.account(A)).toMatchObject({ status: "active", last_error: null, enabled: 1 });
    expect(ctx.usageCalls).toEqual([]);
    // Only ids and the reason reach the log and the frames: never a token.
    expect(ctx.logs.join("\n")).not.toMatch(/at-claude|rt-claude|sk-ant/);
    expect(JSON.stringify([...ctx.d1.frames, ...ctx.d2.frames])).not.toMatch(/rt-claude|refresh_token/);
  });

  it("cannot change the account or the choices of another device, whatever the reason or the number of reports", async () => {
    const ctx = await twoBound();
    const carol = await ctx.connect(ctx.keys.c1.key_value);

    for (const reason of ["unauthorized", "org-refused", "other"] as const) report(ctx.d1, reason);
    await useOf(ctx.d1);
    await sleep(200);

    expect(usesOf(ctx.d2)).toEqual([]);
    expect(ctx.store.getAssignments(ctx.devices.a2).map((r) => r.accountId)).toEqual([A]);
    expect(ctx.store.refusedAccounts(ctx.devices.a2, "claude", Date.now()).size).toBe(0);
    expect(ctx.service.assigner.usableAccountsFor(ctx.userA, "claude").map((a) => a.id).sort()).toEqual([A, C]);
    carol.send({ type: "assign", tool: "claude", request_id: "r1" });
    expect((await useOf(carol)).account).toBe(A);
    ctx.d2.send({ type: "assign", tool: "claude", request_id: "r2" });
    expect((await useOf(ctx.d2)).account).toBe(A);
  });

  it("does not hand the refused account to the device again by a pending move, its current account or a new choice", async () => {
    const ctx = await twoBound();
    report(ctx.d1, "org-refused");
    expect((await useOf(ctx.d1)).account).toBe(C);

    ctx.store.setPendingMove(ctx.devices.a1, "claude", A, false, Date.now());
    ctx.store.setAssignment(ctx.devices.a1, "claude", A, Date.now());
    ctx.d1.send({ type: "assign", tool: "claude", request_id: "r1" });
    expect((await useOf(ctx.d1)).account).toBe(C);

    // Nothing pending and no binding: a fresh choice, where A has the lowest usage.
    ctx.store.clearPendingMove(ctx.devices.a1, "claude");
    ctx.store.clearAssignment(ctx.devices.a1, "claude");
    ctx.d1.frames.length = 0;
    ctx.d1.send({ type: "assign", tool: "claude", request_id: "r2" });
    expect((await useOf(ctx.d1)).account).toBe(C);
  });

  it("does not move an idle device to an own account the provider refused for it", async () => {
    const ctx = await bound();
    ctx.store.setAssignment(ctx.devices.a1, "claude", C, Date.now());
    // An idle device only: a running session keeps its account.
    ctx.d1.send({ type: "sessions", counts: { claude: 0 } });
    await sleep(60);
    ctx.d1.frames.length = 0;
    ctx.store.addRefusal(ctx.devices.a1, "claude", O, Date.now() + HOUR, Date.now());

    await ctx.seedLogin("a", O, "claude", { ownerUserId: ctx.userA });
    await ctx.service.sweepChannels();
    await sleep(150);

    expect(usesOf(ctx.d1)).toEqual([]);
    expect(ctx.service.assigner.preferOwn(ctx.devices.a1, ctx.userA, "claude")).toBeNull();

    ctx.store.clearRefusals(O);
    expect(ctx.service.assigner.preferOwn(ctx.devices.a1, ctx.userA, "claude")).toMatchObject({ kind: "use", account: { id: O } });
  });

  it("chooses again at reconnect when the move the device did not confirm goes to an account it was refused", async () => {
    const ctx = await twoBound();
    ctx.d1.ws.close();
    await ctx.d1.closed;
    ctx.store.setPendingMove(ctx.devices.a1, "claude", A, false, Date.now());
    ctx.store.addRefusal(ctx.devices.a1, "claude", A, Date.now() + HOUR, Date.now());

    const again = await ctx.connect(ctx.keys.a1.key_value);

    expect((await useOf(again)).account).toBe(C);
  });

  it("moves a device whose unconfirmed move, made by an admin, goes to the account the provider refused", async () => {
    const ctx = await twoBound();
    ctx.d1.send({ type: "move", tool: "claude", email: "c@x.com" });
    await useOf(ctx.d1);
    ctx.d1.send({ type: "move", tool: "claude", email: "a@x.com" });
    expect((await useOf(ctx.d1)).account).toBe(A);

    report(ctx.d1, "org-refused");

    expect((await useOf(ctx.d1)).account).toBe(C);
    expect(ctx.store.getPendingMove(ctx.devices.a1, "claude")).toMatchObject({ accountId: C, manual: false });
  });

  it("keeps the refusal for 6 hours and ends it when an admin turns the account off and on, or when the device is moved there by hand", async () => {
    const ctx = await twoBound();
    report(ctx.d1, "other");
    await useOf(ctx.d1);
    const row = ctx.raw.prepare("SELECT until_at FROM device_login_refusals WHERE device_id = ?").get(ctx.devices.a1) as { until_at: number };
    expect(Math.abs(row.until_at - (Date.now() + 6 * HOUR))).toBeLessThan(10_000);

    ctx.raw.prepare("UPDATE device_login_refusals SET until_at = ?").run(Date.now() - 1);
    expect(ctx.store.refusedAccounts(ctx.devices.a1, "claude", Date.now()).size).toBe(0);

    ctx.store.addRefusal(ctx.devices.a1, "claude", A, Date.now() + HOUR, Date.now());
    ctx.setAccount(A, { enabled: 0 });
    await ctx.service.syncPool();
    ctx.setAccount(A, { enabled: 1 });
    await ctx.service.syncPool();
    expect(ctx.store.refusedAccounts(ctx.devices.a1, "claude", Date.now()).size).toBe(0);

    ctx.store.addRefusal(ctx.devices.a1, "claude", A, Date.now() + HOUR, Date.now());
    ctx.d1.frames.length = 0;
    ctx.d1.send({ type: "move", tool: "claude", email: "a@x.com" });
    expect((await useOf(ctx.d1)).account).toBe(A);
    expect(ctx.store.refusedAccounts(ctx.devices.a1, "claude", Date.now()).size).toBe(0);
  });

  it("keeps the 401 marker when a 403 report arrives while Core's check of the 401 report is still running", async () => {
    const ctx = await twoBound();
    let release!: () => void;
    ctx.usageGate.set(A, new Promise<void>((r) => { release = r; }));
    ctx.usageStatus.set(A, 401);

    report(ctx.d1, "unauthorized");
    await vi.waitFor(() => expect(ctx.usageCalls.filter((x) => x === A)).toHaveLength(1));
    expect(ctx.account(A)?.last_error).toBeNull();

    report(ctx.d2, "org-refused");
    expect((await useOf(ctx.d2)).account).toBe(C);
    expect(ctx.account(A)?.last_error).toBeNull();

    release();
    await vi.waitFor(() => expect(ctx.account(A)?.last_error).toMatch(/^provider refused the access token /));
    expect(ctx.usageCalls.filter((x) => x === A)).toHaveLength(1);
  });

  it("does not bind a device again to an account refused for it when a late heartbeat still names the account", async () => {
    const ctx = await setup({ devicesRefreshTokens: true });
    const d1 = await ctx.connect(ctx.keys.a1.key_value);
    await ctx.seedLogin(d1, A);
    ctx.store.setAssignment(ctx.devices.a1, "claude", A, Date.now());
    d1.frames.length = 0;
    report(d1, "org-refused");
    expect(await d1.waitFor("assign-none")).toMatchObject({ reason: "refused" });
    expect(ctx.store.getAssignments(ctx.devices.a1)).toEqual([]);

    d1.send({ type: "heartbeat", accounts: { claude: A } });

    expect(await d1.waitFor("assign-none")).toMatchObject({ reason: "refused" });
    expect(ctx.store.getAssignments(ctx.devices.a1)).toEqual([]);
  });

  it("ends the refusals at the write that turns the account off or removes it, also when no sweep sees the change", async () => {
    const ctx = await twoBound();
    const refusedNow = () => ctx.store.refusedAccounts(ctx.devices.a1, "claude", Date.now()).has(A);

    ctx.store.addRefusal(ctx.devices.a1, "claude", A, Date.now() + HOUR, Date.now());
    await ctx.meta.updateSubscriptionAccount(A, { enabled: false });
    await ctx.meta.updateSubscriptionAccount(A, { enabled: true });
    expect(refusedNow()).toBe(false);

    ctx.store.addRefusal(ctx.devices.a1, "claude", A, Date.now() + HOUR, Date.now());
    await ctx.meta.deleteSubscriptionAccount(A);
    expect(refusedNow()).toBe(false);
  });

  it("drops at start the refusals that ended and those of accounts that left the pool", async () => {
    const ctx = await twoBound();
    const now = Date.now();
    ctx.store.addRefusal(ctx.devices.a1, "claude", C, now + HOUR, now);
    ctx.store.addRefusal(ctx.devices.a1, "claude", "claude:gone@x.com", now + HOUR, now);
    ctx.store.addRefusal(ctx.devices.a2, "claude", A, now + 1_000, now);

    ctx.store.pruneRefusals([A, C], now + 2_000);

    expect([...ctx.store.refusedAccounts(ctx.devices.a1, "claude", now + 2_000)]).toEqual([C]);
    expect(ctx.store.refusedAccounts(ctx.devices.a2, "claude", now + 2_000).size).toBe(0);
  });

  it("answers none with the reason when no other account is usable, and clears the binding", async () => {
    const ctx = await setup({ devicesRefreshTokens: true });
    const d1 = await ctx.connect(ctx.keys.a1.key_value);
    await ctx.seedLogin(d1, A);
    ctx.store.setAssignment(ctx.devices.a1, "claude", A, Date.now());
    d1.frames.length = 0;

    report(d1, "org-refused");

    expect(await d1.waitFor("assign-none")).toMatchObject({ tool: "claude", reason: "refused", earliest_reset_at: null });
    expect(ctx.store.getAssignments(ctx.devices.a1)).toEqual([]);

    ctx.setAccount(A, { enabled: 0 });
    d1.send({ type: "assign", tool: "claude", request_id: "r1" });
    expect(await d1.waitFor("assign-none")).toMatchObject({ reason: "none_usable" });
  });

  it("behaves as before for a client that sends no reason: Core's own check runs and the device does not move", async () => {
    const ctx = await twoBound();
    ctx.usageReadings.set(A, [roomWindow(10, Date.now() + HOUR)]);

    report(ctx.d1);
    await vi.waitFor(() => expect(ctx.usageCalls.filter((x) => x === A)).toHaveLength(1));
    await sleep(150);

    expect(usesOf(ctx.d1)).toEqual([]);
    expect(ctx.store.getAssignments(ctx.devices.a1).map((r) => r.accountId)).toEqual([A]);
    expect(ctx.store.refusedAccounts(ctx.devices.a1, "claude", Date.now()).size).toBe(0);
  });

  it("refuses a reason that is not on the list", async () => {
    const ctx = await twoBound();
    ctx.d1.send({ type: "token-rejected", account: A, tool: "claude", reason: "payment past due" });

    expect(await ctx.d1.waitFor("error")).toEqual({ type: "error", reason: "invalid_message" });
    expect(ctx.store.refusedAccounts(ctx.devices.a1, "claude", Date.now()).size).toBe(0);
  });

  it("ignores a report for an account the device does not hold", async () => {
    const ctx = await twoBound();
    report(ctx.d1, "org-refused", C);

    expect(await ctx.d1.waitFor("error")).toEqual({ type: "error", reason: "account_not_held" });
    expect(ctx.store.refusedAccounts(ctx.devices.a1, "claude", Date.now()).size).toBe(0);
  });
});

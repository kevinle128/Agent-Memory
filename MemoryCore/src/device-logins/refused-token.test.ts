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

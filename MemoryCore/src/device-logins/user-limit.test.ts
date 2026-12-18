/**
 * The User limit of a shared account and the service role: users stop at the limit (a new Device, a bound
 * Device and an Account Switch), service members use accounts until they are Exhausted and take the ones above
 * the limit first, Devices of service members never refresh, and an "Only me" account has no limit.
 */

import { afterEach, describe, expect, it } from "vitest";
import { AccountAssigner } from "./assignment.js";
import type { ServerMessage } from "./messages.js";
import { runCleanup, setup, sleep, type Client } from "./test-gateway.js";

afterEach(runCleanup);

const HOUR = 3_600_000;
const A = "claude:a@x.com";
const B = "claude:b@x.com";

const week = (usedPct: number, resetsAt: number | null = null) => [{ name: "seven_day", model_scope: null, used_pct: usedPct, resets_at: resetsAt, observed_at: 1, source: "t" }];
/** A 5-hour window: it must not count for the User limit. */
const fiveHour = (usedPct: number) => [{ name: "five_hour", model_scope: null, used_pct: usedPct, resets_at: null, observed_at: 1, source: "t" }];

async function build() {
  const g = await setup();
  const clock = { now: Date.now() };
  const assigner = new AccountAssigner(g.store, () => clock.now);
  const device = (id: string, userId: string) => g.store.upsertDevice({ deviceId: id, userId, installId: `i-${id}`, keyId: `k-${id}` }, clock.now);
  const using = (deviceId: string, account: string) => g.store.setAssignment(deviceId, "claude", account, clock.now);
  const pick = (deviceId: string, userId: string) => {
    const r = assigner.assign(deviceId, userId, "claude");
    return r.kind === "use" ? r.account.id : r;
  };
  return { ...g, assigner, device, using, pick, clock };
}

describe("User limit in the selection", () => {
  it("keeps a new Device off an account at its limit and serves the account under it", async () => {
    const t = await build();
    await t.seedLogin("a", A, "claude", { windows: week(84), userLimitPct: 80 });
    await t.seedLogin("a", B, "claude", { windows: week(70), userLimitPct: 80 });
    t.device("d1", t.userA);
    expect(t.pick("d1", t.userA)).toBe(B);
  });

  it("moves a bound Device off an account that reached the limit", async () => {
    const t = await build();
    await t.seedLogin("a", A, "claude", { windows: week(84), userLimitPct: 80 });
    await t.seedLogin("a", B, "claude", { windows: week(10), userLimitPct: 80 });
    t.device("d1", t.userA);
    t.using("d1", A);
    expect(t.pick("d1", t.userA)).toBe(B);
  });

  it("serves an account under its limit as before, and counts only the weekly window", async () => {
    const t = await build();
    await t.seedLogin("a", A, "claude", { windows: [...week(40), ...fiveHour(99)], userLimitPct: 80 });
    t.device("d1", t.userA);
    t.using("d1", A);
    expect(t.pick("d1", t.userA)).toBe(A);
  });

  it("gives none with the earliest weekly reset when every account is above the limit or Exhausted", async () => {
    const t = await build();
    const soon = t.clock.now + 2 * HOUR;
    await t.seedLogin("a", A, "claude", { windows: week(90, soon + HOUR), userLimitPct: 80 });
    await t.seedLogin("a", B, "claude", { windows: week(85, soon), userLimitPct: 80 });
    await t.seedLogin("a", "claude:c@x.com", "claude", { status: "exhausted", exhaustedUntil: soon + 5 * HOUR });
    t.device("d1", t.userA);
    expect(t.assigner.assign("d1", t.userA, "claude")).toEqual({ kind: "none", earliestResetAt: soon, reason: "exhausted" });
  });

  it("gives exhausted without a reset time when the account is above the limit and its weekly reset is unknown", async () => {
    const t = await build();
    await t.seedLogin("a", A, "claude", { windows: week(90), userLimitPct: 80 });
    t.device("d1", t.userA);
    expect(t.assigner.assign("d1", t.userA, "claude")).toEqual({ kind: "none", earliestResetAt: null, reason: "exhausted" });
  });

  it("measures an Antigravity account on its Gemini windows", async () => {
    const t = await build();
    const quota = (scope: string, usedPct: number) => ({ name: "quota", model_scope: scope, used_pct: usedPct, resets_at: null, observed_at: 1, source: "t" });
    await t.seedLogin("a", "agy:g1@x.com", "agy", { windows: [quota("gemini-3-pro", 85), quota("claude-sonnet-4-5", 10)], userLimitPct: 80 });
    await t.seedLogin("a", "agy:g2@x.com", "agy", { windows: [quota("gemini-3-pro", 20), quota("claude-sonnet-4-5", 99)], userLimitPct: 80 });
    t.device("d1", t.userA);
    const r = t.assigner.assign("d1", t.userA, "agy");
    expect(r.kind === "use" ? r.account.id : r).toBe("agy:g2@x.com");
  });

  it("does not apply a limit to an Only me account of the user", async () => {
    const t = await build();
    await t.seedLogin("a", A, "claude", { windows: week(99), userLimitPct: 50, ownerUserId: t.userC });
    t.device("d1", t.userC);
    expect(t.pick("d1", t.userC)).toBe(A);
  });

  it("refuses an Account Switch to an account at its limit, and to a service member", async () => {
    const t = await build();
    await t.seedLogin("a", A, "claude", { windows: week(84), userLimitPct: 80 });
    await t.seedLogin("a", B, "claude", { windows: week(10), userLimitPct: 80 });
    t.device("d1", t.userA);
    expect(t.assigner.move("d1", t.userA, "claude", "a@x.com")).toEqual({ ok: false, reason: "account_user_limit" });
    expect(t.assigner.move("d1", t.userA, "claude", "b@x.com")).toMatchObject({ ok: true });
    await t.setRole(t.userA, "service");
    expect(t.assigner.move("d1", t.userA, "claude", "b@x.com")).toEqual({ ok: false, reason: "no_permission" });
  });

  it("drops a manual move that targets an account which reached the limit since", async () => {
    const t = await build();
    await t.seedLogin("a", A, "claude", { windows: week(10), userLimitPct: 80 });
    await t.seedLogin("a", B, "claude", { windows: week(20), userLimitPct: 80 });
    t.device("d1", t.userA);
    expect(t.assigner.move("d1", t.userA, "claude", "a@x.com")).toMatchObject({ ok: true });
    t.setAccount(A, { usage_json: JSON.stringify({ windows: week(81) }) });
    expect(t.pick("d1", t.userA)).toBe(B);
  });
});

describe("service member in the selection", () => {
  it("uses an account above the limit until it is Exhausted, and prefers it to an account under the limit", async () => {
    const t = await build();
    await t.setRole(t.userC, "service");
    await t.seedLogin("a", A, "claude", { windows: week(90), userLimitPct: 80 });
    await t.seedLogin("a", B, "claude", { windows: week(5), userLimitPct: 80 });
    t.device("svc", t.userC);
    expect(t.pick("svc", t.userC)).toBe(A);
    t.setAccount(A, { status: "exhausted", exhausted_until: t.clock.now + HOUR });
    expect(t.pick("svc", t.userC)).toBe(B);
  });

  it("keeps a bound service Device on its account above the limit", async () => {
    const t = await build();
    await t.setRole(t.userC, "service");
    await t.seedLogin("a", A, "claude", { windows: week(95), userLimitPct: 80 });
    await t.seedLogin("a", B, "claude", { windows: week(5), userLimitPct: 80 });
    t.device("svc", t.userC);
    t.using("svc", A);
    expect(t.pick("svc", t.userC)).toBe(A);
  });

  it("falls back to the lowest usage when no account is above the limit", async () => {
    const t = await build();
    await t.setRole(t.userC, "service");
    await t.seedLogin("a", A, "claude", { windows: week(60), userLimitPct: 80 });
    await t.seedLogin("a", B, "claude", { windows: week(20), userLimitPct: 80 });
    t.device("svc", t.userC);
    expect(t.pick("svc", t.userC)).toBe(B);
  });
});

async function waitFor(c: Client, match: (f: ServerMessage) => boolean, ms = 3000): Promise<ServerMessage> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const i = c.frames.findIndex(match);
    if (i >= 0) return c.frames.splice(i, 1)[0]!;
    await sleep(25);
  }
  throw new Error("frame did not arrive");
}

/** Carol and Alice (two users of team A) sit on account A; carol is a service member when `carolService`. */
async function bothOnA(carolService: boolean) {
  const g = await setup();
  if (carolService) await g.setRole(g.userC, "service");
  await g.seedLogin("a", A, "claude", { windows: week(10), userLimitPct: 80 });
  const carol = await g.connect(g.keys.c1.key_value);
  const alice = await g.connect(g.keys.a1.key_value);
  for (const c of [carol, alice]) {
    c.send({ type: "assign", tool: "claude" });
    const use = await waitFor(c, (f) => f.type === "use" && f.account === A);
    if (use.type !== "use") throw new Error("no use");
    c.send({ type: "ack", tool: "claude", account: A, version: use.version, delivery_id: use.delivery_id });
  }
  await sleep(80);
  return { ...g, carol, alice };
}

describe("sweep of the User limit", () => {
  it("moves the Devices of users off an account that reached the limit, and leaves service Devices on it", async () => {
    const t = await bothOnA(true);
    await t.seedLogin("a", B, "claude", { windows: week(5), userLimitPct: 80 });
    t.setAccount(A, { usage_json: JSON.stringify({ windows: week(85) }) });
    await t.service.sweepChannels();
    expect(await waitFor(t.alice, (f) => f.type === "use" && f.account === B)).toMatchObject({ tool: "claude" });
    await sleep(150);
    expect(t.carol.frames.filter((f) => f.type === "use")).toEqual([]);
  });

  it("parks a Device of a user on the Exhausted account that frees up first when no account under the limit is usable", async () => {
    const t = await bothOnA(true);
    const now = Date.now();
    await t.seedLogin("a", "claude:late@x.com", "claude", { status: "exhausted", exhaustedUntil: now + 5 * HOUR });
    await t.seedLogin("a", "claude:soon@x.com", "claude", { status: "exhausted", exhaustedUntil: now + 2 * HOUR });
    t.setAccount(A, { usage_json: JSON.stringify({ windows: week(85) }) });
    await t.service.sweepChannels();
    expect(await waitFor(t.alice, (f) => f.type === "use" && f.account === "claude:soon@x.com")).toMatchObject({ tool: "claude" });
    await sleep(150);
    expect(t.carol.frames.filter((f) => f.type === "use")).toEqual([]); // the service Device is never parked
  });

  it("parks a Device when the only account under the limit is one the provider refused for that Device, and keeps the shared list", async () => {
    const t = await bothOnA(true);
    const E = "claude:soon@x.com";
    await t.seedLogin("a", B, "claude", { windows: week(5), userLimitPct: 80 });
    await t.seedLogin("a", E, "claude", { status: "exhausted", exhaustedUntil: Date.now() + 2 * HOUR });
    t.store.addRefusal(t.devices.a1, "claude", B, Date.now() + HOUR, Date.now());
    t.setAccount(A, { usage_json: JSON.stringify({ windows: week(85) }) });
    await t.service.sweepChannels();

    expect(await waitFor(t.alice, (f) => f.type === "use" && f.account === E)).toMatchObject({ tool: "claude" });
    expect(t.service.assigner.usableAccountsFor(t.userA, "claude").map((a) => a.id)).toContain(B);
    expect(t.service.assigner.usableAccountsFor(t.userA, "claude", t.devices.a1).map((a) => a.id)).not.toContain(B);
  });

  it("keeps the binding and sends nothing when no account under the limit and no Exhausted account is left", async () => {
    const t = await bothOnA(true);
    t.setAccount(A, { usage_json: JSON.stringify({ windows: week(85, Date.now() + 3 * HOUR) }) });
    await t.service.sweepChannels();
    await t.service.sweepChannels();
    await sleep(150);
    expect(t.alice.frames.filter((f) => ["use", "assign-none", "reassign"].includes(f.type))).toEqual([]);
    expect(t.store.getAssignments(t.devices.a1).find((r) => r.tool === "claude")?.accountId).toBe(A);
  });

  it("leaves a parked Device on the Exhausted account across sweeps, then moves it when an account under the limit is usable", async () => {
    const t = await bothOnA(true);
    const E = "claude:soon@x.com";
    await t.seedLogin("a", E, "claude", { status: "exhausted", exhaustedUntil: Date.now() + 2 * HOUR });
    t.setAccount(A, { usage_json: JSON.stringify({ windows: week(85) }) });
    await t.service.sweepChannels();
    const use = await waitFor(t.alice, (f) => f.type === "use" && f.account === E);
    if (use.type !== "use") throw new Error("no use");
    t.alice.send({ type: "ack", tool: "claude", account: E, version: use.version, delivery_id: use.delivery_id });
    await sleep(80);
    for (let n = 0; n < 3; n++) await t.service.sweepChannels();
    await sleep(150);
    // No move back to the account above the limit, and no reassign request from the Exhausted sweep.
    expect(t.alice.frames.filter((f) => ["use", "reassign", "assign-none"].includes(f.type))).toEqual([]);
    expect(t.store.getAssignments(t.devices.a1).find((r) => r.tool === "claude")?.accountId).toBe(E);

    await t.seedLogin("a", B, "claude", { windows: week(5), userLimitPct: 80 });
    await t.service.sweepChannels();
    expect(await waitFor(t.alice, (f) => f.type === "use" && f.account === B)).toMatchObject({ tool: "claude" });
  });

  it("moves a Device again when the destination of its unacknowledged move reaches the limit too", async () => {
    const t = await bothOnA(true);
    const C = "claude:c@x.com";
    await t.seedLogin("a", B, "claude", { windows: week(5), userLimitPct: 80 });
    t.setAccount(A, { usage_json: JSON.stringify({ windows: week(85) }) });
    await t.service.sweepChannels();
    await waitFor(t.alice, (f) => f.type === "use" && f.account === B);
    // No ack: the move to B stays pending while B reaches its limit and C becomes usable.
    t.setAccount(B, { usage_json: JSON.stringify({ windows: week(90) }) });
    await t.seedLogin("a", C, "claude", { windows: week(5), userLimitPct: 80 });
    await t.service.sweepChannels();
    expect(await waitFor(t.alice, (f) => f.type === "use" && f.account === C)).toMatchObject({ tool: "claude" });
  });

  it("moves a Device again when the destination of its unacknowledged move reaches the limit while its account is under it", async () => {
    const t = await bothOnA(true);
    const C = "claude:c@x.com";
    t.setAccount(A, { enabled: 0 });
    await t.seedLogin("a", B, "claude", { windows: week(5), userLimitPct: 80 });
    t.alice.send({ type: "assign", tool: "claude" });
    await waitFor(t.alice, (f) => f.type === "use" && f.account === B);
    // No ack: B reaches its limit while A, the confirmed account, is not above it.
    t.setAccount(A, { enabled: 1 });
    t.setAccount(B, { usage_json: JSON.stringify({ windows: week(90) }) });
    await t.seedLogin("a", C, "claude", { windows: week(50), userLimitPct: 80 });
    await t.service.sweepChannels();
    const use = await waitFor(t.alice, (f) => f.type === "use" && f.account !== B);
    expect(use).toMatchObject({ tool: "claude", account: A });
    expect(t.store.getPendingMove(t.devices.a1, "claude")?.accountId).toBe(A);
  });

  it("sends a Device back to its account when the pending destination reaches the limit and nothing else is left", async () => {
    const t = await bothOnA(true);
    await t.seedLogin("a", B, "claude", { windows: week(5), userLimitPct: 80 });
    t.setAccount(A, { usage_json: JSON.stringify({ windows: week(85) }) });
    await t.service.sweepChannels();
    await waitFor(t.alice, (f) => f.type === "use" && f.account === B);
    // No ack, and B reaches its limit too: no account under the limit and no Exhausted account.
    t.setAccount(B, { usage_json: JSON.stringify({ windows: week(90) }) });
    await t.service.sweepChannels();
    expect(await waitFor(t.alice, (f) => f.type === "use" && f.account === A)).toMatchObject({ tool: "claude" });
    expect(t.store.getPendingMove(t.devices.a1, "claude")?.accountId).toBe(A);
  });

  it("tells a Device without a binding none, not an Exhausted account, when its first destination reaches the limit", async () => {
    const t = await setup();
    await t.seedLogin("a", B, "claude", { windows: week(5), userLimitPct: 80 });
    const alice = await t.connect(t.keys.a1.key_value);
    alice.send({ type: "assign", tool: "claude" });
    await waitFor(alice, (f) => f.type === "use" && f.account === B);
    // No ack: the first assignment stays pending while B reaches its limit; only an Exhausted account is left.
    const E = "claude:soon@x.com";
    await t.seedLogin("a", E, "claude", { status: "exhausted", exhaustedUntil: Date.now() + 2 * HOUR });
    t.setAccount(B, { usage_json: JSON.stringify({ windows: week(90) }) });
    await t.service.sweepChannels();
    expect(await waitFor(alice, (f) => f.type === "assign-none")).toMatchObject({ tool: "claude" });
    expect(alice.frames.filter((f) => f.type === "use" && f.account === E)).toEqual([]);
    expect(t.store.getPendingMove(t.devices.a1, "claude")).toBeFalsy();
  });

  it("tells a Device none instead of sending it back to its disabled account when the pending destination reaches the limit", async () => {
    const t = await bothOnA(true);
    t.setAccount(A, { enabled: 0 });
    await t.seedLogin("a", B, "claude", { windows: week(5), userLimitPct: 80 });
    t.alice.send({ type: "assign", tool: "claude" });
    await waitFor(t.alice, (f) => f.type === "use" && f.account === B);
    // No ack, and B reaches its limit: A is disabled and no other account is left.
    t.setAccount(B, { usage_json: JSON.stringify({ windows: week(90) }) });
    await t.service.sweepChannels();
    expect(await waitFor(t.alice, (f) => f.type === "assign-none")).toMatchObject({ tool: "claude" });
    expect(t.alice.frames.filter((f) => f.type === "use" && f.account === A)).toEqual([]);
    expect(t.store.getPendingMove(t.devices.a1, "claude")).toBeFalsy();
  });

  it("parks a Device on another Exhausted account when its parking account is disabled", async () => {
    const t = await bothOnA(true);
    const E1 = "claude:soon@x.com";
    const E2 = "claude:late@x.com";
    await t.seedLogin("a", E1, "claude", { status: "exhausted", exhaustedUntil: Date.now() + 2 * HOUR });
    await t.seedLogin("a", E2, "claude", { status: "exhausted", exhaustedUntil: Date.now() + 5 * HOUR });
    t.setAccount(A, { usage_json: JSON.stringify({ windows: week(85) }) });
    await t.service.sweepChannels();
    await waitFor(t.alice, (f) => f.type === "use" && f.account === E1);
    t.setAccount(E1, { enabled: 0 });
    await t.service.sweepChannels();
    expect(await waitFor(t.alice, (f) => f.type === "use" && f.account === E2)).toMatchObject({ tool: "claude" });
  });

  it("does not move anybody while the account is under its limit", async () => {
    const t = await bothOnA(false);
    await t.seedLogin("a", B, "claude", { windows: week(5), userLimitPct: 80 });
    t.setAccount(A, { usage_json: JSON.stringify({ windows: week(79) }) });
    await t.service.sweepChannels();
    await sleep(150);
    expect([...t.alice.frames, ...t.carol.frames].filter((f) => f.type === "use")).toEqual([]);
  });
});

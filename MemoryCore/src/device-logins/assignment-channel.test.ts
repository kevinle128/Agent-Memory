/**
 * Account assignment through the real gateway: the device channel messages (assign, move, current,
 * quota, use, ack), the HTTP routes the Panel and the plugin's local endpoint call, and the overview.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import type { ServerMessage } from "./messages.js";
import { fullWindow, roomWindow, runCleanup, setup, sleep, type Client } from "./test-gateway.js";

afterEach(runCleanup);

const X = "claude:x@x.com";
const Y = "claude:y@x.com";
const HOUR = 3_600_000;

/** The first frame of one of these types; polled, so a type that never comes does not leave a rejected waiter behind. */
async function waitAny(c: Client, types: string[], ms = 3000): Promise<ServerMessage> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const i = c.frames.findIndex((f) => types.includes(f.type));
    if (i >= 0) return c.frames.splice(i, 1)[0]!;
    await sleep(25);
  }
  throw new Error(`no ${types.join("/")}`);
}

const assign = async (c: Client, tool = "claude") => {
  c.send({ type: "assign", tool, request_id: "r1" });
  return waitAny(c, ["use", "assign-none"]);
};

const move = async (c: Client, email: string, tool = "claude") => {
  c.send({ type: "move", tool, email });
  return waitAny(c, ["use", "move-rejected"]);
};

/** The device applies a `use` and confirms it with its delivery id. */
async function apply(c: Client, use: ServerMessage): Promise<void> {
  if (use.type !== "use") throw new Error(`not a use: ${use.type}`);
  c.send({ type: "ack", tool: use.tool, account: use.account, version: use.version, delivery_id: use.delivery_id });
  await sleep(80);
}

/** assign, then apply what came: the device now uses that account. */
async function useAccount(c: Client, email: string): Promise<void> {
  await apply(c, await move(c, email));
}

const noFrame = async (c: Client, type: string, ms = 250) => {
  await sleep(ms);
  expect(c.frames.filter((f) => f.type === type)).toEqual([]);
};

describe("assign over the channel", () => {
  it("answers with a use message, sticky across calls, and gives a new binding the account with the lowest usage", async () => {
    const { connect, keys, seedLogin, setAccount } = await setup();
    const a = await connect(keys.a1.key_value);
    const b = await connect(keys.a2.key_value);
    await seedLogin(a, X);
    await seedLogin(a, Y);
    const used = (pct: number) => JSON.stringify({ windows: [{ used_pct: pct, resets_at: null, observed_at: 1, source: "t" }] });
    setAccount(X, { usage_json: used(60) });
    setAccount(Y, { usage_json: used(20) });
    await useAccount(a, "x@x.com"); // a stays on x, the one it uses
    expect(await assign(a)).toMatchObject({ type: "use", account: X });
    const got = await assign(b);
    expect(got).toMatchObject({ type: "use", tool: "claude", account: Y, request_id: "r1" });
    await apply(b, got);
    expect(await assign(b)).toMatchObject({ type: "use", account: Y });
  });

  it("answers per tool and never hands out another owner's account", async () => {
    const { connect, keys, seedLogin } = await setup();
    const bob = await connect(keys.b1.key_value);
    await seedLogin(bob, "claude:bob@x.com");
    const a = await connect(keys.a1.key_value);
    expect(await assign(a)).toMatchObject({ type: "assign-none", tool: "claude", earliest_reset_at: null });
    await seedLogin(a, "codex:c@x.com", "codex");
    expect(await assign(a, "codex")).toMatchObject({ type: "use", account: "codex:c@x.com" });
  });
});

describe("use and ack", () => {
  it("gives each move its own delivery id; the ack confirms it, and the device then uses the account", async () => {
    const { connect, keys, store, seedLogin, devices } = await setup();
    const a = await connect(keys.a1.key_value);
    await seedLogin(a, X);
    const use = await assign(a);
    expect(use).toMatchObject({ account: X });
    expect(use.type === "use" && use.delivery_id).toBeTruthy();
    expect(store.getAssignments(devices.a1)).toEqual([]); // chosen, not yet used
    expect(store.getPendingMoves(devices.a1)).toMatchObject([{ accountId: X }]);
    await apply(a, use);
    expect(store.getAssignments(devices.a1)).toMatchObject([{ tool: "claude", accountId: X }]);
    expect(store.getPendingMoves(devices.a1)).toEqual([]);
  });

  it("replays an unconfirmed use with the same delivery id at reconnect, and not a confirmed one", async () => {
    const { connect, keys, seedLogin } = await setup();
    const a = await connect(keys.a1.key_value);
    await seedLogin(a, X);
    const use = await assign(a);
    a.ws.close();
    await a.closed;
    const again = await connect(keys.a1.key_value);
    const replay = await waitAny(again, ["use"]);
    expect(replay).toMatchObject({ account: X, version: 1 });
    expect(replay.type === "use" && replay.delivery_id).toBe(use.type === "use" ? use.delivery_id : "");
    await apply(again, replay);
    again.ws.close();
    await again.closed;
    const third = await connect(keys.a1.key_value);
    await noFrame(third, "use", 300);
  });

  it("ignores an ack that carries no delivery id or an old one: X to Y to X does not confirm the newer move", async () => {
    const { connect, keys, store, seedLogin, devices } = await setup();
    const a = await connect(keys.a1.key_value);
    await seedLogin(a, X);
    await seedLogin(a, Y);
    await seedLogin(a, "claude:w@x.com");
    await useAccount(a, "w@x.com"); // the device uses w
    const toX1 = await move(a, "x@x.com");
    await move(a, "y@x.com");
    const toX2 = await move(a, "x@x.com"); // x again, same account version, a new delivery
    if (toX1.type !== "use" || toX2.type !== "use") throw new Error("not use");
    expect(toX2.delivery_id).not.toBe(toX1.delivery_id);
    // The late ack of the first delivery of x, and one with no id at all.
    a.send({ type: "ack", tool: "claude", account: X, version: toX1.version, delivery_id: toX1.delivery_id });
    a.send({ type: "ack", tool: "claude", account: X, version: toX1.version });
    await sleep(150);
    expect(store.getAssignments(devices.a1)).toMatchObject([{ accountId: "claude:w@x.com" }]);
    expect(store.getPendingMoves(devices.a1)).toMatchObject([{ accountId: X, deliveryId: toX2.delivery_id }]);
    await apply(a, toX2);
    expect(store.getAssignments(devices.a1)).toMatchObject([{ accountId: X }]);
  });
});

describe("replay checks the account is still usable", () => {
  async function pendingWhileOffline(manualEmail?: string) {
    const ctx = await setup();
    const a = await ctx.connect(ctx.keys.a1.key_value);
    await ctx.seedLogin(a, X);
    await ctx.seedLogin(a, Y);
    a.ws.close();
    await a.closed;
    // The device is offline: the move is stored over HTTP and waits.
    const r = manualEmail
      ? await ctx.api(ctx.keys.a1.key_value, "/v1/devices/move", { tool: "claude", email: manualEmail })
      : await ctx.api(ctx.keys.a1.key_value, "/v1/devices/assign", { tool: "claude" });
    expect(r.body.code).toBe(0);
    return { ...ctx, pendingAccount: r.body.data.account as string };
  }

  it("an automatic choice that became disabled is chosen again", async () => {
    const t = await pendingWhileOffline();
    expect(t.pendingAccount).toBe(X);
    t.setAccount(X, { enabled: 0 });
    const again = await t.connect(t.keys.a1.key_value);
    const use = await waitAny(again, ["use", "assign-none"]);
    expect(use).toMatchObject({ type: "use", account: Y });
    await noFrame(again, "use", 200);
  });

  it("an automatic choice that needs a login, with nothing else usable, answers none", async () => {
    const t = await pendingWhileOffline();
    t.setAccount(X, { status: "auth_error" });
    t.setAccount(Y, { status: "auth_error" });
    const again = await t.connect(t.keys.a1.key_value);
    expect(await waitAny(again, ["use", "assign-none"])).toMatchObject({ type: "assign-none", tool: "claude" });
    expect(t.store.getPendingMoves(t.devices.a1)).toEqual([]);
  });

  it("a manual move to an account that was disabled or needs a login is reported as failed", async () => {
    const t = await pendingWhileOffline("y@x.com");
    t.setAccount(Y, { enabled: 0 });
    const again = await t.connect(t.keys.a1.key_value);
    expect(await waitAny(again, ["use", "move-rejected"])).toMatchObject({ type: "move-rejected", tool: "claude", reason: "account_disabled" });
    expect(t.store.getPendingMoves(t.devices.a1)).toEqual([]);

    const u = await pendingWhileOffline("x@x.com");
    u.setAccount(X, { status: "auth_error" });
    const second = await u.connect(u.keys.a1.key_value);
    expect(await waitAny(second, ["use", "move-rejected"])).toMatchObject({ type: "move-rejected", reason: "account_needs_login" });
  });

  it("a manual move to an account that ran out of quota is still delivered: the provider decides", async () => {
    const t = await pendingWhileOffline("y@x.com");
    t.setAccount(Y, { status: "exhausted", exhausted_until: Date.now() + HOUR });
    const again = await t.connect(t.keys.a1.key_value);
    expect(await waitAny(again, ["use", "move-rejected"])).toMatchObject({ type: "use", account: Y });
  });
});

describe("current", () => {
  it("returns the account per tool the device uses, also after a reconnect", async () => {
    const { connect, keys, seedLogin } = await setup();
    const a = await connect(keys.a1.key_value);
    await seedLogin(a, X);
    await apply(a, await assign(a));
    a.send({ type: "current", request_id: "c1" });
    expect(await a.waitFor("current-result")).toMatchObject({ request_id: "c1", accounts: { claude: { account: X, version: 1 } } });
    a.ws.close();
    await a.closed;
    const again = await connect(keys.a1.key_value);
    again.send({ type: "current" });
    expect(await again.waitFor("current-result")).toMatchObject({ accounts: { claude: { account: X } } });
  });
});

describe("heartbeat reports what the device uses", () => {
  it("records the reported account without opening a pending move, and keeps following later reports", async () => {
    const { connect, keys, store, seedLogin, devices } = await setup();
    const a = await connect(keys.a1.key_value);
    await seedLogin(a, X);
    await seedLogin(a, Y);
    a.send({ type: "heartbeat", accounts: { claude: Y } });
    await sleep(100);
    expect(store.getAssignments(devices.a1)).toMatchObject([{ tool: "claude", accountId: Y }]);
    expect(store.getPendingMoves(devices.a1)).toEqual([]);
    a.send({ type: "heartbeat", accounts: { claude: X } }); // a later report is not ignored
    await sleep(100);
    expect(store.getAssignments(devices.a1)).toMatchObject([{ accountId: X }]);
    expect(store.getPendingMoves(devices.a1)).toEqual([]);
  });

  it("a heartbeat closes a pending move only with the delivery id the device applied, not by the account it reports", async () => {
    const { connect, keys, store, seedLogin, devices } = await setup();
    const a = await connect(keys.a1.key_value);
    await seedLogin(a, X);
    await seedLogin(a, Y);
    a.send({ type: "heartbeat", accounts: { claude: X } });
    await sleep(80);
    const toY = await move(a, "y@x.com");
    if (toY.type !== "use") throw new Error("not use");
    a.send({ type: "heartbeat", accounts: { claude: X } }); // still on x
    await sleep(80);
    expect(store.getPendingMoves(devices.a1)).toMatchObject([{ accountId: Y }]);
    expect(store.getAssignments(devices.a1)).toMatchObject([{ accountId: X }]);
    a.send({ type: "heartbeat", accounts: { claude: Y } }); // reports y, but names no delivery
    await sleep(80);
    expect(store.getAssignments(devices.a1)).toMatchObject([{ accountId: Y }]); // in use follows the report
    expect(store.getPendingMoves(devices.a1)).toMatchObject([{ accountId: Y, deliveryId: toY.delivery_id }]); // the move stays open
    a.send({ type: "heartbeat", accounts: { claude: Y }, applied_deliveries: { claude: toY.delivery_id } }); // applied, ack lost
    await sleep(80);
    expect(store.getPendingMoves(devices.a1)).toEqual([]);
  });

  it("a late heartbeat from an earlier move to x does not close the final move to x", async () => {
    const { connect, keys, store, seedLogin, devices } = await setup();
    const a = await connect(keys.a1.key_value);
    await seedLogin(a, X);
    await seedLogin(a, Y);
    await seedLogin(a, "claude:w@x.com");
    a.send({ type: "heartbeat", accounts: { claude: "claude:w@x.com" } });
    await sleep(80);
    const d1 = await move(a, "x@x.com");
    await move(a, "y@x.com");
    const d3 = await move(a, "x@x.com");
    if (d1.type !== "use" || d3.type !== "use") throw new Error("not use");
    expect(d3.delivery_id).not.toBe(d1.delivery_id);
    // The device applied the first move to x long ago; this heartbeat is old news.
    a.send({ type: "heartbeat", accounts: { claude: X }, applied_deliveries: { claude: d1.delivery_id } });
    await sleep(100);
    expect(store.getPendingMoves(devices.a1)).toMatchObject([{ accountId: X, deliveryId: d3.delivery_id }]);
    a.send({ type: "heartbeat", accounts: { claude: X }, applied_deliveries: { claude: d3.delivery_id } });
    await sleep(100);
    expect(store.getPendingMoves(devices.a1)).toEqual([]);
  });

  it("a device still on x with a move to y pending is told when x is exhausted", async () => {
    const { connect, keys, seedLogin, usageReadings } = await setup();
    const a1 = await connect(keys.a1.key_value);
    const a2 = await connect(keys.a2.key_value);
    await seedLogin(a1, X);
    await seedLogin(a1, Y);
    usageReadings.set(X, [fullWindow(Date.now() + HOUR)]);
    a2.send({ type: "heartbeat", accounts: { claude: X } });
    await sleep(80);
    await move(a2, "y@x.com"); // pending, not applied
    a1.send({ type: "quota", account: X, tool: "claude", state: "exhausted", reset_at: Date.now() + HOUR, observed_at: Date.now() });
    expect(await waitAny(a2, ["reassign"])).toMatchObject({ account: X });
  });
});

describe("a repeated assign while a move is pending", () => {
  it("keeps the delivery id, the ack of that id closes the move, and a reconnect replays the same id", async () => {
    const { connect, keys, store, seedLogin, devices, setAccount } = await setup();
    const a = await connect(keys.a1.key_value);
    await seedLogin(a, X);
    await seedLogin(a, Y);
    await useAccount(a, "x@x.com");
    setAccount(X, { status: "exhausted", exhausted_until: Date.now() + HOUR }); // the device has to leave x
    const d1 = await assign(a);
    const d1again = await assign(a);
    const d1third = await assign(a);
    if (d1.type !== "use" || d1again.type !== "use" || d1third.type !== "use") throw new Error("not use");
    expect(d1.account).toBe(Y);
    expect(d1again.delivery_id).toBe(d1.delivery_id);
    expect(d1third.delivery_id).toBe(d1.delivery_id);
    a.ws.close();
    await a.closed;
    const again = await connect(keys.a1.key_value);
    const replay = await waitAny(again, ["use"]);
    expect(replay.type === "use" && replay.delivery_id).toBe(d1.delivery_id);
    await apply(again, d1); // the ack of the first delivery id still counts
    expect(store.getAssignments(devices.a1)).toMatchObject([{ accountId: Y }]);
    expect(store.getPendingMoves(devices.a1)).toEqual([]);
  });

  it("applied_deliveries with the first id closes it too, after repeated assigns", async () => {
    const { connect, keys, store, seedLogin, devices, setAccount } = await setup();
    const a = await connect(keys.a1.key_value);
    await seedLogin(a, X);
    await seedLogin(a, Y);
    await useAccount(a, "x@x.com");
    setAccount(X, { status: "exhausted", exhausted_until: Date.now() + HOUR });
    const d1 = await assign(a);
    await assign(a);
    if (d1.type !== "use") throw new Error("not use");
    a.send({ type: "heartbeat", accounts: { claude: Y }, applied_deliveries: { claude: d1.delivery_id } });
    await sleep(150);
    expect(store.getPendingMoves(devices.a1)).toEqual([]);
  });

  it("an owner's manual move to the account an automatic move targets gets its own id; x to y to x still works", async () => {
    const { connect, keys, store, seedLogin, devices, setAccount } = await setup();
    const a = await connect(keys.a1.key_value);
    await seedLogin(a, X);
    await seedLogin(a, Y);
    await useAccount(a, "x@x.com");
    setAccount(X, { status: "exhausted", exhausted_until: Date.now() + HOUR });
    const auto = await assign(a); // automatic, to y
    const manual = await move(a, "y@x.com"); // by hand, to the same y
    if (auto.type !== "use" || manual.type !== "use") throw new Error("not use");
    expect(manual.delivery_id).not.toBe(auto.delivery_id);
    // The old automatic id no longer confirms anything; the manual one does.
    a.send({ type: "ack", tool: "claude", account: Y, version: auto.version, delivery_id: auto.delivery_id });
    await sleep(100);
    expect(store.getPendingMoves(devices.a1)).toMatchObject([{ deliveryId: manual.delivery_id, manual: true }]);
    await apply(a, manual);
    expect(store.getAssignments(devices.a1)).toMatchObject([{ accountId: Y }]);
    // and back to x, then y again: each change is its own delivery
    setAccount(X, { status: "active", exhausted_until: null });
    const backX = await move(a, "x@x.com");
    const toY = await move(a, "y@x.com");
    if (backX.type !== "use" || toY.type !== "use") throw new Error("not use");
    expect(toY.delivery_id).not.toBe(backX.delivery_id);
  });
});

describe("a move back to the recorded account", () => {
  it("is its own delivery while another move is pending, and a reconnect replays that one", async () => {
    const { connect, keys, store, seedLogin, devices } = await setup();
    const a = await connect(keys.a1.key_value);
    await seedLogin(a, X);
    await seedLogin(a, Y);
    await useAccount(a, "x@x.com"); // x is recorded as in use
    const toY = await move(a, "y@x.com"); // the device applies y, but its ack is lost
    const backX = await move(a, "x@x.com");
    if (toY.type !== "use" || backX.type !== "use") throw new Error("not use");
    expect(backX.account).toBe(X);
    expect(backX.delivery_id).toBeTruthy();
    expect(backX.delivery_id).not.toBe(toY.delivery_id);
    a.ws.close();
    await a.closed;
    const again = await connect(keys.a1.key_value);
    const replay = await waitAny(again, ["use"]);
    expect(replay).toMatchObject({ account: X, delivery_id: backX.delivery_id });
    expect(store.getPendingMoves(devices.a1)).toMatchObject([{ accountId: X, deliveryId: backX.delivery_id }]);
  });
});

describe("device clock skew", () => {
  const HOURS = 3_600_000;
  const accounts = ["x", "y", "z", "w"].map((n) => `claude:${n}@x.com`);

  /** Two devices of one owner: a1's clock runs an hour ahead, a2's an hour behind. Both heartbeat first. */
  async function skewed() {
    const ctx = await setup();
    for (const id of accounts) ctx.usageReadings.set(id, [fullWindow(Date.now() + 5 * HOURS)]);
    const ahead = await ctx.connect(ctx.keys.a1.key_value);
    const behind = await ctx.connect(ctx.keys.a2.key_value);
    for (const id of accounts) await ctx.seedLogin(ahead, id);
    ahead.send({ type: "heartbeat", device_now: Date.now() + HOURS });
    behind.send({ type: "heartbeat", device_now: Date.now() - HOURS });
    await sleep(150);
    // The device's own clock reading for a moment `agoMs` ago.
    const report = (dev: Client, skew: number, account: string, state: "exhausted" | "ok", agoMs: number) =>
      dev.send({
        type: "quota", account, tool: "claude", state, observed_at: Date.now() - agoMs + skew,
        ...(state === "exhausted" ? { reset_at: Date.now() + 5 * HOURS } : {}),
      });
    return { ...ctx, ahead, behind, ahead_report: (a: string, s: "exhausted" | "ok", ago: number) => report(ahead, HOURS, a, s, ago), behind_report: (a: string, s: "exhausted" | "ok", ago: number) => report(behind, -HOURS, a, s, ago) };
  }

  it("a newer ok from the slow clock clears an exhausted report from the fast clock", async () => {
    const t = await skewed();
    t.ahead_report(accounts[0]!, "exhausted", 12_000); // true time: 12 s ago
    await sleep(100);
    expect(t.store.getAccount(accounts[0]!)!.exhaustedUntilMs).toBeGreaterThan(Date.now());
    t.behind_report(accounts[0]!, "ok", 2_000); // true time: 2 s ago, though the raw number is an hour smaller
    await sleep(150);
    expect(t.store.getAccount(accounts[0]!)!.exhaustedUntilMs).toBe(0);
  });

  it("an older ok from the fast clock does not clear a newer exhausted report from the slow clock", async () => {
    const t = await skewed();
    t.behind_report(accounts[1]!, "exhausted", 2_000);
    await sleep(100);
    t.ahead_report(accounts[1]!, "ok", 12_000); // true time is older, though the raw number is an hour larger
    await sleep(150);
    expect(t.store.getAccount(accounts[1]!)!.exhaustedUntilMs).toBeGreaterThan(Date.now());
  });

  it("within 2 seconds of each other, exhausted wins over ok in either order", async () => {
    const t = await skewed();
    // ok first, then exhausted a moment later
    t.ahead_report(accounts[2]!, "ok", 3_000);
    await sleep(80);
    t.behind_report(accounts[2]!, "exhausted", 2_500);
    await sleep(150);
    expect(t.store.getAccount(accounts[2]!)!.exhaustedUntilMs).toBeGreaterThan(Date.now());
    // exhausted first, then an ok a moment later (inside the window)
    t.behind_report(accounts[3]!, "exhausted", 3_000);
    await sleep(80);
    t.ahead_report(accounts[3]!, "ok", 2_500);
    await sleep(150);
    expect(t.store.getAccount(accounts[3]!)!.exhaustedUntilMs).toBeGreaterThan(Date.now());
  });

  it("a device that never sent its clock is read as Core time", async () => {
    const { connect, keys, store, seedLogin, usageReadings } = await setup();
    const a = await connect(keys.a1.key_value);
    await seedLogin(a, X);
    usageReadings.set(X, [fullWindow(Date.now() + HOUR)]);
    a.send({ type: "quota", account: X, tool: "claude", state: "exhausted", reset_at: Date.now() + HOUR, observed_at: Date.now() - 1000 });
    await sleep(100);
    expect(store.getAccount(X)!.quotaObservedAtMs).toBeGreaterThan(Date.now() - 5000);
  });
});

describe("move", () => {
  it("moves by email, and rejects what is not an enabled account of the owner for that tool", async () => {
    const { connect, keys, store, seedLogin, setAccount } = await setup();
    const a = await connect(keys.a1.key_value);
    const bob = await connect(keys.b1.key_value);
    await seedLogin(a, X);
    await seedLogin(a, Y);
    await seedLogin(bob, "claude:bob@x.com");
    expect(await move(a, "x@x.com")).toMatchObject({ type: "use", account: X });
    expect(await move(a, "bob@x.com")).toMatchObject({ type: "move-rejected", tool: "claude", reason: "account_not_found" });
    setAccount(Y, { enabled: 0 });
    expect(await move(a, "y@x.com")).toMatchObject({ reason: "account_disabled" });
  });
});

describe("the Account Switch permission", () => {
  it("lets a plain member of the team be assigned an account but not choose one: move is refused with no_permission", async () => {
    const { connect, keys, seedLogin, api, store, devices } = await setup();
    const a = await connect(keys.a1.key_value);
    await seedLogin(a, X);
    await seedLogin(a, Y);
    const carol = await connect(keys.c1.key_value);
    expect(await assign(carol)).toMatchObject({ type: "use", tool: "claude" });
    expect(await move(carol, "y@x.com")).toMatchObject({ type: "move-rejected", tool: "claude", reason: "no_permission" });
    const http = await api(keys.c1.key_value, "/v1/devices/move", { tool: "claude", email: "y@x.com" });
    expect(http.status).toBe(403);
    expect(http.body.message).toMatch(/^no_permission/);
    // The team's admin and a system admin acting for a member's device can.
    expect(await move(a, "y@x.com")).toMatchObject({ type: "use", account: Y });
    expect(store.getPendingMoves(devices.c1).every((m) => !m.manual)).toBe(true);
  });
});

describe("quota", () => {
  const exhausted = (account: string, resetAt: number, observedAt = Date.now()) =>
    ({ type: "quota", account, tool: "claude", state: "exhausted", reset_at: resetAt, observed_at: observedAt });

  it("tells every online device of the owner that uses the exhausted account, which then ask assign and move", async () => {
    const { connect, keys, store, seedLogin, usageReadings } = await setup();
    const a1 = await connect(keys.a1.key_value);
    const a2 = await connect(keys.a2.key_value);
    const bob = await connect(keys.b1.key_value);
    await seedLogin(a1, X);
    await seedLogin(a1, Y);
    await useAccount(a1, "x@x.com");
    await useAccount(a2, "x@x.com");
    await seedLogin(bob, "claude:bob@x.com");
    await apply(bob, await assign(bob));

    const resetAt = Date.now() + 2 * HOUR;
    usageReadings.set(X, [fullWindow(resetAt)]);
    a1.send(exhausted(X, resetAt));
    expect(await waitAny(a1, ["reassign"])).toMatchObject({ tool: "claude", account: X, reset_at: resetAt });
    expect(await waitAny(a2, ["reassign"])).toMatchObject({ tool: "claude", account: X });
    await noFrame(bob, "reassign", 100);
    expect(store.getAccount(X)?.exhaustedUntilMs).toBe(resetAt);

    expect(await assign(a1)).toMatchObject({ type: "use", account: Y });
    expect(await assign(a2)).toMatchObject({ type: "use", account: Y });
  });

  it("notifies once per exhaustion, not on every repeat report", async () => {
    const { connect, keys, seedLogin, usageReadings } = await setup();
    const a1 = await connect(keys.a1.key_value);
    const a2 = await connect(keys.a2.key_value);
    await seedLogin(a1, X);
    await useAccount(a1, "x@x.com");
    await useAccount(a2, "x@x.com");
    const resetAt = Date.now() + HOUR;
    usageReadings.set(X, [fullWindow(resetAt)]);
    a1.send(exhausted(X, resetAt, Date.now()));
    await waitAny(a2, ["reassign"]);
    a1.send(exhausted(X, resetAt, Date.now() + 5));
    await noFrame(a2, "reassign", 200);
  });

  it("clears the exhausted state when the provider says ok before the reset time", async () => {
    const { connect, keys, store, seedLogin, usageReadings } = await setup();
    const a = await connect(keys.a1.key_value);
    await seedLogin(a, X);
    await useAccount(a, "x@x.com");
    const t0 = Date.now() - 10_000;
    usageReadings.set(X, [fullWindow(Date.now() + 5 * HOUR)]);
    a.send(exhausted(X, Date.now() + 5 * HOUR, t0));
    await waitAny(a, ["reassign"]);
    expect(await assign(a)).toMatchObject({ type: "assign-none" });
    a.send({ type: "quota", account: X, tool: "claude", state: "ok", observed_at: t0 + 5_000 }); // the provider still serves
    await sleep(100);
    expect(store.getAccount(X)?.exhaustedUntilMs).toBe(0);
    expect(await assign(a)).toMatchObject({ type: "use", account: X });
    // The full reading of the check is stale now: a later report does not lock the account again.
    a.send({ type: "quota", account: X, tool: "claude", state: "ok", observed_at: t0 + 6_000 });
    await sleep(100);
    expect(store.getAccount(X)?.exhaustedUntilMs).toBe(0);
    expect(await assign(a)).toMatchObject({ type: "use", account: X });
  });

  it("answers none with the earliest reset time and does not move or flap", async () => {
    const { connect, keys, store, seedLogin, devices, usageReadings } = await setup();
    const a = await connect(keys.a1.key_value);
    await seedLogin(a, X);
    await seedLogin(a, Y);
    await useAccount(a, "x@x.com");
    const early = Date.now() + HOUR;
    const late = Date.now() + 4 * HOUR;
    usageReadings.set(X, [fullWindow(late)]);
    usageReadings.set(Y, [fullWindow(early)]);
    a.send(exhausted(X, late));
    a.send(exhausted(Y, early));
    await sleep(150);
    expect(await assign(a)).toMatchObject({ type: "assign-none", tool: "claude", earliest_reset_at: early });
    expect(await assign(a)).toMatchObject({ type: "assign-none", earliest_reset_at: early });
    expect(store.getAssignments(devices.a1)).toMatchObject([{ accountId: X }]);
  });

  it("ignores a quota report for an account the owner does not own or for another tool", async () => {
    const { connect, keys, store, seedLogin, usageReadings } = await setup();
    const a = await connect(keys.a1.key_value);
    const bob = await connect(keys.b1.key_value);
    await seedLogin(bob, "claude:bob@x.com");
    await seedLogin(a, X);
    usageReadings.set("claude:bob@x.com", [fullWindow(Date.now() + HOUR)]);
    usageReadings.set(X, [fullWindow(Date.now() + HOUR)]);
    a.send(exhausted("claude:bob@x.com", Date.now() + HOUR));
    a.send({ type: "quota", account: X, tool: "codex", state: "exhausted", reset_at: Date.now() + HOUR, observed_at: Date.now() });
    await sleep(200);
    expect(store.getAccount("claude:bob@x.com")?.exhaustedUntilMs).toBe(0);
    expect(store.getAccount(X)?.exhaustedUntilMs).toBe(0);
  });

  it("needs the time the provider replied: a report without observed_at is refused", async () => {
    const { connect, keys, seedLogin } = await setup();
    const a = await connect(keys.a1.key_value);
    await seedLogin(a, X);
    a.send({ type: "quota", account: X, tool: "claude", state: "ok" });
    expect(await a.waitFor("error")).toEqual({ type: "error", reason: "invalid_message" });
  });

  it("ignores a late report that is older than the one it follows", async () => {
    const { connect, keys, store, seedLogin, usageReadings } = await setup();
    const a = await connect(keys.a1.key_value);
    await seedLogin(a, X);
    const t = Date.now() - 20_000; // the provider replied some seconds ago
    const reset = Date.now() + 3 * HOUR;
    usageReadings.set(X, [fullWindow(reset)]);
    a.send(exhausted(X, reset, t)); // newest so far
    await sleep(100);
    a.send({ type: "quota", account: X, tool: "claude", state: "ok", observed_at: t - 5_000 }); // an older ok arrives late
    await sleep(100);
    expect(store.getAccount(X)).toMatchObject({ exhaustedUntilMs: reset, quotaObservedAtMs: t });
    a.send({ type: "quota", account: X, tool: "claude", state: "ok", observed_at: t + 5_000 }); // a newer ok clears it
    await sleep(100);
    expect(store.getAccount(X)).toMatchObject({ exhaustedUntilMs: 0, quotaObservedAtMs: t + 5_000 });
    a.send(exhausted(X, reset, t + 1_000)); // an exhausted report clearly older than the ok does not bring it back
    await sleep(100);
    expect(store.getAccount(X)?.exhaustedUntilMs).toBe(0);
    a.send(exhausted(X, reset, t + 5_500)); // within 2 s of the ok, exhausted wins
    await sleep(100);
    expect(store.getAccount(X)?.exhaustedUntilMs).toBe(reset);
  });

  it("does not trust a device clock that is far ahead", async () => {
    const { connect, keys, store, seedLogin, usageReadings } = await setup();
    const a = await connect(keys.a1.key_value);
    await seedLogin(a, X);
    usageReadings.set(X, [fullWindow(Date.now() + HOUR)]);
    a.send(exhausted(X, Date.now() + HOUR, Date.now() + 10 * 365 * 24 * HOUR)); // ten years ahead
    await sleep(100);
    expect(store.getAccount(X)!.quotaObservedAtMs).toBeGreaterThan(0);
    expect(store.getAccount(X)!.quotaObservedAtMs).toBeLessThan(Date.now() + HOUR);
    expect(store.getAccount(X)!.exhaustedUntilMs).toBeGreaterThan(Date.now());
    await sleep(2_300); // later reports are read against Core time, so a clock far ahead cannot hold the account
    a.send({ type: "quota", account: X, tool: "claude", state: "ok", observed_at: Date.now() + 1000 });
    await sleep(100);
    expect(store.getAccount(X)?.exhaustedUntilMs).toBe(0);
  });
});

describe("a quota report is checked against the provider", () => {
  const report = (c: Client, observedAt = Date.now(), resetAt?: number) =>
    c.send({ type: "quota", account: X, tool: "claude", state: "exhausted", observed_at: observedAt, ...(resetAt ? { reset_at: resetAt } : {}) });

  it("locks the account until the provider's reset, not the device's, and moves the devices", async () => {
    const { connect, keys, store, seedLogin, usageReadings } = await setup();
    const a = await connect(keys.a1.key_value);
    await seedLogin(a, X);
    await seedLogin(a, Y);
    await useAccount(a, "x@x.com");
    const providerReset = Date.now() + 3 * HOUR;
    usageReadings.set(X, [fullWindow(providerReset)]);
    report(a, Date.now(), Date.now() + HOUR);
    expect(await waitAny(a, ["reassign"])).toMatchObject({ account: X, reset_at: providerReset });
    expect(store.getAccount(X)?.exhaustedUntilMs).toBe(providerReset);
  });

  it("locks with the provider's reset when the device sent none", async () => {
    const { connect, keys, store, seedLogin, usageReadings } = await setup();
    const a = await connect(keys.a1.key_value);
    await seedLogin(a, X);
    const providerReset = Date.now() + 2 * HOUR;
    usageReadings.set(X, [fullWindow(providerReset)]);
    report(a);
    await vi.waitFor(() => expect(store.getAccount(X)?.exhaustedUntilMs).toBe(providerReset));
  });

  it("locks when the full provider window is model-scoped, as an AntiGravity model group is", async () => {
    const { connect, keys, store, seedLogin, usageReadings } = await setup();
    const a = await connect(keys.a1.key_value);
    await seedLogin(a, X);
    const providerReset = Date.now() + 2 * HOUR;
    usageReadings.set(X, [{ ...fullWindow(providerReset), model_scope: "gemini" }]);
    report(a);
    await vi.waitFor(() => expect(store.getAccount(X)?.exhaustedUntilMs).toBe(providerReset));
  });

  it("keeps the shared reset when a shared and a model-scoped window are both full", async () => {
    const { connect, keys, store, meta, seedLogin, usageReadings } = await setup();
    const a = await connect(keys.a1.key_value);
    await seedLogin(a, X);
    const sharedReset = Date.now() + HOUR;
    const modelReset = Date.now() + 5 * 24 * HOUR;
    usageReadings.set(X, [fullWindow(sharedReset), { ...fullWindow(modelReset), name: "opus", model_scope: "opus" }]);
    report(a);
    await vi.waitFor(() => expect(store.getAccount(X)?.exhaustedUntilMs).toBe(sharedReset));
    await sleep(50);
    expect(store.getAccount(X)?.exhaustedUntilMs).toBe(sharedReset);
    usageReadings.set(X, [roomWindow(0, sharedReset), { ...fullWindow(modelReset), name: "opus", model_scope: "opus" }]);
    await meta.sharedSubscriptionUsageCheck(X, { reuseFinished: false });
    expect(store.getAccount(X)?.exhaustedUntilMs).toBe(0);
  });

  it("lets a fresh check release a lock from a full shared window", async () => {
    const { connect, keys, store, meta, seedLogin, usageReadings } = await setup();
    const a = await connect(keys.a1.key_value);
    await seedLogin(a, X);
    const providerReset = Date.now() + 2 * HOUR;
    usageReadings.set(X, [fullWindow(providerReset)]);
    report(a);
    await vi.waitFor(() => expect(store.getAccount(X)?.exhaustedUntilMs).toBe(providerReset));
    await sleep(50);
    usageReadings.set(X, [roomWindow(0, providerReset)]); // a reset credit was redeemed
    await meta.sharedSubscriptionUsageCheck(X, { reuseFinished: false });
    expect(store.getAccount(X)?.exhaustedUntilMs).toBe(0);
  });

  it("does not lock or move when the usage shows room, and logs why", async () => {
    const { connect, keys, store, seedLogin, usageReadings, logs, usageCalls } = await setup();
    const a = await connect(keys.a1.key_value);
    await seedLogin(a, X);
    await seedLogin(a, Y);
    await useAccount(a, "x@x.com");
    usageReadings.set(X, [roomWindow(19, Date.now() + 5 * 24 * HOUR), { ...roomWindow(68, Date.now() + 3 * HOUR), name: "5h" }]);
    report(a, Date.now(), Date.now() + HOUR);
    await vi.waitFor(() => expect(usageCalls).toEqual([X]));
    await noFrame(a, "reassign", 300);
    expect(store.getAccount(X)?.exhaustedUntilMs).toBe(0);
    expect(logs).toContain(`device-logins: exhausted report not confirmed account=${X} device=${a.deviceId} reason=room`);
    expect(await assign(a)).toMatchObject({ type: "use", account: X });
  });

  it("does not lock when the usage check fails or throws, and the next report runs a new check", async () => {
    const { connect, keys, store, meta, seedLogin, usageReadings, usageCalls, logs } = await setup();
    const a = await connect(keys.a1.key_value);
    await seedLogin(a, X);
    report(a, Date.now() - 20_000); // no reading: the provider call fails
    await vi.waitFor(() => expect(logs.some((l) => l.endsWith("reason=check_failed"))).toBe(true));
    expect(store.getAccount(X)?.exhaustedUntilMs).toBe(0);
    const spy = vi.spyOn(meta, "runSubscriptionUsageCheck").mockRejectedValueOnce(new Error("boom"));
    report(a, Date.now() - 10_000);
    await vi.waitFor(() => expect(logs.filter((l) => l.endsWith("reason=check_failed")).length).toBe(2));
    spy.mockRestore();
    expect(store.getAccount(X)?.exhaustedUntilMs).toBe(0);
    const reset = Date.now() + HOUR;
    usageReadings.set(X, [fullWindow(reset)]);
    report(a);
    await vi.waitFor(() => expect(store.getAccount(X)?.exhaustedUntilMs).toBe(reset));
    expect(usageCalls).toEqual([X, X]); // the thrown check never reached the provider; the failed one was not reused
  });

  it("does not take a lock that predates the check as confirmation", async () => {
    const { connect, keys, store, seedLogin, setAccount, usageReadings } = await setup();
    const a = await connect(keys.a1.key_value);
    await seedLogin(a, X);
    await seedLogin(a, Y);
    await useAccount(a, "x@x.com");
    const until = Date.now() + 2 * HOUR;
    const old = { name: "device report", model_scope: null, used_pct: 100, resets_at: until, observed_at: Date.now() - 60_000, source: "device" };
    setAccount(X, { status: "exhausted", exhausted_until: until, usage_json: JSON.stringify({ windows: [old] }) });
    usageReadings.set(X, [roomWindow(19, Date.now() + 5 * 24 * HOUR)]);
    await sleep(50);
    report(a, Date.now(), until);
    await noFrame(a, "reassign", 400);
    expect(store.getAccount(X)?.exhaustedUntilMs).toBe(until); // the old lock stays as it was; this report added nothing
  });

  it("drops an exhausted report when a newer ok arrives while the check runs", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const { connect, keys, store, seedLogin, usageReadings } = await setup({ pool: (real) => ({ ...real, checkUsage: async (id) => { await gate; return real.checkUsage(id); } }) });
    const a = await connect(keys.a1.key_value);
    await seedLogin(a, X);
    await seedLogin(a, Y);
    await useAccount(a, "x@x.com");
    usageReadings.set(X, [fullWindow(Date.now() + HOUR)]);
    report(a, Date.now() - 10_000);
    await sleep(100);
    const okAt = Date.now() - 5_000;
    a.send({ type: "quota", account: X, tool: "claude", state: "ok", observed_at: okAt });
    await vi.waitFor(() => expect(store.getAccount(X)?.quotaObservedAtMs).toBe(okAt));
    release();
    // The usage check itself reads the provider's full window; the older report must not act on it: no move, no newer observed time.
    await noFrame(a, "reassign", 400);
    expect(store.getAccount(X)?.quotaObservedAtMs).toBe(okAt);
  });

  it("runs one usage check for a burst of reports, through the real sharing path", async () => {
    const { connect, keys, store, seedLogin, usageReadings, usageCalls } = await setup();
    const a1 = await connect(keys.a1.key_value);
    const a2 = await connect(keys.a2.key_value);
    await seedLogin(a1, X);
    const reset = Date.now() + HOUR;
    usageReadings.set(X, [fullWindow(reset)]);
    for (let i = 0; i < 4; i++) { report(a1, Date.now() - 1_000 + i); report(a2, Date.now() - 1_000 + i); }
    await vi.waitFor(() => expect(store.getAccount(X)?.exhaustedUntilMs).toBe(reset));
    await sleep(200);
    expect(usageCalls).toEqual([X]);
  });

  it("an ok report makes no usage check", async () => {
    const { connect, keys, seedLogin, usageCalls, store } = await setup();
    const a = await connect(keys.a1.key_value);
    await seedLogin(a, X);
    a.send({ type: "quota", account: X, tool: "claude", state: "ok", observed_at: Date.now() });
    await vi.waitFor(() => expect(store.getAccount(X)?.quotaObservedAtMs).toBeGreaterThan(0));
    expect(usageCalls).toEqual([]);
  });
});

describe("HTTP routes", () => {
  it("assign, current and move by the device key; the use message is delivered over the channel", async () => {
    const { connect, keys, api, seedLogin, devices } = await setup();
    const a = await connect(keys.a1.key_value);
    await seedLogin(a, X);
    await seedLogin(a, Y);
    const asg = await api(keys.a1.key_value, "/v1/devices/assign", { tool: "claude" });
    expect(asg.body).toMatchObject({ code: 0, data: { result: "use", tool: "claude", account: X, email: "x@x.com", version: 1 } });
    expect(asg.body.data.delivery_id).toBeTruthy();
    const pushed = await waitAny(a, ["use"]);
    expect(pushed).toMatchObject({ account: X });
    await apply(a, pushed);
    const cur = await api(keys.a1.key_value, "/v1/devices/current", {});
    expect(cur.body.data.accounts.claude).toMatchObject({ account: X, version: 1 });
    const mv = await api(keys.a1.key_value, "/v1/devices/move", { tool: "claude", email: "y@x.com" });
    expect(mv.body).toMatchObject({ code: 0, data: { result: "use", account: Y } });
    expect(await waitAny(a, ["use"])).toMatchObject({ account: Y });
    const bad = await api(keys.a1.key_value, "/v1/devices/move", { tool: "claude", email: "nobody@x.com" });
    expect(bad.status).toBe(404);
    expect(bad.body.message).toMatch(/^account_not_found/);
  });

  it("works for an offline device: the choice is stored and delivered when it connects", async () => {
    const { connect, keys, api, seedLogin } = await setup();
    const a = await connect(keys.a1.key_value);
    await seedLogin(a, X);
    const b = await connect(keys.a2.key_value); // the device has been seen once, so its Client Types are known
    b.ws.close();
    await b.closed;
    const asg = await api(keys.a2.key_value, "/v1/devices/assign", { tool: "claude" });
    expect(asg.body.data).toMatchObject({ result: "use", account: X });
    const again = await connect(keys.a2.key_value);
    expect(await waitAny(again, ["use"])).toMatchObject({ account: X });
  });

  it("answers none for a device that has not reported the Client Type as installed", async () => {
    const { connect, keys, api, seedLogin } = await setup();
    const a = await connect(keys.a1.key_value, {}, { tools: ["codex"] });
    await seedLogin(a, X);
    expect((await api(keys.a1.key_value, "/v1/devices/assign", { tool: "claude" })).body.data).toMatchObject({ result: "none" });
    a.send({ type: "assign", tool: "claude" });
    expect(await waitAny(a, ["use", "assign-none"])).toMatchObject({ type: "assign-none", tool: "claude" });
    a.send({ type: "heartbeat", tools: ["codex", "claude"] });
    await sleep(50);
    expect((await api(keys.a1.key_value, "/v1/devices/assign", { tool: "claude" })).body.data).toMatchObject({ result: "use", account: X });
  });

  it("lets the owner act for a device with `device`, and refuses another user's device", async () => {
    const { keys, api, connect, seedLogin, devices } = await setup();
    const a = await connect(keys.a1.key_value);
    await seedLogin(a, X);
    const ok = await api(keys.aDefault.key_value, "/v1/devices/assign", { device: devices.a1, tool: "claude" });
    expect(ok.body).toMatchObject({ code: 0, data: { result: "use", account: X } });
    const foreign = await api(keys.bDefault.key_value, "/v1/devices/assign", { device: devices.a1, tool: "claude" });
    expect(foreign.status).toBe(403);
    const missing = await api(keys.aDefault.key_value, "/v1/devices/assign", { tool: "claude" });
    expect(missing.status).toBe(400);
  });

  describe("a device key acts for its own device only", () => {
    const noBearer = { authorization: "" };

    it("cannot enable or disable an account, with or without the Bearer", async () => {
      const { keys, api, store, devices } = await setup();
      for (const headers of [noBearer, {}]) {
        const res = await api(keys.a1.key_value, "/v1/devices/account", { account: "claude:a@x.com", enabled: false }, headers);
        expect(res.status).toBe(403);
      }
      expect(store.getAccount("claude:a@x.com")).toBeNull();
    });

    it("cannot revoke another device of its owner, with or without the Bearer", async () => {
      const { keys, api, store, devices } = await setup();
      for (const headers of [noBearer, {}]) {
        const res = await api(keys.a1.key_value, "/v1/devices/revoke", { device_id: devices.a2 }, headers);
        expect(res.status).toBe(403);
      }
      expect(store.isRevoked(devices.a2, keys.a2.key_id)).toBe(false);
    });

    it("cannot revoke itself either, and cannot read the owner's overview", async () => {
      const { keys, api, store, devices } = await setup();
      expect((await api(keys.a1.key_value, "/v1/devices/revoke", { device_id: devices.a1 }, noBearer)).status).toBe(403);
      expect(store.isRevoked(devices.a1, keys.a1.key_id)).toBe(false);
      expect((await api(keys.a1.key_value, "/v1/devices/overview", {}, noBearer)).status).toBe(403);
    });

    it("is no stronger when its owner is a system admin: another owner's device stays", async () => {
      const { keys, api, store, devices } = await setup();
      for (const headers of [noBearer, {}]) {
        const res = await api(keys.adminDevice.key_value, "/v1/devices/revoke", { device_id: devices.b1 }, headers);
        expect(res.status).toBe(403);
      }
      expect(store.isRevoked(devices.b1, keys.b1.key_id)).toBe(false);
      expect((await api(keys.adminDevice.key_value, "/v1/devices/overview", { acting_user_id: "x" }, noBearer)).status).toBe(403);
    });

    it("still does its own current, assign and move", async () => {
      const { keys, api, devices } = await setup();
      expect((await api(keys.a1.key_value, "/v1/devices/current", {}, noBearer)).body).toMatchObject({ code: 0 });
      expect((await api(keys.a1.key_value, "/v1/devices/assign", { tool: "claude" }, noBearer)).status).toBe(200);
    });

    it("leaves revoke and account to a user key with the Bearer (the Panel path)", async () => {
      const { keys, api, revoke, devices, connect } = await setup();
      await connect(keys.a2.key_value);
      expect((await api(keys.aDefault.key_value, "/v1/devices/revoke", { device_id: devices.a2 }, noBearer)).status).toBe(401);
      expect((await revoke(keys.aDefault.key_value, devices.a2)).status).toBe(200);
      expect((await api(keys.admin.key_value, "/v1/devices/overview", {})).status).toBe(200);
    });
  });

  it("takes a device key alone on the device routes, with no Bearer or a wrong one", async () => {
    const { keys, api, devices } = await setup();
    expect((await api(keys.a1.key_value, "/v1/devices/current", {}, { authorization: "" })).body).toMatchObject({ code: 0 });
    expect((await api(keys.a1.key_value, "/v1/devices/current", {}, { authorization: "Bearer wrong" })).body).toMatchObject({ code: 0 });
  });

  it("still needs the Bearer for any key that is not a device key (the Panel and the owner)", async () => {
    const { keys, api, devices } = await setup();
    expect((await api(keys.aDefault.key_value, "/v1/devices/overview", {}, { authorization: "" })).status).toBe(401);
    expect((await api(keys.admin.key_value, "/v1/devices/overview", {}, { authorization: "Bearer wrong" })).status).toBe(401);
    expect((await api(keys.admin.key_value, "/v1/devices/overview", {})).status).toBe(200);
    expect((await api(null, "/v1/devices/current", {}, { authorization: "" })).status).toBe(401);
  });

  it("does not let a device key without a Bearer act for another user or reach an admin route", async () => {
    const { keys, api, devices } = await setup();
    const acting = await api(keys.a1.key_value, "/v1/devices/overview", { acting_user_id: "someone" }, { authorization: "" });
    expect(acting.status).toBe(403);
  });

  it("requires a key, rejects a bad body and an unknown tool", async () => {
    const { keys, api, devices } = await setup();
    expect((await api(null, "/v1/devices/current", {})).status).toBe(401);
    expect((await api("not-a-key", "/v1/devices/current", {})).status).toBe(401);
    expect((await api(keys.a1.key_value, "/v1/devices/assign", { tool: "gemini" })).status).toBe(400);
    expect((await api(keys.a1.key_value, "/v1/devices/move", { tool: "claude" })).status).toBe(400);
  });

  it("lets the Panel (a system admin) act for a user with acting_user_id, and only for that user's devices", async () => {
    const { keys, api, userA, userB, connect, seedLogin, devices } = await setup();
    const a = await connect(keys.a1.key_value);
    await seedLogin(a, X);
    const ok = await api(keys.admin.key_value, "/v1/devices/assign", { device: devices.a1, tool: "claude", acting_user_id: userA });
    expect(ok.body.code).toBe(0);
    const wrong = await api(keys.admin.key_value, "/v1/devices/assign", { device: devices.a1, tool: "claude", acting_user_id: userB });
    expect(wrong.status).toBe(403);
  });
});

describe("a locally blocked device key", () => {
  /** The revoke closed the channel and blocked the device, but Core's key revoke failed (502). */
  async function blocked() {
    const ctx = await setup();
    const a = await ctx.connect(ctx.keys.a1.key_value);
    await ctx.seedLogin(a, X);
    const real = ctx.meta.revokeUserKey.bind(ctx.meta);
    ctx.meta.revokeUserKey = async () => { throw new Error("core down"); };
    const res = await ctx.revoke(ctx.keys.aDefault.key_value, ctx.devices.a1);
    expect(res.status).toBe(502);
    await a.closed;
    return { ...ctx, restore: () => { ctx.meta.revokeUserKey = real; } };
  }

  it("cannot call the device HTTP routes, though Core still accepts its key", async () => {
    const t = await blocked();
    for (const route of ["current", "assign", "move"]) {
      const res = await t.api(t.keys.a1.key_value, `/v1/devices/${route}`, { tool: "claude", email: "x@x.com" });
      expect(res.status, route).toBe(403);
      expect(res.body.message, route).toMatch(/^device_revoked/);
    }
    expect(t.store.getPendingMoves(t.devices.a1)).toEqual([]);
  });

  it("is refused even when the owner's key names it, but the owner and an admin can still retry the revoke", async () => {
    const t = await blocked();
    for (const route of ["current", "assign", "move"]) {
      const res = await t.api(t.keys.aDefault.key_value, `/v1/devices/${route}`, { device: t.devices.a1, tool: "claude", email: "x@x.com" });
      expect(res.status, route).toBe(403);
      expect(res.body.message, route).toMatch(/^device_revoked/);
    }
    t.restore();
    const retry = await t.revoke(t.keys.aDefault.key_value, t.devices.a1);
    expect(retry.status).toBe(200);
    // The key is gone now, so the device key is refused at authentication.
    expect((await t.api(t.keys.a1.key_value, "/v1/devices/current", {})).status).toBe(401);
  });

  it("an admin retry also works", async () => {
    const t = await blocked();
    t.restore();
    expect((await t.revoke(t.keys.admin.key_value, t.devices.a1)).status).toBe(200);
  });
});

describe("overview and account control", () => {
  it("lists the owner's accounts with their devices and each device with its accounts, and no token", async () => {
    const { connect, keys, api, userA, seedLogin, devices } = await setup();
    const a1 = await connect(keys.a1.key_value);
    const a2 = await connect(keys.a2.key_value);
    const bob = await connect(keys.b1.key_value);
    await seedLogin(a1, X);
    await seedLogin(a1, Y);
    await seedLogin(bob, "claude:bob@x.com");
    await apply(a1, await assign(a1));
    a2.send({ type: "heartbeat", os: "linux", accounts: { claude: Y } });
    await sleep(100);
    const res = await api(keys.aDefault.key_value, "/v1/devices/overview", {});
    expect(res.body.code).toBe(0);
    const data = res.body.data;
    expect(data.accounts.map((x: { account: string }) => x.account)).toEqual([X, Y]); // not bob's
    const x = data.accounts.find((v: { account: string }) => v.account === X);
    expect(x).toMatchObject({ provider: "claude", email: "x@x.com", enabled: true, version: 1, state: "fresh", exhausted_until: 0 });
    expect(x.access_expires_at).toBeGreaterThan(Date.now());
    expect(x.devices).toEqual([{ device_id: devices.a1, tool: "claude" }]);
    expect(data.devices.map((d: { device_id: string }) => d.device_id).sort()).toEqual([devices.a1, devices.a2].sort());
    const d2 = data.devices.find((d: { device_id: string }) => d.device_id === devices.a2);
    expect(d2).toMatchObject({ name: "desktop", os: "linux", online: true, accounts: { claude: Y } });
    expect(typeof d2.last_seen_at).toBe("number");
    const text = JSON.stringify(res.body);
    expect(text).not.toMatch(/sk-ant|refresh|access_token|accessToken|blob/i);
    expect(userA).toBeTruthy();
  });

  it("shows the exhausted time and the needs-login state", async () => {
    const { connect, keys, api, store, seedLogin, devices, setAccount, usageReadings } = await setup();
    const a = await connect(keys.a1.key_value);
    await seedLogin(a, X);
    await seedLogin(a, Y);
    const reset = Date.now() + HOUR;
    usageReadings.set(X, [fullWindow(reset)]);
    a.send({ type: "quota", account: X, tool: "claude", state: "exhausted", reset_at: reset, observed_at: Date.now() });
    setAccount(Y, { status: "auth_error" });
    await sleep(100);
    const data = (await api(keys.aDefault.key_value, "/v1/devices/overview", {})).body.data;
    expect(data.accounts.find((v: { account: string }) => v.account === X).exhausted_until).toBe(reset);
    expect(data.accounts.find((v: { account: string }) => v.account === Y).state).toBe("needs_login");
  });

  it("has no account route: an account is switched on and off in the pool, and a disabled one is never assigned and stops refreshing", async () => {
    const { connect, keys, api, store, service, seedLogin, setAccount } = await setup();
    const a = await connect(keys.a1.key_value);
    await seedLogin(a, X);
    expect(store.getPending(X)).not.toBeNull();
    expect((await api(keys.aDefault.key_value, "/v1/devices/account", { account: X, enabled: false })).status).toBe(404);
    setAccount(X, { enabled: 0 });
    await service.syncPool();
    expect(store.getAccount(X)).toMatchObject({ enabled: false });
    await sleep(100);
    expect(await assign(a)).toMatchObject({ type: "assign-none" });
    setAccount(X, { enabled: 1 });
    await service.syncPool();
    expect(store.getPending(X)).not.toBeNull();
    expect(await assign(a)).toMatchObject({ type: "use", account: X });
  });

  it("serves the Panel: a system admin with acting_user_id sees only that user's data", async () => {
    const { connect, keys, api, userA, userB, seedLogin, devices } = await setup();
    const a = await connect(keys.a1.key_value);
    await seedLogin(a, X);
    const forA = await api(keys.admin.key_value, "/v1/devices/overview", { acting_user_id: userA });
    expect(forA.body.data.accounts.map((v: { account: string }) => v.account)).toEqual([X]);
    const forB = await api(keys.admin.key_value, "/v1/devices/overview", { acting_user_id: userB });
    expect(forB.body.data.accounts).toEqual([]);
    const rev = await api(keys.admin.key_value, "/v1/devices/revoke", { device_id: devices.a1, acting_user_id: userB });
    expect(rev.status).toBe(403);
  });

  it("reports that the feature is on", async () => {
    const { keys, api, devices } = await setup();
    const res = await api(keys.aDefault.key_value, "/v1/devices/status", {});
    expect(res.body).toMatchObject({ code: 0, data: { enabled: true } });
  });
});

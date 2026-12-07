/**
 * Account assignment through the real gateway: the device channel messages (assign, move, current,
 * quota, use, ack), the HTTP routes the Panel and the plugin's local endpoint call, and the overview.
 */

import { afterEach, describe, expect, it } from "vitest";
import { agyBlob, claudeBlob, codexBlob } from "./test-fixtures.js";
import { runCleanup, setup, sleep, type Client } from "./test-gateway.js";

afterEach(runCleanup);

const X = "claude:x@x.com";
const Y = "claude:y@x.com";
const HOUR = 3_600_000;

/** A device uploads a dummy login for a new account and waits for the ack. */
async function addLogin(c: Client, id: string, provider: "claude" | "codex" | "agy" = "claude"): Promise<void> {
  const email = id.split(":")[1]!;
  const blob = provider === "claude" ? claudeBlob(Date.now() + 8 * HOUR, id) : provider === "codex" ? codexBlob(Date.now() + 8 * HOUR) : agyBlob(Date.now() + 8 * HOUR);
  c.send({ type: "upload", account: id, base_version: 0, provider, email, blob });
  await c.waitFor("ack");
}

/** The first frame of one of these types; polled, so a type that never comes does not leave a rejected waiter behind. */
async function waitAny(c: Client, types: string[], ms = 3000) {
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

describe("assign over the channel", () => {
  it("answers with a use message, sticky across calls, and prefers an account another device uses", async () => {
    const { connect, keys } = await setup();
    const a = await connect(keys.a1.key_value);
    const b = await connect(keys.a2.key_value);
    await addLogin(a, X); // unused, first alphabetically
    await addLogin(a, Y);
    a.send({ type: "move", tool: "claude", email: "y@x.com" });
    expect(await a.waitFor("use")).toMatchObject({ type: "use", tool: "claude", account: Y, version: 1 });
    const got = await assign(b);
    expect(got).toMatchObject({ type: "use", tool: "claude", account: Y, request_id: "r1" });
    expect(await assign(b)).toMatchObject({ type: "use", account: Y });
  });

  it("answers per tool and never hands out another owner's account", async () => {
    const { connect, keys } = await setup();
    const bob = await connect(keys.b1.key_value);
    await addLogin(bob, "claude:bob@x.com");
    const a = await connect(keys.a1.key_value);
    expect(await assign(a)).toMatchObject({ type: "assign-none", tool: "claude", earliest_reset_at: null });
    await addLogin(a, "codex:c@x.com", "codex");
    expect(await assign(a, "codex")).toMatchObject({ type: "use", account: "codex:c@x.com" });
  });
});

describe("use and ack", () => {
  it("records the ack, and re-sends an unacked use when the device reconnects but not an acked one", async () => {
    const { connect, keys, store } = await setup();
    const a = await connect(keys.a1.key_value);
    await addLogin(a, X);
    const use = await assign(a);
    expect(use).toMatchObject({ account: X });
    expect(store.getAssignments(keys.a1.key_id)[0]).toMatchObject({ accountId: X, ackedVersion: null });
    a.ws.close();
    await a.closed;
    const again = await connect(keys.a1.key_value);
    expect(await again.waitFor("use")).toMatchObject({ account: X, version: 1 }); // not acked: delivered again
    again.send({ type: "ack", tool: "claude", account: X, version: 1 });
    await sleep(100);
    expect(store.getAssignments(keys.a1.key_id)[0]).toMatchObject({ ackedVersion: 1 });
    again.ws.close();
    await again.closed;
    const third = await connect(keys.a1.key_value);
    await sleep(200);
    expect(third.frames.filter((f) => f.type === "use")).toEqual([]);
  });

  it("opens a new delivery when the account changes", async () => {
    const { connect, keys, store } = await setup();
    const a = await connect(keys.a1.key_value);
    await addLogin(a, X);
    await addLogin(a, Y);
    await assign(a);
    a.send({ type: "ack", tool: "claude", account: X, version: 1 });
    a.send({ type: "move", tool: "claude", email: "y@x.com" });
    await a.waitFor("use");
    expect(store.getAssignments(keys.a1.key_id)[0]).toMatchObject({ accountId: Y, ackedVersion: null });
  });
});

describe("current", () => {
  it("returns the account per tool, also from the stored assignment after a reconnect", async () => {
    const { connect, keys } = await setup();
    const a = await connect(keys.a1.key_value);
    await addLogin(a, X);
    await assign(a);
    a.send({ type: "current", request_id: "c1" });
    expect(await a.waitFor("current-result")).toMatchObject({ request_id: "c1", accounts: { claude: { account: X, version: 1 } } });
    a.ws.close();
    await a.closed;
    const again = await connect(keys.a1.key_value);
    again.send({ type: "current" });
    expect((await again.waitFor("current-result"))).toMatchObject({ accounts: { claude: { account: X } } });
  });

  it("follows what the device reports in its heartbeat", async () => {
    const { connect, keys, store } = await setup();
    const a = await connect(keys.a1.key_value);
    await addLogin(a, X);
    await addLogin(a, Y);
    a.send({ type: "heartbeat", accounts: { claude: Y } });
    await sleep(100);
    expect(store.getAssignments(keys.a1.key_id)).toMatchObject([{ tool: "claude", accountId: Y }]);
  });
});

describe("move", () => {
  it("moves by email, and rejects what is not an enabled account of the owner for that tool", async () => {
    const { connect, keys, store } = await setup();
    const a = await connect(keys.a1.key_value);
    const bob = await connect(keys.b1.key_value);
    await addLogin(a, X);
    await addLogin(a, Y);
    await addLogin(bob, "claude:bob@x.com");
    a.send({ type: "move", tool: "claude", email: "x@x.com" });
    expect(await a.waitFor("use")).toMatchObject({ account: X });
    a.send({ type: "move", tool: "claude", email: "bob@x.com" });
    expect(await a.waitFor("move-rejected")).toMatchObject({ tool: "claude", reason: "account_not_found" });
    store.setEnabled(Y, false, "owner");
    a.send({ type: "move", tool: "claude", email: "y@x.com" });
    expect(await a.waitFor("move-rejected")).toMatchObject({ reason: "account_disabled" });
  });
});

describe("quota", () => {
  it("tells every online device of the owner that uses the exhausted account, which then ask assign and move", async () => {
    const { connect, keys, store } = await setup();
    const a1 = await connect(keys.a1.key_value);
    const a2 = await connect(keys.a2.key_value);
    const bob = await connect(keys.b1.key_value);
    await addLogin(a1, X);
    await addLogin(a1, Y);
    a1.send({ type: "move", tool: "claude", email: "x@x.com" });
    await a1.waitFor("use");
    a2.send({ type: "move", tool: "claude", email: "x@x.com" });
    await a2.waitFor("use");
    await addLogin(bob, "claude:bob@x.com");
    await assign(bob);

    const resetAt = Date.now() + 2 * HOUR;
    a1.send({ type: "quota", account: X, tool: "claude", state: "exhausted", reset_at: resetAt });
    expect(await a1.waitFor("reassign")).toMatchObject({ tool: "claude", account: X, reset_at: resetAt });
    expect(await a2.waitFor("reassign")).toMatchObject({ tool: "claude", account: X });
    await sleep(100);
    expect(bob.frames.filter((f) => f.type === "reassign")).toEqual([]);
    expect(store.getAccount(X)?.exhaustedUntilMs).toBe(resetAt);

    expect(await assign(a1)).toMatchObject({ type: "use", account: Y });
    expect(await assign(a2)).toMatchObject({ type: "use", account: Y });
  });

  it("notifies once per exhaustion, not on every repeat report", async () => {
    const { connect, keys } = await setup();
    const a1 = await connect(keys.a1.key_value);
    const a2 = await connect(keys.a2.key_value);
    await addLogin(a1, X);
    await assign(a1);
    a2.send({ type: "move", tool: "claude", email: "x@x.com" });
    await a2.waitFor("use");
    const resetAt = Date.now() + HOUR;
    a1.send({ type: "quota", account: X, tool: "claude", state: "exhausted", reset_at: resetAt });
    await a2.waitFor("reassign");
    a1.send({ type: "quota", account: X, tool: "claude", state: "exhausted", reset_at: resetAt });
    await sleep(200);
    expect(a2.frames.filter((f) => f.type === "reassign")).toEqual([]);
  });

  it("clears the exhausted state when the provider says ok before the reset time", async () => {
    const { connect, keys, store } = await setup();
    const a = await connect(keys.a1.key_value);
    await addLogin(a, X);
    await assign(a);
    a.send({ type: "quota", account: X, tool: "claude", state: "exhausted", reset_at: Date.now() + 5 * HOUR });
    await a.waitFor("reassign");
    expect(await assign(a)).toMatchObject({ type: "assign-none" });
    a.send({ type: "quota", account: X, tool: "claude", state: "ok" }); // the provider still serves
    await sleep(100);
    expect(store.getAccount(X)?.exhaustedUntilMs).toBe(0);
    expect(await assign(a)).toMatchObject({ type: "use", account: X });
  });

  it("answers none with the earliest reset time and does not move or flap", async () => {
    const { connect, keys, store } = await setup();
    const a = await connect(keys.a1.key_value);
    await addLogin(a, X);
    await addLogin(a, Y);
    await assign(a);
    const early = Date.now() + HOUR;
    const late = Date.now() + 4 * HOUR;
    a.send({ type: "quota", account: X, tool: "claude", state: "exhausted", reset_at: late });
    a.send({ type: "quota", account: Y, tool: "claude", state: "exhausted", reset_at: early });
    await sleep(150);
    const r = await assign(a);
    expect(r).toMatchObject({ type: "assign-none", tool: "claude", earliest_reset_at: early });
    expect(await assign(a)).toMatchObject({ type: "assign-none", earliest_reset_at: early });
    expect(store.getAssignments(keys.a1.key_id)).toMatchObject([{ accountId: X }]);
  });

  it("ignores a quota report for an account the device's owner does not own, or of another tool", async () => {
    const { connect, keys, store } = await setup();
    const a = await connect(keys.a1.key_value);
    const bob = await connect(keys.b1.key_value);
    await addLogin(bob, "claude:bob@x.com");
    await addLogin(a, X);
    a.send({ type: "quota", account: "claude:bob@x.com", tool: "claude", state: "exhausted", reset_at: Date.now() + HOUR });
    a.send({ type: "quota", account: X, tool: "codex", state: "exhausted", reset_at: Date.now() + HOUR });
    a.send({ type: "quota", account: X, tool: "claude", state: "exhausted" }); // no reset time
    await sleep(200);
    expect(store.getAccount("claude:bob@x.com")?.exhaustedUntilMs).toBe(0);
    expect(store.getAccount(X)?.exhaustedUntilMs).toBe(0);
  });
});

describe("HTTP routes", () => {
  it("assign, current and move by the device key; the use message is delivered over the channel", async () => {
    const { connect, keys, api } = await setup();
    const a = await connect(keys.a1.key_value);
    await addLogin(a, X);
    await addLogin(a, Y);
    const asg = await api(keys.a1.key_value, "/v1/devices/assign", { tool: "claude" });
    expect(asg.body).toMatchObject({ code: 0, data: { result: "use", tool: "claude", account: X, email: "x@x.com", version: 1 } });
    expect(await a.waitFor("use")).toMatchObject({ account: X });
    const cur = await api(keys.a1.key_value, "/v1/devices/current", {});
    expect(cur.body.data.accounts.claude).toMatchObject({ account: X, version: 1 });
    const mv = await api(keys.a1.key_value, "/v1/devices/move", { tool: "claude", email: "y@x.com" });
    expect(mv.body).toMatchObject({ code: 0, data: { result: "use", account: Y } });
    expect(await a.waitFor("use")).toMatchObject({ account: Y });
    const bad = await api(keys.a1.key_value, "/v1/devices/move", { tool: "claude", email: "nobody@x.com" });
    expect(bad.status).toBe(404);
    expect(bad.body.message).toMatch(/^account_not_found/);
  });

  it("works for an offline device: the choice is stored and delivered when it connects", async () => {
    const { connect, keys, api } = await setup();
    const a = await connect(keys.a1.key_value);
    await addLogin(a, X);
    a.ws.close();
    await a.closed;
    const asg = await api(keys.a2.key_value, "/v1/devices/assign", { tool: "claude" }); // a different device, offline
    expect(asg.body.data).toMatchObject({ result: "use", account: X });
    const b = await connect(keys.a2.key_value);
    expect(await b.waitFor("use")).toMatchObject({ account: X });
  });

  it("lets the owner act for a device with `device`, and refuses another user's device", async () => {
    const { keys, api, connect } = await setup();
    const a = await connect(keys.a1.key_value);
    await addLogin(a, X);
    const ok = await api(keys.aDefault.key_value, "/v1/devices/assign", { device: keys.a1.key_id, tool: "claude" });
    expect(ok.body).toMatchObject({ code: 0, data: { result: "use", account: X } });
    const foreign = await api(keys.bDefault.key_value, "/v1/devices/assign", { device: keys.a1.key_id, tool: "claude" });
    expect(foreign.status).toBe(403);
    const missing = await api(keys.aDefault.key_value, "/v1/devices/assign", { tool: "claude" });
    expect(missing.status).toBe(400);
  });

  it("requires a key, rejects a bad body and an unknown tool", async () => {
    const { keys, api } = await setup();
    expect((await api(null, "/v1/devices/current", {})).status).toBe(401);
    expect((await api("not-a-key", "/v1/devices/current", {})).status).toBe(401);
    expect((await api(keys.a1.key_value, "/v1/devices/assign", { tool: "gemini" })).status).toBe(400);
    expect((await api(keys.a1.key_value, "/v1/devices/move", { tool: "claude" })).status).toBe(400);
  });

  it("lets the Panel (a system admin) act for a user with acting_user_id, and only for that user's devices", async () => {
    const { keys, api, userA, userB, connect } = await setup();
    const a = await connect(keys.a1.key_value);
    await addLogin(a, X);
    const ok = await api(keys.admin.key_value, "/v1/devices/assign", { device: keys.a1.key_id, tool: "claude", acting_user_id: userA });
    expect(ok.body.code).toBe(0);
    const wrong = await api(keys.admin.key_value, "/v1/devices/assign", { device: keys.a1.key_id, tool: "claude", acting_user_id: userB });
    expect(wrong.status).toBe(403);
  });
});

describe("overview and account control", () => {
  it("lists the owner's accounts with their devices and each device with its accounts, and no token", async () => {
    const { connect, keys, api, userA } = await setup();
    const a1 = await connect(keys.a1.key_value);
    const a2 = await connect(keys.a2.key_value);
    const bob = await connect(keys.b1.key_value);
    await addLogin(a1, X);
    await addLogin(a1, Y);
    await addLogin(bob, "claude:bob@x.com");
    await assign(a1);
    a2.send({ type: "heartbeat", os: "linux", accounts: { claude: Y } });
    await sleep(100);
    const res = await api(keys.aDefault.key_value, "/v1/devices/overview", {});
    expect(res.body.code).toBe(0);
    const data = res.body.data;
    expect(data.accounts.map((x: { account: string }) => x.account)).toEqual([X, Y]); // not bob's
    const x = data.accounts.find((v: { account: string }) => v.account === X);
    expect(x).toMatchObject({ provider: "claude", email: "x@x.com", enabled: true, version: 1, state: "fresh", exhausted_until: 0 });
    expect(x.access_expires_at).toBeGreaterThan(Date.now());
    expect(x.devices).toEqual([{ device_id: keys.a1.key_id, tool: "claude" }]);
    expect(data.devices.map((d: { device_id: string }) => d.device_id).sort()).toEqual([keys.a1.key_id, keys.a2.key_id].sort());
    const d2 = data.devices.find((d: { device_id: string }) => d.device_id === keys.a2.key_id);
    expect(d2).toMatchObject({ name: "desktop", os: "linux", online: true, accounts: { claude: Y } });
    expect(typeof d2.last_seen_at).toBe("number");
    const text = JSON.stringify(res.body);
    expect(text).not.toMatch(/sk-ant|refresh|access_token|accessToken|blob/i);
    expect(userA).toBeTruthy();
  });

  it("shows the exhausted time and the needs-login state", async () => {
    const { connect, keys, api, store } = await setup();
    const a = await connect(keys.a1.key_value);
    await addLogin(a, X);
    await addLogin(a, Y);
    const reset = Date.now() + HOUR;
    a.send({ type: "quota", account: X, tool: "claude", state: "exhausted", reset_at: reset });
    store.setState(Y, "needs_login");
    await sleep(100);
    const data = (await api(keys.aDefault.key_value, "/v1/devices/overview", {})).body.data;
    expect(data.accounts.find((v: { account: string }) => v.account === X).exhausted_until).toBe(reset);
    expect(data.accounts.find((v: { account: string }) => v.account === Y).state).toBe("needs_login");
  });

  it("enables and disables an account; a disabled account is never assigned and stops refreshing", async () => {
    const { connect, keys, api, store } = await setup();
    const a = await connect(keys.a1.key_value);
    await addLogin(a, X);
    expect(store.getPending(X)).not.toBeNull();
    const off = await api(keys.aDefault.key_value, "/v1/devices/account", { account: X, enabled: false, reason: "owner" });
    expect(off.body.code).toBe(0);
    expect(store.getAccount(X)).toMatchObject({ enabled: false, disabledReason: "owner" });
    expect(store.getPending(X)).toBeNull();
    expect(await assign(a)).toMatchObject({ type: "assign-none" });
    const on = await api(keys.aDefault.key_value, "/v1/devices/account", { account: X, enabled: true });
    expect(on.body.code).toBe(0);
    expect(store.getPending(X)).not.toBeNull();
    expect(await assign(a)).toMatchObject({ type: "use", account: X });
  });

  it("refuses another user's account and a missing one", async () => {
    const { connect, keys, api } = await setup();
    const a = await connect(keys.a1.key_value);
    await addLogin(a, X);
    expect((await api(keys.bDefault.key_value, "/v1/devices/account", { account: X, enabled: false })).status).toBe(403);
    expect((await api(keys.aDefault.key_value, "/v1/devices/account", { account: "claude:none@x.com", enabled: false })).status).toBe(404);
  });

  it("serves the Panel: a system admin with acting_user_id sees only that user's data", async () => {
    const { connect, keys, api, userA, userB } = await setup();
    const a = await connect(keys.a1.key_value);
    await addLogin(a, X);
    const forA = await api(keys.admin.key_value, "/v1/devices/overview", { acting_user_id: userA });
    expect(forA.body.data.accounts.map((v: { account: string }) => v.account)).toEqual([X]);
    const forB = await api(keys.admin.key_value, "/v1/devices/overview", { acting_user_id: userB });
    expect(forB.body.data.accounts).toEqual([]);
    const toggle = await api(keys.admin.key_value, "/v1/devices/account", { account: X, enabled: false, acting_user_id: userB });
    expect(toggle.status).toBe(403);
    const rev = await api(keys.admin.key_value, "/v1/devices/revoke", { device_id: keys.a1.key_id, acting_user_id: userB });
    expect(rev.status).toBe(403);
  });
});

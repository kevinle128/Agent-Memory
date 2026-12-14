/**
 * A change of the account plan reaches the Devices that hold the account as a new `login`, without a token
 * refresh and without disturbing a refresh lease.
 */

import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { ServerMessage } from "./messages.js";
import { PoolAccounts, sameTokenPair } from "./pool-accounts.js";
import { claudeBlob } from "./test-fixtures.js";
import { runCleanup, setup, sleep } from "./test-gateway.js";

afterEach(runCleanup);

const X = "claude:x@x.com";
const G = "agy:g@x.com";
const HOUR = 3_600_000;
const MAX_PLAN = JSON.stringify({ type: "claude_max", rate_limit_tier: "default_claude_max_5x" });

type Login = Extract<ServerMessage, { type: "login" }>;
const logins = (frames: ServerMessage[]): Login[] => frames.filter((f): f is Login => f.type === "login");
const claudeOf = (m: Login) => (m.blob as { claudeAiOauth: Record<string, unknown> }).claudeAiOauth;

/** Device a1 bound to X, with the Claude login already delivered and the frames cleared. */
async function holder() {
  const s = await setup();
  const a = await s.connect(s.keys.a1.key_value);
  await s.seedLogin(a, X);
  s.store.setAssignment(s.devices.a1, "claude", X, Date.now());
  // The heartbeat that names the installed Client Types is handled after the connect.
  await sleep(60);
  a.frames.length = 0;
  return { ...s, a };
}

describe("push of a login when the plan changes", () => {
  it("sends the holder a newer login that carries the plan, with no refresh token", async () => {
    const { a, service, setAccount, store } = await holder();
    expect(store.getAccount(X)).toMatchObject({ version: 1, tokenVersion: 1 });
    setAccount(X, { plan_json: MAX_PLAN });
    await service.syncPool();
    const login = await a.waitFor("login") as Login;
    expect(login).toMatchObject({ account: X, version: 2 });
    expect(claudeOf(login)).toMatchObject({ subscriptionType: "max", rateLimitTier: "default_claude_max_5x", refreshToken: "" });
    expect(JSON.stringify(login)).not.toContain(`rt-${X}`);
    expect(store.getAccount(X)).toMatchObject({ version: 2, tokenVersion: 1 });
  });

  it("pushes a plan change once: the same plan again, or a usage change, pushes nothing", async () => {
    const { a, service, setAccount } = await holder();
    setAccount(X, { plan_json: MAX_PLAN });
    await service.syncPool();
    await a.waitFor("login");
    setAccount(X, { plan_json: MAX_PLAN });
    setAccount(X, { usage_json: JSON.stringify({ windows: [{ name: "5h", used_pct: 40, resets_at: null, model_scope: null, observed_at: 1, source: "x" }] }) });
    await service.syncPool();
    await service.syncPool();
    await sleep(60);
    expect(logins(a.frames)).toEqual([]);
  });

  it("pushes again when the plan changes to another value", async () => {
    const { a, service, setAccount } = await holder();
    setAccount(X, { plan_json: MAX_PLAN });
    await service.syncPool();
    await a.waitFor("login");
    setAccount(X, { plan_json: JSON.stringify({ type: "claude_pro", rate_limit_tier: null }) });
    await service.syncPool();
    const login = await a.waitFor("login") as Login;
    expect(login.version).toBe(3);
    expect(claudeOf(login)).toMatchObject({ subscriptionType: "pro" });
    expect(claudeOf(login)).not.toHaveProperty("rateLimitTier");
  });

  it("sends nothing to a Device that does not hold the account, or that has no Claude installed", async () => {
    const { a, connect, keys, service, setAccount, store, devices } = await holder();
    const idle = await connect(keys.a2.key_value);
    const noClaude = await connect(keys.c1.key_value, {}, { tools: ["codex"] });
    store.setAssignment(devices.c1, "claude", X, Date.now());
    await sleep(60);
    setAccount(X, { plan_json: MAX_PLAN });
    await service.syncPool();
    await a.waitFor("login");
    await sleep(60);
    expect(logins(idle.frames)).toEqual([]);
    expect(logins(noClaude.frames)).toEqual([]);
  });

  it("sends nothing for a plan the Client Type does not show (Codex and agy)", async () => {
    const { a, seedLogin, store, devices, service, setAccount } = await holder();
    await seedLogin(a, "codex:c@x.com", "codex");
    await seedLogin(a, G, "agy");
    store.setAssignment(devices.a1, "codex", "codex:c@x.com", Date.now());
    store.setAssignment(devices.a1, "agy", G, Date.now());
    a.frames.length = 0;
    setAccount("codex:c@x.com", { plan_json: JSON.stringify({ type: "plus", rate_limit_tier: null }) });
    setAccount(G, { plan_json: JSON.stringify({ type: "standard-tier", rate_limit_tier: null }) });
    await service.syncPool();
    await sleep(60);
    expect(logins(a.frames)).toEqual([]);
  });

  it("pushes an agy holder one clean login when its row still records a user tier", async () => {
    const { a, raw, seedLogin, store, devices, service, setAccount } = await holder();
    await seedLogin(a, G, "agy");
    store.setAssignment(devices.a1, "agy", G, Date.now());
    setAccount(G, { plan_json: JSON.stringify({ type: "standard-tier", rate_limit_tier: null }) });
    raw.prepare("UPDATE device_login_versions SET plan_fields = ? WHERE account_id = ?").run(JSON.stringify({ user_tier: "standard-tier" }), G);
    await sleep(60);
    a.frames.length = 0;
    await service.syncPool();
    const login = await a.waitFor("login") as Login;
    expect(login).toMatchObject({ account: G, version: 2 });
    expect(login.blob).not.toHaveProperty("user_tier");
    expect(raw.prepare("SELECT plan_fields FROM device_login_versions WHERE account_id = ?").get(G)).toMatchObject({ plan_fields: "" });
    await service.syncPool();
    await sleep(60);
    expect(logins(a.frames)).toEqual([]);
    expect(store.getAccount(G)!.version).toBe(2);
  });

  it("does not push the login of an account that needs a new login", async () => {
    const { a, service, setAccount } = await holder();
    setAccount(X, { plan_json: MAX_PLAN, status: "auth_error" });
    await service.syncPool();
    await sleep(60);
    expect(logins(a.frames)).toEqual([]);
  });

  it("gives a Device that reconnects with the older version the login with the plan", async () => {
    const { a, connect, keys, setAccount, store } = await holder();
    a.ws.close();
    await a.closed;
    // The plan is stored while the Device is offline and no sweep ran.
    setAccount(X, { plan_json: MAX_PLAN });
    expect(store.getAccount(X)!.version).toBe(2);
    const again = await connect(keys.a1.key_value);
    again.send({ type: "sync", versions: { [X]: 1 } });
    expect(claudeOf(await again.waitFor("login") as Login)).toMatchObject({ subscriptionType: "max" });
  });
});

describe("plan change and the refresh lease", () => {
  /** A lease running on a1, with a2 holding the account too. */
  async function leased() {
    const s = await holder();
    const a2 = await s.connect(s.keys.a2.key_value);
    s.store.setAssignment(s.devices.a2, "claude", X, Date.now());
    s.a.send({ type: "sessions", counts: { claude: 1 } });
    await sleep(60);
    s.store.setPending(X, Date.now());
    await s.service.coordinator.refreshDue(X);
    const cmd = await s.a.waitFor("refresh-now") as Extract<ServerMessage, { type: "refresh-now" }>;
    a2.frames.length = 0;
    s.a.frames.length = 0;
    return { ...s, a2, cmd };
  }

  it("accepts the result of a refresh that began before the plan change, then gives the other holder the new tokens and the plan", async () => {
    const { a, a2, cmd, service, setAccount, store, account } = await leased();
    setAccount(X, { plan_json: MAX_PLAN });
    await service.syncPool();
    expect(service.coordinator.isRefreshing(X)).toBe(true);
    await sleep(60);
    // The holder of the lease and the other holder wait: a login now could drop the result the holder sends.
    expect(logins(a.frames)).toEqual([]);
    expect(logins(a2.frames)).toEqual([]);
    expect(store.getAccount(X)).toMatchObject({ version: 2, tokenVersion: 1 });
    a.send({ type: "refresh-done", lease_id: cmd.lease_id, base_version: cmd.version, blob: claudeBlob(Date.now() + 16 * HOUR, "n") });
    expect(await a.waitFor("ack")).toEqual({ type: "ack", account: X, version: 3 });
    expect(account(X)).toMatchObject({ access_token: "sk-ant-oat01-n", refresh_token: "sk-ant-ort01-n" });
    const login = await a2.waitFor("login") as Login;
    expect(login.version).toBe(3);
    expect(claudeOf(login)).toMatchObject({ accessToken: "sk-ant-oat01-n", subscriptionType: "max", refreshToken: "" });
    expect(store.getAccount(X)).toMatchObject({ version: 3, tokenVersion: 3 });
    // A replay is refused as before: the tokens it started from are gone.
    a.send({ type: "refresh-done", lease_id: cmd.lease_id, base_version: cmd.version, blob: claudeBlob(Date.now() + 16 * HOUR, "n") });
    expect(await a.waitFor("rejected")).toMatchObject({ reason: "version_conflict" });
  });

  it("still refuses a result with a base version that is not the lease's", async () => {
    const { a, cmd, service, setAccount } = await leased();
    setAccount(X, { plan_json: MAX_PLAN });
    await service.syncPool();
    a.send({ type: "refresh-done", lease_id: cmd.lease_id, base_version: cmd.version + 1, blob: claudeBlob(Date.now() + 16 * HOUR, "n") });
    expect(await a.waitFor("rejected")).toMatchObject({ reason: "base_version_mismatch" });
  });

  it("pushes the plan to the holders at the next pass when the lease ended without a result", async () => {
    const { a, a2, cmd, service, setAccount } = await leased();
    setAccount(X, { plan_json: MAX_PLAN });
    await service.syncPool();
    expect(logins(a2.frames)).toEqual([]);
    a.send({ type: "refresh-failed", lease_id: cmd.lease_id, reason: "error" });
    // The lease passes to the other holder, and the push still waits.
    const next = await a2.waitFor("refresh-now") as Extract<ServerMessage, { type: "refresh-now" }>;
    await service.syncPool();
    expect(logins(a2.frames)).toEqual([]);
    a2.send({ type: "refresh-failed", lease_id: next.lease_id, reason: "error" });
    await sleep(60);
    expect(service.coordinator.isRefreshing(X)).toBe(false);
    await service.syncPool();
    expect(claudeOf(await a2.waitFor("login") as Login)).toMatchObject({ subscriptionType: "max" });
    expect(claudeOf(await a.waitFor("login") as Login)).toMatchObject({ subscriptionType: "max" });
    await service.syncPool();
    await sleep(60);
    expect(logins(a.frames)).toEqual([]);
  });

  it("a login made by an admin (new tokens) still ends a running lease", async () => {
    const { cmd, service, setAccount, a } = await leased();
    setAccount(X, { access_token: "new-at", refresh_token: "new-rt" });
    await service.syncPool();
    expect(service.coordinator.isRefreshing(X)).toBe(false);
    a.send({ type: "refresh-done", lease_id: cmd.lease_id, base_version: cmd.version, blob: claudeBlob(Date.now() + 16 * HOUR, "n") });
    expect(await a.waitFor("rejected")).toMatchObject({ reason: "version_conflict" });
  });
});

describe("rows that predate the plan fields", () => {
  it("adds the columns to an old table and reads a row's token version as its own version", () => {
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE device_login_versions (account_id TEXT PRIMARY KEY, version INTEGER NOT NULL, fingerprint TEXT NOT NULL)");
    db.prepare("INSERT INTO device_login_versions VALUES ('a', 7, 'fp')").run();
    new PoolAccounts(db).init();
    expect(db.prepare("SELECT version, token_version, plan_fields FROM device_login_versions").get()).toMatchObject({ version: 7, token_version: 7, plan_fields: null });
    new PoolAccounts(db).init();
    expect(db.prepare("SELECT token_version FROM device_login_versions").get()).toMatchObject({ token_version: 7 });
  });

  it("moves an old row that has a plan once, and leaves an old row without a plan where it is", async () => {
    const { a, raw, setAccount, store, seedLogin } = await holder();
    await seedLogin(a, G, "agy");
    setAccount(X, { plan_json: MAX_PLAN });
    setAccount(G, { plan_json: JSON.stringify({ type: "standard-tier", rate_limit_tier: null }) });
    raw.exec("UPDATE device_login_versions SET plan_fields = NULL");
    // Core starts again over the same file: the first read of each row settles it.
    expect(store.getAccount(X)!.version).toBe(2);
    expect(store.getAccount(G)!.version).toBe(1);
    expect(store.getAccount(X)!.version).toBe(2);
    raw.exec("UPDATE device_login_versions SET plan_fields = NULL, version = 1, token_version = 1");
    setAccount(X, { plan_json: null });
    expect(store.getAccount(X)!.version).toBe(1);
  });
});

describe("sameTokenPair", () => {
  it("holds for every version from the first one of the token pair to the current one", () => {
    const a = { tokenVersion: 3, version: 5 };
    expect([2, 3, 4, 5, 6].map((v) => sameTokenPair(a, v))).toEqual([false, true, true, true, false]);
  });
});

import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseKeyring, readDeviceLoginConfig } from "./config.js";
import { deviceIdOf } from "./identity.js";
import { buildLoginBlob, readRefreshedLogin } from "./login-blob.js";
import { DeviceLoginStore } from "./store.js";
import { agyBlob, claudeBlob, codexBlob } from "./test-fixtures.js";
import { runCleanup, setup } from "./test-gateway.js";

const NOW = 1_800_000_000_000;
const X = "claude:a@x.com";

const dirs: string[] = [];
afterEach(async () => {
  await runCleanup();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const jwt = (payload: Record<string, unknown>): string =>
  `${Buffer.from("{}").toString("base64url")}.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.sig`;
const claimsOf = (token: string): Record<string, any> => JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString("utf8"));

describe("the login a device receives", () => {
  it("carries no refresh token for any Client Type", () => {
    const claude = buildLoginBlob({ tool: "claude", accessToken: "at", expiresAtMs: NOW, providerAccountId: "p", projectId: null, email: "a@x.com", plan: null }, NOW) as any;
    expect(claude.claudeAiOauth).toMatchObject({ accessToken: "at", refreshToken: "", expiresAt: NOW });
    const codex = buildLoginBlob({ tool: "codex", accessToken: jwt({ exp: 1 }), expiresAtMs: NOW, providerAccountId: "acc-1", projectId: null, email: "a@x.com", plan: null }, NOW) as any;
    expect(codex.tokens.refresh_token).toBe("");
    expect(codex.tokens.account_id).toBe("acc-1");
    const agy = buildLoginBlob({ tool: "agy", accessToken: "ya29.x", expiresAtMs: NOW + 3600_000, providerAccountId: "p", projectId: "proj-1", email: "a@x.com", plan: null }, NOW) as any;
    expect(agy.token.refresh_token).toBe("");
    expect(agy).toMatchObject({ auth_method: "consumer", id_token_email: "a@x.com", project: "proj-1" });
  });

  it("gets a Codex id token built from the claims of the access token, with the email as a fallback", () => {
    const access = jwt({ exp: 2_000_000_000, "https://api.openai.com/auth": { chatgpt_plan_type: "plus" }, "https://api.openai.com/profile": { email: "claim@x.com" } });
    const blob = buildLoginBlob({ tool: "codex", accessToken: access, expiresAtMs: NOW, providerAccountId: "acc", projectId: null, email: "row@x.com", plan: null }, NOW) as any;
    const claims = claimsOf(blob.tokens.id_token);
    expect(claims).toMatchObject({ email: "claim@x.com", exp: 2_000_000_000, "https://api.openai.com/auth": { chatgpt_plan_type: "plus" } });
    const plain = buildLoginBlob({ tool: "codex", accessToken: "not-a-jwt", expiresAtMs: NOW, providerAccountId: "acc", projectId: null, email: "row@x.com", plan: null }, NOW) as any;
    expect(claimsOf(plain.tokens.id_token).email).toBe("row@x.com");
  });

  it("falls back to a short life when the pool does not know the expiry", () => {
    const claude = buildLoginBlob({ tool: "claude", accessToken: "at", expiresAtMs: null, providerAccountId: "", projectId: null, email: "", plan: null }, NOW) as any;
    expect(claude.claudeAiOauth.expiresAt).toBe(NOW + 30 * 60_000);
  });
});

describe("the login a device sends back after a refresh", () => {
  it("is read for the three subscription shapes, with the expiry and the new refresh token", () => {
    expect(readRefreshedLogin("claude", claudeBlob(NOW, "n"))).toEqual({ ok: true, accessToken: "sk-ant-oat01-n", refreshToken: "sk-ant-ort01-n", expiresAtMs: NOW });
    expect(readRefreshedLogin("codex", codexBlob(NOW))).toMatchObject({ ok: true, refreshToken: "rt", expiresAtMs: NOW });
    expect(readRefreshedLogin("agy", agyBlob(NOW))).toMatchObject({ ok: true, accessToken: "ya29.fake", refreshToken: "1//fake", expiresAtMs: NOW });
  });

  it("rejects API keys, including extra API key fields", () => {
    const apiKey = { claudeAiOauth: { accessToken: "sk-ant-api03-xyz", refreshToken: "r", expiresAt: NOW } };
    expect(readRefreshedLogin("claude", apiKey)).toEqual({ ok: false, reason: "claude_api_key_rejected" });
    expect(readRefreshedLogin("claude", { apiKey: "sk-ant-api03-xyz" })).toMatchObject({ ok: false });
    expect(readRefreshedLogin("claude", { ...claudeBlob(NOW), ANTHROPIC_API_KEY: "sk-ant-api03-x" })).toEqual({ ok: false, reason: "claude_api_key_rejected" });
    expect(readRefreshedLogin("codex", { ...codexBlob(NOW), OPENAI_API_KEY: "sk-proj-1" })).toEqual({ ok: false, reason: "codex_api_key_rejected" });
    expect(readRefreshedLogin("codex", { OPENAI_API_KEY: null, auth_mode: "apikey", tokens: {} })).toMatchObject({ ok: false });
    const googleKey = { auth_method: "consumer", token: { access_token: "AIzaSyFake", refresh_token: "r", expiry: new Date(NOW).toISOString() } };
    expect(readRefreshedLogin("agy", googleKey)).toEqual({ ok: false, reason: "agy_api_key_rejected" });
    expect(readRefreshedLogin("agy", { ...agyBlob(NOW), GEMINI_API_KEY: "k" })).toEqual({ ok: false, reason: "agy_api_key_rejected" });
  });

  it("rejects a login without an expiry or without tokens", () => {
    expect(readRefreshedLogin("claude", { claudeAiOauth: { accessToken: "t", refreshToken: "r" } })).toEqual({ ok: false, reason: "claude_expiry_missing" });
    const noAccess = codexBlob(NOW);
    delete (noAccess.tokens as Record<string, unknown>).access_token;
    expect(readRefreshedLogin("codex", noAccess)).toEqual({ ok: false, reason: "codex_tokens_missing" });
    expect(readRefreshedLogin("agy", { auth_method: "consumer", token: { access_token: "ya29", expiry: "nope" } })).toEqual({ ok: false, reason: "agy_expiry_missing" });
    expect(readRefreshedLogin("claude", "x")).toEqual({ ok: false, reason: "blob_not_object" });
  });

  it("keeps an empty refresh token empty, so the stored one stays (Google)", () => {
    const blob = agyBlob(NOW) as { token: Record<string, unknown> };
    blob.token.refresh_token = "";
    expect(readRefreshedLogin("agy", blob)).toMatchObject({ ok: true, refreshToken: "" });
  });
});

describe("the pool as the account source", () => {
  it("moves the login version only when the token pair changes", async () => {
    const { seedLogin, store, setAccount } = await setup();
    await seedLogin("a", X);
    expect(store.getAccount(X)!.version).toBe(1);
    setAccount(X, { usage_json: "{}" });
    setAccount(X, { status: "exhausted", exhausted_until: NOW });
    expect(store.getAccount(X)!.version).toBe(1);
    setAccount(X, { refresh_token: "other" });
    expect(store.getAccount(X)!.version).toBe(2);
    setAccount(X, { access_token: "other" });
    expect(store.getAccount(X)!.version).toBe(3);
  });

  it("reads a login without the refresh token, and the refresh secret only through the secret read", async () => {
    const { seedLogin, store } = await setup();
    await seedLogin("a", X);
    const login = store.readLogin(X)!;
    expect(JSON.stringify(login)).not.toContain(`rt-${X}`);
    expect(store.pool.readRefreshSecret(X)).toMatchObject({ refreshToken: `rt-${X}` });
    expect(store.pool.readRefreshSecret("missing")).toBeNull();
  });

  it("shows only the accounts of the pool that serves the Member", async () => {
    const { seedLogin, store, userA, userB, userC } = await setup();
    await seedLogin("a", X);
    await seedLogin("b", "claude:b@x.com");
    expect(store.listAccountsOf(userA).map((a) => a.id)).toEqual([X]);
    expect(store.listAccountsOf(userC).map((a) => a.id)).toEqual([X]);
    expect(store.listAccountsOf(userB).map((a) => a.id)).toEqual(["claude:b@x.com"]);
    expect(store.pool.serves(userB, store.getAccount(X)!)).toBe(false);
  });

  it("maps pool status to enabled, needs_login and the shared exhaustion", async () => {
    const { seedLogin, store } = await setup();
    await seedLogin("a", "claude:ok@x.com");
    await seedLogin("a", "claude:off@x.com", "claude", { enabled: false });
    await seedLogin("a", "claude:dead@x.com", "claude", { status: "auth_error" });
    await seedLogin("a", "claude:full@x.com", "claude", { status: "exhausted", exhaustedUntil: Date.now() + 3600_000 });
    await seedLogin("a", "claude:plan@x.com", "claude", { status: "plan_error" });
    expect(store.getAccount("claude:ok@x.com")).toMatchObject({ enabled: true, state: "fresh", statusExhausted: false });
    expect(store.getAccount("claude:off@x.com")!.enabled).toBe(false);
    expect(store.getAccount("claude:dead@x.com")).toMatchObject({ enabled: true, state: "needs_login" });
    expect(store.getAccount("claude:full@x.com")).toMatchObject({ enabled: true, statusExhausted: true });
    expect(store.getAccount("claude:plan@x.com")!.enabled).toBe(false);
  });

  it("allows Account Switch to a system admin and to an admin of the account's Team only", async () => {
    const { store, teams, userA, userB, userC, keys } = await setup();
    const admin = store.resolveDeviceKey(keys.adminDevice.key_value, Date.now())!.userId;
    expect(store.pool.canSwitchAccounts(admin, teams.b)).toBe(true);
    expect(store.pool.canSwitchAccounts(userA, teams.a)).toBe(true);
    expect(store.pool.canSwitchAccounts(userA, teams.b)).toBe(false);
    expect(store.pool.canSwitchAccounts(userC, teams.a)).toBe(false);
    expect(store.pool.canSwitchAccounts(userB, teams.a)).toBe(false);
  });
});

describe("devices", () => {
  it("derives the id from the user and the install, the same on every connect and different per user", () => {
    expect(deviceIdOf("u1", "i1")).toBe(deviceIdOf("u1", "i1"));
    expect(deviceIdOf("u1", "i1")).not.toBe(deviceIdOf("u2", "i1"));
    expect(deviceIdOf("u1", "i1")).not.toBe(deviceIdOf("u1", "i2"));
    expect(deviceIdOf("u1", "i1")).toMatch(/^dev_[0-9a-f]{32}$/);
    // The separator keeps ("ab","c") apart from ("a","bc").
    expect(deviceIdOf("ab", "c")).not.toBe(deviceIdOf("a", "bc"));
  });

  it("ends a revoke when the device connects with another key, and not with the revoked one", () => {
    const store = new DeviceLoginStore(":memory:");
    store.init();
    store.upsertDevice({ deviceId: "d", userId: "u", installId: "i", keyId: "k1" }, NOW);
    store.revokeDevice("d", NOW);
    expect(store.isRevoked("d", "k1")).toBe(true);
    store.upsertDevice({ deviceId: "d", userId: "u", installId: "i", keyId: "k1" }, NOW + 1);
    expect(store.isRevoked("d", "k1")).toBe(true);
    store.upsertDevice({ deviceId: "d", userId: "u", installId: "i", keyId: "k2" }, NOW + 2);
    expect(store.isRevoked("d", "k1")).toBe(false);
    expect(store.getDevice("d")).toMatchObject({ revokedAt: null, keyId: "k2" });
    store.close();
  });

  it("keeps the installed Client Types sorted and without repeats", () => {
    const store = new DeviceLoginStore(":memory:");
    store.init();
    store.upsertDevice({ deviceId: "d", userId: "u", installId: "i", keyId: "k" }, NOW);
    store.setDeviceTools("d", ["codex", "claude", "codex"]);
    expect(store.getDevice("d")!.tools).toEqual(["claude", "codex"]);
    store.close();
  });
});

describe("a due time and a lease", () => {
  it("are kept per account and listed when due", () => {
    const store = new DeviceLoginStore(":memory:");
    store.init();
    store.setPending("a", NOW);
    store.setPending("b", NOW + 10);
    store.setPending("a", NOW + 5);
    expect(store.getPending("a")).toBe(NOW + 5);
    expect(store.duePending(NOW + 7)).toEqual(["a"]);
    store.clearPending("a");
    expect(store.getPending("a")).toBeNull();
    expect(store.listPending()).toEqual([{ accountId: "b", dueAtMs: NOW + 10 }]);
    store.close();
  });
});

describe("the old login store", () => {
  it("is dropped at start, together with the rows keyed by a device key id", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "dl-old-"));
    dirs.push(dir);
    const file = path.join(dir, "metadata.db");
    const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
    const old = new DatabaseSync(file);
    old.exec(`
      CREATE TABLE device_login_accounts (account_id TEXT PRIMARY KEY, blob BLOB);
      CREATE TABLE device_login_holders (device_id TEXT, account_id TEXT);
      CREATE TABLE device_login_pending (account_id TEXT PRIMARY KEY, due_at INTEGER NOT NULL);
      INSERT INTO device_login_pending VALUES ('claude:old@x.com', 1);
      CREATE TABLE device_login_devices (device_id TEXT PRIMARY KEY, owner_user_id TEXT, last_seen_at INTEGER);
      CREATE TABLE device_login_assignments (device_id TEXT, tool TEXT, account_id TEXT, updated_at INTEGER, PRIMARY KEY (device_id, tool));
      INSERT INTO device_login_devices VALUES ('key-id-1', 'u', 1);
      INSERT INTO device_login_assignments VALUES ('key-id-1', 'claude', 'x', 1);
    `);
    old.close();
    const store = new DeviceLoginStore(file);
    store.init();
    const check = new DatabaseSync(file);
    const tables = check.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'device_login_%'").all().map((r) => String(r.name));
    check.close();
    expect(tables).not.toContain("device_login_accounts");
    expect(tables).not.toContain("device_login_holders");
    expect(store.getPending("claude:old@x.com")).toBeNull();
    expect(store.getDevice("key-id-1")).toBeNull();
    expect(store.getAssignments("key-id-1")).toEqual([]);
    // A second start keeps the new rows.
    store.upsertDevice({ deviceId: "d", userId: "u", installId: "i", keyId: "k" }, NOW);
    store.close();
    const again = new DeviceLoginStore(file);
    again.init();
    expect(again.getDevice("d")).not.toBeNull();
    again.close();
  });
});

describe("config", () => {
  const key = Buffer.alloc(32, 7).toString("base64");

  it("is off by default and refuses to enable without a key", () => {
    expect(readDeviceLoginConfig({})).toBeNull();
    expect(() => readDeviceLoginConfig({ DEVICE_LOGINS_ENABLED: "true" })).toThrow("DEVICE_LOGIN_KEYS");
  });

  it("rejects a key of the wrong length and an unknown active id", () => {
    expect(() => parseKeyring("k1:" + Buffer.alloc(16).toString("base64"), undefined)).toThrow();
    expect(() => parseKeyring(`k1:${key}`, "k2")).toThrow("ACTIVE_KEY_ID");
  });

  it("reads a key and the flag", () => {
    const c = readDeviceLoginConfig({ DEVICE_LOGINS_ENABLED: "1", DEVICE_LOGIN_KEYS: `k1:${key}` });
    expect(c?.keyring.activeId).toBe("k1");
  });

  it("refreshes 20 minutes before a login ends unless the lead is set", () => {
    const base = { DEVICE_LOGINS_ENABLED: "1", DEVICE_LOGIN_KEYS: `k1:${key}` };
    expect(readDeviceLoginConfig(base)?.refreshLeadMs).toBe(1_200_000);
    expect(readDeviceLoginConfig({ ...base, DEVICE_LOGIN_REFRESH_LEAD_MS: "60000" })?.refreshLeadMs).toBe(60_000);
  });
});

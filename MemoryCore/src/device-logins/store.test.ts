import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseKeyring, readDeviceLoginConfig } from "./config.js";
import { checkLoginType } from "./login-type-check.js";
import { agyBlob, claudeBlob, codexBlob, testConfig } from "./test-fixtures.js";
import { DeviceLoginStore } from "./store.js";

const NOW = 1_800_000_000_000;
const USER = "user-1";
const ID = "claude:a@x.com";
const LEAD = 10 * 60_000;

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function newStore(): DeviceLoginStore {
  const store = new DeviceLoginStore(":memory:", testConfig().keyring);
  store.init();
  return store;
}

const first = (store: DeviceLoginStore, blob = claudeBlob(NOW + 8 * 3600_000)) =>
  store.putLogin({ accountId: ID, ownerUserId: USER, baseVersion: 0, blob, provider: "claude", email: "A@x.com", deviceId: "dev-1", nowMs: NOW, refreshLeadMs: LEAD });

describe("login store", () => {
  it("stores the first login as version 1 and bumps the version on each update", () => {
    const store = newStore();
    const r1 = first(store);
    expect(r1.ok && r1.account.version).toBe(1);
    const r2 = store.putLogin({ accountId: ID, ownerUserId: USER, baseVersion: 1, blob: claudeBlob(NOW + 9 * 3600_000, "b"), deviceId: "dev-2", nowMs: NOW, refreshLeadMs: LEAD });
    expect(r2.ok && r2.account.version).toBe(2);
    expect(store.readLogin(ID)?.blob).toEqual(claudeBlob(NOW + 9 * 3600_000, "b"));
  });

  describe("a login whose access token has ended already", () => {
    const stale = (store: DeviceLoginStore, blob: Record<string, unknown>, over: { baseVersion?: number; provider?: "claude" | "codex" | "agy" } = {}) =>
      store.putLogin({ accountId: ID, ownerUserId: USER, baseVersion: over.baseVersion ?? 0, blob, provider: over.provider ?? "claude", deviceId: "dev-1", nowMs: NOW, refreshLeadMs: LEAD });

    it("is refused as stale_login for a new account, which is not created", () => {
      const store = newStore();
      expect(stale(store, claudeBlob(NOW - 1))).toEqual({ ok: false, reason: "stale_login" });
      expect(store.getAccount(ID)).toBeNull();
    });

    it("is refused for an existing account, which keeps the login it has", () => {
      const store = newStore();
      first(store);
      const before = store.readLogin(ID)!;
      expect(stale(store, claudeBlob(NOW - 60_000, "old-backup"), { baseVersion: 1 })).toEqual({ ok: false, reason: "stale_login" });
      expect(store.getAccount(ID)!.version).toBe(1);
      expect(store.readLogin(ID)!.blob).toEqual(before.blob);
    });

    it("counts a token that ends right now as ended", () => {
      expect(stale(newStore(), claudeBlob(NOW))).toEqual({ ok: false, reason: "stale_login" });
    });

    it("is refused for Codex and Antigravity logins too, whatever the base version", () => {
      expect(stale(newStore(), codexBlob(NOW - 1000), { provider: "codex" })).toEqual({ ok: false, reason: "stale_login" });
      expect(stale(newStore(), agyBlob(NOW - 1000), { provider: "agy" })).toEqual({ ok: false, reason: "stale_login" });
      const store = newStore();
      first(store);
      expect(stale(store, claudeBlob(NOW - 1000), { baseVersion: 7 })).toEqual({ ok: false, reason: "stale_login" });
    });

    it("lets a token that ends later through", () => {
      expect(stale(newStore(), claudeBlob(NOW + 1)).ok).toBe(true);
    });
  });

  it("rejects an upload whose base version is not current and reports the current version", () => {
    const store = newStore();
    first(store);
    const r = store.putLogin({ accountId: ID, ownerUserId: USER, baseVersion: 0, blob: claudeBlob(NOW + 1), deviceId: "dev-2", nowMs: NOW, refreshLeadMs: LEAD });
    expect(r).toEqual({ ok: false, reason: "version_conflict", currentVersion: 1 });
    expect(store.getAccount(ID)?.version).toBe(1);
  });

  it("does not let another user overwrite or learn about an account", () => {
    const store = newStore();
    first(store);
    const r = store.putLogin({ accountId: ID, ownerUserId: "other", baseVersion: 1, blob: claudeBlob(NOW + 1, "evil"), deviceId: "x", nowMs: NOW, refreshLeadMs: LEAD });
    expect(r).toEqual({ ok: false, reason: "account_not_owned" });
    expect(store.getAccount(ID)?.version).toBe(1);
  });

  it("keeps only ciphertext in the row", () => {
    const store = newStore();
    first(store);
    const raw = (store as unknown as { db: { prepare(s: string): { get(): { blob: Uint8Array } } } })
      .db.prepare("SELECT blob FROM device_login_accounts").get().blob;
    expect(Buffer.from(raw).toString("latin1")).not.toContain("sk-ant-oat01");
  });

  it("does not open a blob moved to another version", () => {
    const store = newStore();
    first(store);
    const db = (store as unknown as { db: { exec(s: string): void } }).db;
    db.exec("UPDATE device_login_accounts SET version = 5");
    expect(() => store.readLogin(ID)).toThrow("failed to decrypt");
  });

  it("rejects a new account without a provider", () => {
    const r = newStore().putLogin({ accountId: "x", ownerUserId: USER, baseVersion: 0, blob: claudeBlob(NOW), deviceId: "d", nowMs: NOW, refreshLeadMs: LEAD });
    expect(r).toEqual({ ok: false, reason: "provider_required" });
  });

  it("stores only the allowed fields of a login", () => {
    const store = newStore();
    const blob: Record<string, any> = { ...claudeBlob(NOW + 1000), mcpOAuth: { server: { token: "mcp-secret" } }, other: "x" };
    (blob.claudeAiOauth as Record<string, unknown>).rateLimitTier = "x";
    first(store, blob);
    expect(store.readLogin(ID)?.blob).toEqual(claudeBlob(NOW + 1000));
  });
});

describe("a stored version and its refresh due time", () => {
  it("are committed together: the due time is access expiry minus the lead", () => {
    const store = newStore();
    const r = first(store, claudeBlob(NOW + 8 * 3600_000));
    expect(r.ok).toBe(true);
    expect(store.getPending(ID)).toBe(NOW + 8 * 3600_000 - LEAD);
    const r2 = store.putLogin({ accountId: ID, ownerUserId: USER, baseVersion: 1, blob: claudeBlob(NOW + 16 * 3600_000, "b"), deviceId: "d", nowMs: NOW, refreshLeadMs: LEAD });
    expect(r2.ok).toBe(true);
    expect(store.getPending(ID)).toBe(NOW + 16 * 3600_000 - LEAD);
  });

  it("do not half-commit: a failure while writing the due time leaves the old version, also after a reopen", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "dl-commit-"));
    dirs.push(dir);
    const file = path.join(dir, "metadata.db");
    const keyring = testConfig().keyring;
    const s1 = new DeviceLoginStore(file, keyring);
    s1.init();
    first(s1);
    const oldDue = s1.getPending(ID);
    (s1 as unknown as { db: { exec(q: string): void } }).db.exec("DROP TABLE device_login_pending"); // the due write now fails
    expect(() => s1.putLogin({ accountId: ID, ownerUserId: USER, baseVersion: 1, blob: claudeBlob(NOW + 16 * 3600_000, "b"), deviceId: "d", nowMs: NOW, refreshLeadMs: LEAD })).toThrow();
    s1.close();
    const s2 = new DeviceLoginStore(file, keyring);
    s2.init();
    expect(s2.getAccount(ID)?.version).toBe(1);
    expect(s2.readLogin(ID)?.blob).toEqual(claudeBlob(NOW + 8 * 3600_000));
    expect(oldDue).toBe(NOW + 8 * 3600_000 - LEAD);
    s2.close();
  });

  it("keep a disabled account without a due time", () => {
    const store = newStore();
    first(store);
    store.setEnabled(ID, false, "owner");
    store.putLogin({ accountId: ID, ownerUserId: USER, baseVersion: 1, blob: claudeBlob(NOW + 16 * 3600_000, "b"), deviceId: "d", nowMs: NOW, refreshLeadMs: LEAD });
    expect(store.getPending(ID)).toBeNull();
  });
});

describe("revocation", () => {
  const put = (store: DeviceLoginStore, id: string, provider: "claude" | "agy", blob: Record<string, unknown>) =>
    store.putLogin({ accountId: id, ownerUserId: USER, baseVersion: 0, blob, provider, deviceId: "dev-1", nowMs: NOW, refreshLeadMs: LEAD });

  it("queues a rotation for Claude and Codex accounts and marks the device revoked", () => {
    const store = newStore();
    first(store);
    store.noteHolder("dev-1", ID);
    expect(store.revokeDevice("dev-1", NOW)).toEqual({ rotating: [ID], needsLogin: [] });
    expect(store.getAccount(ID)).toMatchObject({ needsRotate: true, state: "fresh" });
    expect(store.getPending(ID)).toBe(NOW);
    expect(store.isRevoked("dev-1")).toBe(true);
  });

  it("puts a Google account in needs_login, because its refresh token does not rotate", () => {
    const store = newStore();
    put(store, "agy:a", "agy", agyBlob(NOW + 3600_000));
    store.noteHolder("dev-1", "agy:a");
    expect(store.revokeDevice("dev-1", NOW)).toEqual({ rotating: [], needsLogin: ["agy:a"] });
    expect(store.getAccount("agy:a")?.state).toBe("needs_login");
    expect(store.getPending("agy:a")).toBeNull();
  });

  it("does not clear needs_login on an upload that carries the same Google refresh token", () => {
    const store = newStore();
    put(store, "agy:a", "agy", agyBlob(NOW + 3600_000));
    store.noteHolder("dev-1", "agy:a");
    store.revokeDevice("dev-1", NOW);
    const same = store.putLogin({ accountId: "agy:a", ownerUserId: USER, baseVersion: 1, blob: agyBlob(NOW + 7200_000), deviceId: "dev-2", nowMs: NOW, refreshLeadMs: LEAD });
    expect(same).toEqual({ ok: false, reason: "needs_new_login" });
    expect(store.getAccount("agy:a")?.state).toBe("needs_login");
    // A real new login has a new refresh token.
    const fresh = agyBlob(NOW + 7200_000);
    (fresh.token as Record<string, unknown>).refresh_token = "1//new-login";
    const ok = store.putLogin({ accountId: "agy:a", ownerUserId: USER, baseVersion: 1, blob: fresh, deviceId: "dev-2", nowMs: NOW, refreshLeadMs: LEAD });
    expect(ok.ok && ok.account).toMatchObject({ state: "fresh", needsRotate: false });
  });

  it("writes the revoked flag, the rotation flag and the due time together, and they survive a reopen", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "dl-store-"));
    dirs.push(dir);
    const file = path.join(dir, "metadata.db");
    const keyring = testConfig().keyring;
    const s1 = new DeviceLoginStore(file, keyring);
    s1.init();
    first(s1);
    s1.noteHolder("dev-1", ID);
    s1.revokeDevice("dev-1", NOW);
    s1.close();
    const s2 = new DeviceLoginStore(file, keyring);
    s2.init();
    expect(s2.isRevoked("dev-1")).toBe(true);
    expect(s2.getAccount(ID)?.needsRotate).toBe(true);
    expect(s2.getPending(ID)).toBe(NOW);
    s2.close();
  });

  it("leaves everything unchanged when the transaction fails", () => {
    const store = newStore();
    first(store);
    store.noteHolder("dev-1", ID);
    const db = (store as unknown as { db: { exec(s: string): void } }).db;
    db.exec("DROP TABLE device_login_pending"); // the pending write inside the transaction now fails
    expect(() => store.revokeDevice("dev-1", NOW)).toThrow();
    expect(store.isRevoked("dev-1")).toBe(false);
    expect(store.getAccount(ID)?.needsRotate).toBe(false);
  });
});

describe("login type check", () => {
  it("accepts the three subscription login shapes and reads their expiry", () => {
    expect(checkLoginType("claude", claudeBlob(NOW))).toMatchObject({ ok: true, accessExpiresAtMs: NOW });
    expect(checkLoginType("codex", codexBlob(NOW))).toMatchObject({ ok: true, accessExpiresAtMs: NOW });
    expect(checkLoginType("agy", agyBlob(NOW))).toMatchObject({ ok: true, accessExpiresAtMs: NOW });
  });

  it("rejects API keys, including extra API key fields", () => {
    const apiKey = { claudeAiOauth: { accessToken: "sk-ant-api03-xyz", refreshToken: "r", expiresAt: NOW } };
    expect(checkLoginType("claude", apiKey)).toEqual({ ok: false, reason: "claude_api_key_rejected" });
    expect(checkLoginType("claude", { apiKey: "sk-ant-api03-xyz" })).toMatchObject({ ok: false });
    expect(checkLoginType("claude", { ...claudeBlob(NOW), ANTHROPIC_API_KEY: "sk-ant-api03-x" })).toEqual({ ok: false, reason: "claude_api_key_rejected" });
    expect(checkLoginType("codex", { ...codexBlob(NOW), OPENAI_API_KEY: "sk-proj-1" })).toEqual({ ok: false, reason: "codex_api_key_rejected" });
    expect(checkLoginType("codex", { OPENAI_API_KEY: null, auth_mode: "apikey", tokens: {} })).toMatchObject({ ok: false });
    const googleKey = { auth_method: "consumer", token: { access_token: "AIzaSyFake", refresh_token: "r", expiry: new Date(NOW).toISOString() } };
    expect(checkLoginType("agy", googleKey)).toEqual({ ok: false, reason: "agy_api_key_rejected" });
    expect(checkLoginType("agy", { ...agyBlob(NOW), GEMINI_API_KEY: "k" })).toEqual({ ok: false, reason: "agy_api_key_rejected" });
  });

  it("keeps exactly the fields of each provider and drops the rest", () => {
    const codex = checkLoginType("codex", { ...codexBlob(NOW), last_refresh: "2026-12-07T00:00:00Z", extra: 1 });
    expect(codex.ok && Object.keys(codex.login).sort()).toEqual(["OPENAI_API_KEY", "last_refresh", "tokens"]);
    const agy = checkLoginType("agy", { ...agyBlob(NOW), writer_id: "w", project: "p-1", junk: 1 });
    expect(agy.ok && Object.keys(agy.login).sort()).toEqual(["auth_method", "id_token_email", "project", "token"]);
    const claude = checkLoginType("claude", { ...claudeBlob(NOW), mcpOAuth: { a: 1 } });
    expect(claude.ok && Object.keys(claude.login)).toEqual(["claudeAiOauth"]);
  });

  it("requires the Codex id token and account id", () => {
    const blob = codexBlob(NOW);
    delete (blob.tokens as Record<string, unknown>).id_token;
    expect(checkLoginType("codex", blob)).toEqual({ ok: false, reason: "codex_tokens_missing" });
  });

  it("is applied on upload", () => {
    const r = newStore().putLogin({
      accountId: "claude:k", ownerUserId: USER, baseVersion: 0, provider: "claude", deviceId: "d", nowMs: NOW, refreshLeadMs: LEAD,
      blob: { claudeAiOauth: { accessToken: "sk-ant-api03-xyz", refreshToken: "r", expiresAt: NOW } },
    });
    expect(r).toEqual({ ok: false, reason: "claude_api_key_rejected" });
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
});

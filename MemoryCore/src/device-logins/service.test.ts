/**
 * The device channel through the real gateway auth path, over a real pool.
 */

import net from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { INSTALL_ID_PATTERN } from "./identity.js";
import type { ServerMessage } from "./messages.js";
import { agyBlob, claudeBlob } from "./test-fixtures.js";
import { installOf, runCleanup, setup, sleep } from "./test-gateway.js";

afterEach(runCleanup);

const X = "claude:x@x.com";
const HOUR = 3_600_000;

type RefreshNow = Extract<ServerMessage, { type: "refresh-now" }>;
const refreshNow = (m: ServerMessage): RefreshNow => {
  if (m.type !== "refresh-now") throw new Error(`not a refresh-now: ${m.type}`);
  return m;
};

describe("device authentication", () => {
  it("derives the device id and owner from the device key and the install id, not from another header", async () => {
    const { connect, keys, store, userA, devices } = await setup();
    const a = await connect(keys.a1.key_value, { "x-tdai-device-id": "forged-device-id" });
    a.send({ type: "heartbeat", os: "darwin" });
    await sleep(50);
    expect(store.getDevice(devices.a1)).toMatchObject({ userId: userA, os: "darwin", installId: installOf(keys.a1.key_value), keyId: keys.a1.key_id });
    expect(store.getDevice("forged-device-id")).toBeNull();
    expect(a.deviceId).toBe(devices.a1);
  });

  it("rejects the user's default key, an unknown key and a wrong instance", async () => {
    const { connect, keys } = await setup();
    await expect(connect(keys.aDefault.key_value)).rejects.toThrow("401");
    await expect(connect(keys.aNamed.key_value)).rejects.toThrow("401");
    await expect(connect("not-a-key")).rejects.toThrow("401");
    await expect(connect(keys.a1.key_value, { "x-tdai-service-id": "other" })).rejects.toThrow("403");
  });

  it("closes a connect without an install id, or with a malformed one, with a reason the client can read", async () => {
    const { connect, keys } = await setup();
    const missing = await connect(keys.a1.key_value, { "x-tdai-install-id": "" }, { tools: null });
    expect(await missing.closed).toEqual({ code: 4400, reason: "install_id_required" });
    const bad = await connect(keys.a1.key_value, { "x-tdai-install-id": "bad id with spaces" }, { tools: null });
    expect(await bad.closed).toEqual({ code: 4400, reason: "invalid_install_id" });
    expect(INSTALL_ID_PATTERN.test("a".repeat(129))).toBe(false);
  });

  it("does not tell a caller without a device key whether the install id was right", async () => {
    const { connect, keys } = await setup();
    await expect(connect(keys.aNamed.key_value, { "x-tdai-install-id": "" })).rejects.toThrow("401");
  });

  it("keeps the same device when the Member logs in again with a new device key", async () => {
    const { connect, keys, meta, userA, store, devices, seedLogin } = await setup();
    const first = await connect(keys.a1.key_value, { "x-tdai-install-id": "install-one" });
    await seedLogin(first, X);
    store.setAssignment(first.deviceId, "claude", X, Date.now());
    first.ws.close();
    await first.closed;
    const create = meta as unknown as { createUserKey(u: string, i: object, admin?: boolean): Promise<{ key_value: string; key_id: string }> };
    const fresh = await create.createUserKey(userA, { name: "paseo:laptop", kind: "device" }, true);
    const again = await connect(fresh.key_value, { "x-tdai-install-id": "install-one" });
    expect(again.deviceId).toBe(first.deviceId);
    expect(store.getAssignments(again.deviceId)).toMatchObject([{ tool: "claude", accountId: X }]);
    expect(store.getDevice(again.deviceId)).toMatchObject({ keyId: fresh.key_id });
    expect(devices.a1).not.toBe(again.deviceId);
    again.ws.close();
  });

  it("lets a device key open the channel with no Bearer or a wrong one: the device key alone proves the device", async () => {
    const { connect, keys } = await setup();
    const none = await connect(keys.a1.key_value, { authorization: "" });
    none.ws.close();
    const wrong = await connect(keys.a2.key_value, { authorization: "Bearer wrong" });
    wrong.ws.close();
  });

  it("still rejects a key that is not a device key when there is no Bearer", async () => {
    const { connect, keys } = await setup();
    await expect(connect(keys.aDefault.key_value, { authorization: "" })).rejects.toThrow("401");
    await expect(connect(keys.aNamed.key_value, { authorization: "" })).rejects.toThrow("401");
  });

  it("answers 400 to an upgrade whose URL does not parse, and keeps running", async () => {
    const { port, connect, keys } = await setup();
    const reply = await new Promise<string>((resolve) => {
      const sock = net.connect(port, "127.0.0.1", () => {
        sock.write("GET //[ HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n");
      });
      let out = "";
      sock.on("data", (d) => { out += d.toString(); });
      sock.on("close", () => resolve(out));
    });
    expect(reply.startsWith("HTTP/1.1 400")).toBe(true);
    await expect(connect(keys.a1.key_value)).resolves.toBeDefined();
  });
});

describe("device key marker", () => {
  it("is set only when a system admin creates the key; the name grants nothing", async () => {
    const { meta, userA } = await setup();
    const create = meta as unknown as { createUserKey(u: string, i: object, admin?: boolean): Promise<unknown> };
    await expect(create.createUserKey(userA, { name: "paseo:x", kind: "device" })).rejects.toThrow(/permission_denied|device/);
    await expect(create.createUserKey(userA, { name: "paseo:x", kind: "device" }, false)).rejects.toThrow();
  });
});

describe("marking an existing key", () => {
  it("lets a system admin mark a key, which then opens the channel; a user cannot", async () => {
    const { meta, userA, connect, keys } = await setup();
    const update = meta as unknown as { updateUserKey(id: string, p: object, admin?: boolean): Promise<unknown> };
    await expect(update.updateUserKey(keys.aNamed.key_id, { kind: "device" })).rejects.toThrow(/permission_denied|device/);
    await expect(connect(keys.aNamed.key_value)).rejects.toThrow("401");
    await update.updateUserKey(keys.aNamed.key_id, { kind: "device" }, true);
    await expect(connect(keys.aNamed.key_value)).resolves.toBeDefined();
    expect(userA).toBeTruthy();
  });
});

describe("team scope", () => {
  it("never sends, syncs or accepts anything about another team's account", async () => {
    const { connect, keys, seedLogin, store, devices } = await setup();
    const a = await connect(keys.a1.key_value);
    await seedLogin(a, X);
    const b = await connect(keys.b1.key_value);
    store.setAssignment(devices.b1, "claude", X, Date.now()); // even a binding row cannot make it Bob's account
    b.send({ type: "sync", versions: { [X]: 0 } });
    b.send({ type: "need-refresh", account: X, tool: "claude" });
    expect(await b.waitFor("error")).toEqual({ type: "error", reason: "account_not_held" });
    await sleep(100);
    expect(b.frames.filter((f) => f.type === "login" || f.type === "refresh-now")).toEqual([]);
  });

  it("asks only Devices of the account's team, even when another team's Device is bound by a stale row and is the most recent", async () => {
    const { connect, keys, service, seedLogin, store, devices } = await setup();
    const a1 = await connect(keys.a1.key_value);
    await seedLogin(a1, X);
    store.setAssignment(devices.a1, "claude", X, Date.now());
    const b = await connect(keys.b1.key_value);
    store.setAssignment(devices.b1, "claude", X, Date.now());
    a1.send({ type: "sessions", counts: { claude: 1 } });
    await sleep(60);
    b.send({ type: "sessions", counts: { claude: 1 } });
    await sleep(60);
    service.store.setPending(X, Date.now());
    await service.coordinator.refreshDue(X);
    expect(refreshNow(await a1.waitFor("refresh-now")).account).toBe(X);
    expect(b.frames.filter((f) => f.type === "refresh-now")).toEqual([]);
  });
});

describe("device channel", () => {
  it("answers an upload with upload_removed: the CLIs cannot refresh any more", async () => {
    const { connect, keys } = await setup();
    const a = await connect(keys.a1.key_value);
    a.send({ type: "upload", account: X, base_version: 0, blob: claudeBlob(Date.now() + HOUR), provider: "claude" });
    expect(await a.waitFor("error")).toEqual({ type: "error", reason: "upload_removed" });
  });

  it("never sends a login in needs_login on sync; it sends the state instead", async () => {
    const { connect, keys, seedLogin, store, devices } = await setup();
    const a2 = await connect(keys.a2.key_value);
    await seedLogin(a2, "agy:a@x.com", "agy", { status: "auth_error" });
    store.setAssignment(devices.a2, "agy", "agy:a@x.com", Date.now());
    a2.send({ type: "sync", versions: { "agy:a@x.com": 0 } });
    expect(await a2.waitFor("account-state")).toEqual({ type: "account-state", account: "agy:a@x.com", state: "needs_login" });
    expect(a2.frames.filter((f) => f.type === "login")).toEqual([]);
  });

  it("sends newer logins on sync only for the accounts the device holds and lists, and never a refresh token", async () => {
    const { connect, keys, seedLogin, store, devices } = await setup();
    const a = await connect(keys.a1.key_value);
    await seedLogin(a, X);
    await seedLogin(a, "claude:other@x.com");
    store.setAssignment(devices.a1, "claude", X, Date.now());
    a.send({ type: "sync", versions: { [X]: 0, "claude:other@x.com": 0 } });
    const login = await a.waitFor("login");
    expect(login).toMatchObject({ account: X, version: 1 });
    expect(JSON.stringify(login)).not.toContain("rt-");
    expect((login as unknown as { blob: { claudeAiOauth: { refreshToken: string } } }).blob.claudeAiOauth.refreshToken).toBe("");
    a.send({ type: "sync", versions: {} });
    await sleep(100);
    expect(a.frames).toEqual([]);
  });

  it("runs a refresh: command with the refresh token to the bound Device that has a session, result stored in the pool row, ack back; a replay is refused", async () => {
    const { connect, keys, service, seedLogin, store, devices, account } = await setup();
    const a = await connect(keys.a1.key_value);
    await seedLogin(a, X);
    store.setAssignment(devices.a1, "claude", X, Date.now());
    a.send({ type: "sessions", counts: { claude: 1 } });
    await sleep(60);
    service.store.setPending(X, Date.now());
    await service.coordinator.refreshDue(X);
    const cmd = refreshNow(await a.waitFor("refresh-now"));
    expect(cmd.refresh_token).toBe(`rt-${X}`);
    a.send({ type: "refreshing", lease_id: cmd.lease_id });
    const done = { type: "refresh-done", lease_id: cmd.lease_id, base_version: cmd.version, blob: claudeBlob(Date.now() + 16 * HOUR, "n") };
    a.send(done);
    expect(await a.waitFor("ack")).toEqual({ type: "ack", account: X, version: 2 });
    // The pool row holds both new tokens; the login version moved with them.
    expect(account(X)).toMatchObject({ access_token: "sk-ant-oat01-n", refresh_token: "sk-ant-ort01-n" });
    expect(service.store.getAccount(X)!.version).toBe(2);
    a.send(done);
    expect(await a.waitFor("rejected")).toMatchObject({ reason: "version_conflict" });
  });

  it("keeps the stored refresh token when the provider returned none (Google keeps its refresh token)", async () => {
    const { connect, keys, service, seedLogin, store, devices, account } = await setup();
    const a = await connect(keys.a1.key_value);
    await seedLogin(a, "agy:a@x.com", "agy");
    store.setAssignment(devices.a1, "agy", "agy:a@x.com", Date.now());
    a.send({ type: "sessions", counts: { agy: 1 } });
    await sleep(60);
    service.store.setPending("agy:a@x.com", Date.now());
    await service.coordinator.refreshDue("agy:a@x.com");
    const cmd = refreshNow(await a.waitFor("refresh-now"));
    const blob = agyBlob(Date.now() + 2 * HOUR) as { token: Record<string, unknown> };
    blob.token.refresh_token = "";
    a.send({ type: "refresh-done", lease_id: cmd.lease_id, base_version: cmd.version, blob });
    expect(await a.waitFor("ack")).toMatchObject({ account: "agy:a@x.com", version: 2 });
    expect(account("agy:a@x.com")).toMatchObject({ access_token: "ya29.fake", refresh_token: "rt-agy:a@x.com" });
  });

  it("refuses a refresh result whose access token has ended already, with stale_login", async () => {
    const { connect, keys, service, seedLogin, store, devices } = await setup();
    const a = await connect(keys.a1.key_value);
    await seedLogin(a, X);
    store.setAssignment(devices.a1, "claude", X, Date.now());
    a.send({ type: "sessions", counts: { claude: 1 } });
    await sleep(60);
    service.store.setPending(X, Date.now());
    await service.coordinator.refreshDue(X);
    const cmd = refreshNow(await a.waitFor("refresh-now"));
    a.send({ type: "refresh-done", lease_id: cmd.lease_id, base_version: cmd.version, blob: claudeBlob(Date.now() - 1000, "dead") });
    expect(await a.waitFor("rejected")).toMatchObject({ account: X, reason: "stale_login" });
    expect(service.store.getAccount(X)!.version).toBe(1);
  });

  it("refuses a refresh result that carries an API key", async () => {
    const { connect, keys, service, seedLogin, store, devices } = await setup();
    const a = await connect(keys.a1.key_value);
    await seedLogin(a, X);
    store.setAssignment(devices.a1, "claude", X, Date.now());
    a.send({ type: "sessions", counts: { claude: 1 } });
    await sleep(60);
    service.store.setPending(X, Date.now());
    await service.coordinator.refreshDue(X);
    const cmd = refreshNow(await a.waitFor("refresh-now"));
    a.send({ type: "refresh-done", lease_id: cmd.lease_id, base_version: cmd.version, blob: { claudeAiOauth: { accessToken: "sk-ant-api03-x", refreshToken: "r", expiresAt: Date.now() + 1e6 } } });
    expect(await a.waitFor("rejected")).toMatchObject({ reason: "claude_api_key_rejected" });
  });

  it("answers an invalid frame with an error and keeps the channel", async () => {
    const { connect, keys } = await setup();
    const a = await connect(keys.a1.key_value);
    a.send({ type: "nope" });
    expect(await a.waitFor("error")).toEqual({ type: "error", reason: "invalid_message" });
    expect(a.ws.readyState).toBe(WebSocket.OPEN);
  });

  it("hands the refresh to the next bound Device with a session at once when the holder's socket closes", async () => {
    const { connect, keys, service, seedLogin, store, devices } = await setup();
    const a1 = await connect(keys.a1.key_value);
    const a2 = await connect(keys.a2.key_value);
    await seedLogin(a1, X);
    store.setAssignment(devices.a1, "claude", X, Date.now());
    store.setAssignment(devices.a2, "claude", X, Date.now());
    a2.send({ type: "sessions", counts: { claude: 1 } });
    await sleep(60);
    a1.send({ type: "sessions", counts: { claude: 1 } }); // the most recent activity: asked first
    await sleep(60);
    service.store.setPending(X, Date.now());
    await service.coordinator.refreshDue(X);
    await a1.waitFor("refresh-now");
    a1.ws.close();
    await a1.closed;
    expect(refreshNow(await a2.waitFor("refresh-now")).account).toBe(X);
  });

  it("lets a second socket of the same device replace the first and hands over the first one's lease", async () => {
    const { connect, keys, service, seedLogin, store, devices } = await setup();
    const a1 = await connect(keys.a1.key_value);
    const a2 = await connect(keys.a2.key_value);
    await seedLogin(a1, X);
    store.setAssignment(devices.a1, "claude", X, Date.now());
    store.setAssignment(devices.a2, "claude", X, Date.now());
    a2.send({ type: "sessions", counts: { claude: 1 } });
    await sleep(60);
    a1.send({ type: "sessions", counts: { claude: 1 } });
    await sleep(60);
    service.store.setPending(X, Date.now());
    await service.coordinator.refreshDue(X);
    await a1.waitFor("refresh-now");
    const again = await connect(keys.a1.key_value);
    expect((await a1.closed).code).toBe(4000);
    expect(refreshNow(await a2.waitFor("refresh-now")).account).toBe(X);
    again.ws.close();
  });

  it("asks a bound Device without a session when no other Device is online", async () => {
    const { connect, keys, service, seedLogin, store, devices } = await setup();
    const a = await connect(keys.a1.key_value);
    await seedLogin(a, X);
    store.setAssignment(devices.a1, "claude", X, Date.now());
    service.store.setPending(X, Date.now());
    await service.coordinator.refreshDue(X);
    expect(refreshNow(await a.waitFor("refresh-now")).account).toBe(X);
  });

  it("asks the Device whose session is for the Client Type before one whose session is for another", async () => {
    const { connect, keys, service, seedLogin, store, devices } = await setup();
    const a1 = await connect(keys.a1.key_value);
    const a2 = await connect(keys.a2.key_value);
    await seedLogin(a1, X);
    store.setAssignment(devices.a1, "claude", X, Date.now());
    store.setAssignment(devices.a2, "claude", X, Date.now());
    a1.send({ type: "sessions", counts: { codex: 2 } });
    a2.send({ type: "sessions", counts: { claude: 1 } });
    await sleep(60);
    service.store.setPending(X, Date.now());
    await service.coordinator.refreshDue(X);
    expect(refreshNow(await a2.waitFor("refresh-now")).account).toBe(X);
    await sleep(100);
    expect(a1.frames.filter((f) => f.type === "refresh-now")).toEqual([]);
  });

  it("takes an ended pool token through a Member's Device that is not bound to the account, when it connects", async () => {
    const { connect, keys, service, seedLogin, store, userA } = await setup();
    // The token ended while no Device was online.
    await seedLogin(userA, X, "claude", { expiresAt: Date.now() - 1000 });
    await sleep(60);
    expect(store.getAccount(X)?.state).toBe("fresh");
    // Another Member of the Team, no binding to X: its connect finds the overdue record.
    const c = await connect(keys.c1.key_value);
    expect(store.assignmentsOfAccount(X)).toEqual([]);
    const login = await c.waitFor("login");
    expect(login).toMatchObject({ account: X });
    const cmd = refreshNow(await c.waitFor("refresh-now"));
    expect(cmd.account).toBe(X);
    expect(service.coordinator.isRefreshing(X)).toBe(true);
    c.send({ type: "refresh-done", lease_id: cmd.lease_id, base_version: cmd.version, blob: claudeBlob(Date.now() + 8 * HOUR, "n") });
    await sleep(100);
    expect(store.getAccount(X)).toMatchObject({ version: 2, state: "fresh" });
    expect(store.assignmentsOfAccount(X)).toEqual([]);
  });

  it("takes the session counts of a heartbeat too, and drops a Device whose count went back to none", async () => {
    const { connect, keys, service, seedLogin, store, devices } = await setup();
    const a = await connect(keys.a1.key_value);
    await seedLogin(a, X);
    store.setAssignment(devices.a1, "claude", X, Date.now());
    a.send({ type: "heartbeat", sessions: { claude: 1 } });
    await sleep(60);
    expect(service.registry.withSession([devices.a1], "claude", Date.now())).toEqual([devices.a1]);
    a.send({ type: "heartbeat", sessions: { claude: 0 } });
    await sleep(60);
    expect(service.registry.withSession([devices.a1], "claude", Date.now())).toEqual([]);
  });
});

describe("need-refresh", () => {
  it("gives the refresh to the Device whose pushed token ended, when no lease is running", async () => {
    const { connect, keys, seedLogin, store, devices } = await setup();
    const a = await connect(keys.a1.key_value);
    await seedLogin(a, X, "claude", { expiresAt: Date.now() - 1000 });
    store.setAssignment(devices.a1, "claude", X, Date.now());
    a.send({ type: "need-refresh", account: X, tool: "claude" });
    const cmd = refreshNow(await a.waitFor("refresh-now"));
    expect(cmd).toMatchObject({ account: X, version: 1, refresh_token: `rt-${X}` });
  });

  it("answers with the stored login when another Device refreshed already", async () => {
    const { connect, keys, seedLogin, store, devices } = await setup();
    const a = await connect(keys.a1.key_value);
    await seedLogin(a, X); // good for 8 hours
    store.setAssignment(devices.a1, "claude", X, Date.now());
    a.send({ type: "need-refresh", account: X, tool: "claude" });
    expect(await a.waitFor("login")).toMatchObject({ account: X, version: 1 });
    expect(a.frames.filter((f) => f.type === "refresh-now")).toEqual([]);
  });

  it("starts one refresh only: a second Device asking while a lease runs gets nothing, and the result reaches it as a login", async () => {
    const { connect, keys, seedLogin, store, devices } = await setup();
    // The first Device is the only one online when the ended token falls due, so it takes the refresh.
    const a1 = await connect(keys.a1.key_value);
    await seedLogin(a1, X, "claude", { expiresAt: Date.now() - 1000 });
    store.setAssignment(devices.a1, "claude", X, Date.now());
    a1.send({ type: "need-refresh", account: X, tool: "claude" });
    const cmd = refreshNow(await a1.waitFor("refresh-now"));
    const a2 = await connect(keys.a2.key_value);
    store.setAssignment(devices.a2, "claude", X, Date.now());
    a2.send({ type: "need-refresh", account: X, tool: "claude" });
    await sleep(100);
    expect(a2.frames.filter((f) => f.type === "refresh-now")).toEqual([]);
    a1.send({ type: "refresh-done", lease_id: cmd.lease_id, base_version: cmd.version, blob: claudeBlob(Date.now() + 8 * HOUR, "n") });
    expect(await a1.waitFor("ack")).toMatchObject({ version: 2 });
    expect(await a2.waitFor("login")).toMatchObject({ account: X, version: 2 });
  });

  it("refuses a Device that does not hold the account, and tells a held account that needs a login", async () => {
    const { connect, keys, seedLogin, store, devices } = await setup();
    const a = await connect(keys.a1.key_value);
    await seedLogin(a, X, "claude", { expiresAt: Date.now() - 1000 });
    a.send({ type: "need-refresh", account: X, tool: "claude" });
    expect(await a.waitFor("error")).toEqual({ type: "error", reason: "account_not_held" });
    store.setAssignment(devices.a1, "claude", X, Date.now());
    a.send({ type: "need-refresh", account: X, tool: "codex" }); // wrong tool for the account
    expect(await a.waitFor("error")).toEqual({ type: "error", reason: "account_not_held" });
    await seedLogin(a, "claude:dead@x.com", "claude", { status: "auth_error", expiresAt: Date.now() - 1000 });
    store.setAssignment(devices.a2, "claude", "claude:dead@x.com", Date.now());
    store.setAssignment(devices.a1, "claude", "claude:dead@x.com", Date.now());
    a.send({ type: "need-refresh", account: "claude:dead@x.com", tool: "claude" });
    expect(await a.waitFor("account-state")).toMatchObject({ state: "needs_login" });
  });
});

describe("a late refresh result", () => {
  it("is still accepted after the next lease reported invalid_grant, and the account serves again", async () => {
    const { connect, keys, service, seedLogin, store, devices, account } = await setup({});
    const a1 = await connect(keys.a1.key_value);
    const a2 = await connect(keys.a2.key_value);
    await seedLogin(a1, X);
    store.setAssignment(devices.a1, "claude", X, Date.now());
    store.setAssignment(devices.a2, "claude", X, Date.now());
    a2.send({ type: "sessions", counts: { claude: 1 } });
    await sleep(60);
    a1.send({ type: "sessions", counts: { claude: 1 } });
    await sleep(60);
    service.store.setPending(X, Date.now());
    await service.coordinator.refreshDue(X);
    const first = refreshNow(await a1.waitFor("refresh-now"));
    // Lease 1 runs out without an answer: the next Device is asked.
    (service.coordinator as unknown as { onLeaseTimeout(a: string, l: string): void }).onLeaseTimeout(X, first.lease_id);
    const second = refreshNow(await a2.waitFor("refresh-now"));
    a2.send({ type: "refresh-failed", lease_id: second.lease_id, reason: "invalid_grant" });
    await sleep(100);
    expect(account(X)).toMatchObject({ status: "auth_error" });
    // The marking changed no token, so the login version is the one lease 1 started from.
    expect(service.store.getAccount(X)).toMatchObject({ state: "needs_login", version: first.version });
    a1.send({ type: "refresh-done", lease_id: first.lease_id, base_version: first.version, blob: claudeBlob(Date.now() + 8 * HOUR, "late") });
    expect(await a1.waitFor("ack")).toMatchObject({ account: X, version: first.version + 1 });
    expect(account(X)).toMatchObject({ status: "active", access_token: "sk-ant-oat01-late", refresh_token: "sk-ant-ort01-late" });
    expect(service.store.getAccount(X)!.state).toBe("fresh");
    // The other Device holds the account too: it gets the new login.
    expect(await a2.waitFor("login")).toMatchObject({ account: X, version: first.version + 1 });
  });

  it("is refused when an admin logged the account in again meanwhile", async () => {
    const { connect, keys, service, seedLogin, store, devices, setAccount, account } = await setup();
    const a = await connect(keys.a1.key_value);
    await seedLogin(a, X);
    store.setAssignment(devices.a1, "claude", X, Date.now());
    a.send({ type: "sessions", counts: { claude: 1 } });
    await sleep(60);
    service.store.setPending(X, Date.now());
    await service.coordinator.refreshDue(X);
    const cmd = refreshNow(await a.waitFor("refresh-now"));
    setAccount(X, { access_token: "relogin-access", refresh_token: "relogin-refresh" }); // a new login of the pool account
    a.send({ type: "refresh-done", lease_id: cmd.lease_id, base_version: cmd.version, blob: claudeBlob(Date.now() + 8 * HOUR, "old") });
    expect(await a.waitFor("rejected")).toMatchObject({ account: X, reason: "version_conflict", current_version: 2 });
    expect(account(X)).toMatchObject({ access_token: "relogin-access", refresh_token: "relogin-refresh" });
  });
});

describe("pool changes", () => {
  it("pushes the new login to the Devices that hold it when an admin logs the account in again", async () => {
    const { connect, keys, service, seedLogin, store, devices, setAccount } = await setup();
    const a = await connect(keys.a1.key_value);
    await seedLogin(a, X);
    store.setAssignment(devices.a1, "claude", X, Date.now());
    a.send({ type: "heartbeat" });
    await sleep(60);
    setAccount(X, { access_token: "relogin-access", refresh_token: "relogin-refresh", token_expires_at: Date.now() + 9 * HOUR });
    await service.syncPool();
    const login = await a.waitFor("login");
    expect(login).toMatchObject({ account: X, version: 2 });
    expect((login as unknown as { blob: { claudeAiOauth: { accessToken: string } } }).blob.claudeAiOauth.accessToken).toBe("relogin-access");
    // The due time follows the new expiry.
    expect(service.store.getPending(X)).toBeGreaterThan(Date.now() + 8 * HOUR);
  });

  it("does not move the login version on a usage or quota write", async () => {
    const { seedLogin, service, setAccount } = await setup();
    await seedLogin("a", X);
    expect(service.store.getAccount(X)!.version).toBe(1);
    setAccount(X, { usage_json: JSON.stringify({ windows: [{ name: "w", used_pct: 40, resets_at: null, observed_at: 1, source: "t" }] }) });
    setAccount(X, { status: "exhausted", exhausted_until: Date.now() + HOUR });
    expect(service.store.getAccount(X)!.version).toBe(1);
  });

  it("drops the due time of an account that left the pool", async () => {
    const { seedLogin, service, raw } = await setup();
    await seedLogin("a", X);
    expect(service.store.getPending(X)).not.toBeNull();
    raw.prepare("DELETE FROM meta_upstream_subscription_account WHERE account_id = ?").run(X);
    await service.syncPool();
    expect(service.store.getPending(X)).toBeNull();
  });
});

describe("revocation", () => {
  it("closes the channel within 5 s, revokes the Core key and rejects the device's key afterwards", async () => {
    const { connect, keys, revoke, store, devices } = await setup();
    const a = await connect(keys.a1.key_value);
    const started = Date.now();
    const res = await revoke(keys.aDefault.key_value, devices.a1);
    expect(res).toMatchObject({ status: 200, body: { revoked: true, accounts_to_rotate: [], accounts_need_login: [] } });
    await a.closed;
    expect(Date.now() - started).toBeLessThan(5000);
    expect(store.isRevoked(devices.a1, keys.a1.key_id)).toBe(true);
    await expect(connect(keys.a1.key_value)).rejects.toThrow("401");
  });

  it("lets the same install connect again with a new device key after a revoke: a new login ends it", async () => {
    const { connect, keys, revoke, store, meta, userA, devices } = await setup();
    const a = await connect(keys.a1.key_value);
    await revoke(keys.aDefault.key_value, devices.a1);
    await a.closed;
    const create = meta as unknown as { createUserKey(u: string, i: object, admin?: boolean): Promise<{ key_value: string; key_id: string }> };
    const fresh = await create.createUserKey(userA, { name: "paseo:laptop", kind: "device" }, true);
    const again = await connect(fresh.key_value, { "x-tdai-install-id": installOf(keys.a1.key_value) });
    expect(again.deviceId).toBe(devices.a1);
    expect(store.getDevice(devices.a1)).toMatchObject({ revokedAt: null, keyId: fresh.key_id });
    again.ws.close();
  });

  it("hands the refresh to the next Device when the Device that held it is revoked", async () => {
    const { connect, keys, revoke, service, seedLogin, store, devices } = await setup();
    const a1 = await connect(keys.a1.key_value);
    const a2 = await connect(keys.a2.key_value);
    await seedLogin(a1, X);
    store.setAssignment(devices.a1, "claude", X, Date.now());
    store.setAssignment(devices.a2, "claude", X, Date.now());
    a2.send({ type: "sessions", counts: { claude: 1 } });
    await sleep(60);
    a1.send({ type: "sessions", counts: { claude: 1 } });
    await sleep(60);
    service.store.setPending(X, Date.now());
    await service.coordinator.refreshDue(X);
    await a1.waitFor("refresh-now");
    await revoke(keys.aDefault.key_value, devices.a1);
    expect(refreshNow(await a2.waitFor("refresh-now")).account).toBe(X);
  });

  it("refuses to revoke a missing device and a device of another user", async () => {
    const { revoke, keys, devices, connect } = await setup();
    const a = await connect(keys.a1.key_value);
    expect((await revoke(keys.aDefault.key_value, "no-such-device")).status).toBe(404);
    const res = await revoke(keys.bDefault.key_value, devices.a1);
    expect(res.status).toBe(403);
    expect(a.ws.readyState).toBe(WebSocket.OPEN);
    expect((await revoke(keys.aDefault.key_value, "bad id!")).status).toBe(400);
  });

  it("reports success only when Core confirms the key is revoked; otherwise an error, and the channel stays blocked", async () => {
    const { connect, keys, revoke, store, meta, devices } = await setup();
    const a = await connect(keys.a1.key_value);
    const real = meta.revokeUserKey.bind(meta);
    meta.revokeUserKey = async () => { throw new Error("core down"); };
    const res = await revoke(keys.aDefault.key_value, devices.a1);
    expect(res.status).toBe(502);
    expect(res.body).toMatchObject({ error: "core_key_not_revoked", channel_blocked: true });
    await a.closed;
    expect(store.isRevoked(devices.a1, keys.a1.key_id)).toBe(true);
    // The blocked device key itself gets nothing more; the owner retries the revoke, and succeeds once Core works.
    meta.revokeUserKey = real;
    expect((await revoke(keys.a1.key_value, devices.a1)).status).toBe(403);
    expect((await revoke(keys.aDefault.key_value, devices.a1)).status).toBe(200);
  });

  it("answers 502 and keeps the channel blocked when Core's key state cannot be read after the revoke", async () => {
    const { connect, keys, revoke, store, meta, devices } = await setup();
    const a = await connect(keys.a1.key_value);
    const real = meta.revokeUserKey.bind(meta);
    // The revoke goes through, then the key table cannot be read: the result is unconfirmed, not "gone".
    meta.revokeUserKey = async (id: string) => {
      await real(id);
      (store as unknown as { db: { exec(q: string): void } }).db.exec("ALTER TABLE meta_user_keys RENAME TO meta_user_keys_moved");
    };
    const res = await revoke(keys.aDefault.key_value, devices.a1);
    expect(res.status).toBe(502);
    expect(res.body).toMatchObject({ error: "core_key_not_revoked", channel_blocked: true });
    await a.closed;
    expect(store.isRevoked(devices.a1, keys.a1.key_id)).toBe(true);
  });

  it("closes a channel whose key was revoked in Core, and revokes the device, at the next sweep", async () => {
    const { connect, keys, service, meta, store, devices } = await setup();
    const a1 = await connect(keys.a1.key_value);
    await meta.revokeUserKey(keys.a1.key_id);
    await service.sweepChannels();
    await a1.closed;
    expect(store.isRevoked(devices.a1, keys.a1.key_id)).toBe(true);
  });
});

describe("a device bound to an account that can no longer serve it", () => {
  const OLD = "claude:old@x.com";
  const NEW = "claude:new@x.com";
  const THIRD = "claude:third@x.com";
  const uses = (c: { frames: ServerMessage[] }, account?: string) =>
    c.frames.filter((f) => f.type === "use" && (account === undefined || f.account === account));
  const removeFromPool = (g: { raw: { prepare(sql: string): { run(...a: string[]): unknown } } }, id: string) =>
    g.raw.prepare("DELETE FROM meta_upstream_subscription_account WHERE account_id = ?").run(id);

  /** Device a1 online and bound to OLD, with NEW (and optionally more) in the pool. */
  async function boundToOld(more: string[] = []) {
    const g = await setup();
    const a1 = await g.connect(g.keys.a1.key_value);
    await g.seedLogin(a1, OLD);
    await g.seedLogin(a1, NEW);
    for (const id of more) await g.seedLogin(a1, id);
    g.store.setAssignment(g.devices.a1, "claude", OLD, Date.now());
    await sleep(60);
    return { ...g, a1 };
  }

  it("moves an online device to another account when its account leaves the pool, and the ack moves the binding", async () => {
    const t = await boundToOld();
    const info = vi.spyOn((t.service as unknown as { log: { info(m: string): void } }).log, "info");
    removeFromPool(t, OLD);
    await t.service.syncPool();
    const use = await t.a1.waitFor("use");
    expect(use).toMatchObject({ type: "use", tool: "claude", account: NEW });
    expect(info).toHaveBeenCalledWith(expect.stringContaining(`off account=${OLD} reason=removed to=${NEW}`));
    if (use.type !== "use") throw new Error("no use");
    t.a1.send({ type: "ack", tool: "claude", account: NEW, version: use.version, delivery_id: use.delivery_id });
    await sleep(80);
    expect(t.store.getAssignments(t.devices.a1).map((r) => r.accountId)).toEqual([NEW]);
    expect(t.store.assignmentsOfAccount(OLD)).toEqual([]);
  });

  it("moves an offline device at its first heartbeat that reports the removed account", async () => {
    const g = await setup();
    await g.seedLogin("a", OLD);
    await g.seedLogin("a", NEW);
    // Device a2 has been seen before but is not connected now.
    g.store.upsertDevice({ deviceId: g.devices.a2, userId: g.userA, installId: installOf(g.keys.a2.key_value), keyId: g.keys.a2.key_id }, Date.now());
    g.store.setDeviceTools(g.devices.a2, ["claude"]);
    g.store.setAssignment(g.devices.a2, "claude", OLD, Date.now());
    removeFromPool(g, OLD);
    await g.service.syncPool();
    expect(g.store.getPendingMoves(g.devices.a2)).toEqual([]);
    const back = await g.connect(g.keys.a2.key_value);
    await sleep(60);
    expect(uses(back)).toEqual([]);
    back.send({ type: "heartbeat", tools: ["claude"], accounts: { claude: OLD } });
    expect(await back.waitFor("use")).toMatchObject({ account: NEW });
  });

  it("sends one use while repeated heartbeats report the same account and the move is pending", async () => {
    const t = await boundToOld();
    removeFromPool(t, OLD);
    for (let i = 0; i < 3; i++) {
      t.a1.send({ type: "heartbeat", tools: ["claude"], accounts: { claude: OLD } });
      await sleep(40);
    }
    await t.service.syncPool();
    await sleep(40);
    expect(uses(t.a1)).toHaveLength(1);
  });

  it("moves a device when the account is no longer served to its user (the account went to another team)", async () => {
    const t = await boundToOld();
    await t.seedLogin("b", "claude:team-b@x.com");
    const groupB = t.raw.prepare("SELECT group_id FROM meta_upstream_subscription_account WHERE account_id = ?").get("claude:team-b@x.com") as { group_id: string };
    t.setAccount(OLD, { group_id: groupB.group_id });
    await t.service.syncPool();
    expect(await t.a1.waitFor("use")).toMatchObject({ account: NEW });
  });

  it("answers assign-none and clears the binding when the pool has no usable account left", async () => {
    const g = await setup();
    const a1 = await g.connect(g.keys.a1.key_value);
    await g.seedLogin(a1, OLD);
    g.store.setAssignment(g.devices.a1, "claude", OLD, Date.now());
    await sleep(60);
    removeFromPool(g, OLD);
    await g.service.syncPool();
    expect(await a1.waitFor("assign-none")).toMatchObject({ tool: "claude" });
    expect(g.store.getAssignments(g.devices.a1)).toEqual([]);
  });

  const noAccountFrames = (t: { frames: ServerMessage[] }) => t.frames.filter((f) => f.type === "assign-none");
  const movedLogs = (t: { logs: string[] }) => t.logs.filter((line) => line.includes("moved device=") && line.includes("to=none"));
  type ReportTool = "claude" | "codex" | "agy";
  type ReportClient = { send(m: unknown): void; waitFor(type: string): Promise<ServerMessage> };
  let reportId = 0;
  const report = async (a1: ReportClient, account?: string | Partial<Record<ReportTool, string>>, tools: ReportTool[] = ["claude"]) => {
    const accounts = typeof account === "string" ? { claude: account } : account ?? {};
    a1.send({ type: "heartbeat", tools, accounts });
    const request_id = `current-${++reportId}`;
    a1.send({ type: "current", request_id });
    expect(await a1.waitFor("current-result")).toMatchObject({ type: "current-result", request_id });
  };

  it("silences an equal no-account heartbeat and sends it again after a heartbeat names no account", async () => {
    const t = await boundToOld();
    removeFromPool(t, NEW);
    removeFromPool(t, OLD);
    await report(t.a1, OLD);
    await report(t.a1, OLD);
    expect(noAccountFrames(t.a1)).toHaveLength(1);
    expect(movedLogs(t)).toHaveLength(1);
    await report(t.a1);
    await report(t.a1, OLD);
    expect(noAccountFrames(t.a1)).toHaveLength(2);
    expect(movedLogs(t)).toHaveLength(2);
  });

  it("sends no-account again after an account is found", async () => {
    const t = await boundToOld();
    removeFromPool(t, NEW);
    removeFromPool(t, OLD);
    await report(t.a1, OLD);
    await report(t.a1, OLD);
    expect(noAccountFrames(t.a1)).toHaveLength(1);
    await t.seedLogin(t.a1, NEW);
    await report(t.a1, OLD);
    expect(uses(t.a1)).toHaveLength(1);
    t.setAccount(NEW, { enabled: 0 });
    await report(t.a1, OLD);
    expect(noAccountFrames(t.a1)).toHaveLength(2);
  });

  it("clears no-account after an admin move finds an account", async () => {
    const t = await boundToOld();
    removeFromPool(t, NEW);
    removeFromPool(t, OLD);
    await report(t.a1, OLD);
    await report(t.a1, OLD);
    expect(noAccountFrames(t.a1)).toHaveLength(1);
    await t.seedLogin(t.a1, NEW);
    t.a1.send({ type: "move", tool: "claude", email: "new@x.com", request_id: "admin-move" });
    expect(await t.a1.waitFor("use")).toMatchObject({ account: NEW, request_id: "admin-move" });
    t.setAccount(NEW, { enabled: 0 });
    await report(t.a1, OLD);
    expect(noAccountFrames(t.a1)).toHaveLength(2);
  });

  it("sends no-account again after the machine connects again", async () => {
    const t = await boundToOld();
    removeFromPool(t, NEW);
    removeFromPool(t, OLD);
    await report(t.a1, OLD);
    await report(t.a1, OLD);
    expect(noAccountFrames(t.a1)).toHaveLength(1);
    t.a1.ws.close();
    await t.a1.closed;
    const again = await t.connect(t.keys.a1.key_value, {}, { tools: null });
    await report(again, OLD);
    expect(noAccountFrames(again)).toHaveLength(1);
  });

  it("sends no-account again after the machine reports another account", async () => {
    const t = await boundToOld();
    removeFromPool(t, NEW);
    removeFromPool(t, OLD);
    await report(t.a1, OLD);
    await report(t.a1, OLD);
    expect(noAccountFrames(t.a1)).toHaveLength(1);
    await t.seedLogin(t.a1, THIRD);
    await report(t.a1, THIRD);
    t.setAccount(THIRD, { enabled: 0 });
    await report(t.a1, OLD);
    expect(noAccountFrames(t.a1)).toHaveLength(2);
  });

  it("sends no-account again when the old-account reason changes", async () => {
    const t = await setup();
    const a1 = await t.connect(t.keys.a1.key_value);
    await t.seedLogin(a1, OLD, "claude", { enabled: false });
    t.store.setAssignment(t.devices.a1, "claude", OLD, Date.now());
    await report(a1, OLD);
    await report(a1, OLD);
    expect(noAccountFrames(a1)).toHaveLength(1);
    t.setAccount(OLD, { enabled: 1, status: "auth_error" });
    await report(a1, OLD);
    expect(noAccountFrames(a1)).toHaveLength(2);
  });

  it("sends no-account again when the next-account reason changes", async () => {
    const t = await setup();
    const a1 = await t.connect(t.keys.a1.key_value);
    await t.seedLogin(a1, OLD, "claude", { enabled: false });
    t.store.setAssignment(t.devices.a1, "claude", OLD, Date.now());
    await report(a1, OLD);
    await report(a1, OLD);
    expect(noAccountFrames(a1)).toHaveLength(1);
    await t.seedLogin(a1, NEW, "claude", { status: "exhausted", exhaustedUntil: Date.now() + HOUR });
    await report(a1, OLD);
    expect(noAccountFrames(a1)).toHaveLength(2);
  });

  it("does not remember a no-account message when its first send fails", async () => {
    const t = await boundToOld();
    removeFromPool(t, NEW);
    removeFromPool(t, OLD);
    const registry = (t.service as unknown as { registry: { send: (...args: never[]) => boolean } }).registry;
    vi.spyOn(registry, "send").mockImplementationOnce(() => false);
    await report(t.a1, OLD);
    expect(noAccountFrames(t.a1)).toHaveLength(0);
    await report(t.a1, OLD);
    expect(noAccountFrames(t.a1)).toHaveLength(1);
  });

  it("sends no-account again when a failed send is retried after five hours", async () => {
    const t = await boundToOld();
    removeFromPool(t, NEW);
    removeFromPool(t, OLD);
    const registry = (t.service as unknown as { registry: { send: (...args: never[]) => boolean } }).registry;
    const realNow = Date.now();
    let now = realNow;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      await report(t.a1, OLD);
      expect(noAccountFrames(t.a1)).toHaveLength(1);
      now += 5 * 60 * 60_000;
      vi.spyOn(registry, "send").mockImplementationOnce(() => false);
      await report(t.a1, OLD);
      expect(noAccountFrames(t.a1)).toHaveLength(1);
      await report(t.a1, OLD);
      expect(noAccountFrames(t.a1)).toHaveLength(2);
    } finally {
      clock.mockRestore();
    }
  });

  it("sends no-account again after the old account is usable and then unusable", async () => {
    const t = await setup();
    const a1 = await t.connect(t.keys.a1.key_value);
    await t.seedLogin(a1, OLD, "claude", { enabled: false });
    t.store.setAssignment(t.devices.a1, "claude", OLD, Date.now());
    await report(a1, OLD);
    await report(a1, OLD);
    expect(noAccountFrames(a1)).toHaveLength(1);
    t.setAccount(OLD, { enabled: 1, status: "active" });
    await report(a1, OLD);
    t.setAccount(OLD, { enabled: 0 });
    await report(a1, OLD);
    expect(noAccountFrames(a1)).toHaveLength(2);
  });

  it("clears the assignment even when an equal no-account repeat is silent", async () => {
    const t = await boundToOld();
    removeFromPool(t, NEW);
    removeFromPool(t, OLD);
    await report(t.a1, OLD);
    t.store.setAssignment(t.devices.a1, "claude", OLD, Date.now());
    await report(t.a1, OLD);
    expect(noAccountFrames(t.a1)).toHaveLength(1);
    expect(t.store.getAssignments(t.devices.a1)).toEqual([]);
  });

  it("remembers no-account messages separately for two tools", async () => {
    const t = await boundToOld();
    const CODEX_OLD = "codex:old@x.com";
    await t.seedLogin(t.a1, CODEX_OLD);
    removeFromPool(t, NEW);
    removeFromPool(t, OLD);
    removeFromPool(t, CODEX_OLD);
    const accounts = { claude: OLD, codex: CODEX_OLD } as const;
    await report(t.a1, accounts, ["claude", "codex"]);
    await report(t.a1, accounts, ["claude", "codex"]);
    expect(noAccountFrames(t.a1)).toHaveLength(2);
    await report(t.a1, { claude: OLD }, ["claude", "codex"]);
    await report(t.a1, accounts, ["claude", "codex"]);
    expect(noAccountFrames(t.a1)).toHaveLength(3);
  });

  it("resends an equal no-account message after five hours", async () => {
    const t = await boundToOld();
    removeFromPool(t, NEW);
    removeFromPool(t, OLD);
    const realNow = Date.now();
    let now = realNow;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      await report(t.a1, OLD);
      await report(t.a1, OLD);
      expect(noAccountFrames(t.a1)).toHaveLength(1);
      expect(movedLogs(t)).toHaveLength(1);
      now += 5 * 60 * 60_000 - 1;
      await report(t.a1, OLD);
      expect(noAccountFrames(t.a1)).toHaveLength(1);
      now += 1;
      await report(t.a1, OLD);
      expect(noAccountFrames(t.a1)).toHaveLength(2);
      expect(movedLogs(t)).toHaveLength(2);
    } finally {
      clock.mockRestore();
    }
  });

  describe.each([
    ["disabled", { enabled: 0 }],
    ["needs_login", { status: "auth_error" }],
  ] as const)("account %s", (_name, patch) => {
    it("moves the bound device at the next pool pass", async () => {
      const t = await boundToOld();
      t.setAccount(OLD, { ...patch });
      await t.service.syncPool();
      expect(await t.a1.waitFor("use")).toMatchObject({ account: NEW });
    });

    it("moves a device that reports it in a heartbeat", async () => {
      const t = await boundToOld();
      t.setAccount(OLD, { ...patch });
      t.a1.send({ type: "heartbeat", tools: ["claude"], accounts: { claude: OLD } });
      expect(await t.a1.waitFor("use")).toMatchObject({ account: NEW });
    });
  });

  it("sends nothing again while a manual move to a valid target is pending, and replaces a target that became unusable", async () => {
    const t = await boundToOld([THIRD]);
    t.a1.send({ type: "move", tool: "claude", email: "new@x.com" });
    expect(await t.a1.waitFor("use")).toMatchObject({ account: NEW });
    removeFromPool(t, OLD);
    await t.service.syncPool();
    t.a1.send({ type: "heartbeat", tools: ["claude"], accounts: { claude: OLD } });
    await sleep(100);
    expect(uses(t.a1)).toEqual([]);
    t.setAccount(NEW, { enabled: 0 });
    t.a1.send({ type: "heartbeat", tools: ["claude"], accounts: { claude: OLD } });
    expect(await t.a1.waitFor("use")).toMatchObject({ account: THIRD });
  });

  it("sends one use for one move when the Only me pass runs in the same sweep", async () => {
    const g = await setup();
    const carol = await g.connect(g.keys.c1.key_value);
    await g.seedLogin("a", OLD);
    await g.seedLogin("a", NEW);
    g.store.setAssignment(g.devices.c1, "claude", OLD, Date.now());
    await sleep(60);
    g.setAccount(OLD, { owner_user_id: g.userA });
    await g.service.sweepChannels();
    await g.service.sweepChannels();
    await sleep(60);
    expect(uses(carol, NEW)).toHaveLength(1);
    expect(uses(carol, OLD)).toEqual([]);
  });

  it("moves a device off the old id when the same email was added again under a new id", async () => {
    const t = await boundToOld();
    removeFromPool(t, OLD);
    await t.seedLogin(t.a1, "claude:old-again@x.com");
    // The pool pass already sent a move to NEW; it becomes unusable before the device acts on it.
    expect(await t.a1.waitFor("use")).toMatchObject({ account: NEW });
    t.setAccount(NEW, { enabled: 0 });
    t.a1.send({ type: "heartbeat", tools: ["claude"], accounts: { claude: OLD } });
    expect(await t.a1.waitFor("use")).toMatchObject({ account: "claude:old-again@x.com" });
  });

  it("replaces an automatic move whose target became Exhausted before the device acted on it", async () => {
    const t = await boundToOld([THIRD]);
    removeFromPool(t, OLD);
    await t.service.syncPool();
    const first = await t.a1.waitFor("use");
    if (first.type !== "use") throw new Error("no use");
    t.setAccount(first.account, { status: "exhausted", exhausted_until: Date.now() + HOUR });
    t.a1.send({ type: "heartbeat", tools: ["claude"], accounts: { claude: OLD } });
    const next = await t.a1.waitFor("use");
    expect(next.type === "use" && next.account !== first.account && next.account !== OLD).toBe(true);
  });

  it("keeps the binding when the device goes offline during the move, and finishes the move at the next connect", async () => {
    const t = await boundToOld();
    removeFromPool(t, OLD);
    await t.service.syncPool();
    const first = await t.a1.waitFor("use");
    t.a1.ws.close();
    await t.a1.closed;
    expect(t.store.getAssignments(t.devices.a1).map((r) => r.accountId)).toEqual([OLD]);
    const back = await t.connect(t.keys.a1.key_value);
    const again = await back.waitFor("use");
    expect(again).toMatchObject({ account: NEW });
    expect(again.type === "use" && first.type === "use" && again.delivery_id === first.delivery_id).toBe(true);
  });

  it("leaves a device on an Exhausted account to the Exhausted pass only", async () => {
    const t = await boundToOld();
    t.setAccount(OLD, { status: "exhausted", exhausted_until: Date.now() + HOUR });
    t.a1.send({ type: "heartbeat", tools: ["claude"], accounts: { claude: OLD } });
    await sleep(100);
    expect(uses(t.a1)).toEqual([]);
  });
});

describe("a device bound to an Exhausted account", () => {
  const OLD = "claude:old@x.com";
  const OLD2 = "claude:old2@x.com";
  const NEW = "claude:new@x.com";
  const frames = (c: { frames: ServerMessage[] }, type: string) => c.frames.filter((f) => f.type === type);
  const exhaust = (g: { setAccount(id: string, p: Record<string, string | number | null>): void }, id: string) =>
    g.setAccount(id, { status: "exhausted", exhausted_until: Date.now() + HOUR });
  const week = (usedPct: number) => [{ name: "seven_day", model_scope: null, used_pct: usedPct, resets_at: null, observed_at: 1, source: "t" }];

  /** Device a1 online and bound to the Exhausted account OLD, and no other account in the pool. */
  async function boundToExhausted() {
    const g = await setup();
    const a1 = await g.connect(g.keys.a1.key_value);
    await g.seedLogin(a1, OLD);
    g.store.setAssignment(g.devices.a1, "claude", OLD, Date.now());
    exhaust(g, OLD);
    await sleep(60);
    return { ...g, a1 };
  }

  it("is moved at the next pass once a usable account is added", async () => {
    const t = await boundToExhausted();
    await t.service.sweepChannels();
    await sleep(60);
    expect(frames(t.a1, "use")).toEqual([]);
    await t.seedLogin(t.a1, NEW);
    await t.service.sweepChannels();
    expect(await t.a1.waitFor("use")).toMatchObject({ account: NEW });
  });

  it("is moved when it comes online after its account ran out", async () => {
    const g = await setup();
    await g.seedLogin("a", OLD);
    await g.seedLogin("a", NEW);
    g.store.setAssignment(g.devices.a1, "claude", OLD, Date.now());
    exhaust(g, OLD);
    await g.service.sweepChannels();
    const a1 = await g.connect(g.keys.a1.key_value);
    await sleep(60);
    await g.service.sweepChannels();
    expect(await a1.waitFor("use")).toMatchObject({ account: NEW });
  });

  it("gets one use only while the move is pending", async () => {
    const t = await boundToExhausted();
    await t.seedLogin(t.a1, NEW);
    await t.service.sweepChannels();
    await t.service.sweepChannels();
    await t.service.moveOffExhausted();
    await sleep(60);
    expect(frames(t.a1, "use")).toHaveLength(1);
  });

  it("moves to the account released from Exhausted, and leaves devices on the released account", async () => {
    const g = await setup();
    const a1 = await g.connect(g.keys.a1.key_value);
    const a2 = await g.connect(g.keys.a2.key_value);
    await g.seedLogin(a1, OLD);
    await g.seedLogin(a1, OLD2);
    g.store.setAssignment(g.devices.a1, "claude", OLD, Date.now());
    g.store.setAssignment(g.devices.a2, "claude", OLD2, Date.now());
    exhaust(g, OLD);
    exhaust(g, OLD2);
    await sleep(60);
    await g.service.sweepChannels();
    expect(frames(a1, "use")).toEqual([]);
    g.setAccount(OLD2, { status: "active", exhausted_until: null });
    await g.service.sweepChannels();
    expect(await a1.waitFor("use")).toMatchObject({ account: OLD2 });
    await sleep(60);
    expect(frames(a2, "use")).toEqual([]);
  });

  it("is told to reassign once per episode, also when no account is usable, and not again on retries", async () => {
    const t = await boundToExhausted();
    await t.service.sweepChannels();
    await t.service.sweepChannels();
    await sleep(60);
    expect(frames(t.a1, "reassign")).toHaveLength(1);
    await t.seedLogin(t.a1, NEW);
    await t.service.sweepChannels();
    await sleep(60);
    expect(frames(t.a1, "use")).toHaveLength(1);
    expect(frames(t.a1, "reassign")).toHaveLength(1);
  });

  it("is told to reassign again when a new episode starts", async () => {
    const t = await boundToExhausted();
    await t.service.sweepChannels();
    t.setAccount(OLD, { status: "active", exhausted_until: null });
    await t.service.sweepChannels();
    exhaust(t, OLD);
    await t.service.sweepChannels();
    await sleep(60);
    expect(frames(t.a1, "reassign")).toHaveLength(2);
  });

  describe("pending move validity", () => {
    const pendingValid = (g: { service: unknown }, deviceId: string, userId: string) =>
      (g.service as { hasValidPendingMove(d: string, u: string, t: string): boolean }).hasValidPendingMove(deviceId, userId, "claude");

    it("does not count an automatic move to an account at its User limit for a non-service user", async () => {
      const g = await setup();
      await g.seedLogin("a", NEW, "claude", { windows: week(90), userLimitPct: 80 });
      g.store.setPendingMove(g.devices.a1, "claude", NEW, false, Date.now());
      expect(pendingValid(g, g.devices.a1, g.userA)).toBe(false);
      await g.setRole(g.userC, "service");
      g.store.setPendingMove(g.devices.c1, "claude", NEW, false, Date.now());
      expect(pendingValid(g, g.devices.c1, g.userC)).toBe(true);
    });

    it("still counts a manual move to an Exhausted account", async () => {
      const g = await setup();
      await g.seedLogin("a", NEW);
      exhaust(g, NEW);
      g.store.setPendingMove(g.devices.a1, "claude", NEW, true, Date.now());
      expect(pendingValid(g, g.devices.a1, g.userA)).toBe(true);
    });

    it("does not count a manual move to an account at its User limit for a non-service user", async () => {
      const g = await setup();
      await g.seedLogin("a", NEW, "claude", { windows: week(90), userLimitPct: 80 });
      g.store.setPendingMove(g.devices.a1, "claude", NEW, true, Date.now());
      expect(pendingValid(g, g.devices.a1, g.userA)).toBe(false);
      await g.setRole(g.userC, "service");
      g.store.setPendingMove(g.devices.c1, "claude", NEW, true, Date.now());
      expect(pendingValid(g, g.devices.c1, g.userC)).toBe(true);
    });
  });

  it("is moved to a usable account when its manual move points at an account above the User limit", async () => {
    const MANUAL = "claude:manual@x.com";
    const t = await boundToExhausted();
    await t.seedLogin(t.a1, MANUAL, "claude", { windows: week(90), userLimitPct: 80 });
    await t.seedLogin(t.a1, NEW);
    t.store.setPendingMove(t.devices.a1, "claude", MANUAL, true, Date.now());
    await t.service.moveOffExhausted();
    await sleep(60);
    expect(frames(t.a1, "use")).toEqual([expect.objectContaining({ account: NEW })]);
  });

  it("is parked on its Exhausted account when its manual move reaches the User limit and nothing is usable", async () => {
    const MANUAL = "claude:manual@x.com";
    const t = await boundToExhausted();
    await t.seedLogin(t.a1, MANUAL, "claude", { windows: week(90), userLimitPct: 80 });
    t.store.setPendingMove(t.devices.a1, "claude", MANUAL, true, Date.now());
    await t.service.sweepChannels();
    await sleep(60);
    expect(frames(t.a1, "use")).toEqual([expect.objectContaining({ account: OLD })]);
    expect(frames(t.a1, "reassign")).toEqual([]);
  });
});

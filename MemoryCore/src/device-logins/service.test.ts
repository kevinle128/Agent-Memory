/**
 * The device channel through the real gateway auth path.
 */

import net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { claudeBlob, agyBlob } from "./test-fixtures.js";
import { ID, runCleanup, setup, sleep, upload } from "./test-gateway.js";

afterEach(runCleanup);

describe("device authentication", () => {
  it("derives the device id and owner from the device key, not from a header", async () => {
    const { connect, keys, store, userA } = await setup();
    const a = await connect(keys.a1.key_value, { "x-tdai-device-id": "forged-device-id" });
    a.send({ type: "heartbeat", os: "darwin" });
    await sleep(50);
    expect(store.getDevice(keys.a1.key_id)).toMatchObject({ userId: userA, os: "darwin" });
    expect(store.getDevice("forged-device-id")).toBeNull();
  });

  it("rejects the user's default key, an unknown key and a wrong instance", async () => {
    const { connect, keys } = await setup();
    await expect(connect(keys.aDefault.key_value)).rejects.toThrow("401");
    await expect(connect(keys.aNamed.key_value)).rejects.toThrow("401");
    await expect(connect("not-a-key")).rejects.toThrow("401");
    await expect(connect(keys.a1.key_value, { "x-tdai-service-id": "other" })).rejects.toThrow("403");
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

describe("ownership", () => {
  it("never sends, syncs or accepts another user's login", async () => {
    const { connect, keys } = await setup();
    const a = await connect(keys.a1.key_value);
    a.send(upload(0));
    await a.waitFor("ack");
    const b = await connect(keys.b1.key_value);
    b.send({ type: "sync", versions: { [ID]: 0 } });
    await sleep(100);
    expect(b.frames).toEqual([]);
    b.send(upload(1, claudeBlob(Date.now() + 9 * 3600_000, "evil")));
    expect(await b.waitFor("rejected")).toMatchObject({ reason: "account_not_owned" });
  });

  it("pushes a new login only to the owner's other devices", async () => {
    const { connect, keys } = await setup();
    const a1 = await connect(keys.a1.key_value);
    const a2 = await connect(keys.a2.key_value);
    const b = await connect(keys.b1.key_value);
    a2.send({ type: "heartbeat", accounts: { claude: ID } });
    b.send({ type: "heartbeat", accounts: { claude: ID } });
    await sleep(50);
    a1.send(upload(0));
    expect(await a1.waitFor("ack")).toEqual({ type: "ack", account: ID, version: 1 });
    expect(await a2.waitFor("login")).toMatchObject({ account: ID, version: 1 });
    await sleep(100);
    expect(b.frames).toEqual([]);
  });

  it("never asks another user's device to refresh", async () => {
    const { connect, keys, service } = await setup();
    const a1 = await connect(keys.a1.key_value);
    a1.send(upload(0));
    await a1.waitFor("ack");
    const b = await connect(keys.b1.key_value);
    b.send({ type: "heartbeat", accounts: { claude: ID } });
    await sleep(50);
    service.store.setPending(ID, Date.now());
    await service.coordinator.refreshDue(ID);
    expect(await a1.waitFor("refresh-now")).toMatchObject({ account: ID });
    expect(b.frames.filter((f) => f.type === "refresh-now")).toEqual([]);
  });
});

describe("device channel", () => {
  it("answers a stale upload with the current version and rejects an API-key upload", async () => {
    const { connect, keys } = await setup();
    const a = await connect(keys.a1.key_value);
    a.send(upload(0));
    await a.waitFor("ack");
    a.send(upload(0));
    expect(await a.waitFor("rejected")).toMatchObject({ reason: "version_conflict", current_version: 1 });
    a.send({ ...upload(1), blob: { claudeAiOauth: { accessToken: "sk-ant-api03-x", refreshToken: "r", expiresAt: Date.now() + 1e6 } } });
    expect(await a.waitFor("rejected")).toMatchObject({ reason: "claude_api_key_rejected" });
  });

  it("never sends a login in needs_login on sync; it sends the state instead", async () => {
    const { connect, keys, store } = await setup();
    const a1 = await connect(keys.a1.key_value);
    a1.send({ type: "upload", account: "agy:a@x.com", base_version: 0, provider: "agy", blob: agyBlob(Date.now() + 3600_000) });
    await a1.waitFor("ack");
    store.setState("agy:a@x.com", "needs_login");
    const a2 = await connect(keys.a2.key_value);
    a2.send({ type: "sync", versions: { "agy:a@x.com": 0 } });
    expect(await a2.waitFor("account-state")).toEqual({ type: "account-state", account: "agy:a@x.com", state: "needs_login" });
    expect(a2.frames.filter((f) => f.type === "login")).toEqual([]);
  });

  it("sends newer logins on sync only for the accounts the device lists", async () => {
    const { connect, keys } = await setup();
    const a1 = await connect(keys.a1.key_value);
    a1.send(upload(0));
    await a1.waitFor("ack");
    const a2 = await connect(keys.a2.key_value);
    a2.send({ type: "sync", versions: { [ID]: 0 } });
    expect(await a2.waitFor("login")).toMatchObject({ account: ID, version: 1 });
    a2.send({ type: "sync", versions: {} });
    await sleep(100);
    expect(a2.frames).toEqual([]);
  });

  it("runs a refresh: command to the owner's device, result stored, ack back; a replayed id is refused", async () => {
    const { connect, keys, service } = await setup();
    const a = await connect(keys.a1.key_value);
    a.send(upload(0));
    await a.waitFor("ack");
    service.store.setPending(ID, Date.now());
    await service.coordinator.refreshDue(ID);
    const cmd = await a.waitFor("refresh-now");
    if (cmd.type !== "refresh-now") throw new Error("unreachable");
    a.send({ type: "refreshing", lease_id: cmd.lease_id });
    const done = { type: "refresh-done", lease_id: cmd.lease_id, base_version: cmd.version, blob: claudeBlob(Date.now() + 16 * 3600_000, "n") };
    a.send(done);
    expect(await a.waitFor("ack")).toEqual({ type: "ack", account: ID, version: 2 });
    a.send(done);
    expect(await a.waitFor("rejected")).toMatchObject({ reason: "version_conflict" });
  });

  it("refuses an upload whose access token has ended already, with stale_login, and keeps the login it has", async () => {
    const { connect, keys, service } = await setup();
    const a = await connect(keys.a1.key_value);
    a.send(upload(0));
    await a.waitFor("ack");
    const before = service.store.readLogin(ID)!;
    a.send(upload(1, claudeBlob(Date.now() - 60_000, "old-backup")));
    expect(await a.waitFor("rejected")).toEqual({ type: "rejected", account: ID, reason: "stale_login" });
    expect(service.store.getAccount(ID)!.version).toBe(1);
    expect(service.store.readLogin(ID)!.blob).toEqual(before.blob);
  });

  it("refuses a refresh result whose access token has ended already, with stale_login", async () => {
    const { connect, keys, service } = await setup();
    const a = await connect(keys.a1.key_value);
    a.send(upload(0));
    await a.waitFor("ack");
    service.store.setPending(ID, Date.now());
    await service.coordinator.refreshDue(ID);
    const cmd = await a.waitFor("refresh-now");
    if (cmd.type !== "refresh-now") throw new Error("unreachable");
    a.send({ type: "refresh-done", lease_id: cmd.lease_id, base_version: cmd.version, blob: claudeBlob(Date.now() - 1000, "dead") });
    expect(await a.waitFor("rejected")).toMatchObject({ account: ID, reason: "stale_login" });
    expect(service.store.getAccount(ID)!.version).toBe(1);
  });

  it("answers an invalid frame with an error and keeps the channel", async () => {
    const { connect, keys } = await setup();
    const a = await connect(keys.a1.key_value);
    a.send({ type: "nope" });
    expect(await a.waitFor("error")).toEqual({ type: "error", reason: "invalid_message" });
    expect(a.ws.readyState).toBe(WebSocket.OPEN);
  });

  it("hands the lease to the owner's next device at once when the holder's socket closes", async () => {
    const { connect, keys, service } = await setup();
    const a1 = await connect(keys.a1.key_value);
    a1.send(upload(0));
    await a1.waitFor("ack");
    const a2 = await connect(keys.a2.key_value);
    a2.send({ type: "heartbeat" });
    a1.send({ type: "heartbeat", accounts: { claude: ID } }); // a1 uses the account: it is asked first
    await sleep(50);
    service.store.setPending(ID, Date.now());
    await service.coordinator.refreshDue(ID);
    await a1.waitFor("refresh-now");
    a1.ws.close();
    await a1.closed;
    expect(await a2.waitFor("refresh-now")).toMatchObject({ account: ID });
  });

  it("lets a second socket of the same device replace the first and hands over the first one's lease", async () => {
    const { connect, keys, service } = await setup();
    const a1 = await connect(keys.a1.key_value);
    a1.send(upload(0));
    await a1.waitFor("ack");
    const a2 = await connect(keys.a2.key_value);
    a1.send({ type: "heartbeat", accounts: { claude: ID } });
    await sleep(50);
    service.store.setPending(ID, Date.now());
    await service.coordinator.refreshDue(ID);
    await a1.waitFor("refresh-now");
    const again = await connect(keys.a1.key_value);
    expect((await a1.closed).code).toBe(4000);
    expect(await a2.waitFor("refresh-now")).toMatchObject({ account: ID });
    again.ws.close();
  });
});

describe("revocation", () => {
  it("closes the channel within 5 s, revokes the Core key and rejects the device afterwards", async () => {
    const { connect, keys, revoke, store } = await setup();
    const a = await connect(keys.a1.key_value);
    a.send(upload(0));
    await a.waitFor("ack");
    const started = Date.now();
    const res = await revoke(keys.aDefault.key_value, keys.a1.key_id);
    expect(res).toMatchObject({ status: 200, body: { revoked: true, accounts_to_rotate: [ID] } });
    await a.closed;
    expect(Date.now() - started).toBeLessThan(5000);
    expect(store.isRevoked(keys.a1.key_id)).toBe(true);
    await expect(connect(keys.a1.key_value)).rejects.toThrow("401");
  });

  it("refuses to revoke a key that is not a device key", async () => {
    const { revoke, keys } = await setup();
    const res = await revoke(keys.aNamed.key_value, keys.aNamed.key_id);
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ error: "not_a_device_key" });
  });

  it("reports success only when Core confirms the key is revoked; otherwise an error, and the channel stays blocked", async () => {
    const { connect, keys, revoke, store, meta } = await setup();
    const a = await connect(keys.a1.key_value);
    a.send(upload(0));
    await a.waitFor("ack");
    const real = meta.revokeUserKey.bind(meta);
    meta.revokeUserKey = async () => { throw new Error("core down"); };
    const res = await revoke(keys.aDefault.key_value, keys.a1.key_id);
    expect(res.status).toBe(502);
    expect(res.body).toMatchObject({ error: "core_key_not_revoked", channel_blocked: true });
    await a.closed;
    expect(store.isRevoked(keys.a1.key_id)).toBe(true);
    // The blocked device key itself gets nothing more; the owner retries the revoke, and succeeds once Core works.
    meta.revokeUserKey = real;
    expect((await revoke(keys.a1.key_value, keys.a1.key_id)).status).toBe(403);
    expect((await revoke(keys.aDefault.key_value, keys.a1.key_id)).status).toBe(200);
  });

  it("answers 502 and keeps the channel blocked when Core's key state cannot be read after the revoke", async () => {
    const { connect, keys, revoke, store, meta } = await setup();
    const a = await connect(keys.a1.key_value);
    a.send(upload(0));
    await a.waitFor("ack");
    const real = meta.revokeUserKey.bind(meta);
    // The revoke goes through, then the key table cannot be read: the result is unconfirmed, not "gone".
    meta.revokeUserKey = async (id: string) => {
      await real(id);
      (store as unknown as { db: { exec(q: string): void } }).db.exec("ALTER TABLE meta_user_keys RENAME TO meta_user_keys_moved");
    };
    const res = await revoke(keys.aDefault.key_value, keys.a1.key_id);
    expect(res.status).toBe(502);
    expect(res.body).toMatchObject({ error: "core_key_not_revoked", channel_blocked: true });
    await a.closed;
    expect(store.isRevoked(keys.a1.key_id)).toBe(true);
  });

  it("lets only the key's owner or an admin revoke it", async () => {
    const { connect, keys, revoke } = await setup();
    const a = await connect(keys.a1.key_value);
    const res = await revoke(keys.bDefault.key_value, keys.a1.key_id);
    expect(res.status).toBe(403);
    expect(a.ws.readyState).toBe(WebSocket.OPEN);
    expect((await revoke(keys.aDefault.key_value, "no-such-key")).status).toBe(404);
  });

  it("schedules the rotation when a device is revoked right after a login was pushed to it, before any ack", async () => {
    const { connect, keys, revoke } = await setup();
    const a1 = await connect(keys.a1.key_value);
    const a2 = await connect(keys.a2.key_value);
    // a2 claims the account in a heartbeat before it exists, so no holder row is written for it then.
    a2.send({ type: "heartbeat", accounts: { claude: ID } });
    await sleep(50);
    a1.send(upload(0));
    await a1.waitFor("ack");
    expect(await a2.waitFor("login")).toMatchObject({ account: ID });
    const res = await revoke(keys.aDefault.key_value, keys.a2.key_id); // no ack from a2 yet
    expect(res.body).toMatchObject({ accounts_to_rotate: [ID] });
  });

  it("asks another device of the owner to rotate an account the revoked device held", async () => {
    const { connect, keys, revoke } = await setup();
    const a1 = await connect(keys.a1.key_value);
    a1.send(upload(0));
    await a1.waitFor("ack");
    const a2 = await connect(keys.a2.key_value);
    await revoke(keys.aDefault.key_value, keys.a1.key_id);
    expect(await a2.waitFor("refresh-now")).toMatchObject({ account: ID });
  });

  it("puts a Google account in needs_login when a device that held it is revoked", async () => {
    const { connect, keys, revoke, store } = await setup();
    const a1 = await connect(keys.a1.key_value);
    a1.send({ type: "upload", account: "agy:a@x.com", base_version: 0, provider: "agy", blob: agyBlob(Date.now() + 3600_000) });
    await a1.waitFor("ack");
    const res = await revoke(keys.aDefault.key_value, keys.a1.key_id);
    expect(res.body).toMatchObject({ accounts_need_login: ["agy:a@x.com"], accounts_to_rotate: [] });
    expect(store.getAccount("agy:a@x.com")?.state).toBe("needs_login");
  });

  it("closes a channel whose key was revoked in Core, and marks its accounts, at the next sweep", async () => {
    const { connect, keys, service, meta, store } = await setup();
    const a1 = await connect(keys.a1.key_value);
    a1.send(upload(0));
    await a1.waitFor("ack");
    await meta.revokeUserKey(keys.a1.key_id);
    await service.sweepChannels();
    await a1.closed;
    expect(store.isRevoked(keys.a1.key_id)).toBe(true);
    expect(store.getAccount(ID)?.needsRotate).toBe(true);
  });
});

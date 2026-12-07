/**
 * The device channel through the real gateway auth path: a real metadata store with real users
 * and keys, the gateway glue, the HTTP upgrade and a WebSocket client.
 */

import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { MetadataService } from "../metadata/service/metadata-service.js";
import { SqliteMetadataStore } from "../metadata/store/sqlite-adapter.js";
import { DeviceGateway } from "./gateway-glue.js";
import type { ServerMessage } from "./messages.js";
import { MemoryRefreshKeys } from "./refresh-keys.js";
import { DeviceLoginService } from "./service.js";
import { DeviceLoginStore } from "./store.js";
import { agyBlob, claudeBlob, testConfig } from "./test-fixtures.js";

const INSTANCE = "default";
const BEARER = "Bearer gateway-secret";
const ID = "claude:a@x.com";

interface Client {
  ws: WebSocket;
  frames: ServerMessage[];
  send(m: unknown): void;
  waitFor(type: string): Promise<ServerMessage>;
  closed: Promise<{ code: number }>;
}

let cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanup.reverse()) await fn();
  cleanup = [];
});

async function setup() {
  const dir = mkdtempSync(path.join(tmpdir(), "dl-gw-"));
  const file = path.join(dir, "metadata.db");
  const metaStore = new SqliteMetadataStore(file);
  await metaStore.init();
  const meta = new MetadataService(metaStore);

  const mkUser = async (name: string) => {
    const u = await metaStore.createUser({ auth_provider: "local", external_id: name, username: name });
    return u.user_id;
  };
  const userA = await mkUser("alice");
  const userB = await mkUser("bob");
  // Only the issuing path marks a key as a device key; the caller there is a system admin.
  const deviceKey = (userId: string, name: string) =>
    (meta as unknown as { createUserKey(u: string, i: object, admin?: boolean): ReturnType<MetadataService["createUserKey"]> })
      .createUserKey(userId, { name: `paseo:${name}`, kind: "device" }, true);
  const keys = {
    a1: await deviceKey(userA, "laptop"),
    a2: await deviceKey(userA, "desktop"),
    b1: await deviceKey(userB, "bob-laptop"),
    aDefault: (await metaStore.getDefaultUserKey(userA))!,
    // An ordinary user key that only carries the device name.
    aNamed: await meta.createUserKey(userA, { name: "paseo:evil" }),
  };

  const config = testConfig();
  const store = new DeviceLoginStore(file, config.keyring);
  store.init();
  const service = new DeviceLoginService(store, new MemoryRefreshKeys(), config, { info: () => {}, warn: () => {} });
  await service.start();
  const gateway = new DeviceGateway({
    service,
    instanceId: INSTANCE,
    checkBearer: (req) => req.headers.authorization === BEARER,
    getMetadataService: async () => meta,
    log: { warn: () => {} },
  });
  const server = http.createServer((req, res) => {
    if (req.url === "/v1/devices/revoke" && req.method === "POST") {
      let raw = "";
      req.on("data", (c) => { raw += c; });
      req.on("end", () => void gateway.handleRevoke(req, res, JSON.parse(raw), (r, status, body) => {
        r.writeHead(status, { "content-type": "application/json" });
        r.end(JSON.stringify(body));
      }));
    } else { res.writeHead(404); res.end(); }
  });
  gateway.attach(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  cleanup.push(async () => {
    await service.stop();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    await metaStore.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const connect = (userKey: string, headers: Record<string, string> = {}) => new Promise<Client>((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/devices/connect`, {
      headers: { authorization: BEARER, "x-tdai-service-id": INSTANCE, "x-tdai-user-key": userKey, ...headers },
    });
    const frames: ServerMessage[] = [];
    const waiters: Array<{ type: string; fn: (m: ServerMessage) => void }> = [];
    ws.on("message", (d) => {
      const m = JSON.parse(d.toString()) as ServerMessage;
      const w = waiters.findIndex((x) => x.type === m.type);
      if (w >= 0) waiters.splice(w, 1)[0]!.fn(m);
      else frames.push(m);
    });
    const closed = new Promise<{ code: number }>((r) => ws.on("close", (code) => r({ code })));
    ws.on("error", reject);
    ws.on("unexpected-response", (_req, res) => reject(new Error(`status ${res.statusCode}`)));
    ws.on("open", () => resolve({
      ws, frames, closed,
      send: (m) => ws.send(JSON.stringify(m)),
      waitFor: (type) => new Promise((res, rej) => {
        const hit = frames.findIndex((f) => f.type === type);
        if (hit >= 0) return res(frames.splice(hit, 1)[0]!);
        const t = setTimeout(() => rej(new Error(`no ${type}`)), 3000);
        waiters.push({ type, fn: (m) => { clearTimeout(t); res(m); } });
      }),
    }));
  });

  const revoke = (userKey: string, deviceId: string) => new Promise<{ status: number; body: Record<string, unknown> }>((resolve) => {
    const body = JSON.stringify({ device_id: deviceId });
    const req = http.request({
      host: "127.0.0.1", port, path: "/v1/devices/revoke", method: "POST",
      headers: { authorization: BEARER, "x-tdai-user-key": userKey, "content-type": "application/json", "content-length": Buffer.byteLength(body) },
    }, (res) => {
      let raw = "";
      res.on("data", (c) => { raw += c; });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(raw) as Record<string, unknown> }));
    });
    req.end(body);
  });

  return { service, store, meta, keys, userA, userB, port, connect, revoke };
}

const upload = (base: number, blob = claudeBlob(Date.now() + 8 * 3600_000)) =>
  ({ type: "upload", account: ID, base_version: base, blob, provider: "claude", email: "a@x.com" });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("device authentication", () => {
  it("derives the device id and owner from the device key, not from a header", async () => {
    const { connect, keys, store, userA } = await setup();
    const a = await connect(keys.a1.key_value, { "x-tdai-device-id": "forged-device-id" });
    a.send({ type: "heartbeat", os: "darwin" });
    await sleep(50);
    expect(store.getDevice(keys.a1.key_id)).toMatchObject({ userId: userA, os: "darwin" });
    expect(store.getDevice("forged-device-id")).toBeNull();
  });

  it("rejects the user's default key, an unknown key, a wrong Bearer and a wrong instance", async () => {
    const { connect, keys } = await setup();
    await expect(connect(keys.aDefault.key_value)).rejects.toThrow("401");
    await expect(connect(keys.aNamed.key_value)).rejects.toThrow("401");
    await expect(connect("not-a-key")).rejects.toThrow("401");
    await expect(connect(keys.a1.key_value, { authorization: "Bearer wrong" })).rejects.toThrow("401");
    await expect(connect(keys.a1.key_value, { "x-tdai-service-id": "other" })).rejects.toThrow("403");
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
    const res = await revoke(keys.a1.key_value, keys.a1.key_id);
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
    const res = await revoke(keys.a1.key_value, keys.a1.key_id);
    expect(res.status).toBe(502);
    expect(res.body).toMatchObject({ error: "core_key_not_revoked", channel_blocked: true });
    await a.closed;
    expect(store.isRevoked(keys.a1.key_id)).toBe(true);
    // The retry, once Core works, succeeds.
    meta.revokeUserKey = real;
    expect((await revoke(keys.a1.key_value, keys.a1.key_id)).status).toBe(200);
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
    const res = await revoke(keys.a1.key_value, keys.a1.key_id);
    expect(res.status).toBe(502);
    expect(res.body).toMatchObject({ error: "core_key_not_revoked", channel_blocked: true });
    await a.closed;
    expect(store.isRevoked(keys.a1.key_id)).toBe(true);
  });

  it("lets only the key's owner or an admin revoke it", async () => {
    const { connect, keys, revoke } = await setup();
    const a = await connect(keys.a1.key_value);
    const res = await revoke(keys.b1.key_value, keys.a1.key_id);
    expect(res.status).toBe(403);
    expect(a.ws.readyState).toBe(WebSocket.OPEN);
    expect((await revoke(keys.a1.key_value, "no-such-key")).status).toBe(404);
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
    const res = await revoke(keys.a1.key_value, keys.a2.key_id); // no ack from a2 yet
    expect(res.body).toMatchObject({ accounts_to_rotate: [ID] });
  });

  it("asks another device of the owner to rotate an account the revoked device held", async () => {
    const { connect, keys, revoke } = await setup();
    const a1 = await connect(keys.a1.key_value);
    a1.send(upload(0));
    await a1.waitFor("ack");
    const a2 = await connect(keys.a2.key_value);
    await revoke(keys.a2.key_value, keys.a1.key_id);
    expect(await a2.waitFor("refresh-now")).toMatchObject({ account: ID });
  });

  it("puts a Google account in needs_login when a device that held it is revoked", async () => {
    const { connect, keys, revoke, store } = await setup();
    const a1 = await connect(keys.a1.key_value);
    a1.send({ type: "upload", account: "agy:a@x.com", base_version: 0, provider: "agy", blob: agyBlob(Date.now() + 3600_000) });
    await a1.waitFor("ack");
    const res = await revoke(keys.a1.key_value, keys.a1.key_id);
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

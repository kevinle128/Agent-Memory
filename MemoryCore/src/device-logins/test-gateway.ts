/**
 * Shared set-up for the device channel tests: a real metadata store with real users and keys, the
 * gateway glue, an HTTP server with the upgrade, and a WebSocket client.
 */

import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { WebSocket } from "ws";
import { MetadataService } from "../metadata/service/metadata-service.js";
import { SqliteMetadataStore } from "../metadata/store/sqlite-adapter.js";
import { DeviceCaptureService, type L0Row } from "../device-capture/service.js";
import { DeviceCaptureStore, captureDbPath } from "../device-capture/store.js";
import { DeviceGateway } from "./gateway-glue.js";
import type { ServerMessage } from "./messages.js";
import { MemoryRefreshKeys } from "./refresh-keys.js";
import { DeviceLoginService } from "./service.js";
import { DeviceLoginStore } from "./store.js";
import { claudeBlob, testConfig } from "./test-fixtures.js";

export const INSTANCE = "default";
export const BEARER = "Bearer gateway-secret";
export const ID = "claude:a@x.com";

export interface Client {
  ws: WebSocket;
  frames: ServerMessage[];
  send(m: unknown): void;
  waitFor(type: string): Promise<ServerMessage>;
  closed: Promise<{ code: number }>;
}

let cleanup: Array<() => Promise<void> | void> = [];
/** Call from afterEach: stops every gateway, service and database a test opened. */
export async function runCleanup(): Promise<void> {
  for (const fn of cleanup.reverse()) await fn();
  cleanup = [];
}

export async function setup() {
  const dir = mkdtempSync(path.join(tmpdir(), "dl-gw-"));
  const file = path.join(dir, "metadata.db");
  const metaStore = new SqliteMetadataStore(file);
  await metaStore.init();
  const meta = new MetadataService(metaStore);

  const mkUser = async (name: string, userType?: "system_admin") => {
    const u = await metaStore.createUser({ auth_provider: "local", external_id: name, username: name, user_type: userType });
    return u.user_id;
  };
  const adminId = await mkUser("root", "system_admin");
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
    // A device key whose owner is a system admin: it must still act for itself only.
    adminDevice: await deviceKey(adminId, "admin-laptop"),
    aDefault: (await metaStore.getDefaultUserKey(userA))!,
    bDefault: (await metaStore.getDefaultUserKey(userB))!,
    admin: (await metaStore.getDefaultUserKey(adminId))!,
    // An ordinary user key that only carries the device name.
    aNamed: await meta.createUserKey(userA, { name: "paseo:evil" }),
  };

  const config = testConfig();
  const store = new DeviceLoginStore(file, config.keyring);
  store.init();
  const service = new DeviceLoginService(store, new MemoryRefreshKeys(), config, { info: () => {}, warn: () => {} });
  await service.start();
  // The capture history shares the file, as in Core; the L0 sink is a map here.
  const captureStore = new DeviceCaptureStore(captureDbPath(file), config.keyring);
  captureStore.init();
  const l0 = new Map<string, L0Row>();
  const capture = new DeviceCaptureService({
    store: captureStore,
    sink: { upsert: async (rs) => void rs.forEach((r) => l0.set(r.id, r)), deleteIds: async (ids) => void ids.forEach((i) => l0.delete(i)) },
    resolveIdentity: async () => ({ teamId: "team-1", agentId: "agent-1", taskId: "default" }),
    now: Date.now,
    log: { info: () => {}, warn: () => {} },
  });
  const gateway = new DeviceGateway({
    service,
    capture,
    instanceId: INSTANCE,
    checkBearer: (req) => req.headers.authorization === BEARER,
    getMetadataService: async () => meta,
    log: { warn: () => {} },
  });
  const server = http.createServer((req, res) => {
    if (req.url?.startsWith("/v1/devices/") && req.method === "POST") {
      let raw = "";
      req.on("data", (c) => { raw += c; });
      req.on("end", () => void gateway.handleHttp(req, res, JSON.parse(raw), (r, status, body) => {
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
    captureStore.close();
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

  /** POST to a device HTTP route; the answer is the standard envelope {code, message, data}. */
  const api = (userKey: string | null, route: string, body: unknown, headers: Record<string, string> = {}) =>
    new Promise<{ status: number; body: { code: number; message?: string; data?: any } }>((resolve) => {
      const json = JSON.stringify(body);
      const h: Record<string, string | number> = {
        authorization: BEARER, "x-tdai-service-id": INSTANCE, "content-type": "application/json", "content-length": Buffer.byteLength(json), ...headers,
      };
      if (userKey) h["x-tdai-user-key"] = userKey;
      const req = http.request({ host: "127.0.0.1", port, path: route, method: "POST", headers: h }, (res) => {
        let raw = "";
        res.on("data", (c) => { raw += c; });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(raw) }));
      });
      req.end(json);
    });

  /** The revoke route, with the envelope flattened: an error answer reads {error: <code>, ...data}. */
  const revoke = async (userKey: string, deviceId: string): Promise<{ status: number; body: Record<string, unknown> }> => {
    const r = await api(userKey, "/v1/devices/revoke", { device_id: deviceId });
    const code = (r.body.message ?? "").split(":")[0]!.trim();
    return { status: r.status, body: r.body.code === 0 ? { ...(r.body.data ?? {}) } : { error: code, ...(r.body.data ?? {}) } };
  };

  return { service, store, meta, keys, userA, userB, port, connect, revoke, api, capture, captureStore, l0 };
}

export const upload = (base: number, blob = claudeBlob(Date.now() + 8 * 3600_000)) =>
  ({ type: "upload", account: ID, base_version: base, blob, provider: "claude", email: "a@x.com" });

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * HTTP side of the device channel: the WebSocket upgrade and the revoke route.
 *
 * A device proves itself with a device key: a Core user key that the device-key issuing path
 * marked server-side (`kind: "device"`, settable only by a system admin). The key's name grants
 * nothing. The device id is the id of that key and the owner is the key's user; neither comes
 * from a header the caller can choose. The caller also sends the gateway Bearer
 * and the instance in `x-tdai-service-id`, like other v3 routes.
 *
 * This module does not import `ws`; the service is passed in.
 */

import type http from "node:http";
import type { Duplex } from "node:stream";
import { authenticateV3, extractUserKeyHeader } from "../metadata/router/auth.js";
import type { MetadataService } from "../metadata/service/metadata-service.js";
import { DEVICE_CHANNEL_PATH, DEVICE_REVOKE_PATH } from "./constants.js";
import type { DeviceIdentity, DeviceLoginService } from "./service.js";

export { DEVICE_REVOKE_PATH };

const KEY_ID = /^[A-Za-z0-9_-]{1,128}$/;

export interface DeviceGatewayDeps {
  service: DeviceLoginService;
  /** The one instance whose metadata file holds the logins. */
  instanceId: string;
  /** True when the gateway Bearer is right (or auth is off). */
  checkBearer(req: http.IncomingMessage): boolean;
  getMetadataService(instanceId: string): Promise<MetadataService>;
  log: { warn(msg: string): void };
}

const header = (req: http.IncomingMessage, name: string): string => {
  const v = req.headers[name];
  return (Array.isArray(v) ? v[0] : v ?? "").trim();
};

function reject(socket: Duplex, status: number, text: string): void {
  socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\n\r\n`);
  socket.destroy();
}

export class DeviceGateway {
  constructor(private readonly deps: DeviceGatewayDeps) {}

  /** Registers the upgrade handler. Any other upgrade path is closed. */
  attach(server: http.Server): void {
    server.on("upgrade", (req, socket, head) => {
      let path: string;
      try {
        path = new URL(req.url ?? "/", "http://localhost").pathname;
      } catch {
        return reject(socket, 400, "Bad Request");
      }
      if (path !== DEVICE_CHANNEL_PATH) return reject(socket, 404, "Not Found");
      void this.upgrade(req, socket, head).catch((err) => {
        this.deps.log.warn(`device-logins: upgrade failed err=${(err as Error).name}`);
        reject(socket, 500, "Internal Server Error");
      });
    });
  }

  /** The device identity of a request, or null. The key must be a live device key of an existing user. */
  private async identify(req: http.IncomingMessage): Promise<DeviceIdentity | null> {
    const { service, instanceId } = this.deps;
    const userKey = extractUserKeyHeader(req.headers);
    const meta = await this.deps.getMetadataService(instanceId);
    const auth = await authenticateV3(userKey, meta);
    if (!auth.ok || !auth.ctx?.userId) return null;
    const record = service.store.resolveDeviceKey(userKey, Date.now());
    if (!record || record.userId !== auth.ctx.userId || !record.isDevice) return null;
    return {
      deviceId: record.keyId,
      userId: record.userId,
      reverify: async () =>
        (await authenticateV3(userKey, meta)).ok && service.store.resolveDeviceKey(userKey, Date.now())?.keyId === record.keyId,
    };
  }

  private async upgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    if (!this.deps.checkBearer(req)) return reject(socket, 401, "Unauthorized");
    if (header(req, "x-tdai-service-id") !== this.deps.instanceId) return reject(socket, 403, "Forbidden");
    const identity = await this.identify(req);
    if (!identity) return reject(socket, 401, "Unauthorized");
    this.deps.service.handleUpgrade(req, socket, head, identity);
  }

  /**
   * POST /v1/devices/revoke {device_id}, where device_id is the id of the device key. The key's
   * owner or a system admin may call it. The channel closes and the device is blocked first; then
   * the Core key is revoked. Success is reported only when Core confirms the key is revoked.
   */
  async handleRevoke(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    body: unknown,
    send: (res: http.ServerResponse, status: number, body: unknown) => void,
  ): Promise<void> {
    const { service, instanceId } = this.deps;
    if (!this.deps.checkBearer(req)) return send(res, 401, { error: "unauthorized" });
    const deviceId = typeof (body as { device_id?: unknown })?.device_id === "string" ? (body as { device_id: string }).device_id : "";
    if (!KEY_ID.test(deviceId)) return send(res, 400, { error: "invalid_device_id" });
    const meta = await this.deps.getMetadataService(instanceId);
    const auth = await authenticateV3(extractUserKeyHeader(req.headers), meta);
    if (!auth.ok || !auth.ctx?.userId) return send(res, 401, { error: "unauthorized" });
    let target;
    try {
      target = service.store.getKeyRecord(deviceId);
    } catch {
      return send(res, 503, { error: "core_unavailable" });
    }
    if (!target) return send(res, 404, { error: "device_not_found" });
    if (!auth.ctx.isSystemAdmin && target.userId !== auth.ctx.userId) return send(res, 403, { error: "forbidden" });
    if (!target.isDevice) return send(res, 400, { error: "not_a_device_key" });
    const result = service.revokeDevice(deviceId);
    // The key is what proves the device, so it goes too, and the answer rests on Core's own state.
    await meta.revokeUserKey(deviceId).catch(() => {});
    // Core deletes a revoked key, so "confirmed" is: the key is gone or no longer active.
    let confirmed = false;
    try {
      const after = service.store.getKeyRecord(deviceId);
      confirmed = after === null || after.status !== "active";
    } catch {
      confirmed = false; // the key state could not be read: not confirmed
    }
    if (!confirmed) {
      // The channel stays blocked; the caller retries the revoke.
      return send(res, 502, { error: "core_key_not_revoked", channel_blocked: true });
    }
    send(res, 200, { revoked: true, accounts_to_rotate: result.rotating, accounts_need_login: result.needsLogin });
  }
}

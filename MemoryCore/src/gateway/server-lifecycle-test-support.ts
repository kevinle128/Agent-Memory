/** A real gateway of Core on a folder with the device channel on, a device user and its channel, for the start and stop tests. */

import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { vi } from "vitest";
import { WebSocket } from "ws";
import { captureFrame } from "../device-capture/test-support.js";
import { deviceIdOf } from "../device-logins/identity.js";
import type { DeviceCaptureService } from "../device-capture/service.js";
import type { DeviceCaptureStore } from "../device-capture/store.js";
import type { MetadataService } from "../metadata/service/metadata-service.js";
import { TdaiGateway } from "./server.js";

export const API_KEY = "gateway-lifecycle-key";

/** The settings of a Core that serves the folder `dir`; no setting reaches out of the machine. */
export function stubGatewayEnv(dir: string): void {
  vi.stubEnv("TDAI_METADATA_SQLITE_BASE_DIR", path.join(dir, "metadata"));
  vi.stubEnv("TDAI_METADATA_BACKEND", "sqlite");
  vi.stubEnv("DEVICE_LOGINS_ENABLED", "true");
  vi.stubEnv("DEVICE_LOGIN_KEYS", `k1:${randomBytes(32).toString("base64")}`);
  vi.stubEnv("DEVICE_LOGIN_REDIS_URL", undefined);
  writeFileSync(path.join(dir, "gateway.json"), "{}");
  vi.stubEnv("TDAI_GATEWAY_CONFIG", path.join(dir, "gateway.json"));
  vi.stubEnv("LANGFUSE_ENABLED", "false");
}

export function newGateway(dir: string): TdaiGateway {
  return new TdaiGateway({
    deployMode: "standalone",
    instanceId: "default",
    server: { port: 0, host: "127.0.0.1", apiKey: API_KEY },
    data: { baseDir: dir },
    llm: { baseUrl: "http://localhost:1", apiKey: "test-key", model: "test-model" },
  });
}

export interface Inside {
  server: Server;
  deviceCaptureStore: DeviceCaptureStore;
  deviceCapture: DeviceCaptureService;
  ensureMetadataService(id: string): Promise<MetadataService>;
}

export const inside = (gateway: TdaiGateway) => gateway as unknown as Inside;
export const portOf = (gateway: TdaiGateway) => (inside(gateway).server.address() as AddressInfo).port;

export async function startGateway(dir: string): Promise<{ gateway: TdaiGateway; port: number }> {
  const gateway = newGateway(dir);
  await gateway.start();
  return { gateway, port: portOf(gateway) };
}

/** A user with a device key, made as the gateway makes them. */
export async function deviceUser(gateway: TdaiGateway) {
  const res = await fetch(`http://127.0.0.1:${portOf(gateway)}/v3/internal/meta/user/init-admin`, {
    method: "POST",
    headers: { authorization: `Bearer ${API_KEY}`, "x-tdai-service-id": "default", "content-type": "application/json" },
    body: JSON.stringify({ username: "lifecycle-user" }),
  });
  const userId = ((await res.json()) as { data: { user_id: string } }).data.user_id;
  const meta = (await inside(gateway).ensureMetadataService("default")) as unknown as { createUserKey(u: string, i: object, admin: boolean): Promise<{ key_value: string }> };
  const userKey = (await meta.createUserKey(userId, { name: "paseo:lifecycle", kind: "device" }, true)).key_value;
  const install = "inst-lifecycle";
  return { userId, userKey, install, deviceId: deviceIdOf(userId, install) };
}

/** The device channel of a gateway: capture messages over its WebSocket. */
export async function channel(port: number, device: { userKey: string; install: string }) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/devices/connect`, {
    headers: { authorization: `Bearer ${API_KEY}`, "x-tdai-service-id": "default", "x-tdai-user-key": device.userKey, "x-tdai-install-id": device.install },
  });
  await new Promise<void>((res, rej) => {
    ws.once("open", () => res());
    ws.once("error", rej);
  });
  ws.send(JSON.stringify({ type: "heartbeat", tools: ["claude"] }));
  const closed = new Promise<{ code: number }>((r) => ws.once("close", (code) => r({ code })));
  let requests = 0;
  return {
    ws,
    closed,
    capture(kind: 1 | 2, body: unknown): Promise<{ status: number }> {
      const id = String(++requests).padStart(32, "0");
      return new Promise((res) => {
        const on = (d: Buffer) => {
          const m = JSON.parse(d.toString()) as { type: string; request_id: string; status: number };
          if (m.type !== "capture-result" || m.request_id !== id) return;
          ws.off("message", on);
          res(m);
        };
        ws.on("message", on);
        ws.send(captureFrame(kind, id, body));
      });
    },
  };
}

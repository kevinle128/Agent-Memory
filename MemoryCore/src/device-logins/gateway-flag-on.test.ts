/** With the flag on, Core wires the device channel; without a key it refuses to start. */

import http from "node:http";
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startE2EGateway, stopE2EGateway } from "../gateway/chat-memory-e2e-helpers.js";

const upgrade = (baseUrl: string, urlPath: string, headers: Record<string, string>) =>
  new Promise<number>((resolve) => {
    const req = http.request(`${baseUrl}${urlPath}`, {
      headers: { Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==", ...headers },
    });
    req.on("response", (res) => resolve(res.statusCode ?? 0));
    req.on("upgrade", () => resolve(101));
    req.on("error", () => resolve(-1));
    req.end();
  });

describe("device logins flag on", () => {
  it("refuses to start without a key", async () => {
    process.env.DEVICE_LOGINS_ENABLED = "true";
    delete process.env.DEVICE_LOGIN_KEYS;
    try {
      await expect(startE2EGateway("dl-nokey")).rejects.toThrow("DEVICE_LOGIN_KEYS");
    } finally {
      await stopE2EGateway();
      delete process.env.DEVICE_LOGINS_ENABLED;
    }
  });

  describe("with a key", () => {
    let baseUrl = "";
    let gatewayKey = "";
    beforeAll(async () => {
      process.env.DEVICE_LOGINS_ENABLED = "true";
      process.env.DEVICE_LOGIN_KEYS = `k1:${randomBytes(32).toString("base64")}`;
      delete process.env.DEVICE_LOGIN_REDIS_URL;
      const ctx = await startE2EGateway("dl-on");
      baseUrl = ctx.baseUrl;
      gatewayKey = ctx.gatewayKey;
    });
    afterAll(async () => {
      await stopE2EGateway();
      delete process.env.DEVICE_LOGINS_ENABLED;
      delete process.env.DEVICE_LOGIN_KEYS;
    });

    it("answers the status route with enabled=true", async () => {
      const res = await fetch(`${baseUrl}/v1/devices/status`, {
        method: "POST",
        headers: { authorization: `Bearer ${gatewayKey}`, "x-tdai-service-id": "default", "content-type": "application/json" },
        body: "{}",
      });
      expect(await res.json()).toMatchObject({ code: 0, data: { enabled: true } });
    });

    it("serves the device channel path, and no other upgrade path", async () => {
      const auth = { authorization: `Bearer ${gatewayKey}`, "x-tdai-service-id": "default" };
      expect(await upgrade(baseUrl, "/v1/devices/connect", auth)).toBe(401); // no device key
      // The device key alone is enough, so a missing Bearer is not what stops this one: the missing key is.
      expect(await upgrade(baseUrl, "/v1/devices/connect", { "x-tdai-service-id": "default" })).toBe(401);
      expect(await upgrade(baseUrl, "/elsewhere", auth)).toBe(404);
    });
  });
});

/**
 * With DEVICE_LOGINS_ENABLED unset, Core starts without loading the WebSocket module and
 * serves no device route. `ws` is replaced by a module that throws, so any load fails the test.
 */

import http from "node:http";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("ws", () => {
  throw new Error("ws must not be loaded while the device login flag is off");
});

import { post, startE2EGateway, stopE2EGateway } from "../gateway/chat-memory-e2e-helpers.js";

describe("device logins flag off", () => {
  let baseUrl = "";
  beforeAll(async () => {
    delete process.env.DEVICE_LOGINS_ENABLED;
    baseUrl = (await startE2EGateway("dl-off")).baseUrl;
  });
  afterAll(async () => { await stopE2EGateway(); });

  it("starts, and the revoke route does not exist", async () => {
    const r = await post("/v1/devices/revoke", { device_id: "abc" });
    expect(r.status).toBe(404);
  });

  it("answers the status route with enabled=false, so the Panel can hide the Accounts page", async () => {
    const r = await post("/v1/devices/status", {});
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ code: 0, data: { enabled: false } });
  });

  it("closes a WebSocket upgrade", async () => {
    const status = await new Promise<number>((resolve) => {
      const req = http.request(`${baseUrl}/v1/devices/connect`, {
        headers: { Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==" },
      });
      req.on("response", (res) => resolve(res.statusCode ?? 0));
      req.on("upgrade", () => resolve(101));
      req.on("error", () => resolve(-1));
      req.on("socket", (s) => s.on("close", () => resolve(-1)));
      req.end();
    });
    expect(status).not.toBe(101);
  });
});

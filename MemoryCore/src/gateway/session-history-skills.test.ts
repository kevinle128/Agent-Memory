/** A running gateway with device capture: the session history routes get the stores of the search only while it is on. */

import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo, Server } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadGatewayConfig } from "./config.js";
import { TdaiGateway } from "./server.js";

const ENV = ["TDAI_METADATA_SQLITE_BASE_DIR", "TDAI_METADATA_BACKEND", "DEVICE_LOGINS_ENABLED", "DEVICE_LOGIN_KEYS", "DEVICE_LOGIN_REDIS_URL"];
const saved: Record<string, string | undefined> = {};
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "gateway-skills-"));
  for (const key of ENV) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  process.env.TDAI_METADATA_SQLITE_BASE_DIR = path.join(dir, "metadata");
  process.env.DEVICE_LOGINS_ENABLED = "true";
  process.env.DEVICE_LOGIN_KEYS = `k1:${randomBytes(32).toString("base64")}`;
});
afterEach(() => {
  vi.unstubAllEnvs();
  for (const key of ENV) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  rmSync(dir, { recursive: true, force: true });
});

async function get(enabled: boolean) {
  const gateway = new TdaiGateway({
    deployMode: "standalone",
    instanceId: "default",
    server: { port: 0, host: "127.0.0.1" },
    data: { baseDir: dir },
    memory: { ...loadGatewayConfig().memory, skillSuggestions: { enabled } },
  });
  await gateway.start();
  try {
    const { port } = (gateway as unknown as { server: Server }).server.address() as AddressInfo;
    const res = await fetch(`http://127.0.0.1:${port}/v3/session-history/get`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer test", "x-tdai-service-id": "default" },
      body: JSON.stringify({ team_id: "team-1", user_id: "user-1", agent_id: "agent-1", session_id: "session-1" }),
    });
    return (await res.json()) as { code: number; data: Record<string, unknown> };
  } finally {
    await gateway.stop();
  }
}

describe("session history of a running gateway", () => {
  it("adds the tasks while skill suggestions are on", async () => {
    // The gateway reads the switch of the second capture file from the environment; only there may a new file get the tables.
    vi.stubEnv("CAPTURE_SESSIONS_FILE", "on");
    const answer = await get(true);
    expect(answer.code).toBe(0);
    expect(answer.data.skill_suggestions).toEqual({ started_at: expect.any(String), tools: [], run: null, tasks: [] });
  }, 30_000);

  it("answers without them while they are off", async () => {
    const answer = await get(false);
    expect(answer.code).toBe(0);
    expect(answer.data).not.toHaveProperty("skill_suggestions");
  }, 30_000);
});

describe("skill loads of a running gateway", () => {
  it("are off unless the setting turns them on", () => {
    expect(loadGatewayConfig().memory.skillLoads).toEqual({ enabled: false });
  });

  it("have their read route, which checks the key of the caller", async () => {
    // The gateway records loads only in the second capture file.
    vi.stubEnv("CAPTURE_SESSIONS_FILE", "on");
    const gateway = new TdaiGateway({
      deployMode: "standalone",
      instanceId: "default",
      server: { port: 0, host: "127.0.0.1" },
      data: { baseDir: dir },
      memory: { ...loadGatewayConfig().memory, skillLoads: { enabled: true } },
    });
    await gateway.start();
    try {
      const { port } = (gateway as unknown as { server: Server }).server.address() as AddressInfo;
      const res = await fetch(`http://127.0.0.1:${port}/v3/session-history/skill-loads/session`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer test", "x-tdai-service-id": "default" },
        body: JSON.stringify({ user_key: "no-such-key", team_id: "team-1", user_id: "user-1", session_id: "session-1" }),
      });
      expect(await res.json()).toMatchObject({ code: 401, message: "invalid_user_key" });
      expect((gateway as unknown as { deviceCaptureStore: { skillLoadsStartedAt(): number | null } }).deviceCaptureStore.skillLoadsStartedAt()).not.toBeNull();
    } finally {
      await gateway.stop();
    }
  }, 30_000);
});

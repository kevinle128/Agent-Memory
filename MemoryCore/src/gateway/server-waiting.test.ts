/** A new Core beside one that has the data: it listens, opens nothing and holds the requests until the lock is its own. */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { acquireDataLock, type DataLock } from "./data-lock.js";
import type { TdaiGateway } from "./server.js";
import { API_KEY, deviceUser, newGateway, portOf, startGateway, stubGatewayEnv } from "./server-lifecycle-test-support.js";
import { BLOCK_PRELOAD, folderState, freePort, openFilesOf, spawnCore, type CoreProcess } from "./server-process-test-support.js";

let dir: string;
const running: TdaiGateway[] = [];
const processes: CoreProcess[] = [];
const holders: DataLock[] = [];

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "core-waiting-"));
  stubGatewayEnv(dir);
  for (const level of ["debug", "info", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation(() => {});
});

afterEach(async () => {
  for (const h of holders.splice(0)) h.release();
  for (const p of processes.splice(0)) {
    p.kill("SIGKILL");
    await p.ended;
  }
  for (const g of running.splice(0)) await g.stop();
  rmSync(dir, { recursive: true, force: true });
});

/** A folder with data, made by a Core that has stopped since, and a device user of it. */
async function usedFolder() {
  const { gateway } = await startGateway(dir);
  const user = await deviceUser(gateway);
  await gateway.stop();
  return user;
}

const hold = async () => {
  const lock = (await acquireDataLock(dir))!;
  holders.push(lock);
  return () => void holders.splice(holders.indexOf(lock), 1)[0]?.release();
};

const spawn = async (preload: string[] = [], env: Record<string, string> = {}) => {
  const core = spawnCore(dir, await freePort(), {
    TDAI_GATEWAY_API_KEY: API_KEY,
    DEVICE_LOGINS_ENABLED: "true",
    DEVICE_LOGIN_KEYS: process.env.DEVICE_LOGIN_KEYS,
    ...env,
  }, preload);
  processes.push(core);
  return core;
};

interface Answer {
  status: number;
  retryAfter: string | undefined;
}

function send(port: number, route: string, { method = "POST", body = "{}", agent, headers = {} }: { method?: string; body?: string; agent?: http.Agent; headers?: Record<string, string> } = {}): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: "127.0.0.1", port, method, path: route, agent,
      headers: { authorization: `Bearer ${API_KEY}`, "x-tdai-service-id": "default", "content-type": "application/json", "content-length": Buffer.byteLength(method === "POST" ? body : ""), ...headers },
    });
    req.on("response", (res) => {
      res.resume();
      res.on("end", () => resolve({ status: res.statusCode ?? 0, retryAfter: res.headers["retry-after"] }));
    });
    req.on("error", reject);
    req.end(method === "POST" ? body : undefined);
  });
}

/** One request of each family of routes. */
const ROUTES = ["/v3/internal/meta/user/init-admin", "/v3/meta/team/list", "/v2/conversation/add", "/v3/session/add", "/v3/skill/listing", "/v3/analytics/overview", "/v3/task-source/list", "/v1/devices/status", "/v3/instance/destroy", "/recall"];

/** The device channel: resolves at the answer to the upgrade. */
function upgrade(port: number, device: { userKey: string; install: string }) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/devices/connect`, {
    headers: { "x-tdai-service-id": "default", "x-tdai-user-key": device.userKey, "x-tdai-install-id": device.install },
  });
  const answer = new Promise<number>((resolve, reject) => {
    ws.once("open", () => resolve(101));
    ws.once("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
    ws.once("error", reject);
  });
  return { ws, answer };
}

const settled = async (promise: Promise<unknown>) => {
  let done = false;
  void promise.then(() => (done = true), () => (done = true));
  await new Promise((r) => setTimeout(r, 500));
  return done;
};

describe("a Core that waits for the lock", () => {
  it("is ready, holds every request and upgrade, and has no file of the data open or changed", async () => {
    const user = await usedFolder();
    const release = await hold();
    const before = folderState(dir);
    const core = await spawn();
    expect(await core.ready()).toBe("waiting");
    expect((await send(core.port, "/health", { method: "GET" })).status).toBe(200);
    expect(openFilesOf(core.pid, dir)).toEqual(["core.lock.db"]);

    const requests = ROUTES.map((route) => send(core.port, route, { body: JSON.stringify({ username: "held-user" }) }));
    const device = upgrade(core.port, user);
    expect(await settled(Promise.race([...requests, device.answer]))).toBe(false);
    expect(openFilesOf(core.pid, dir)).toEqual(["core.lock.db"]);
    expect(folderState(dir)).toEqual(before);
    expect(await core.ready()).toBe("waiting");

    release();
    for (const answer of await Promise.all(requests)) expect(answer.status).not.toBe(503);
    expect(await device.answer).toBe(101);
    device.ws.close();
    expect(await core.ready()).toBe("open");
    expect(openFilesOf(core.pid, dir).length).toBeGreaterThan(1);
  }, 90_000);

  it("lets the held requests go in their order of arrival", async () => {
    const release = await hold();
    const gateway = newGateway(dir);
    running.push(gateway);
    const seen: string[] = [];
    const t = gateway as unknown as { handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> };
    const real = t.handleRequest.bind(gateway);
    t.handleRequest = (req, res) => {
      seen.push(req.url!);
      return real(req, res);
    };
    const started = gateway.start();
    await vi.waitFor(() => expect((gateway as unknown as { state: string }).state).toBe("waiting"), 30_000);
    const port = portOf(gateway);
    const routes = Array.from({ length: 8 }, (_, i) => `/v1/devices/status?n=${i}`);
    const answers: Promise<Answer>[] = [];
    for (const route of routes) {
      answers.push(send(port, route));
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(seen).toEqual([]);
    release();
    await started;
    for (const answer of await Promise.all(answers)) expect(answer.status).toBe(200);
    expect(seen).toEqual(routes);
  }, 60_000);

  it("answers what it holds with 503 when it is stopped before it had the lock", async () => {
    const user = await usedFolder();
    await hold();
    const core = await spawn();
    await core.ready();
    const request = send(core.port, "/v3/meta/team/list");
    const device = upgrade(core.port, user);
    expect(await settled(request)).toBe(false);
    core.kill("SIGTERM");
    expect(await request).toEqual({ status: 503, retryAfter: "1" });
    expect(await device.answer).toBe(503);
    expect(await core.ended).toBe(0);
    expect(openFilesOf(process.pid, dir)).toEqual(["core.lock.db"]);
  }, 90_000);
});

describe("a slow open", () => {
  it("refuses the held requests after 10 s, goes on opening and then serves", async () => {
    const gateway = newGateway(dir);
    running.push(gateway);
    const core = (gateway as unknown as { core: { initialize(): Promise<void> } }).core;
    const real = core.initialize.bind(core);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    core.initialize = async () => {
      await held;
      await real();
    };
    const started = gateway.start();
    await vi.waitFor(() => expect((gateway as unknown as { state: string }).state).toBe("opening"), 30_000);
    const port = portOf(gateway);
    const from = performance.now();
    expect(await send(port, "/v1/devices/status")).toEqual({ status: 503, retryAfter: "1" });
    expect(performance.now() - from).toBeGreaterThan(9_900);
    expect((await send(port, "/ready", { method: "GET" })).status).toBe(200);
    release();
    await started;
    expect((await send(port, "/v1/devices/status")).status).toBe(200);
  }, 60_000);

  it("ends with an error when a store cannot open, and the held requests get 503", async () => {
    await usedFolder();
    const release = await hold();
    writeFileSync(path.join(dir, "metadata", "tdai_metadata_default", "metadata.db"), "this is no database, ".repeat(500));
    const core = await spawn();
    await core.ready();
    const requests = Array.from({ length: 5 }, () => send(core.port, "/v3/meta/team/list", { body: JSON.stringify({ pad: "x".repeat(200_000) }) }));
    expect(await settled(Promise.race(requests))).toBe(false);
    release();
    for (const answer of await Promise.all(requests)) expect(answer.status).toBe(503);
    expect(await core.ended).toBe(1);
  }, 90_000);
});

describe("requests that are not read yet at the stop", () => {
  it("answers all that arrived while the event loop was busy, on new and on open connections", async () => {
    await usedFolder();
    const core = await spawn([BLOCK_PRELOAD]);
    await core.ready();
    {
      const agent = new http.Agent({ keepAlive: true, maxSockets: 10 });
      const results = (sends: Promise<Answer>[]) => Promise.all(sends.map((s) => s.then((a) => a.status, (e: NodeJS.ErrnoException) => e.code)));
      expect(await results(Array.from({ length: 10 }, () => send(core.port, "/v1/devices/status", { agent })))).toEqual(Array(10).fill(200));
      core.kill("SIGUSR2");
      await new Promise((r) => setTimeout(r, 300));
      const sends = [...Array(10)].map(() => send(core.port, "/v1/devices/status", { agent })).concat([...Array(10)].map(() => send(core.port, "/v1/devices/status")));
      const all = results(sends);
      await new Promise((r) => setTimeout(r, 300));
      core.kill("SIGTERM");
      expect(await all).toEqual(Array(20).fill(200));
      agent.destroy();
    }
    expect(await core.ended).toBe(0);
  }, 90_000);
});

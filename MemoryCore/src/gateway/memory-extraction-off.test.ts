import { DatabaseSync } from "node:sqlite";
import { createServer, type Server } from "node:http";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TaskPayload } from "../core/state/types.js";
import { batch, exchanges, mark } from "../device-capture/sessions-test-support.js";
import { API_KEY, channel, deviceUser, inside, portOf, stubGatewayEnv } from "./server-lifecycle-test-support.js";
import { LocalStateBackend } from "../core/state/local-backend.js";
import { TdaiGateway } from "./server.js";

const OWNER = { team_id: "team-a", agent_id: "agent-a", user_id: "user-a" };
const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllEnvs();
});

async function modelServer() {
  const state = { calls: 0 };
  const server: Server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      state.calls++;
      const content = body.includes("Zephyrine")
        ? JSON.stringify([{ scene_name: "shed", message_ids: [], memories: [{ content: "The user owns a kite.", type: "persona", priority: 50, source_message_ids: [], metadata: {} }] }])
        : "[]";
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "reply", object: "chat.completion", created: 0, model: "stub", choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  return { state, baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1` };
}

async function prepare(config: object = { memory: { extraction: { enabled: false }, skillSuggestions: { enabled: true } } }) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "memory-extraction-off-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const model = await modelServer();
  stubGatewayEnv(dir);
  await writeFile(path.join(dir, "gateway.json"), JSON.stringify(config));
  return { dir, model };
}

async function start(dir: string, baseUrl: string) {
  const gateway = new TdaiGateway({
    deployMode: "standalone",
    instanceId: "default",
    server: { port: 0, host: "127.0.0.1", apiKey: API_KEY },
    data: { baseDir: dir },
    llm: { baseUrl, apiKey: "test-key", model: "stub" },
  });
  cleanups.push(() => gateway.stop());
  await gateway.start();
  return gateway;
}

async function request(gateway: TdaiGateway, method: string, route: string, body?: object) {
  const res = await fetch(`http://127.0.0.1:${portOf(gateway)}${route}`, {
    method,
    headers: { authorization: `Bearer ${API_KEY}`, "x-tdai-service-id": "default", ...(body ? { "content-type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: await res.json() as Record<string, any> };
}

const add = (gateway: TdaiGateway, content: string, session = "session-kite") =>
  request(gateway, "POST", "/v2/conversation/add", { session_id: session, ...OWNER, messages: [{ role: "user", content }] });

describe("memory extraction disabled", () => {
  it("stores captured L0 and sends its notice without starting extraction", async () => {
    const { dir, model } = await prepare();
    const gateway = await start(dir, model.baseUrl);
    const device = await deviceUser(gateway);
    const socket = await channel(portOf(gateway), device);
    expect((await socket.capture(1, batch(exchanges(1), [mark("turn-1", 3)]))).status).toBe(200);
    await inside(gateway).deviceCapture.settle();
    const captureDb = inside(gateway).deviceCaptureStore.connection();
    const unsent = (captureDb.prepare("SELECT COUNT(*) AS n FROM device_capture_l1_outbox WHERE sent = 0").get() as { n: number }).n;
    const sent = (captureDb.prepare("SELECT COUNT(*) AS n FROM device_capture_l1_outbox WHERE sent = 1").get() as { n: number }).n;
    const vectorDb = new DatabaseSync(path.join(dir, "vectors.db"), { readOnly: true });
    try {
      const l0 = (vectorDb.prepare("SELECT COUNT(*) AS n FROM l0_conversations").get() as { n: number }).n;
      expect(l0).toBeGreaterThan(0);
    } finally {
      vectorDb.close();
    }
    expect(sent).toBeGreaterThan(0);
    expect(unsent).toBe(0);
  });

  it("returns the same existing memory with extraction off", async () => {
    const { dir, model } = await prepare({ memory: { pipeline: { enableWarmup: false } } });
    const enabled = await start(dir, model.baseUrl);
    for (let i = 0; i < 5; i++) expect((await add(enabled, "Zephyrine is in the shed.")).status).toBe(200);
    await vi.waitFor(async () => {
      const recall = (await request(enabled, "POST", "/v2/atomic/query", OWNER)).body;
      expect(recall.data.total).toBeGreaterThan(0);
    }, { timeout: 10_000 });
    const enabledRecall = (await request(enabled, "POST", "/v2/atomic/query", OWNER)).body;
    expect(enabledRecall.data.total).toBeGreaterThan(0);
    await enabled.stop();
    await writeFile(path.join(dir, "gateway.json"), JSON.stringify({ memory: { extraction: { enabled: false } } }));
    const off = await start(dir, model.baseUrl);
    const offRecall = (await request(off, "POST", "/v2/atomic/query", OWNER)).body;
    expect(offRecall.data.items.map((item: { content: string }) => item.content)).toEqual(enabledRecall.data.items.map((item: { content: string }) => item.content));
  });

  it("returns 503 for persona regeneration and keeps health metrics available", async () => {
    const { dir, model } = await prepare();
    const gateway = await start(dir, model.baseUrl);
    const persona = await request(gateway, "POST", "/v3/persona/regenerate", { team_id: "team-a", agent_id: "agent-a", reason: "disabled" });
    const health = await request(gateway, "GET", "/health");
    expect(persona.status).toBe(503);
    expect(model.state.calls).toBe(0);
    expect(health.status).toBe(200);
    expect(health.body.services.pipelineWorker).toBeTruthy();
  });

  it("ends queued extraction tasks and due timers without a model call", async () => {
    const { dir, model } = await prepare();
    const gateway = await start(dir, model.baseUrl);
    const backend = (inside(gateway) as unknown as { stateBackend: LocalStateBackend }).stateBackend;
    const task = (type: TaskPayload["type"], id: string): TaskPayload => ({ id, type, instanceId: "default", sessionId: "session-off", priority: 0, createdAt: Date.now(), data: { instanceId: "default" } });
    for (const type of ["L1", "L2", "L3", "flush"] as const) await backend.enqueueTask(task(type, `manual-${type}`));
    await backend.setTimer("default", "session-off:L1_idle", Date.now() - 1);
    await vi.waitFor(async () => expect(backend.getSnapshot()).toMatchObject({ queue: 0, pending: 0, timers: 0 }), { timeout: 10_000, interval: 100 });
    expect(model.state.calls).toBe(0);
  });

  it("rejects seed before creating an output folder", async () => {
    const { dir, model } = await prepare();
    const gateway = await start(dir, model.baseUrl);
    const result = await request(gateway, "POST", "/seed", { data: { sessions: [] } });
    expect(result.status).toBe(503);
    expect(model.state.calls).toBe(0);
    expect((await readdir(dir)).filter((name) => name.startsWith("seed-"))).toEqual([]);
  });

  it("starts skill search and judge while memory extraction is off", async () => {
    const { dir, model } = await prepare();
    vi.stubEnv("CAPTURE_SESSIONS_FILE", "on");
    const gateway = await start(dir, model.baseUrl);
    const internals = gateway as unknown as { skillSuggestions: unknown; skillJudge: unknown };
    expect(internals.skillSuggestions).not.toBeNull();
    expect(internals.skillJudge).not.toBeNull();
  });
});

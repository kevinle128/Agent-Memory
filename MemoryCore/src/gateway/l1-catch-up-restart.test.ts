/** A memory extraction that failed or still waited, and a scene run that was lost, run after a restart of Core without a new message. */

import { readFile, writeFile, mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resetProviderPauses } from "../core/report/provider-pause.js";
import { LocalStateBackend } from "../core/state/local-backend.js";
import { SqliteMetadataStore } from "../metadata/store/sqlite-adapter.js";
import type { PipelineWorker } from "../services/pipeline-worker.js";
import { API_KEY, portOf, stubGatewayEnv } from "./server-lifecycle-test-support.js";
import { TdaiGateway } from "./server.js";

const SESSION = "session-kite";
/** Only the stored message holds this word, so a call that carries it reads that message. */
const MARKER = "Zephyrine";
const LATER_MARKER = "Quillon";
const OWNER = { team_id: "team-a", agent_id: "agent-a", user_id: "user-a" };
const HOUR_MS = 3_600_000;

const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.useRealTimers();
  resetProviderPauses();
});

/** A local model: it refuses with 429 while `refusing`, else it returns one memory for the newest stored message it reads. */
async function stubModel() {
  const state = { refusing: true, extractionCalls: 0, running: 0, mostRunning: 0, hold: Promise.resolve(), sceneCalls: 0, refusingScenes: false };
  const server: Server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", async () => {
      // A later run reads the first message too, as background.
      const read = [LATER_MARKER, MARKER].find((marker) => body.includes(marker));
      if (read) state.extractionCalls++;
      // A scene run has file tools and reads stored memories, not stored messages.
      const scene = body.includes('"tools"') && body.includes("The user owns a ");
      if (scene) state.sceneCalls++;
      if (scene && state.refusingScenes) {
        // A reset time pauses the whole model, as a used-up quota does.
        res.writeHead(503, { "content-type": "application/json", "retry-after-ms": "0" });
        res.end(JSON.stringify({ error: { message: "Unavailable (reset after 1m)" } }));
        return;
      }
      if (state.refusing) {
        // No wait for the retries of the SDK, and no pause of the whole model.
        res.writeHead(429, { "content-type": "application/json", "retry-after-ms": "0" });
        res.end(JSON.stringify({ error: { message: "rate limit" } }));
        return;
      }
      if (read) {
        state.mostRunning = Math.max(state.mostRunning, ++state.running);
        await state.hold;
        state.running--;
      }
      const memory = { content: read === MARKER ? "The user owns a kite." : "The user owns a canoe.", type: "persona", priority: 50, source_message_ids: [], metadata: {} };
      const content = read ? JSON.stringify([{ scene_name: "shed", message_ids: [], memories: [memory] }]) : "[]";
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        id: "reply", object: "chat.completion", created: 0, model: "stub-model",
        choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  return { state, baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1` };
}

async function startCore(dir: string, baseUrl: string) {
  const gateway = new TdaiGateway({
    deployMode: "standalone",
    instanceId: "default",
    server: { port: 0, host: "127.0.0.1", apiKey: API_KEY },
    data: { baseDir: dir },
    llm: { baseUrl, apiKey: "test-key", model: "stub-model" },
  });
  cleanups.push(() => gateway.stop());
  await gateway.start();
  return gateway;
}

async function post(gateway: TdaiGateway, route: string, body: object) {
  const res = await fetch(`http://127.0.0.1:${portOf(gateway)}${route}`, {
    method: "POST",
    headers: { authorization: `Bearer ${API_KEY}`, "x-tdai-service-id": "default", "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as { data: { total: number; items: Array<{ content: string }> } };
}

const addMessage = (gateway: TdaiGateway, content: string, session = SESSION) =>
  post(gateway, "/v2/conversation/add", { session_id: session, ...OWNER, messages: [{ role: "user", content }] });

/** With no warm-up, one message stays below the threshold: only an idle timer in memory holds it. */
const withoutWarmUp = (dir: string) =>
  writeFile(path.join(dir, "gateway.json"), JSON.stringify({ memory: { pipeline: { enableWarmup: false } } }));

const extractionOff = (dir: string) =>
  writeFile(path.join(dir, "gateway.json"), JSON.stringify({ memory: { pipeline: { enableWarmup: false }, extraction: { enabled: false } } }));

/** An empty data folder, a local model and the environment of a Core that uses both. */
async function prepare() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "l1-catch-up-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const model = await stubModel();
  stubGatewayEnv(dir);
  process.env.TDAI_METADATA_SQLITE_BASE_DIR = path.join(dir, "metadata");
  const metadataDir = path.join(dir, "metadata", "tdai_metadata_default");
  await (await import("node:fs/promises")).mkdir(metadataDir, { recursive: true });
  const metadata = new SqliteMetadataStore(path.join(metadataDir, "metadata.db"));
  await metadata.init();
  const owner = await metadata.createUser({ user_id: OWNER.user_id, username: OWNER.user_id, external_id: OWNER.user_id, auth_provider: "local", user_type: "system_admin" });
  await metadata.createTeam({ team_id: OWNER.team_id, name: OWNER.team_id, owner_user_id: owner.user_id });
  await metadata.upsertTeamMemoryExtraction({ team_id: OWNER.team_id, mode: "all", user_ids: [] });
  await metadata.close();
  vi.stubEnv("TDAI_LLM_BASE_URL", model.baseUrl);
  vi.stubEnv("TDAI_LLM_API_KEY", "test-key");
  vi.stubEnv("TDAI_LLM_MODEL", "stub-model");
  return { dir, model };
}

/** A new Core on the same folder. Only the repeating timers are fake: the worker and the server run in real time. */
async function restart(dir: string, baseUrl: string) {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const gateway = await startCore(dir, baseUrl);
  const memories = async () => (await post(gateway, "/v2/atomic/query", OWNER)).data;
  return { gateway, memories };
}

/** A message gets a 429, Core stops, the failure gets old, and a new Core starts on the same folder. */
async function restartWithOpenFailure() {
  const { dir, model } = await prepare();

  const checkpointFile = path.join(dir, ".metadata", "checkpoint.json");
  const readCheckpoint = async () => JSON.parse(await readFile(checkpointFile, "utf-8"));
  const openFailure = async () => (await readCheckpoint()).runner_states?.[SESSION]?.l1_failure;

  const first = await startCore(dir, model.baseUrl);
  await addMessage(first, `I keep a blue kite named ${MARKER} in the shed.`);
  await vi.waitFor(async () => expect(await openFailure()).toBeTruthy(), { timeout: 30_000, interval: 100 });
  await first.stop();

  // The failure is now two hours old, so its wait of one hour has ended.
  const checkpoint = await readCheckpoint();
  const failure = checkpoint.runner_states[SESSION].l1_failure;
  failure.first_at = failure.last_at = Date.now() - 2 * HOUR_MS;
  await writeFile(checkpointFile, JSON.stringify(checkpoint));
  // A new process has no memory of the 429, which would hold back old work.
  resetProviderPauses();
  model.state.refusing = false;
  model.state.extractionCalls = 0;

  const { gateway: second, memories } = await restart(dir, model.baseUrl);
  return { model: model.state, second, openFailure, memories };
}

describe("open extraction failure after a restart", () => {
  it("is tried again without a new message", async () => {
    const { model, openFailure, memories } = await restartWithOpenFailure();
    await vi.advanceTimersByTimeAsync(60_000);

    await vi.waitFor(() => expect(model.extractionCalls).toBe(1), { timeout: 10_000 });
    await vi.waitFor(async () => expect(await openFailure()).toBeNull(), { timeout: 10_000 });
    expect((await memories()).total).toBe(1);
  });

  it("does not overlap a run for a new message of the same session, and each memory is stored once", async () => {
    const { model, second, memories } = await restartWithOpenFailure();
    let release!: () => void;
    model.hold = new Promise((resolve) => { release = resolve; });
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(model.running).toBe(1), { timeout: 10_000 });

    await addMessage(second, `I also keep a canoe named ${LATER_MARKER} there.`);
    // Time for a second worker to reach the model, if the lock let it.
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect(model.extractionCalls).toBe(1);
    release();

    await vi.waitFor(async () => expect((await memories()).total).toBe(2), { timeout: 30_000, interval: 200 });
    expect(model.extractionCalls).toBe(2);
    expect(model.mostRunning).toBe(1);
    const texts = (await memories()).items.map((item) => item.content).sort();
    expect(texts).toEqual(["The user owns a canoe.", "The user owns a kite."]);
  });

  it("does no extraction work when extraction is disabled", async () => {
    const { dir, model } = await prepare();
    const checkpointFile = path.join(dir, ".metadata", "checkpoint.json");
    const first = await startCore(dir, model.baseUrl);
    await addMessage(first, `I keep a blue kite named ${MARKER} in the shed.`);
    await vi.waitFor(async () => {
      const checkpoint = JSON.parse(await readFile(checkpointFile, "utf-8"));
      expect(checkpoint.runner_states?.[SESSION]?.l1_failure).toBeTruthy();
    }, { timeout: 30_000, interval: 100 });
    // Keep a separate unread session and an existing memory whose scene timer has not run.
    model.state.refusing = false;
    for (let i = 0; i < 5; i++) await addMessage(first, `I keep a blue kite named ${MARKER} in the shed.`, "session-memory");
    await vi.waitFor(async () => expect((await post(first, "/v2/atomic/query", OWNER)).data.total).toBe(1), { timeout: 10_000 });
    await first.stop();

    await extractionOff(dir);
    model.state.refusing = false;
    model.state.extractionCalls = 0;
    const enqueue = vi.spyOn(LocalStateBackend.prototype, "enqueueTask");
    cleanups.push(() => enqueue.mockRestore());
    const { gateway } = await restart(dir, model.baseUrl);
    await vi.advanceTimersByTimeAsync(60_000);
    for (let i = 0; i < 5; i++) await addMessage(gateway, `I keep a canoe named ${LATER_MARKER} there.`, "session-unread");
    await new Promise((resolve) => setTimeout(resolve, 1_000));

    expect(model.state.extractionCalls).toBe(0);
    expect(enqueue.mock.calls.filter(([task]) => ["L1", "L2", "L3", "flush"].includes(task.type))).toHaveLength(0);
  });
});

describe("session with an unread message at a restart", () => {
  it("is read without a new message", async () => {
    const { dir, model } = await prepare();
    await withoutWarmUp(dir);
    model.state.refusing = false;
    const first = await startCore(dir, model.baseUrl);
    await addMessage(first, `I keep a blue kite named ${MARKER} in the shed.`);
    await first.stop();
    expect(model.state.extractionCalls).toBe(0);

    const { memories } = await restart(dir, model.baseUrl);
    await vi.advanceTimersByTimeAsync(60_000);

    await vi.waitFor(() => expect(model.state.extractionCalls).toBe(1), { timeout: 10_000 });
    await vi.waitFor(async () => expect((await memories()).total).toBe(1), { timeout: 10_000 });
  });

  it("causes no model call when a new message ran it first", async () => {
    const { dir, model } = await prepare();
    await withoutWarmUp(dir);
    model.state.refusing = false;
    const first = await startCore(dir, model.baseUrl);
    await addMessage(first, `I keep a blue kite named ${MARKER} in the shed.`);
    await addMessage(first, `I keep a canoe named ${LATER_MARKER} there.`, "session-canoe");
    await first.stop();

    // With the warm-up, the next message of a session starts its run at once.
    await writeFile(path.join(dir, "gateway.json"), "{}");
    const enqueue = vi.spyOn(LocalStateBackend.prototype, "enqueueTask");
    const startedByLoop = () => enqueue.mock.calls.flatMap(([t]) => (t.data?.triggeredBy === "l1_catch_up" ? [t.sessionId] : []));
    const { gateway, memories } = await restart(dir, model.baseUrl);
    const idle = () => vi.waitFor(
      () => expect((gateway as unknown as { stateBackend: LocalStateBackend }).stateBackend.getSnapshot()).toMatchObject({ queue: 0, pending: 0 }),
      { timeout: 10_000 },
    );

    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(async () => expect((await memories()).total).toBe(1), { timeout: 10_000 });
    await addMessage(gateway, `The ${LATER_MARKER} canoe is red.`, "session-canoe");
    await vi.waitFor(async () => expect((await memories()).total).toBe(2), { timeout: 10_000 });
    await idle();
    expect(model.state.extractionCalls).toBe(2);

    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(startedByLoop()).toEqual([SESSION, "session-canoe"]), { timeout: 10_000 });
    await idle();
    expect(model.state.extractionCalls).toBe(2);
  });
});

describe("session with an unread message on a Core that works", () => {
  it("is read while the model call of a new session does not end", async () => {
    const { dir, model } = await prepare();
    await withoutWarmUp(dir);
    model.state.refusing = false;
    const first = await startCore(dir, model.baseUrl);
    await addMessage(first, `I keep a blue kite named ${MARKER} in the shed.`);
    await first.stop();

    // With the warm-up, the first message of the new session starts its run at once.
    await writeFile(path.join(dir, "gateway.json"), "{}");
    const { gateway, memories } = await restart(dir, model.baseUrl);
    let release!: () => void;
    model.state.hold = new Promise((resolve) => { release = resolve; });
    cleanups.push(() => release());
    await addMessage(gateway, `I keep a canoe named ${LATER_MARKER} there.`, "session-canoe");
    await vi.waitFor(() => expect(model.state.running).toBe(1), { timeout: 10_000 });
    // Only the call of the new session waits.
    model.state.hold = Promise.resolve();
    model.state.extractionCalls = 0;

    await vi.advanceTimersByTimeAsync(60_000);

    await vi.waitFor(() => expect(model.state.extractionCalls).toBe(1), { timeout: 10_000 });
    await vi.waitFor(async () => expect((await memories()).items.map((item) => item.content)).toEqual(["The user owns a kite."]), { timeout: 10_000 });
    expect(model.state.running).toBe(1);
  });
});

/** How long a good extraction waits for its scene run. The wait is only in memory, so a stop drops the run. */
const sceneDelay = (dir: string, seconds: number) =>
  writeFile(path.join(dir, "gateway.json"), JSON.stringify({ memory: { pipeline: { l2DelayAfterL1Seconds: seconds } } }));

const snapshotOf = (gateway: TdaiGateway) => (gateway as unknown as { stateBackend: LocalStateBackend }).stateBackend.getSnapshot();
const parkedIn = (gateway: TdaiGateway) => (gateway as unknown as { pipelineWorker: PipelineWorker }).pipelineWorker.getMetrics().parkedTasks;

/** A first Core that extracts one memory from one message. */
async function extractOnce(sceneDelaySeconds: number, refusingScenes: boolean) {
  const { dir, model } = await prepare();
  await sceneDelay(dir, sceneDelaySeconds);
  model.state.refusing = false;
  model.state.refusingScenes = refusingScenes;
  const first = await startCore(dir, model.baseUrl);
  await addMessage(first, `I keep a blue kite named ${MARKER} in the shed.`);
  await vi.waitFor(async () => expect((await post(first, "/v2/atomic/query", OWNER)).data.total).toBe(1), { timeout: 10_000 });
  return { dir, model, first };
}

describe("scene run that a restart drops", () => {
  it("runs without a new message when the stop came before its timer", async () => {
    const { dir, model, first } = await extractOnce(600, false);
    await vi.waitFor(() => expect(snapshotOf(first)).toMatchObject({ queue: 0, pending: 0 }), { timeout: 10_000 });
    await first.stop();
    expect(model.state.sceneCalls).toBe(0);

    await restart(dir, model.baseUrl);
    await vi.advanceTimersByTimeAsync(60_000);

    await vi.waitFor(() => expect(model.state.sceneCalls).toBe(1), { timeout: 10_000 });
  });

  it("runs without a new message when it was parked for a paused model", async () => {
    const { dir, model, first } = await extractOnce(1, true);
    await vi.waitFor(() => expect(parkedIn(first)).toBe(1), { timeout: 30_000, interval: 100 });
    await first.stop();
    // A new process has no pause.
    resetProviderPauses();
    model.state.refusingScenes = false;
    model.state.sceneCalls = 0;
    const enqueue = vi.spyOn(LocalStateBackend.prototype, "enqueueTask");
    enqueue.mockClear();
    cleanups.push(() => enqueue.mockRestore());

    await restart(dir, model.baseUrl);
    await vi.advanceTimersByTimeAsync(60_000);

    await vi.waitFor(() => expect(model.state.sceneCalls).toBe(1), { timeout: 10_000 });
    // The 503 is not a failure of the scene work: no good run ended after it, so the run has all its tries.
    // Only the scene task: the persona task that follows it gets a copy of its data.
    const scene = enqueue.mock.calls.flatMap(([t]) => (t.type === "L2" && t.data?.triggeredBy === "l1_catch_up" ? [t] : []));
    expect(scene.map((t) => t.data?.retryCount)).toEqual([1]);
  });
});

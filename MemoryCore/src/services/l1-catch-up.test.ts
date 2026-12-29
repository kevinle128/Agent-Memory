/**
 * The catch-up loop starts open L1 failures again: only when the pipeline is idle, the oldest first, after a wait that
 * grows with the age of the failure, and once for each stored failure and start.
 */

import fs from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StandaloneLLMRunner } from "../adapters/standalone/llm-runner.js";
import { maxProviderPauseRemainingMs, pauseProvider, resetProviderPauses } from "../core/report/provider-pause.js";
import { LocalStateBackend } from "../core/state/local-backend.js";
import type { TaskPayload } from "../core/state/types.js";
import { StorageAdapter } from "../core/storage/adapter.js";
import { LocalStorageBackend } from "../core/storage/local-backend.js";
import { StoragePaths } from "../core/storage/types.js";
import type { IMemoryStore } from "../core/store/types.js";
import type { LLMRunner } from "../core/types.js";
import { createL1Runner } from "../utils/pipeline-factory.js";
import { L1CatchUp } from "./l1-catch-up.js";
import { buildAgentPipelineLockKey, PipelineWorker, type PipelineWorkerConfig, type TaskExecutor } from "./pipeline-worker.js";
import { WorkerPermitPool } from "./worker-permit-pool.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const quietLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  resetProviderPauses();
  vi.useRealTimers();
});

/** A stored failure whose last try was `ago` ms before now, `age` ms after the first one. */
function failure(ago: number, age = 0, reason = "llm_error: status=429", det = 0) {
  const last = Date.now() - ago;
  return {
    group_key: "m-0", failure_class: det ? "deterministic" : "transient", reason,
    det_attempts: det, transient_streak: det ? 0 : 1, first_at: last - age, last_at: last,
  };
}

/** A backend, a checkpoint with the given failures and an L0 store with one message for each session in `rows`. */
async function setup(failures: Record<string, ReturnType<typeof failure>>, rows = Object.keys(failures)) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "l1-catch-up-unit-"));
  cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
  const storage = new StorageAdapter(new LocalStorageBackend(dir));
  const states = Object.fromEntries(Object.entries(failures).map(([id, l1_failure]) => [id, { l1_failure }]));
  await storage.writeFile(StoragePaths.checkpoint, JSON.stringify({ runner_states: states }));

  const store = {
    isDegraded: () => false,
    queryL0GroupedBySessionId: async (sessionId: string, after?: number) => {
      if (!rows.includes(sessionId) || (after ?? 0) >= 1_000) return [];
      const message = { id: "m-0", role: "user", content: "I keep a kite in the shed.", timestamp: 1_000, recordedAtMs: 1_000 };
      return [{ sessionId, teamId: "team-a", userId: "user-a", agentId: "agent-a", messages: [message] }];
    },
  } as unknown as IMemoryStore;

  const backend = new LocalStateBackend();
  cleanups.push(() => backend.destroy());
  const enqueue = vi.spyOn(backend, "enqueueTask");
  const newLoop = () => new L1CatchUp({
    backend, instanceId: "inst-a", resolveStorage: async () => storage, resolveStore: async () => store, logger: quietLogger,
  });
  /** Sessions of the tasks that the loop enqueued, in order. */
  const started = () => enqueue.mock.calls.filter(([t]) => t.data?.triggeredBy === "l1_catch_up").map(([t]) => t.sessionId);
  /** Takes the next task and ends it, as a worker that changes nothing in the checkpoint. */
  const finishTask = async () => backend.ackTask((await backend.consumeTask("test-worker"))!._msgId!);
  return { dir, storage, store, backend, enqueue, loop: newLoop(), newLoop, started, finishTask };
}

function startWorker(
  backend: LocalStateBackend,
  executeL1: TaskExecutor["executeL1"],
  config: PipelineWorkerConfig = {},
  executeL2: TaskExecutor["executeL2"] = async () => {},
) {
  const worker = new PipelineWorker(backend, { executeL1, executeL2, executeL3: async () => {} }, { concurrency: 2, pollIntervalMs: 10, ...config }, quietLogger);
  cleanups.push(() => worker.stop());
  void worker.start();
  return worker;
}

/** A run that waits until `release` is called. */
function held() {
  let release!: () => void;
  const until = new Promise<void>((resolve) => { release = resolve; });
  cleanups.push(() => release());
  return { release, run: () => until };
}

function otherTask(sessionId = "busy-session"): TaskPayload {
  return {
    id: `L1-${sessionId}`, type: "L1", instanceId: "inst-a", sessionId, teamId: "team-a", agentId: "agent-a",
    priority: 0, data: { instanceId: "inst-a" }, createdAt: Date.now(),
  };
}

const idle = (backend: LocalStateBackend) => vi.waitFor(() => expect(backend.getSnapshot()).toMatchObject({ queue: 0, pending: 0 }));
const taken = (backend: LocalStateBackend) => vi.waitFor(() => expect(backend.getSnapshot()).toMatchObject({ queue: 0, pending: 1 }));

describe("L1CatchUp when the pipeline is not idle", () => {
  async function expectNoStartThenStart(t: Awaited<ReturnType<typeof setup>>, becomeIdle: () => unknown) {
    await t.loop.tick();
    expect(t.started()).toEqual([]);
    await becomeIdle();
    await idle(t.backend);
    await t.loop.tick();
    expect(t.started()).toEqual(["s-1"]);
  }

  it("waits while a task waits in the queue", async () => {
    const t = await setup({ "s-1": failure(2 * HOUR) });
    await t.backend.enqueueTask(otherTask());
    await expectNoStartThenStart(t, t.finishTask);
  });

  it("waits while a task runs", async () => {
    const t = await setup({ "s-1": failure(2 * HOUR) });
    const gate = held();
    startWorker(t.backend, gate.run);
    await t.backend.enqueueTask(otherTask());
    await taken(t.backend);
    await expectNoStartThenStart(t, gate.release);
  });

  it("waits while a task is parked on a lock", async () => {
    const t = await setup({ "s-1": failure(2 * HOUR) });
    const lock = `${buildAgentPipelineLockKey("inst-a", "team-a", "agent-a")}:s:busy-session`;
    await t.backend.acquireLock(lock, "another-owner", HOUR);
    const worker = startWorker(t.backend, async () => {});
    await t.backend.enqueueTask(otherTask());
    await vi.waitFor(() => expect(worker.getMetrics().parkedTasks).toBe(1));
    await expectNoStartThenStart(t, () => t.backend.releaseLock(lock, "another-owner"));
  });

  it("waits while a task waits for a permit", async () => {
    const t = await setup({ "s-1": failure(2 * HOUR) });
    const permits = new WorkerPermitPool(1);
    await permits.acquire();
    startWorker(t.backend, async () => {}, { permitPool: permits });
    await t.backend.enqueueTask(otherTask());
    await taken(t.backend);
    await expectNoStartThenStart(t, () => permits.release());
  });

  it("waits while the model is paused", async () => {
    const t = await setup({ "s-1": failure(2 * HOUR) });
    pauseProvider("http://model.invalid", "stub-model", 60_000);
    await expectNoStartThenStart(t, () => resetProviderPauses());
  });

  it.each([
    ["a task arrives", (t: Awaited<ReturnType<typeof setup>>) => t.backend.enqueueTask(otherTask()),
      (t: Awaited<ReturnType<typeof setup>>) => t.finishTask()],
    ["a pause starts", () => pauseProvider("http://model.invalid", "stub-model", 60_000), () => resetProviderPauses()],
  ])("starts nothing when %s during the reads, and starts the same session when idle again", async (_name, arrive, end) => {
    const t = await setup({ "s-1": failure(2 * HOUR) });
    const read = t.store.queryL0GroupedBySessionId;
    vi.spyOn(t.store, "queryL0GroupedBySessionId").mockImplementationOnce(async (...args) => {
      await arrive(t);
      return read(...args);
    });
    await expectNoStartThenStart(t, () => end(t));
  });
});

describe("L1CatchUp order and waits", () => {
  it("starts the oldest last try first, and the next one only after it ended", async () => {
    const t = await setup({ "s-newer": failure(2 * HOUR), "s-oldest": failure(5 * HOUR) });
    const gate = held();
    startWorker(t.backend, gate.run);
    await t.loop.tick();
    await taken(t.backend);
    await t.loop.tick();
    expect(t.started()).toEqual(["s-oldest"]);
    gate.release();
    await idle(t.backend);
    await t.loop.tick();
    expect(t.started()).toEqual(["s-oldest", "s-newer"]);
    expect(t.enqueue.mock.calls[0]![0]).toMatchObject({
      type: "L1", instanceId: "inst-a", teamId: "team-a", agentId: "agent-a",
      data: { instanceId: "inst-a", teamId: "team-a", agentId: "agent-a" },
    });
  });

  it("does not try 5 minutes after a failed try; it tries when the wait of one hour ends", async () => {
    const t = await setup({ "s-1": failure(5 * 60_000) });
    await t.loop.tick();
    expect(t.started()).toEqual([]);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 55 * 60_000);
    await t.loop.tick();
    expect(t.started()).toEqual(["s-1"]);
  });

  it.each([
    "llm_error: status=402",
    "llm_error: status=429",
    "llm_error: status=503",
    "llm_error: status=401",
    "llm_error: network: fetch failed",
    "llm_error: LLM provider paused for model stub-model: quota resets in 60s; call skipped",
  ])("limits the wait to 24 hours for %s", async (reason) => {
    const t = await setup({ "s-1": failure(2 * DAY, 8 * DAY, reason) });
    await t.loop.tick();
    expect(t.started()).toEqual(["s-1"]);
  });

  it.each(["llm_error: TimeoutError", "llm_error: status=400", "llm_error: status=408", "exception: database is locked", "no_json"])(
    "lets the wait grow without a limit for %s",
    async (reason) => {
      const early = await setup({ "s-1": failure(2 * DAY, 8 * DAY, reason) });
      await early.loop.tick();
      expect(early.started()).toEqual([]);
      const due = await setup({ "s-1": failure(8 * DAY, 8 * DAY, reason) });
      await due.loop.tick();
      expect(due.started()).toEqual(["s-1"]);
    },
  );

  it("does not start a stored failure again until the next start", async () => {
    const t = await setup({ "s-1": failure(2 * HOUR) });
    await t.loop.tick();
    await t.finishTask();
    await t.loop.tick();
    expect(t.started()).toEqual(["s-1"]);
    await t.newLoop().tick();
    expect(t.started()).toEqual(["s-1", "s-1"]);
  });

  it("gives the next session its turn when a session has no stored messages", async () => {
    const t = await setup({ "s-empty": failure(5 * HOUR), "s-1": failure(2 * HOUR) }, ["s-1"]);
    await t.loop.tick();
    await t.loop.tick();
    expect(t.started()).toEqual(["s-1"]);
  });
});

/** A worker that runs the real L1 runner with the given model. */
function startL1Worker(t: Awaited<ReturnType<typeof setup>>, llmRunner: LLMRunner) {
  const run = createL1Runner({
    pluginDataDir: t.dir, storage: t.storage, vectorStore: t.store, embeddingService: undefined, openclawConfig: undefined,
    cfg: { extraction: { enableDedup: false, maxMemoriesPerSession: 10, promptMode: "chat" }, embedding: {} } as never,
    llmRunner, logger: quietLogger,
  });
  // A topic run fails, as a call does while the model is paused.
  const topic = async () => { throw new Error("call skipped"); };
  return startWorker(t.backend, async (task) => { await run({ sessionKey: task.sessionId }); }, {}, topic);
}

const storedFailure = async (t: Awaited<ReturnType<typeof setup>>, sessionId: string) =>
  JSON.parse((await t.storage.readFile(StoragePaths.checkpoint))!).runner_states[sessionId].l1_failure;

/** A local model endpoint: it refuses with `reply.status`, or answers with no memory when the status is 200. */
async function stubModel(status: number, message = "refused") {
  const reply = { status, message, calls: 0 };
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      reply.calls++;
      // No wait for the retries of the SDK.
      res.writeHead(reply.status, { "content-type": "application/json", "retry-after-ms": "0" });
      res.end(JSON.stringify(reply.status === 200
        ? { id: "r", object: "chat.completion", created: 0, model: "stub-model", choices: [{ index: 0, message: { role: "assistant", content: "[]" }, finish_reason: "stop" }] }
        : { error: { message: reply.message } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  const llmRunner = new StandaloneLLMRunner({ config: { baseUrl, apiKey: "test-key", model: "stub-model" } as never });
  return { reply, llmRunner };
}

/** Moves the clock only: the pause and the waits end, the real timers go on. */
function advanceClock(ms: number) {
  if (!vi.isFakeTimers()) vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.now() + ms);
}

describe("L1CatchUp with a provider that refuses", () => {
  it("makes one call for a 402, then starts no session until the pause ends", async () => {
    const t = await setup({ "s-first": failure(5 * HOUR), "s-second": failure(2 * HOUR) });
    const model = await stubModel(402);
    startL1Worker(t, model.llmRunner);

    await t.loop.tick();
    await vi.waitFor(async () => expect((await storedFailure(t, "s-first")).reason).toBe("llm_error: status=402"));
    await idle(t.backend);
    await t.loop.tick();
    expect(t.started()).toEqual(["s-first"]);
    expect(model.reply.calls).toBe(1);

    model.reply.status = 200;
    advanceClock(15 * 60_000 + 1);
    await t.loop.tick();
    expect(t.started()).toEqual(["s-first", "s-second"]);
    await vi.waitFor(async () => expect(await storedFailure(t, "s-second")).toBeNull());
  });

  it("starts one session between two pauses for a 503 with a short reset, and waits while a topic task is parked", async () => {
    const old = () => failure(2 * DAY, 8 * DAY, "llm_error: status=503");
    const t = await setup({ "s-first": old(), "s-second": { ...old(), last_at: Date.now() - DAY - HOUR } });
    const model = await stubModel(503, "Unavailable (reset after 1m)");
    const worker = startL1Worker(t, model.llmRunner);
    const startOne = async () => {
      await t.loop.tick();
      await idle(t.backend);
      await t.loop.tick();
    };

    await startOne();
    expect(t.started()).toEqual(["s-first"]);
    expect(maxProviderPauseRemainingMs()).toBeGreaterThan(0);
    advanceClock(61_000);
    await startOne();
    expect(t.started()).toEqual(["s-first", "s-second"]);

    // The stored 503 failures are many days old, yet they are due again after 24 hours.
    advanceClock(DAY - HOUR);
    await t.loop.tick();
    expect(t.started()).toHaveLength(2);
    advanceClock(HOUR);
    await startOne();
    expect(t.started()).toEqual(["s-first", "s-second", "s-first"]);

    // A topic task that fails during the pause stays parked, so the loop waits after the pause too.
    await t.backend.enqueueTask({ ...otherTask(), id: "L2-topic", type: "L2" });
    await vi.waitFor(() => expect(worker.getMetrics().parkedTasks).toBe(1));
    advanceClock(61_000);
    expect(maxProviderPauseRemainingMs()).toBe(0);
    expect(worker.getMetrics().parkedTasks).toBe(1);
    await t.loop.tick();
    expect(t.started()).toHaveLength(3);
  });
});

describe("L1CatchUp with the L1 runner", () => {
  it("tries a deterministic failure of 2 attempts, which then goes to quarantine", async () => {
    const t = await setup({ "s-1": failure(2 * HOUR, 0, "no_json", 2) });
    startL1Worker(t, { run: async () => "no JSON here" });
    await t.loop.tick();
    await vi.waitFor(async () => {
      const state = JSON.parse((await t.storage.readFile(StoragePaths.checkpoint))!).runner_states["s-1"];
      expect(state.l1_failure).toBeNull();
      expect(state.l1_quarantine).toHaveLength(1);
    });
  });
});

describe("L1CatchUp timer", () => {
  it("ticks each 60 s from the start to the stop", async () => {
    const t = await setup({ "s-1": failure(2 * HOUR) });
    const snapshot = vi.spyOn(t.backend, "getSnapshot");
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    t.loop.start();
    await vi.advanceTimersByTimeAsync(59_999);
    expect(snapshot).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(t.started()).toEqual(["s-1"]));
    t.loop.stop();
    snapshot.mockClear();
    await vi.advanceTimersByTimeAsync(180_000);
    expect(snapshot).not.toHaveBeenCalled();
  });

  it("enqueues nothing when the stop comes during a tick", async () => {
    const t = await setup({ "s-1": failure(2 * HOUR) });
    const tick = t.loop.tick();
    t.loop.stop();
    await tick;
    expect(t.started()).toEqual([]);
  });
});

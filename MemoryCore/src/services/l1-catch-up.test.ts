/**
 * The catch-up loop starts the sessions that waited at the start, then the sessions with no scene run, then the open L1
 * failures: one old session at a time, while half of the worker slots are free and no model is or was lately limited,
 * the oldest first, a failure after a wait that grows with its age, and once for each start.
 */

import fs from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StandaloneLLMRunner } from "../adapters/standalone/llm-runner.js";
import { parseConfig } from "../config.js";
import { buildGenerationLogIdentity, MemoryGenerationLogStore } from "../core/memory-generation-log/store.js";
import { maxProviderPauseRemainingMs, pauseProvider, resetProviderPauses, settleProviderCall } from "../core/report/provider-pause.js";
import { LocalStateBackend } from "../core/state/local-backend.js";
import type { TaskPayload } from "../core/state/types.js";
import { StorageAdapter } from "../core/storage/adapter.js";
import { LocalStorageBackend } from "../core/storage/local-backend.js";
import { StoragePaths } from "../core/storage/types.js";
import { VectorStore } from "../core/store/sqlite/memory-store.js";
import type { IMemoryStore } from "../core/store/types.js";
import type { LLMRunner } from "../core/types.js";
import { buildProfileL2Key, createL1Runner, createL2Runner } from "../utils/pipeline-factory.js";
import { SessionFilter } from "../utils/session-filter.js";
import { L1CatchUp } from "./l1-catch-up.js";
import { buildAgentPipelineLockKey, PipelineWorker, type PipelineWorkerConfig, type TaskExecutor } from "./pipeline-worker.js";
import { WorkerPermitPool } from "./worker-permit-pool.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** The worker, the model stub and the files run in real time, so a busy machine needs more than the default of 1 s. */
const WAIT = { timeout: 10_000 };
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
async function setup(failures: Record<string, ReturnType<typeof failure>>, rows = Object.keys(failures), capacity = 60) {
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
  const permits = new WorkerPermitPool(capacity);
  const newLoop = (sessionFilter = new SessionFilter(), wasTeamExtractionOnAt?: (teamId: string, userId: string, at: number) => Promise<boolean>) => new L1CatchUp({
    backend, pool: permits, instanceId: "inst-a", resolveStorage: async () => storage, resolveStore: async () => store,
    wasTeamExtractionOnAt,
    sessionFilter, logger: quietLogger,
  });
  /** Sessions of the tasks that the loop enqueued, in order. */
  const started = () => enqueue.mock.calls.filter(([t]) => t.data?.triggeredBy === "l1_catch_up").map(([t]) => t.sessionId);
  /** Takes the next task and ends it, as a worker that changes nothing in the checkpoint. */
  const finishTask = async () => backend.ackTask((await backend.consumeTask("test-worker"))!._msgId!);
  return { dir, storage, store, backend, enqueue, permits, loop: newLoop(), newLoop, started, finishTask };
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

const idle = (backend: LocalStateBackend) => vi.waitFor(() => expect(backend.getSnapshot()).toMatchObject({ queue: 0, pending: 0 }), WAIT);
const taken = (backend: LocalStateBackend) => vi.waitFor(() => expect(backend.getSnapshot()).toMatchObject({ queue: 0, pending: 1 }), WAIT);

describe("L1CatchUp when Core has other work", () => {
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

  it("starts beside a task that runs for new work", async () => {
    const t = await setup({ "s-1": failure(2 * HOUR) });
    const gate = held();
    startWorker(t.backend, gate.run, { permitPool: t.permits });
    await t.backend.enqueueTask(otherTask());
    await taken(t.backend);
    await t.loop.tick();
    expect(t.started()).toEqual(["s-1"]);
    gate.release();
  });

  it("starts beside a task that is parked on a lock, which holds no slot", async () => {
    const t = await setup({ "s-1": failure(2 * HOUR) });
    const lock = `${buildAgentPipelineLockKey("inst-a", "team-a", "agent-a")}:s:busy-session`;
    await t.backend.acquireLock(lock, "another-owner", HOUR);
    const worker = startWorker(t.backend, async () => {}, { permitPool: t.permits });
    await t.backend.enqueueTask(otherTask());
    await vi.waitFor(() => expect(worker.getMetrics().parkedTasks).toBe(1), WAIT);
    await t.loop.tick();
    expect(t.started()).toEqual(["s-1"]);
  });

  it("waits while a task waits for a permit", async () => {
    const t = await setup({ "s-1": failure(2 * HOUR) }, undefined, 1);
    await t.permits.acquire();
    startWorker(t.backend, async () => {}, { permitPool: t.permits });
    await t.backend.enqueueTask(otherTask());
    await taken(t.backend);
    await expectNoStartThenStart(t, () => t.permits.release());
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

/** Gives the store these sessions with unread messages, in this order. */
function waitingSessions(t: Awaited<ReturnType<typeof setup>>, ...sessionKeys: string[]) {
  const scan = vi.fn<NonNullable<IMemoryStore["listL0SessionsWaiting"]>>(
    async () => sessionKeys.map((sessionKey) => ({ sessionKey, teamId: "team-a", agentId: "agent-a" })),
  );
  t.store.listL0SessionsWaiting = scan;
  return scan;
}

/** Ends the running task, then gives the loop its next idle tick. */
async function nextTick(t: Awaited<ReturnType<typeof setup>>, loop = t.loop) {
  await t.finishTask();
  await loop.tick();
}

describe("L1CatchUp with sessions that waited at the start", () => {
  it("starts them before a due failure, and the failure when none is left", async () => {
    const t = await setup({ "s-failed": failure(2 * HOUR) });
    const scan = waitingSessions(t, "s-wait-1", "s-wait-2");
    await t.loop.tick();
    await nextTick(t);
    await nextTick(t);
    await nextTick(t);
    expect(t.started()).toEqual(["s-wait-1", "s-wait-2", "s-failed"]);
    expect(scan).toHaveBeenCalledTimes(1);
    expect(t.enqueue.mock.calls[0]![0]).toMatchObject({
      type: "L1", instanceId: "inst-a", teamId: "team-a", agentId: "agent-a",
      data: { instanceId: "inst-a", teamId: "team-a", agentId: "agent-a", triggeredBy: "l1_catch_up" },
    });
  });

  it("gives the store the stored cursor of each session, and 0 without one", async () => {
    const t = await setup({});
    await t.storage.writeFile(StoragePaths.checkpoint, JSON.stringify({ runner_states: { "s-read": { last_l1_cursor: 5_000 } } }));
    const scan = waitingSessions(t);
    await t.loop.tick();
    const cursorOf = scan.mock.calls[0]![0];
    expect([cursorOf("s-read"), cursorOf("s-new")]).toEqual([5_000, 0]);
  });

  it("leaves a session with a stored failure to the wait of the failure", async () => {
    const t = await setup({ "s-failed": failure(5 * 60_000) });
    waitingSessions(t, "s-failed", "s-wait");
    await t.loop.tick();
    await nextTick(t);
    expect(t.started()).toEqual(["s-wait"]);
  });

  it("scans again at the next idle tick after a scan that threw", async () => {
    const t = await setup({});
    const scan = waitingSessions(t, "s-wait");
    scan.mockRejectedValueOnce(new Error("database is locked"));
    await t.loop.tick();
    expect(t.started()).toEqual([]);
    await t.loop.tick();
    expect(t.started()).toEqual(["s-wait"]);
    expect(scan).toHaveBeenCalledTimes(2);
  });

  it("does not start a session that a timer in memory will run", async () => {
    const t = await setup({});
    await t.backend.captureAtomic({
      instanceId: "inst-a", sessionId: "s-live", teamId: "team-a", agentId: "agent-a", threshold: 5,
      fireAtMs: Date.now() + HOUR, timerMember: "s-live:L1_idle", taskPayload: otherTask("s-live"), nowMs: Date.now(), rounds: 1,
    });
    waitingSessions(t, "s-live", "s-wait");
    await t.loop.tick();
    await nextTick(t);
    expect(t.started()).toEqual(["s-wait"]);
  });

  it("does not start a session whose timer has no team and agent, though its stored rows have the defaults", async () => {
    const t = await setup({});
    await t.backend.captureAtomic({
      instanceId: "inst-a", sessionId: "s-live", threshold: 5,
      fireAtMs: Date.now() + HOUR, timerMember: "s-live:L1_idle", taskPayload: otherTask("s-live"), nowMs: Date.now(), rounds: 1,
    });
    waitingSessions(t).mockResolvedValue([
      { sessionKey: "s-live", teamId: "default", agentId: "default" },
      { sessionKey: "s-wait", teamId: "default", agentId: "default" },
    ]);
    await t.loop.tick();
    await nextTick(t);
    expect(t.started()).toEqual(["s-wait"]);
  });

  it("does not start a session of an excluded agent or of a built-in rule", async () => {
    const t = await setup({});
    waitingSessions(t, "agent:bench-judge-1:main", "temp:slug", "agent:kite:main");
    const loop = t.newLoop(new SessionFilter(["bench-judge-*"]));
    await loop.tick();
    await nextTick(t, loop);
    expect(t.started()).toEqual(["agent:kite:main"]);
  });

  it("starts the same session at the next idle tick when a task arrives after the scan", async () => {
    const t = await setup({});
    waitingSessions(t, "s-wait-1", "s-wait-2").mockImplementationOnce(async () => {
      await t.backend.enqueueTask(otherTask());
      return [{ sessionKey: "s-wait-1", agentId: "agent-a" }, { sessionKey: "s-wait-2", agentId: "agent-a" }];
    });
    await t.loop.tick();
    expect(t.started()).toEqual([]);
    await nextTick(t);
    expect(t.started()).toEqual(["s-wait-1"]);
  });

  it("sets no timer for a failed run, and starts it again only when the failure is due", async () => {
    const t = await setup({}, ["s-wait"]);
    waitingSessions(t, "s-wait");
    const model = await stubModel(400);
    startL1Worker(t, model.llmRunner);
    const timers = [vi.spyOn(t.backend, "setTimer"), vi.spyOn(t.backend, "setTimerIfEarlier")];

    await t.loop.tick();
    await vi.waitFor(async () => expect((await storedFailure(t, "s-wait")).reason).toBe("llm_error: status=400"), WAIT);
    await idle(t.backend);
    await t.loop.tick();
    expect(t.started()).toEqual(["s-wait"]);
    for (const timer of timers) expect(timer).not.toHaveBeenCalled();

    advanceClock(HOUR);
    await t.loop.tick();
    expect(t.started()).toEqual(["s-wait", "s-wait"]);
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
  return { reply, llmRunner, baseUrl };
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
    await vi.waitFor(async () => expect((await storedFailure(t, "s-first")).reason).toBe("llm_error: status=402"), WAIT);
    await idle(t.backend);
    await t.loop.tick();
    expect(t.started()).toEqual(["s-first"]);
    expect(model.reply.calls).toBe(1);

    model.reply.status = 200;
    advanceClock(15 * 60_000 + 1);
    await t.loop.tick();
    expect(t.started()).toEqual(["s-first"]);
    // The wait after the limit follows the pause.
    advanceClock(15 * 60_000);
    await t.loop.tick();
    expect(t.started()).toEqual(["s-first", "s-second"]);
    await vi.waitFor(async () => expect(await storedFailure(t, "s-second")).toBeNull(), WAIT);
  });

  it("starts one session between two pauses for a 503 with a short reset, and waits after a pause with a parked topic task", async () => {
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
    // The pause of 60 s, then the wait after a limit.
    advanceClock(61_000 + 15 * 60_000);
    await startOne();
    expect(t.started()).toEqual(["s-first", "s-second"]);

    // The stored 503 failures are many days old, yet they are due again after 24 hours.
    advanceClock(DAY - HOUR);
    await t.loop.tick();
    expect(t.started()).toHaveLength(2);
    advanceClock(HOUR);
    await startOne();
    expect(t.started()).toEqual(["s-first", "s-second", "s-first"]);

    // A topic task that fails during the pause stays parked; the wait after the limit holds the loop after the pause.
    await t.backend.enqueueTask({ ...otherTask(), id: "L2-topic", type: "L2" });
    await vi.waitFor(() => expect(worker.getMetrics().parkedTasks).toBe(1), WAIT);
    advanceClock(61_000);
    expect(maxProviderPauseRemainingMs()).toBe(0);
    expect(worker.getMetrics().parkedTasks).toBe(1);
    await t.loop.tick();
    expect(t.started()).toHaveLength(3);
  });
});

describe("L1CatchUp with the L1 runner", () => {
  it("does not enqueue a lost scene whose newest memory predates the switch", async () => {
    const t = await setup({});
    t.store.listSessionsWithoutSceneRun = async () => ({
      sessions: [{ teamId: "team-a", userId: "user-a", agentId: "agent-a", sessionId: "old-scene", newestMemoryAt: 1_000, failedLogKeys: [] }],
      goodRunTimes: [],
    });
    const loop = t.newLoop(new SessionFilter(), async () => false);
    await loop.tick();
    expect(t.started()).toEqual([]);
  });

  it("tries a deterministic failure of 2 attempts, which then goes to quarantine", async () => {
    const t = await setup({ "s-1": failure(2 * HOUR, 0, "no_json", 2) });
    startL1Worker(t, { run: async () => "no JSON here" });
    await t.loop.tick();
    await vi.waitFor(async () => {
      const state = JSON.parse((await t.storage.readFile(StoragePaths.checkpoint))!).runner_states["s-1"];
      expect(state.l1_failure).toBeNull();
      expect(state.l1_quarantine).toHaveLength(1);
    }, WAIT);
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
    await vi.waitFor(() => expect(t.started()).toEqual(["s-1"]), WAIT);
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

/** Gives the store these sessions with no scene run, each with the logs of its failed runs. */
function lostScenes(
  t: Awaited<ReturnType<typeof setup>>, sessions: Array<[sessionId: string, failedLogKeys?: string[], userId?: string, agentId?: string]>,
  goodRunTimes: number[] = [],
) {
  const scan = vi.fn<NonNullable<IMemoryStore["listSessionsWithoutSceneRun"]>>(async () => ({
    sessions: sessions.map(([sessionId, failedLogKeys = [], userId = "user-a", agentId = "agent-a"]) =>
      ({ teamId: "team-a", userId, agentId, sessionId, newestMemoryAt: 1_000, failedLogKeys })),
    goodRunTimes,
  }));
  t.store.listSessionsWithoutSceneRun = scan;
  return scan;
}

const sceneKey = (sessionId: string, agentId = "agent-a") => buildProfileL2Key({ teamId: "team-a", agentId, sessionId });

/** Writes the log of a failed scene run, as the scene runner does, and returns its key. */
async function failedScene(
  t: Awaited<ReturnType<typeof setup>>,
  { kind, message = "no scene tool call", at = Date.now() - HOUR }: { kind?: string; message?: string; at?: number } = {},
) {
  const { generationId, logId, key } = buildGenerationLogIdentity("l2", at, undefined, "failed");
  await new MemoryGenerationLogStore(t.storage, "inst-a").write({
    schema_version: 1, log_id: logId, generation_id: generationId, instance_id: "inst-a", layer: "l2", status: "failed",
    prompt: { memory_prompt_id: "builtin:l2", version: 1, source: "system", prompt_sha256: "" },
    input_refs: [], output_refs: [], started_at_ms: at, finished_at_ms: at, latency_ms: 0,
    error_code: "scene_extract_failed", error_message: message, ...(kind ? { error_kind: kind } : {}),
  }, key);
  return key;
}

/** The tries that the worker has left for the first task of the loop. */
const retryCounts = (t: Awaited<ReturnType<typeof setup>>) => t.enqueue.mock.calls.map(([task]) => task.data?.retryCount);

function watchWarnings() {
  const warn = vi.spyOn(quietLogger, "warn");
  cleanups.push(() => warn.mockRestore());
  return warn;
}

describe("L1CatchUp with sessions that have no scene run", () => {
  it("starts them after the waiting sessions and before a due failure, from one list", async () => {
    const t = await setup({ "s-failed": failure(2 * HOUR) });
    waitingSessions(t, "s-wait");
    const scan = lostScenes(t, [["s-1"], ["s-2"]]);
    await t.loop.tick();
    expect(scan).not.toHaveBeenCalled();
    await nextTick(t);
    await nextTick(t);
    await nextTick(t);
    await nextTick(t);
    expect(t.started()).toEqual(["s-wait", sceneKey("s-1"), sceneKey("s-2"), "s-failed"]);
    expect(scan).toHaveBeenCalledTimes(1);
  });

  it("does not start a scene run of an excluded agent or of a built-in rule", async () => {
    const t = await setup({});
    lostScenes(t, [["agent:bench-judge-1:main"], ["temp:slug"], ["agent:kite:main"]]);
    const loop = t.newLoop(new SessionFilter(["bench-judge-*"]));
    await loop.tick();
    await nextTick(t, loop);
    expect(t.started()).toEqual([sceneKey("agent:kite:main")]);
  });

  it("makes the task of a scene timer: same key, team, agent and instance", async () => {
    const t = await setup({});
    lostScenes(t, [["s-1"]]);
    await t.loop.tick();
    expect(t.enqueue.mock.calls[0]![0]).toMatchObject({
      type: "L2", instanceId: "inst-a", sessionId: "profile:team:team-a|agent:agent-a|session:s-1",
      teamId: "team-a", agentId: "agent-a", priority: 0,
      data: { instanceId: "inst-a", teamId: "team-a", agentId: "agent-a", retryCount: 1, triggeredBy: "l1_catch_up" },
    });
  });

  it("takes the agent lock, as a task of a scene timer", async () => {
    const t = await setup({});
    lostScenes(t, [["s-1"]]);
    await t.backend.acquireLock(buildAgentPipelineLockKey("inst-a", "team-a", "agent-a"), "another-owner", HOUR);
    let runs = 0;
    const worker = startWorker(t.backend, async () => {}, {}, async () => { runs++; });
    await t.loop.tick();
    await vi.waitFor(() => expect(worker.getMetrics().parkedTasks).toBe(1), WAIT);
    expect(runs).toBe(0);
  });

  it("makes the list again at the next start", async () => {
    const t = await setup({});
    const scan = lostScenes(t, [["s-1"]]);
    await t.loop.tick();
    await nextTick(t);
    await t.newLoop().tick();
    expect(t.started()).toEqual([sceneKey("s-1"), sceneKey("s-1")]);
    expect(scan).toHaveBeenCalledTimes(2);
  });

  it("scans again at the next idle tick after a scan that threw", async () => {
    const t = await setup({});
    const scan = lostScenes(t, [["s-1"]]);
    scan.mockRejectedValueOnce(new Error("database is locked"));
    await t.loop.tick();
    expect(t.started()).toEqual([]);
    await t.loop.tick();
    expect(t.started()).toEqual([sceneKey("s-1")]);
    expect(scan).toHaveBeenCalledTimes(2);
  });

  it("does not start a session that has state of this start, with or without team and agent", async () => {
    const t = await setup({});
    lostScenes(t, [["s-scoped"], ["s-unscoped"], ["s-lost"]]);
    await t.backend.updateSessionState("inst-a", sceneKey("s-scoped"), { l2_pending_l1_count: 1 }, "team-a", "agent-a");
    await t.backend.updateSessionState("inst-a", sceneKey("s-unscoped"), { l2_pending_l1_count: 1 });
    await t.loop.tick();
    expect(t.started()).toEqual([sceneKey("s-lost")]);
  });

  it.each([
    ["a task arrives", (t: Awaited<ReturnType<typeof setup>>) => t.backend.enqueueTask(otherTask()),
      (t: Awaited<ReturnType<typeof setup>>) => t.finishTask()],
    ["a pause starts", () => pauseProvider("http://model.invalid", "stub-model", 60_000), () => resetProviderPauses()],
  ])("keeps the session when %s during the reads", async (_name, arrive, end) => {
    const t = await setup({});
    lostScenes(t, [["s-1", ["memory-generation-logs/v1/none.json"]], ["s-1", [], "user-b"]]);
    const read = vi.spyOn(MemoryGenerationLogStore.prototype, "getByKey").mockImplementationOnce(async () => {
      await arrive(t);
      return null;
    });
    cleanups.push(() => read.mockRestore());
    await t.loop.tick();
    expect(t.started()).toEqual([]);
    await end(t);
    await idle(t.backend);
    await t.loop.tick();
    expect(t.started()).toEqual([sceneKey("s-1")]);
    // The two entries of the key left the list with that one start.
    await nextTick(t);
    expect(t.started()).toEqual([sceneKey("s-1")]);
  });

  it("starts one run for two users with one session id, also when that run fails", async () => {
    const t = await setup({});
    lostScenes(t, [["s-1"], ["s-1", [], "user-b"], ["s-2"]]);
    // The run fails for good, so no state of its key is written.
    startWorker(t.backend, async () => {}, { retryBaseDelayMs: 1 }, async () => { throw new Error("no scene tool call"); });
    for (let i = 0; i < 3; i++) {
      await t.loop.tick();
      await idle(t.backend);
    }
    expect(t.started()).toEqual([sceneKey("s-1"), sceneKey("s-2")]);
  });

  it("warns once when a key with 3 failures has entries of two users", async () => {
    const t = await setup({});
    const keys = await Promise.all([1, 2, 3].map(() => failedScene(t)));
    lostScenes(t, [["s-1", keys], ["s-1", keys, "user-b"], ["s-2"]]);
    const warn = watchWarnings();
    await t.loop.tick();
    expect(t.started()).toEqual([sceneKey("s-2")]);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("reads and starts nothing over several ticks while the model is paused", async () => {
    const t = await setup({});
    const scan = lostScenes(t, [["s-1"]]);
    pauseProvider("http://model.invalid", "stub-model", 60_000);
    for (let i = 0; i < 3; i++) await t.loop.tick();
    expect(scan).not.toHaveBeenCalled();
    expect(t.enqueue).not.toHaveBeenCalled();
    resetProviderPauses();
    await t.loop.tick();
    expect(t.started()).toEqual([sceneKey("s-1")]);
  });
});

describe("L1CatchUp tries of a lost scene run", () => {
  it.each([[0, 3], [1, 2], [2, 1]])("gives a session with %i failed runs %i tries of the worker", async (failed, tries) => {
    const t = await setup({});
    const keys = await Promise.all(Array.from({ length: failed }, () => failedScene(t)));
    lostScenes(t, [["s-1", keys]]);
    let runs = 0;
    startWorker(t.backend, async () => {}, { retryBaseDelayMs: 1 }, async () => { runs++; throw new Error("no scene tool call"); });
    await t.loop.tick();
    await idle(t.backend);
    expect(runs).toBe(tries);
  });

  it("starts nothing after 3 failures, warns once, and goes on with the next session", async () => {
    const t = await setup({});
    const keys = await Promise.all([1, 2, 3].map(() => failedScene(t, { kind: "bad_request", message: "private words" })));
    lostScenes(t, [["s-broken", keys], ["s-next"]]);
    const warn = watchWarnings();
    await t.loop.tick();
    await nextTick(t);
    expect(t.started()).toEqual([sceneKey("s-next")]);
    expect(warn.mock.calls).toEqual([[`[l1-catch-up] [inst-a/${sceneKey("s-broken")}] no scene run: it failed 3 times, last kind=bad_request`]]);
  });

  it("does not count a skipped call or a refusal of the provider", async () => {
    const t = await setup({});
    const paused = { message: "LLM provider paused for model stub-model: quota resets in 60s; call skipped" };
    const keys = await Promise.all([
      paused, { kind: "rate_limit" }, {}, { kind: "quota_exhausted" }, { kind: "auth" }, paused, { kind: "aborted" }, {},
    ].map((run) => failedScene(t, run)));
    lostScenes(t, [["s-1", keys]]);
    await t.loop.tick();
    expect(retryCounts(t)).toEqual([3]);
  });

  it("counts a log that cannot be read", async () => {
    const t = await setup({});
    const broken = await failedScene(t);
    await t.storage.writeFile(`instances/inst-a/${broken}`, "{ half a log");
    lostScenes(t, [["s-1", ["memory-generation-logs/v1/missing.json", broken]]]);
    await t.loop.tick();
    expect(retryCounts(t)).toEqual([3]);
  });

  describe.each(["timeout", "server_error", "overloaded", "network"])("with three failures of kind %s", (kind) => {
    /** Runs the loop on three such failures, with good runs of other sessions at these numbers of minutes ago. */
    async function withGoodRuns(...minutesAgo: number[]) {
      const t = await setup({});
      const now = Date.now();
      const keys = await Promise.all([1, 2, 3].map((hours) => failedScene(t, { kind, at: now - hours * HOUR })));
      lostScenes(t, [["s-1", keys]], minutesAgo.map((minutes) => now - minutes * 60_000));
      await t.loop.tick();
      return retryCounts(t);
    }

    it("starts the session with all tries when no good run ended after them", async () => {
      expect(await withGoodRuns(240)).toEqual([1]);
    });

    it("counts one outage once", async () => {
      expect(await withGoodRuns(30)).toEqual([2]);
    });

    it("starts nothing when a good run ended after each one", async () => {
      expect(await withGoodRuns(150, 90, 30)).toEqual([]);
    });
  });
});

describe("L1CatchUp with the scene runner", () => {
  it("starts a session with all tries when the model was paused for its earlier runs", async () => {
    const t = await setup({});
    const store = new VectorStore(path.join(t.dir, "v.db"), 0);
    store.init();
    cleanups.push(() => store.close());
    store.upsertL0({
      id: "m-0", sessionKey: "s-1", sessionId: "s-1", teamId: "team-a", agentId: "agent-a", userId: "user-a",
      role: "user", messageText: "I keep a kite in the shed.", recordedAt: new Date(1_000).toISOString(), timestamp: 1_000,
    }, undefined);
    const model = await stubModel(200);
    const shared = {
      pluginDataDir: t.dir, storage: t.storage, vectorStore: store, openclawConfig: undefined, instanceId: "inst-a",
      cfg: parseConfig({ extraction: { enableDedup: false } }), logger: quietLogger,
    };
    const memory = { content: "The user owns a kite.", type: "persona", priority: 50, source_message_ids: [], metadata: {} };
    await createL1Runner({
      ...shared, embeddingService: undefined, getInstanceId: () => "inst-a",
      llmRunner: { run: async () => JSON.stringify([{ scene_name: "shed", message_ids: [], memories: [memory] }]) },
    })({ sessionKey: "s-1" });
    pauseProvider(model.baseUrl, "stub-model", 60_000);
    const sceneRun = createL2Runner({ ...shared, llmRunner: model.llmRunner });
    for (let i = 0; i < 3; i++) await expect(sceneRun(sceneKey("s-1"))).rejects.toThrow("call skipped");
    resetProviderPauses();
    expect((await store.listSessionsWithoutSceneRun()).sessions[0]!.failedLogKeys).toHaveLength(3);
    expect(model.reply.calls).toBe(0);

    const loop = new L1CatchUp({
      backend: t.backend, pool: t.permits, instanceId: "inst-a", resolveStorage: async () => t.storage, resolveStore: async () => store,
      sessionFilter: new SessionFilter(), logger: quietLogger,
    });
    await loop.tick();
    expect(t.enqueue.mock.calls.map(([task]) => [task.sessionId, task.data?.retryCount])).toEqual([[sceneKey("s-1"), 1]]);
  });
});

/** A task that a worker has taken: it is unfinished and out of the queue. Returns its end. */
async function running(t: Awaited<ReturnType<typeof setup>>, task: TaskPayload) {
  await t.backend.enqueueTask(task);
  const claimed = await t.backend.consumeTask("test-worker");
  return () => t.backend.ackTask(claimed!._msgId!);
}

/** A scene or persona task, as the pipeline makes it for new work. */
const sceneTask = (sessionId: string, agentId = "agent-a", type: "L2" | "L3" = "L2"): TaskPayload =>
  ({ ...otherTask(sceneKey(sessionId, agentId)), id: `${type}-${sessionId}`, type, agentId });

const takeSlots = async (t: Awaited<ReturnType<typeof setup>>, count: number) => {
  for (let i = 0; i < count; i++) await t.permits.acquire();
};

/** The lines of the loop about a long wait. */
function waitLines() {
  const info = vi.spyOn(quietLogger, "info");
  info.mockClear();
  cleanups.push(() => info.mockRestore());
  return () => info.mock.calls.map((call: unknown[]) => String(call[0])).filter((line) => line.includes("no old session started"));
}

const waitLine = (minutes: number, reason: string) => `[l1-catch-up] no old session started for ${minutes} minutes: ${reason}`;

/** A tick, then one an hour later with the same block. */
async function hourBlocked(t: Awaited<ReturnType<typeof setup>>, again: () => unknown = () => {}) {
  await t.loop.tick();
  advanceClock(HOUR);
  again();
  await t.loop.tick();
}

describe("L1CatchUp checks before a start", () => {
  it.each([
    ["model paused", () => pauseProvider("http://model.invalid", "stub-model", 60_000)],
    ["wait after a provider limit", () => settleProviderCall("http://model.invalid", "stub-model", { ok: false, probe: false, resetMs: 0, httpStatus: 429 })],
  ])("starts nothing, with the reason: %s", async (reason, limit) => {
    const t = await setup({ "s-1": failure(2 * HOUR) });
    const lines = waitLines();
    limit();
    await hourBlocked(t, limit);
    expect(t.started()).toEqual([]);
    expect(lines()).toEqual([waitLine(60, reason)]);
  });

  it.each([
    ["a task in the queue", 60, "tasks wait", (t: Awaited<ReturnType<typeof setup>>) => t.backend.enqueueTask(otherTask())],
    ["a task that waits for a slot", 2, "tasks wait", async (t: Awaited<ReturnType<typeof setup>>) => {
      await takeSlots(t, 2);
      void t.permits.acquire();
    }],
    ["half of 60 slots", 60, "slots in use: 30 of 60", (t: Awaited<ReturnType<typeof setup>>) => takeSlots(t, 30)],
    ["half of 8 slots", 8, "slots in use: 4 of 8", (t: Awaited<ReturnType<typeof setup>>) => takeSlots(t, 4)],
    ["more than half of 5 slots", 5, "slots in use: 3 of 5", (t: Awaited<ReturnType<typeof setup>>) => takeSlots(t, 3)],
  ])("starts nothing with %s", async (_name, capacity, reason, block) => {
    const t = await setup({ "s-1": failure(2 * HOUR) }, undefined, capacity);
    const lines = waitLines();
    await block(t);
    await hourBlocked(t);
    expect(t.started()).toEqual([]);
    expect(lines()).toEqual([waitLine(60, reason)]);
  });

  it.each([[60, 29], [8, 3], [5, 2]])("starts with %i slots of which %i are in use", async (capacity, used) => {
    const t = await setup({ "s-1": failure(2 * HOUR) }, undefined, capacity);
    await takeSlots(t, used);
    await t.loop.tick();
    expect(t.started()).toEqual(["s-1"]);
  });

  it("starts nothing 14 minutes after a pause, and starts after 15 minutes", async () => {
    const t = await setup({ "s-1": failure(2 * HOUR) });
    pauseProvider("http://model.invalid", "stub-model", 60_000);
    advanceClock(60_000 + 14 * 60_000);
    await t.loop.tick();
    expect(t.started()).toEqual([]);
    advanceClock(60_000);
    await t.loop.tick();
    expect(t.started()).toEqual(["s-1"]);
  });
});

describe("L1CatchUp with one old session at a time", () => {
  it("starts no second old session before the last of three batches ends, nor before its scene and persona runs", async () => {
    // The key of the scene task holds the session id in encoded form.
    const t = await setup({});
    waitingSessions(t, "agent:kite:main", "s-second");
    const lines = waitLines();
    await t.loop.tick();
    let end = await t.backend.consumeTask("test-worker");
    for (const next of [otherTask("agent:kite:main"), otherTask("agent:kite:main"), sceneTask("agent:kite:main"), sceneTask("agent:kite:main", "agent-a", "L3")]) {
      await t.loop.tick();
      expect(t.started()).toEqual(["agent:kite:main"]);
      // The next task is in the queue before the present one ends.
      await t.backend.enqueueTask(next);
      await t.backend.ackTask(end!._msgId!);
      end = await t.backend.consumeTask("test-worker");
    }
    await hourBlocked(t);
    expect(t.started()).toEqual(["agent:kite:main"]);
    expect(lines().at(-1)).toContain(": old session still runs");
    await t.backend.ackTask(end!._msgId!);
    await t.loop.tick();
    expect(t.started()).toEqual(["agent:kite:main", "s-second"]);
  });

  it("starts no second old session while the scene run that it started is open", async () => {
    const t = await setup({ "s-failed": failure(2 * HOUR) });
    lostScenes(t, [["s-1"], ["s-2", [], "user-a", "agent-b"]]);
    await t.loop.tick();
    const scene = await t.backend.consumeTask("test-worker");
    await t.loop.tick();
    expect(t.started()).toEqual([sceneKey("s-1")]);
    await t.backend.ackTask(scene!._msgId!);
    await t.loop.tick();
    expect(t.started()).toEqual([sceneKey("s-1"), sceneKey("s-2", "agent-b")]);
  });
});

describe("L1CatchUp with a session that Core works on now", () => {
  it.each([["a team and agent", "team-a"], ["no team, as of /capture", undefined]])(
    "drops a waiting session with an open task that has %s", async (_name, teamId) => {
      const t = await setup({});
      const end = await running(t, { ...otherTask("s-live"), teamId });
      waitingSessions(t, "s-live", "s-wait");
      await t.loop.tick();
      expect(t.started()).toEqual(["s-wait"]);
      await end();
      await nextTick(t);
      expect(t.started()).toEqual(["s-wait"]);
    },
  );

  it("starts an old failure with an open task only after the task ended", async () => {
    const t = await setup({ "s-1": failure(2 * HOUR) });
    const end = await running(t, { ...otherTask("s-1"), teamId: undefined });
    await t.loop.tick();
    expect(t.started()).toEqual([]);
    await end();
    await t.loop.tick();
    expect(t.started()).toEqual(["s-1"]);
  });

  it("keeps an old failure when its session gets a task during the reads", async () => {
    const t = await setup({ "s-1": failure(2 * HOUR) });
    const read = t.store.queryL0GroupedBySessionId;
    let end!: () => Promise<void>;
    vi.spyOn(t.store, "queryL0GroupedBySessionId").mockImplementationOnce(async (...args) => {
      end = await running(t, otherTask("s-1"));
      return read(...args);
    });
    await t.loop.tick();
    expect(t.started()).toEqual([]);
    await end();
    await t.loop.tick();
    expect(t.started()).toEqual(["s-1"]);
  });
});

describe("L1CatchUp scene runs of a busy agent", () => {
  it.each(["L2", "L3"] as const)("takes the first entry of a free agent while an %s task of another agent is open", async (type) => {
    const t = await setup({});
    const end = await running(t, sceneTask("s-new", "agent-a", type));
    lostScenes(t, [["s-1"], ["s-2", [], "user-a", "agent-b"]]);
    await t.loop.tick();
    expect(t.started()).toEqual([sceneKey("s-2", "agent-b")]);
    await end();
    await nextTick(t);
    expect(t.started()).toEqual([sceneKey("s-2", "agent-b"), sceneKey("s-1")]);
  });

  it("goes on to the old failures when all agents are busy, and keeps the entry", async () => {
    const t = await setup({ "s-failed": failure(2 * HOUR) });
    const end = await running(t, sceneTask("s-new"));
    lostScenes(t, [["s-1"]]);
    await t.loop.tick();
    expect(t.started()).toEqual(["s-failed"]);
    await end();
    await nextTick(t);
    expect(t.started()).toEqual(["s-failed", sceneKey("s-1")]);
  });

  it("gives the reason when all agents are busy and no old failure is due", async () => {
    const t = await setup({});
    await running(t, sceneTask("s-new"));
    lostScenes(t, [["s-1"]]);
    const lines = waitLines();
    await hourBlocked(t);
    expect(t.started()).toEqual([]);
    expect(lines()).toEqual([waitLine(60, "scene work of the same agents")]);
  });

  it("keeps the entry when its agent gets a scene task during the reads", async () => {
    const t = await setup({});
    lostScenes(t, [["s-1", ["memory-generation-logs/v1/none.json"]]]);
    let end!: () => Promise<void>;
    const read = vi.spyOn(MemoryGenerationLogStore.prototype, "getByKey").mockImplementationOnce(async () => {
      end = await running(t, sceneTask("s-new"));
      return null;
    });
    cleanups.push(() => read.mockRestore());
    await t.loop.tick();
    expect(t.started()).toEqual([]);
    await end();
    await t.loop.tick();
    expect(t.started()).toEqual([sceneKey("s-1")]);
  });
});

describe("L1CatchUp log line about a long wait", () => {
  it("writes one line after 60 minutes and then one each hour", async () => {
    const t = await setup({ "s-1": failure(2 * HOUR) });
    await takeSlots(t, 30);
    const lines = waitLines();
    const tickAfter = async (minutes: number) => {
      advanceClock(minutes * 60_000);
      await t.loop.tick();
      return lines().length;
    };
    await t.loop.tick();
    expect(await tickAfter(59)).toBe(0);
    expect(await tickAfter(1)).toBe(1);
    expect(await tickAfter(1)).toBe(1);
    expect(await tickAfter(58)).toBe(1);
    expect(await tickAfter(1)).toBe(2);
    expect(lines()).toEqual([waitLine(60, "slots in use: 30 of 60"), waitLine(120, "slots in use: 30 of 60")]);
  });

  it.each([
    ["a start", { "s-1": failure(2 * HOUR), "s-2": failure(2 * HOUR) }],
    ["a tick that finds nothing left to do", {}],
  ])("counts the time again after %s", async (_name, failures) => {
    const t = await setup(failures, undefined, 2);
    await takeSlots(t, 1);
    const lines = waitLines();
    await t.loop.tick();
    advanceClock(59 * 60_000);
    t.permits.release();
    await t.loop.tick();
    if (t.started().length) await t.finishTask();
    await takeSlots(t, 1);
    advanceClock(60_000);
    await t.loop.tick();
    advanceClock(59 * 60_000);
    await t.loop.tick();
    expect(lines()).toEqual([]);
  });

  it("writes no line while there is nothing to do", async () => {
    const t = await setup({});
    const lines = waitLines();
    await hourBlocked(t);
    expect(lines()).toEqual([]);
  });
});

/** LocalStateBackend: a task counts as pending, and open, until its ACK. */

import { describe, expect, it, vi } from "vitest";
import { buildAgentPipelineLockKey, PipelineWorker } from "../../services/pipeline-worker.js";
import { LocalStateBackend } from "./local-backend.js";
import type { TaskPayload } from "./types.js";

const task = (sessionId: string): TaskPayload => ({
  id: `L1-${sessionId}`, type: "L1", instanceId: "inst-a", sessionId, teamId: "team-a", agentId: "agent-a", priority: 0, createdAt: 1,
});
const openSessions = (backend: LocalStateBackend) => backend.openTasks().map((open) => open.sessionId);
const quietLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

describe("LocalStateBackend.getSnapshot", () => {
  it("counts a taken task as pending until its ACK", async () => {
    const backend = new LocalStateBackend();
    await backend.enqueueTask({ id: "t-1", type: "L1", instanceId: "inst-a", sessionId: "s-1", priority: 0, createdAt: 1 });
    expect(backend.getSnapshot()).toMatchObject({ queue: 1, pending: 0 });
    const taken = await backend.consumeTask("worker-a");
    expect(backend.getSnapshot()).toMatchObject({ queue: 0, pending: 1 });
    await backend.ackTask(taken!._msgId!);
    expect(backend.getSnapshot()).toMatchObject({ queue: 0, pending: 0 });
    await backend.destroy();
  });
});

describe("LocalStateBackend.openTasks", () => {
  it("lists the queued and the taken tasks until their ACK", async () => {
    const backend = new LocalStateBackend();
    await backend.enqueueTask(task("s-1"));
    await backend.enqueueTask(task("s-2"));
    const taken = await backend.consumeTask("worker-a");
    expect(openSessions(backend).sort()).toEqual(["s-1", "s-2"]);
    await backend.ackTask(taken!._msgId!);
    expect(openSessions(backend)).toEqual(["s-2"]);
    await backend.destroy();
  });

  it("keeps a task that the worker parked for a lock", async () => {
    const backend = new LocalStateBackend();
    await backend.acquireLock(`${buildAgentPipelineLockKey("inst-a", "team-a", "agent-a")}:s:s-1`, "another-owner", 60_000);
    const none = async () => {};
    const worker = new PipelineWorker(backend, { executeL1: none, executeL2: none, executeL3: none }, { pollIntervalMs: 10 }, quietLogger);
    void worker.start();
    await backend.enqueueTask(task("s-1"));
    await vi.waitFor(() => expect(worker.getMetrics().parkedTasks).toBe(1));
    expect(openSessions(backend)).toEqual(["s-1"]);
    await worker.stop();
    await backend.destroy();
  });

  it("keeps a failed task that waits for its retry", async () => {
    const backend = new LocalStateBackend();
    let runs = 0;
    const fail = async () => { runs++; throw new Error("no answer"); };
    const worker = new PipelineWorker(backend, { executeL1: fail, executeL2: fail, executeL3: fail }, { pollIntervalMs: 10, retryBaseDelayMs: 500 }, quietLogger);
    void worker.start();
    await backend.enqueueTask(task("s-1"));
    await vi.waitFor(() => expect(worker.getMetrics().tasksFailed).toBe(1));
    expect([runs, openSessions(backend)]).toEqual([1, ["s-1"]]);
    await worker.stop();
    await backend.destroy();
  });
});

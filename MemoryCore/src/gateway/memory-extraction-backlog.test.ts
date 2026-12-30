import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { VectorStore } from "../core/store/sqlite/memory-store.js";
import { CheckpointManager } from "../utils/checkpoint.js";
import { createL1Runner } from "../utils/pipeline-factory.js";
import { parseConfig } from "../config.js";

const START = 1_700_000_000_000;
const cleanups: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setup(
  rows: Array<{ id: string; content: string; recordedAtMs: number; userId?: string }>,
  isMessageOn: (teamId: string | undefined, userId: string, time: number) => boolean | Promise<boolean> = (_team, user) => user === "on-user",
  llmRun?: ({ prompt }: { prompt?: string }) => Promise<string>,
) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "memory-extraction-backlog-"));
  cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
  const store = new VectorStore(path.join(dir, "vectors.db"), 0);
  store.init();
  cleanups.push(async () => store.close());
  for (const row of rows) {
    store.upsertL0({
      id: row.id,
      sessionKey: "session",
      sessionId: "session",
      teamId: "team",
      agentId: "agent",
      userId: row.userId ?? "off-user",
      role: "user",
      messageText: row.content,
      recordedAt: new Date(row.recordedAtMs).toISOString(),
      timestamp: row.recordedAtMs,
    });
  }
  const prompts: string[] = [];
  const modelRun = llmRun ?? (async ({ prompt }: { prompt?: string }) => (prompts.push(prompt ?? ""), "[]"));
  const runner = createL1Runner({
    pluginDataDir: dir,
    cfg: parseConfig({ memory: { pipeline: { enableWarmup: false } } }),
    openclawConfig: undefined,
    vectorStore: store,
    embeddingService: undefined,
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    llmRunner: { run: modelRun },
    isMessageOn,
  });
  return { dir, store, prompts, runner };
}

describe("memory extraction backlog filtering", () => {
  it("skips full off-period pages before extracting the new tail", async () => {
    const rows = Array.from({ length: 21 }, (_, index) => ({
      id: `off-${index}`,
      content: `off chat ${index}`,
      recordedAtMs: START + index,
    })).concat({ id: "on", content: "new enabled chat", recordedAtMs: START + 21, userId: "on-user" });
    const t = await setup(rows);
    const result = await t.runner({ sessionKey: "session" });
    expect(t.prompts).toHaveLength(1);
    expect(t.prompts[0]).toContain("new enabled chat");
    expect(t.prompts[0]).not.toContain("off chat");
    expect(result.hasMore).toBe(false);
    expect(result.hasFullBacklog).toBe(false);
    const checkpoint = new CheckpointManager(t.dir, { info() {}, warn() {}, error() {}, debug() {} });
    const state = checkpoint.getRunnerState(await checkpoint.read(), "session");
    expect(state.last_l1_cursor).toBe(START + 21);
    expect(state.l1_replay_guard).toEqual([]);
  });

  it("finishes an all-off backlog without a follow-up task", async () => {
    const rows = Array.from({ length: 21 }, (_, index) => ({
      id: `off-only-${index}`,
      content: `off-only chat ${index}`,
      recordedAtMs: START + index,
    }));
    const t = await setup(rows);
    const result = await t.runner({ sessionKey: "session" });
    expect(t.prompts).toHaveLength(0);
    expect(result.hasMore).toBe(false);
    expect(result.hasFullBacklog).toBe(false);
    const checkpoint = new CheckpointManager(t.dir, { info() {}, warn() {}, error() {}, debug() {} });
    const state = checkpoint.getRunnerState(await checkpoint.read(), "session");
    expect(state.last_l1_cursor).toBe(START + 20);
    expect(state.l1_replay_guard).toEqual([]);
    expect(state.l1_failure).toBeNull();
  });

  it("grows a page when all rows share one recorded millisecond", async () => {
    const rows = Array.from({ length: 50 }, (_, index) => ({
      id: `off-${index}`,
      content: `same-ms off chat ${index}`,
      recordedAtMs: START,
    })).concat([
      { id: "on-a", content: "same-ms enabled chat A", recordedAtMs: START, userId: "on-user" },
      { id: "on-b", content: "same-ms enabled chat B", recordedAtMs: START, userId: "on-user" },
    ]);
    const t = await setup(rows);
    const result = await t.runner({ sessionKey: "session" });
    expect(t.prompts).toHaveLength(1);
    expect(t.prompts[0]).toContain("same-ms enabled chat A");
    expect(t.prompts[0]).toContain("same-ms enabled chat B");
    expect(t.prompts[0]).not.toContain("same-ms off chat");
    expect(t.prompts[0]!.match(/same-ms enabled chat [AB]/g)).toHaveLength(2);
    expect(result.hasMore).toBe(false);
    const checkpoint = new CheckpointManager(t.dir, { info() {}, warn() {}, error() {}, debug() {} });
    const state = checkpoint.getRunnerState(await checkpoint.read(), "session");
    expect(state.last_l1_cursor).toBe(START);
    expect(state.l1_replay_guard).toEqual([]);
  });

  it("keeps the checkpoint open when a scan read is empty, then retries the enabled chat", async () => {
    const rows = Array.from({ length: 50 }, (_, index) => ({
      id: `scan-off-${index}`,
      content: `scan off chat ${index}`,
      recordedAtMs: START + index,
    })).concat({ id: "scan-on", content: "scan enabled chat", recordedAtMs: START + 20, userId: "on-user" });
    const t = await setup(rows);
    const checkpoint = new CheckpointManager(t.dir, { info() {}, warn() {}, error() {}, debug() {} });
    const failure = {
      group_key: "scan-on",
      failure_class: "transient" as const,
      reason: "provider unavailable",
      det_attempts: 0,
      transient_streak: 1,
      first_at: START,
      last_at: START,
    };
    await checkpoint.markL1ExtractionComplete("session", 0, START - 1, undefined, {
      replayGuard: ["already-done"],
      failure,
    });
    const read = t.store.queryL0GroupedBySessionId.bind(t.store);
    const offPage = [{
      sessionId: "session", teamId: "team", userId: "off-user", agentId: "agent",
      messages: rows.slice(0, 50).map((row) => ({ ...row, role: "user" as const, timestamp: row.recordedAtMs })),
    }];
    let reads = 0;
    t.store.queryL0GroupedBySessionId = (...args) => {
      reads += 1;
      return reads === 1 ? offPage : reads === 2 ? [] : read(...args);
    };

    const first = await t.runner({ sessionKey: "session" });
    expect(first).toMatchObject({ hasMore: false, hasFullBacklog: false });
    expect(t.prompts).toEqual([]);
    const stalled = checkpoint.getRunnerState(await checkpoint.read(), "session");
    expect(stalled.last_l1_cursor).toBe(START - 1);
    expect(stalled.l1_replay_guard).toEqual(["already-done"]);
    expect(stalled.l1_failure).toEqual(failure);

    t.store.queryL0GroupedBySessionId = read;
    await t.runner({ sessionKey: "session" });
    expect(t.prompts).toHaveLength(1);
    expect(t.prompts[0]).toContain("scan enabled chat");
    expect(t.prompts[0]).not.toContain("scan off chat");
  });

  it("does not extract when reading the team setting fails, then succeeds on the next run", async () => {
    let settingFails = true;
    const prompts: string[] = [];
    const t = await setup(
      [{ id: "metadata-on", content: "metadata enabled chat", recordedAtMs: START, userId: "on-user" }],
      async () => {
        if (settingFails) throw new Error("metadata unavailable");
        return true;
      },
      async ({ prompt }) => (prompts.push(prompt ?? ""), "[]"),
    );
    await expect(t.runner({ sessionKey: "session" })).rejects.toMatchObject({ name: "L1ExtractionFailedError", reason: "exception" });
    expect(prompts).toEqual([]);
    const checkpoint = new CheckpointManager(t.dir, { info() {}, warn() {}, error() {}, debug() {} });
    const failed = checkpoint.getRunnerState(await checkpoint.read(), "session");
    expect(failed.last_l1_cursor).toBe(0);
    expect(failed.l1_replay_guard).toEqual([]);
    expect(failed.l1_failure).toMatchObject({ group_key: "", failure_class: "transient", reason: "exception: metadata unavailable", det_attempts: 0, transient_streak: 1 });
    settingFails = false;
    await t.runner({ sessionKey: "session" });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("metadata enabled chat");
    const recovered = checkpoint.getRunnerState(await checkpoint.read(), "session");
    expect(recovered.last_l1_cursor).toBe(START);
    expect(recovered.l1_replay_guard).toEqual([]);
    expect(recovered.l1_failure).toBeNull();
  });

  it("keeps an off prefix out of a retry after the model fails", async () => {
    const rows = Array.from({ length: 50 }, (_, index) => ({
      id: `failure-off-${index}`,
      content: `failure off chat ${index}`,
      recordedAtMs: START + index,
    })).concat({ id: "failure-on", content: "failure enabled chat", recordedAtMs: START + 50, userId: "on-user" });
    let modelFails = true;
    const prompts: string[] = [];
    const t = await setup(rows, undefined, async ({ prompt }) => {
      prompts.push(prompt ?? "");
      if (modelFails) throw new Error("model unavailable");
      return "[]";
    });
    await expect(t.runner({ sessionKey: "session" })).rejects.toThrow();
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("failure enabled chat");
    expect(prompts[0]).not.toContain("failure off chat");
    const checkpoint = new CheckpointManager(t.dir, { info() {}, warn() {}, error() {}, debug() {} });
    const failed = checkpoint.getRunnerState(await checkpoint.read(), "session");
    expect(failed.last_l1_cursor).toBe(START + 49);
    expect(failed.l1_replay_guard).toEqual([]);
    expect(failed.l1_failure).toMatchObject({ group_key: "failure-on", failure_class: "transient", reason: "llm_error: model unavailable", det_attempts: 0, transient_streak: 1 });
    modelFails = false;
    await t.runner({ sessionKey: "session" });
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("failure enabled chat");
    expect(prompts[1]).not.toContain("failure off chat");
    const recovered = checkpoint.getRunnerState(await checkpoint.read(), "session");
    expect(recovered.last_l1_cursor).toBe(START + 50);
    expect(recovered.l1_replay_guard).toEqual([]);
    expect(recovered.l1_failure).toBeNull();
  });

  it("uses the new state at its boundary and keeps earlier chats of a former member", async () => {
    const change = START + 2;
    const rows = [
      { id: "former-before-leaving", content: "former member old on chat", recordedAtMs: START + 1, userId: "former" },
      { id: "new-state", content: "new state boundary chat", recordedAtMs: change, userId: "new-member" },
      { id: "former-after-leaving", content: "former member off chat", recordedAtMs: change, userId: "former" },
    ];
    const t = await setup(rows, (_team, user, time) => user === "former" ? time < change : time >= change);
    await t.runner({ sessionKey: "session" });
    const promptText = t.prompts.join("\n");
    expect(promptText).toContain("former member old on chat");
    expect(promptText).toContain("new state boundary chat");
    expect(promptText).not.toContain("former member off chat");
  });
});

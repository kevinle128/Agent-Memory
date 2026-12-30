/**
 * What L2 and L3 runs record for the session history: the sessions that a run
 * read, and the lines that it added to each document. These tests run the real
 * runners over SQLite and local storage, with a fake LLM runner that writes
 * files through the storage tools it receives.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MemoryGenerationLogStore } from "../core/memory-generation-log/store.js";
import { SceneExtractor } from "../core/scene/scene-extractor.js";
import { formatSceneBlock } from "../core/scene/scene-format.js";
import { stripSceneNavigation } from "../core/scene/scene-navigation.js";
import { StorageAdapter } from "../core/storage/adapter.js";
import { LocalStorageBackend } from "../core/storage/local-backend.js";
import { VectorStore } from "../core/store/sqlite/memory-store.js";
import type { LLMRunParams, LLMRunner } from "../core/types.js";
import * as pf from "./pipeline-factory.js";
import type { PipelineLogger } from "./pipeline-factory.js";

const logger: PipelineLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
const SCOPE = "team:team-1|agent:agent-1";
const SCOPE_DIR = `profiles/${encodeURIComponent(SCOPE)}`;
const PERSONA = "# Persona\n\n- Prefers evidence before conclusions.";

let dir: string;
let store: VectorStore;
let root: StorageAdapter;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "session-history-runs-"));
  store = new VectorStore(path.join(dir, "memory.db"), 0);
  store.init();
  root = new StorageAdapter(new LocalStorageBackend(path.join(dir, "files")));
});
afterEach(async () => {
  store.close();
  await fs.rm(dir, { recursive: true, force: true });
});

const cfg = () => ({
  persona: {
    model: "test-model", promptMode: "chat", maxScenes: 15, sceneBackupCount: 1,
    triggerEveryN: 50, backupCount: 1, jev: { diagnostics: { mode: "off" } },
  },
}) as never;

function memory(id: string, sessionId: string, userId = "user-1"): void {
  const at = "2026-12-01T00:00:00.000Z";
  store.upsertL1({
    id, content: `memory ${id}`, type: "episodic", priority: 50, scene_name: "", source_message_ids: [],
    metadata: {}, timestamps: [at], createdAt: at, updatedAt: at,
    sessionKey: `key-${sessionId}`, sessionId, teamId: "team-1", userId, agentId: "agent-1",
  }, undefined);
}

const topic = (body: string) => formatSceneBlock(
  { created: "2026-10-01T00:00:00.000Z", updated: "2026-10-02T00:00:00.000Z", summary: "topic", heat: 1 }, body,
);
const write = (key: string, text: string) => root.writeFile(`${SCOPE_DIR}/${key}`, text);

/** A tool-enabled LLM runner that writes the given files of the scope. */
function writer(files: Record<string, string>): LLMRunner {
  return {
    run: async (params: LLMRunParams) => {
      for (const [name, text] of Object.entries(files)) {
        await params.storage!.writeFile(`${params.storagePrefix ?? ""}${name}`, text);
      }
      return "";
    },
  };
}

const runL2 = (llmRunner: LLMRunner) => pf.createL2Runner({
  pluginDataDir: path.join(dir, "data"), cfg: cfg(), openclawConfig: {}, vectorStore: store,
  logger, storage: root, llmRunner, instanceId: "instance-1",
})(`profile:${SCOPE}`);

const runL3 = (llmRunner: LLMRunner) => pf.createL3Runner({
  pluginDataDir: path.join(dir, "data"), cfg: cfg(), openclawConfig: {}, vectorStore: store,
  logger, storage: root, llmRunner, instanceId: "instance-1",
  scopeJudgeRunner: { run: async () => '{"leaks": []}' },
})({ teamId: "team-1", agentId: "agent-1", forceRegenerate: { reason: "test" } });

const key = (sessionId: string, userId = "user-1") => ({ teamId: "team-1", userId, agentId: "agent-1", sessionId });
const readLog = (logKey: string) => new MemoryGenerationLogStore(root, "instance-1").getByKey(logKey);

describe("L2 runs", () => {
  it("records one row for each session that the run read", async () => {
    memory("m1", "s1");
    memory("m2", "s2");
    memory("m3", "s3", "user-2");
    memory("m4", "s1");

    await runL2(writer({ "work.md": topic("new topic") }));

    const [first] = store.querySessionHistoryRuns(key("s1"));
    expect(first).toMatchObject({ layer: "l2", status: "succeeded", session_count: 3 });
    expect(store.querySessionHistoryRuns(key("s2"))[0]!.log_id).toBe(first!.log_id);
    expect(store.querySessionHistoryRuns(key("s3", "user-2"))[0]!.log_id).toBe(first!.log_id);
  });

  it("lists added lines only for the topic that the run changed", async () => {
    await write("scene_blocks/changed.md", topic("old line"));
    await write("scene_blocks/same.md", topic("same line"));
    await write("persona.md", PERSONA);
    memory("m1", "s1");

    await runL2(writer({ "changed.md": topic("old line\nnew line") }));

    const log = await readLog(store.querySessionHistoryRuns(key("s1"))[0]!.log_key);
    expect(Object.values(log!.added_lines!)).toEqual([["new line"]]);
    // The output records stay as before: every document of the scope.
    expect(log!.output_refs.length).toBeGreaterThan(1);
  });

  const rewritten = (body: string) => formatSceneBlock(
    { created: "2026-10-01T00:00:00.000Z", updated: "2026-12-01T00:00:00.000Z", summary: "new summary", heat: 7 }, body,
  );

  it("leaves out a topic when the run changed only its header", async () => {
    await write("scene_blocks/changed.md", topic("same line"));
    memory("m1", "s1");

    await runL2(writer({ "changed.md": rewritten("same line") }));

    const log = await readLog(store.querySessionHistoryRuns(key("s1"))[0]!.log_key);
    expect(log!.added_lines).toEqual({});
  });

  it("lists only the body line when the run changed the header and the body", async () => {
    await write("scene_blocks/changed.md", topic("old line"));
    memory("m1", "s1");

    await runL2(writer({ "changed.md": rewritten("old line\nnew line") }));

    const log = await readLog(store.querySessionHistoryRuns(key("s1"))[0]!.log_key);
    expect(Object.values(log!.added_lines!)).toEqual([["new line"]]);
  });

  it("lists a topic that only lost text, with no added line", async () => {
    await write("scene_blocks/changed.md", topic("kept line\nremoved line"));
    memory("m1", "s1");

    await runL2(writer({ "changed.md": topic("kept line") }));

    const log = await readLog(store.querySessionHistoryRuns(key("s1"))[0]!.log_key);
    expect(Object.values(log!.added_lines!)).toEqual([[]]);
  });

  it("lists a topic that the run deleted, with no added line", async () => {
    await write("scene_blocks/changed.md", topic("old line"));
    await write("scene_blocks/gone.md", topic("gone line"));
    memory("m1", "s1");

    await runL2(writer({ "changed.md": topic("old line\nnew line"), "gone.md": "[DELETED]" }));

    const log = await readLog(store.querySessionHistoryRuns(key("s1"))[0]!.log_key);
    expect(Object.values(log!.added_lines!).sort()).toEqual([[], ["new line"]]);
  });

  it("writes the normal log for a run that only deleted a topic", async () => {
    await write("scene_blocks/same.md", topic("same line"));
    await write("scene_blocks/gone.md", topic("gone line"));
    memory("m1", "s1");

    await runL2(writer({ "gone.md": "[DELETED]" }));

    const log = await readLog(store.querySessionHistoryRuns(key("s1"))[0]!.log_key);
    expect(log!.empty_reason).toBeUndefined();
    expect(Object.values(log!.added_lines!)).toEqual([[]]);
    expect(log!.output_refs.map((ref) => ref.record_id)).toEqual(expect.arrayContaining(Object.keys(log!.added_lines!)));
  });

  it("records the session rows of an empty run and of a failed run with their status", async () => {
    memory("m1", "s1");
    await runL2(writer({}));
    await expect(runL2({ run: async () => { throw new Error("model down"); } })).rejects.toThrow();

    expect(store.querySessionHistoryRuns(key("s1")).map((r) => [r.layer, r.status])).toEqual([
      ["l2", "succeeded"],
      ["l2", "failed"],
    ]);
  });

  const failedRunLog = () => readLog(store.querySessionHistoryRuns(key("s1"))[0]!.log_key);
  const abort = () => Object.assign(new Error("This operation was aborted"), { name: "AbortError" });

  it.each([
    ["a 503", "overloaded", () => Object.assign(new Error("Unavailable"), { statusCode: 503 })],
    ["an abort before the deadline", "aborted", abort],
    // The scene call has 5 minutes.
    ["an abort at the deadline", "timeout", () => { vi.setSystemTime(Date.now() + 300_000); return abort(); }],
  ])("writes the cause of a failed model call, for %s: %s", async (_name, kind, error) => {
    memory("m1", "s1");
    vi.useFakeTimers({ toFake: ["Date"] });

    await expect(runL2({ run: async () => { throw error(); } })).rejects.toThrow("Scene extraction failed");

    vi.useRealTimers();
    expect(await failedRunLog()).toMatchObject({ error_code: "scene_extract_failed", error_kind: kind });
  });

  it("writes no cause for a run that failed outside the model call", async () => {
    memory("m1", "s1");
    const extract = vi.spyOn(SceneExtractor.prototype, "extract").mockRejectedValueOnce(new Error("socket hang up"));

    await expect(runL2(writer({}))).rejects.toThrow("socket hang up");

    extract.mockRestore();
    const log = await failedRunLog();
    expect(log).toMatchObject({ error_code: "exception" });
    expect(log).not.toHaveProperty("error_kind");
  });

  it("succeeds when the session rows cannot be written", async () => {
    memory("m1", "s1");
    store.upsertMemoryGenerationSessions = () => { throw new Error("disk full"); };

    await expect(runL2(writer({ "work.md": topic("new topic") }))).resolves.toBeDefined();
  });
});

describe("L3 runs", () => {
  beforeEach(async () => {
    memory("m1", "s1");
    await write("persona.md", PERSONA);
    await runL2(writer({ "work.md": topic("new topic") }));
  });

  const l3Log = async () => readLog(store.querySessionHistoryL3Run(key("s1"))!.log_key);

  it("is found from a session of the earlier L2 run, with the added lines of the profile", async () => {
    await runL3(writer({ "persona.md": `${PERSONA}\n- Likes short answers.` }));

    const log = await l3Log();
    expect(log).toMatchObject({ layer: "l3", status: "succeeded" });
    expect(Object.values(log!.added_lines!)).toEqual([expect.arrayContaining(["- Likes short answers."])]);
  });

  const BODY = `${PERSONA}\n- Likes short answers.`;

  /**
   * Writes a profile, then removes its Scene Navigation section, so that the next
   * L3 run adds the section again. Also adds the L2 run that leads to that L3 run.
   */
  async function profileWithoutNavigation(): Promise<void> {
    await runL3(writer({ "persona.md": BODY }));
    memory("m2", "s2");
    await runL2(writer({ "more.md": topic("another topic") }));
    const stored = (await root.readFile(`${SCOPE_DIR}/persona.md`))!;
    await write("persona.md", `${stripSceneNavigation(stored)}\n`);
  }

  const secondL3Log = async () => readLog(store.querySessionHistoryL3Run(key("s2"))!.log_key);

  it("leaves out the profile when the run changed only its Scene Navigation", async () => {
    await profileWithoutNavigation();
    await runL3(writer({ "persona.md": BODY }));

    expect((await secondL3Log())!.added_lines).toEqual({});
  });

  it("lists only the profile lines when the run also changed the Scene Navigation", async () => {
    await profileWithoutNavigation();
    await runL3(writer({ "persona.md": `${BODY}\n- Reads the diff first.` }));

    expect(Object.values((await secondL3Log())!.added_lines!)).toEqual([["- Reads the diff first."]]);
  });

  it("is found when the run wrote the same profile again, with no added line", async () => {
    await runL3(writer({ "persona.md": `${PERSONA}\n- Likes short answers.` }));
    memory("m2", "s2");
    await runL2(writer({ "more.md": topic("another topic") }));
    const { added_lines: first } = (await l3Log())!;
    await runL3(writer({ "persona.md": `${PERSONA}\n- Likes short answers.` }));

    const log = await readLog(store.querySessionHistoryL3Run(key("s2"))!.log_key);
    expect(Object.values(first!)).toHaveLength(1);
    expect(log).toMatchObject({ layer: "l3", status: "succeeded", added_lines: {} });
  });

  it("is found when the run was empty: no topic changed since the last profile", async () => {
    // The first run stores a profile that the next run accepts as it is.
    await runL3(writer({ "persona.md": `${PERSONA}\n- Likes short answers.` }));
    memory("m2", "s2");
    await runL2(writer({}));
    await write(".metadata/checkpoint.json", JSON.stringify({
      scenes_processed: 1, memories_since_last_persona: 100, total_processed: 100, last_persona_time: "2030-01-01T00:00:00.000Z",
    }));
    const calls: LLMRunParams[] = [];

    await pf.createL3Runner({
      pluginDataDir: path.join(dir, "data"), cfg: cfg(), openclawConfig: {}, vectorStore: store,
      logger, storage: root, instanceId: "instance-1", llmRunner: { run: async (p) => { calls.push(p); return ""; } },
    })({ teamId: "team-1", agentId: "agent-1" });

    expect(calls).toHaveLength(0);
    const row = store.querySessionHistoryL3Run(key("s2"))!;
    expect(row.status).toBe("succeeded");
    expect(await readLog(row.log_key)).toMatchObject({ empty_reason: "no_changed_scenes", output_refs: [] });
  });

  it("records a failed run", async () => {
    await expect(runL3({ run: async () => { throw new Error("model down"); } })).rejects.toThrow();

    expect(store.querySessionHistoryL3Run(key("s1"))).toMatchObject({ status: "failed" });
  });
});

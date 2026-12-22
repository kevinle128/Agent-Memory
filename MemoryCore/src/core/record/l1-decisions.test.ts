/**
 * The L1 run log says what the run did with each extracted memory. These tests
 * run the real extractor on a real SQLite store with a fake model.
 */
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { extractL1Memories } from "./l1-extractor.js";
import type { MemoryRecord } from "./l1-writer.js";
import { MemoryGenerationLogStore } from "../memory-generation-log/store.js";
import type { MemoryGenerationLog } from "../memory-generation-log/types.js";
import { StorageAdapter } from "../storage/adapter.js";
import { LocalStorageBackend } from "../storage/local-backend.js";
import { VectorStore } from "../store/sqlite/memory-store.js";
import type { LLMRunner } from "../types.js";

const SCOPE = { teamId: "team-1", userId: "user-1", agentId: "agent-1" };
const NEW_TEXT = "The user deploys the billing service with the blue green script";
const BETTER_TEXT = "The user rotates the database password every single month now";
const SAME_TEXT = "The user writes all commit messages in simple English words";
const OLD_BETTER = "The user rotates the database password every quarter";
const OLD_SAME = "The user writes commit messages in simple English";

let dir: string;
let store: VectorStore;
let storage: StorageAdapter;

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "l1-decisions-"));
  store = new VectorStore(path.join(dir, "memory.db"), 0);
  store.init();
  storage = new StorageAdapter(new LocalStorageBackend(path.join(dir, "data")));
});

afterEach(async () => {
  store.close();
  await rm(dir, { recursive: true, force: true });
});

function seed(id: string, content: string): void {
  const now = new Date().toISOString();
  const record: MemoryRecord = {
    id, content, type: "persona", priority: 60, scene_name: "work",
    source_message_ids: [], metadata: {}, timestamps: [now], createdAt: now, updatedAt: now,
    version: 0, sessionKey: "key-0", sessionId: "session-0", ...SCOPE,
  };
  expect(store.upsertL1(record, undefined)).toBe(true);
}

interface Candidate { record_id: string; content: string }

/** The new memories of a conflict-detection prompt, by content, and the candidate pool. */
function readDedupPrompt(prompt: string): { ids: Map<string, string>; pool: Candidate[] } {
  const ids = new Map<string, string>();
  for (const match of prompt.matchAll(/### New Memory #\d+ \(record_id: (\S+)\)\n(\{[\s\S]*?\n\})/g)) {
    ids.set((JSON.parse(match[2]) as { content: string }).content, match[1]);
  }
  const pool = /## Unified Candidate Memory Pool[^\n]*\n\n(\[[\s\S]*?\n\])/.exec(prompt);
  return { ids, pool: pool ? (JSON.parse(pool[1]) as Candidate[]) : [] };
}

/** A model that extracts `texts` and answers the conflict detection with `judge`. */
function model(texts: string[], judge: (ids: Map<string, string>, pool: Candidate[]) => unknown): LLMRunner {
  return {
    run: async (params) => {
      if (params.taskId === "l1-extraction") {
        return JSON.stringify([{
          scene_name: "work", message_ids: ["msg-1"],
          memories: texts.map((content) => ({ content, type: "persona", priority: 60, source_message_ids: ["msg-1"] })),
        }]);
      }
      const { ids, pool } = readDedupPrompt(params.prompt);
      const reply = judge(ids, pool);
      return typeof reply === "string" ? reply : JSON.stringify(reply);
    },
  };
}

async function extract(llmRunner: LLMRunner, options: { enableDedup?: boolean } = {}) {
  return extractL1Memories({
    messages: [{ id: "msg-1", role: "user", content: "Please remember how I work with deploys, passwords and commits.", timestamp: Date.now() }],
    sessionKey: "key-1",
    sessionId: "session-1",
    ...SCOPE,
    baseDir: path.join(dir, "data"),
    config: {},
    instanceId: "instance-1",
    storage,
    options: { llmRunner, vectorStore: store, ...options },
  });
}

async function runLog(): Promise<MemoryGenerationLog> {
  const logStore = new MemoryGenerationLogStore(storage, "instance-1");
  const { items } = await logStore.list({ layer: "l1", startTimeMs: Date.now() - 60_000, endTimeMs: Date.now() + 60_000, limit: 10 });
  expect(items).toHaveLength(1);
  return (await logStore.getByKey(items[0].key))!;
}

const contentOf = async (id: string) => (await store.queryL1Records({ recordIds: [id] }))[0]?.content;

describe("L1 run log decisions", () => {
  it("records a new, an updated and a skipped memory, with the text of the replaced one", async () => {
    seed("old-better", OLD_BETTER);
    seed("old-same", OLD_SAME);

    await extract(model([NEW_TEXT, BETTER_TEXT, SAME_TEXT], (ids) => [
      { record_id: ids.get(NEW_TEXT), action: "store" },
      { record_id: ids.get(BETTER_TEXT), action: "update", target_ids: ["old-better"], merged_content: BETTER_TEXT },
      { record_id: ids.get(SAME_TEXT), action: "skip", same_as: "old-same" },
    ]));

    // The replaced memory is gone from the store; the log still has its text.
    expect(await contentOf("old-better")).toBeUndefined();
    const decisions = (await runLog()).decisions!;
    expect(decisions.map((d) => [d.text, d.action])).toEqual([[NEW_TEXT, "store"], [BETTER_TEXT, "update"], [SAME_TEXT, "skip"]]);
    expect(decisions[0]).toEqual({
      text: NEW_TEXT, type: "persona", action: "store", old_memories: [],
      stored_memory_id: expect.any(String), source_message_ids: ["msg-1"],
    });
    expect(decisions[1].old_memories).toEqual([{ id: "old-better", text: OLD_BETTER }]);
    expect(await contentOf(decisions[1].stored_memory_id!)).toBe(BETTER_TEXT);
    expect(decisions[2]).toEqual({
      text: SAME_TEXT, type: "persona", action: "skip", old_memories: [],
      same_as: { id: "old-same", text: OLD_SAME }, source_message_ids: ["msg-1"],
    });
  });

  it.each([
    ["no same_as", undefined],
    ["a same_as that was not a candidate", "not-a-candidate"],
  ])("keeps the candidates of a skipped memory when the reply has %s", async (_name, sameAs) => {
    seed("old-same", OLD_SAME);

    await extract(model([SAME_TEXT], (ids) => [{ record_id: ids.get(SAME_TEXT), action: "skip", same_as: sameAs }]));

    const [decision] = (await runLog()).decisions!;
    expect(decision.action).toBe("skip");
    expect(decision.same_as).toBeUndefined();
    expect(decision.candidates).toEqual([{ id: "old-same", text: OLD_SAME }]);
    expect(decision.comparison).toBeUndefined();
  });

  it("deletes nothing for a skip that names ids in target_ids and same_as", async () => {
    seed("old-same", OLD_SAME);
    seed("old-better", OLD_BETTER);

    await extract(model([SAME_TEXT], (ids) => [
      { record_id: ids.get(SAME_TEXT), action: "skip", target_ids: ["old-same", "old-better"], same_as: "old-same" },
    ]));

    expect(await contentOf("old-same")).toBe(OLD_SAME);
    expect(await contentOf("old-better")).toBe(OLD_BETTER);
    expect(await store.countL1()).toBe(2);
    const [decision] = (await runLog()).decisions!;
    expect(decision.old_memories).toEqual([]);
    expect(decision.stored_memory_id).toBeUndefined();
  });

  it.each([
    ["the model call fails", () => { throw new Error("model is down"); }],
    ["the reply does not parse", () => "no decision here"],
    ["the reply has no decision for the memory", () => []],
    ["the reply has an unknown action", (ids: Map<string, string>) => [{ record_id: ids.get(SAME_TEXT), action: "replace" }]],
  ])("says that the comparison failed when %s", async (_name, judge) => {
    seed("old-same", OLD_SAME);

    await extract(model([SAME_TEXT], judge));

    const [decision] = (await runLog()).decisions!;
    expect(decision).toMatchObject({ action: "store", comparison: "failed", stored_memory_id: expect.any(String) });
  });

  it("says that no comparison ran when conflict detection is off", async () => {
    seed("old-same", OLD_SAME);

    await extract(model([SAME_TEXT], () => { throw new Error("must not be asked"); }), { enableDedup: false });

    expect((await runLog()).decisions![0]).toMatchObject({ action: "store", comparison: "not_run" });
  });

  it("says that no comparison ran when the store cannot search for similar memories", async () => {
    seed("old-same", OLD_SAME);
    store.isFtsAvailable = () => false;

    await extract(model([SAME_TEXT], () => { throw new Error("must not be asked"); }));

    expect((await runLog()).decisions![0]).toMatchObject({ action: "store", comparison: "not_run" });
  });

  it("leaves the comparison out when the search finds no similar memory", async () => {
    await extract(model([NEW_TEXT], () => { throw new Error("must not be asked"); }));

    const [decision] = (await runLog()).decisions!;
    expect(decision.action).toBe("store");
    expect(decision.comparison).toBeUndefined();
  });

  it("adds one session row for a successful run and one for a failed run", async () => {
    await extract(model([NEW_TEXT], () => []));
    await extract({ run: async () => { throw new Error("model is down"); } });

    const rows = await store.querySessionHistoryRuns({ ...SCOPE, sessionId: "session-1" });
    expect(rows.map((r) => [r.layer, r.status])).toEqual([["l1", "succeeded"], ["l1", "failed"]]);
  });

  it("succeeds when the session index cannot be written", async () => {
    store.upsertMemoryGenerationSessions = () => { throw new Error("index is broken"); };

    const result = await extract(model([NEW_TEXT], () => []));

    expect(result).toMatchObject({ success: true, storedCount: 1 });
    expect((await runLog()).status).toBe("succeeded");
  });
});

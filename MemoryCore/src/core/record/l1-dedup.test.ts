/**
 * A keyword search is synchronous. The loop over the new memories gives the event
 * loop a turn before each search and a pause after it, without a change of what it
 * finds or writes.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { batchDedup } from "./l1-dedup.js";
import type { IMemoryStore } from "../store/types.js";
import { VectorStore } from "../store/sqlite/memory-store.js";
import { StorageAdapter } from "../storage/adapter.js";
import { LocalStorageBackend } from "../storage/local-backend.js";
import { CheckpointManager } from "../../utils/checkpoint.js";
import { createL1Runner } from "../../utils/pipeline-factory.js";

describe("candidate searches of new memories", () => {
  it("lets a timer run between two searches when the extraction reply arrives from I/O", async () => {
    const events: string[] = [];
    const store = {
      countL1: async () => 0,
      isFtsAvailable: () => true,
      searchL1Fts: async () => {
        const end = Date.now() + 50;
        while (Date.now() < end);
        events.push("search");
        return [];
      },
    } as unknown as IMemoryStore;
    const memories = Array.from({ length: 8 }, (_, i) => ({ record_id: `m-${i}`, content: `memory number ${i}` })) as never;
    await new Promise<void>((resolve) => fs.readFile(import.meta.filename, () => resolve()));
    const timer = setInterval(() => events.push("tick"), 10);
    try {
      await batchDedup({ memories, config: {}, vectorStore: store });
    } finally {
      clearInterval(timer);
    }
    expect(events.join(" ")).not.toContain("search search");
  });

  it("gives the event loop a turn between two searches of parallel tasks, also after a failed search", async () => {
    const events: string[] = [];
    const store = {
      countL1: async () => 0,
      isFtsAvailable: () => true,
      searchL1Fts: () => {
        if (events.push("search") === 1) throw new Error("search failed");
        return [];
      },
    } as unknown as IMemoryStore;
    const memories = (task: string) => Array.from({ length: 3 }, (_, i) => ({ record_id: `${task}-${i}`, content: `memory number ${i}` })) as never;
    let done = false;
    const tick = () => setImmediate(() => {
      events.push("turn");
      if (!done) tick();
    });
    tick();
    try {
      await Promise.all(["a", "b"].map((t) => batchDedup({ memories: memories(t), config: {}, vectorStore: store })));
    } finally {
      done = true;
    }
    expect(events.filter((e) => e === "search")).toHaveLength(6);
    expect(events.join(" ")).not.toContain("search search");
  });

  it("pauses after a search for as long as it held the event loop, also between parallel tasks", async () => {
    const spans: { start: number; end: number }[] = [];
    const store = {
      countL1: async () => 0,
      isFtsAvailable: () => true,
      searchL1Fts: () => {
        const start = performance.now();
        while (performance.now() - start < 50);
        spans.push({ start, end: performance.now() });
        return [];
      },
    } as unknown as IMemoryStore;
    const memories = (task: string) => Array.from({ length: 3 }, (_, i) => ({ record_id: `${task}-${i}`, content: `memory number ${i}` })) as never;
    await Promise.all(["a", "b"].map((t) => batchDedup({ memories: memories(t), config: {}, vectorStore: store })));
    expect(spans).toHaveLength(6);
    expect(Math.min(...spans.slice(1).map((s, i) => s.start - spans[i].end))).toBeGreaterThanOrEqual(40);
  });

  it("starts the search of another task while a search still waits for its reply", async () => {
    const events: string[] = [];
    const store = {
      countL1: async () => 0,
      isFtsAvailable: () => true,
      searchL1Fts: async () => {
        events.push("start");
        await new Promise((resolve) => setTimeout(resolve, 200));
        events.push("reply");
        return [];
      },
    } as unknown as IMemoryStore;
    const memories = (task: string) => [{ record_id: task, content: "memory number one" }] as never;
    await Promise.all(["a", "b"].map((t) => batchDedup({ memories: memories(t), config: {}, vectorStore: store })));
    expect(events).toEqual(["start", "start", "reply", "reply"]);
  });

  it("gives each memory the candidates of its own search, in the order of the memories", async () => {
    let call = 0;
    const store = {
      countL1: async () => 0,
      isFtsAvailable: () => true,
      searchL1Fts: async () => {
        const i = call++;
        return [{ record_id: `old-${i}`, content: `stored ${i}`, type: "episodic", priority: 50, scene_name: "", score: 1, timestamp_str: "", session_key: "k", session_id: "s", metadata_json: "{}" }];
      },
    } as unknown as IMemoryStore;
    const memories = Array.from({ length: 4 }, (_, i) => ({ record_id: `m-${i}`, content: `memory number ${i}` })) as never;
    let prompt = "";
    await batchDedup({ memories, config: {}, vectorStore: store, llmRunner: { run: async (p) => ((prompt = p.prompt), "[]") } });
    const listed = [...prompt.matchAll(/### New Memory #\d+ \(record_id: (m-\d)\)[\s\S]*?\[Related Candidate IDs\] (.*)/g)].map((m) => `${m[1]} ${m[2]}`);
    expect(listed).toEqual([0, 1, 2, 3].map((i) => `m-${i} ["old-${i}"]`));
  });

  it("writes nothing and keeps the L1 cursor when Core stops between two searches", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "l1-dedup-stop-"));
    const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
    const file = path.join(dir, "vectors.db");
    const store = new VectorStore(file, 0);
    store.init();
    const now = Date.now();
    store.upsertL0({ id: "msg-1", sessionKey: "s-test", sessionId: "sess-1", role: "user", messageText: "I fly to Hanoi tomorrow and visit a customer", recordedAt: new Date(now).toISOString(), timestamp: now }, undefined);
    const storage = new StorageAdapter(new LocalStorageBackend(dir));
    const events: string[] = [];
    const search = store.searchL1Fts.bind(store);
    store.searchL1Fts = (...args) => {
      if (events.push("search") === 1) {
        // The order of a stop of Core: refuse the writes of cut work, then close the stores.
        setImmediate(() => {
          events.push("stop");
          storage.refuseWrites();
          store.close();
        });
      }
      return search(...args);
    };
    const memory = (content: string) => ({ content, type: "episodic", priority: 80, source_message_ids: ["msg-1"], metadata: {} });
    let calls = 0;
    const run = createL1Runner({
      pluginDataDir: dir,
      cfg: { extraction: { enableDedup: true, maxMemoriesPerSession: 10, promptMode: "chat" }, embedding: {} } as never,
      openclawConfig: undefined,
      vectorStore: store,
      embeddingService: undefined,
      logger,
      storage,
      llmRunner: {
        run: async () => (++calls === 1
          ? JSON.stringify([{ scene_name: "trip", message_ids: ["msg-1"], memories: [memory("flies to Hanoi"), memory("visits a customer")] }])
          : "[]"),
      },
    });
    try {
      await expect(run({ sessionKey: "s-test" })).rejects.toThrow();
      expect(events.slice(0, 2)).toEqual(["search", "stop"]);

      const reopened = new VectorStore(file, 0);
      reopened.init();
      expect(await reopened.countL1()).toBe(0);
      reopened.close();
      expect(fs.existsSync(path.join(dir, "records"))).toBe(false);
      const checkpoint = new CheckpointManager(dir, logger, new StorageAdapter(new LocalStorageBackend(dir)));
      expect(checkpoint.getRunnerState(await checkpoint.read(), "s-test").last_l1_cursor).toBe(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

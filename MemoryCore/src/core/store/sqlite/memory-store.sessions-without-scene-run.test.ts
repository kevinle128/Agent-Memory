/**
 * The list of sessions whose newest memory no good scene run has read.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { parseConfig } from "../../../config.js";
import { createL1Runner, createL2Runner } from "../../../utils/pipeline-factory.js";
import { MemoryGenerationLogStore } from "../../memory-generation-log/store.js";
import type { MemoryGenerationLayer, MemoryGenerationStatus } from "../../memory-generation-log/types.js";
import { StorageAdapter } from "../../storage/adapter.js";
import { LocalStorageBackend } from "../../storage/local-backend.js";
import type { LLMRunner } from "../../types.js";
import { VectorStore } from "./memory-store.js";

let dir: string;
let store: VectorStore;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "sessions-without-scene-run-"));
  store = new VectorStore(path.join(dir, "v.db"), 0);
  store.init();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

interface Owner { teamId: string; userId: string; agentId: string; sessionId: string }

const owner = (sessionId: string, extra: Partial<Owner> = {}): Owner =>
  ({ teamId: "team-a", userId: "user-a", agentId: "agent-a", sessionId, ...extra });

let serial = 0;

/** A memory of `of` that was stored `at` ms after the epoch. */
function memory(at: number, of: Owner) {
  const iso = new Date(at).toISOString();
  store.upsertL1({
    id: `m-${++serial}`, content: "The user owns a kite.", type: "persona", priority: 50, scene_name: "shed",
    source_message_ids: [], metadata: {}, timestamps: [iso], createdAt: iso, updatedAt: iso, sessionKey: of.sessionId,
    ...of,
  } as never, undefined);
}

/** A run row of one session; returns the key of its log. */
function run(layer: MemoryGenerationLayer, status: MemoryGenerationStatus, at: number, of: Owner): string {
  const key = `key-${++serial}`;
  store.upsertMemoryGenerationSessions([{
    log_id: `log-${serial}`, log_key: key, session_id: of.sessionId, team_id: of.teamId, user_id: of.userId,
    agent_id: of.agentId, layer, status, time_ms: at,
  }]);
  return key;
}

const list = () => store.listSessionsWithoutSceneRun();
const listed = async () => (await list()).sessions.map((s) => s.sessionId);

describe("listSessionsWithoutSceneRun: which sessions are due", () => {
  // As in the real code, the row of an extraction is older than the memory that it wrote.
  const extracted = (of: Owner, at = 1_000) => {
    run("l1", "succeeded", at - 10, of);
    memory(at, of);
  };

  it("lists a session with a good extraction and no scene run", async () => {
    extracted(owner("s-1"));
    expect(await list()).toEqual({
      sessions: [{ teamId: "team-a", userId: "user-a", agentId: "agent-a", sessionId: "s-1", newestMemoryAt: 1_000, failedLogKeys: [] }],
      goodRunTimes: [],
    });
  });

  it("counts an extraction row of the same millisecond as the memory as before it", async () => {
    run("l1", "succeeded", 1_000, owner("s-1"));
    memory(1_000, owner("s-1"));
    expect(await listed()).toEqual(["s-1"]);
  });

  it("does not list a session with a good scene run after its newest memory", async () => {
    extracted(owner("s-1"));
    run("l2", "succeeded", 1_500, owner("s-1"));
    expect(await listed()).toEqual([]);
  });

  it("does not list a session whose last row before the memory is a scene run: the memory was edited later", async () => {
    extracted(owner("s-good"), 1_000);
    run("l2", "succeeded", 1_500, owner("s-good"));
    memory(2_000, owner("s-good"));
    extracted(owner("s-failed"), 1_000);
    run("l2", "failed", 1_500, owner("s-failed"));
    memory(2_000, owner("s-failed"));
    expect(await list()).toEqual({ sessions: [], goodRunTimes: [1_500] });
  });

  it("does not list a session without a run row: its memory is older than the table", async () => {
    memory(1_000, owner("s-1"));
    expect(await listed()).toEqual([]);
  });

  it("skips a failed extraction when it looks for the last row before the memory", async () => {
    run("l2", "succeeded", 500, owner("s-1"));
    run("l1", "failed", 600, owner("s-1"));
    memory(1_000, owner("s-1"));
    expect(await listed()).toEqual([]);
  });

  it("lets the last scene run after the memory decide", async () => {
    extracted(owner("s-good-failed"));
    run("l2", "succeeded", 1_500, owner("s-good-failed"));
    run("l2", "failed", 1_600, owner("s-good-failed"));
    extracted(owner("s-failed-good"));
    run("l2", "failed", 1_500, owner("s-failed-good"));
    run("l2", "succeeded", 1_600, owner("s-failed-good"));
    expect(await listed()).toEqual(["s-good-failed"]);
  });

  it("gives the logs of the failed scene runs after the last good one, newest first", async () => {
    extracted(owner("s-1"));
    run("l2", "failed", 1_100, owner("s-1"));
    run("l2", "succeeded", 1_200, owner("s-1"));
    const older = run("l2", "failed", 1_300, owner("s-1"));
    run("l1", "succeeded", 1_350, owner("s-1"));
    const newer = run("l2", "failed", 1_400, owner("s-1"));
    expect((await list()).sessions[0].failedLogKeys).toEqual([newer, older]);
  });

  it("does not list a session for a later extraction that stored nothing", async () => {
    extracted(owner("s-1"));
    run("l2", "succeeded", 1_500, owner("s-1"));
    run("l1", "succeeded", 1_600, owner("s-1"));
    expect(await listed()).toEqual([]);
  });

  it("keeps two users with the same session id apart", async () => {
    extracted(owner("s-1", { userId: "user-a" }));
    extracted(owner("s-1", { userId: "user-b" }));
    run("l2", "succeeded", 1_500, owner("s-1", { userId: "user-b" }));
    expect((await list()).sessions.map((s) => s.userId)).toEqual(["user-a"]);
  });

  it("reads the rows of the team of the newest memory when two teams share a user, agent and session id", async () => {
    extracted(owner("s-1", { teamId: "team-a" }), 1_000);
    extracted(owner("s-1", { teamId: "team-b" }), 2_000);
    // Only the other team has a scene run after that memory.
    run("l2", "succeeded", 2_500, owner("s-1", { teamId: "team-a" }));
    expect((await list()).sessions).toEqual([expect.objectContaining({ teamId: "team-b", sessionId: "s-1" })]);
  });

  it.each([
    ["different times", (i: number) => 2_000 + i],
    ["equal times", () => 2_000],
  ])("reads more than one page of scene runs with %s", async (_name, at) => {
    extracted(owner("s-1"));
    const keys = Array.from({ length: 25 }, (_, i) => run("l2", "failed", at(i), owner("s-1")));
    expect((await list()).sessions[0].failedLogKeys).toEqual(keys.reverse());
  });

  it("puts the session with the oldest newest-memory first", async () => {
    extracted(owner("s-a", { userId: "user-a" }), 3_000);
    extracted(owner("s-b", { userId: "user-b" }), 100);
    memory(4_000, owner("s-b", { userId: "user-b" }));
    extracted(owner("s-c", { userId: "user-c" }), 2_000);
    expect(await listed()).toEqual(["s-c", "s-a", "s-b"]);
  });

  it("gives the end times of the good scene runs of other sessions too", async () => {
    extracted(owner("s-due"));
    run("l2", "failed", 1_100, owner("s-due"));
    extracted(owner("s-done", { userId: "user-b" }));
    run("l2", "succeeded", 1_200, owner("s-done", { userId: "user-b" }));
    run("l2", "succeeded", 1_300, owner("s-done", { userId: "user-b" }));
    expect((await list()).goodRunTimes).toEqual([1_200, 1_300]);
  });
});

describe("listSessionsWithoutSceneRun: reads", () => {
  /** Every statement of one scan, with the number of rows of each read of many rows. */
  function watchReads() {
    const db = store.getRawDb();
    const sql: string[] = [];
    const rowCounts: number[] = [];
    const prepare = db.prepare.bind(db);
    const spy = vi.spyOn(db, "prepare").mockImplementation((text: string) => {
      sql.push(text);
      const statement = prepare(text);
      const all = statement.all.bind(statement);
      statement.all = ((...params: never[]) => {
        const rows = all(...params);
        rowCounts.push(rows.length);
        return rows;
      }) as typeof statement.all;
      return statement;
    });
    return { db, sql, rowCounts, restore: () => spy.mockRestore() };
  }

  it("uses the present indexes and limits each read", async () => {
    memory(1_000, owner("s-1"));
    const reads = watchReads();
    await list();
    reads.restore();

    const plans = reads.sql.map((text) =>
      (reads.db.prepare(`EXPLAIN QUERY PLAN ${text}`).all() as Array<{ detail: string }>).map((row) => row.detail).join(" | "));
    expect(plans).toEqual([
      expect.stringMatching(/USING COVERING INDEX idx_l1_user_agent_session/),
      expect.stringMatching(/SEARCH l1_records USING COVERING INDEX idx_l1_user_agent_session/),
      expect.stringMatching(/^SEARCH l1_records USING INDEX idx_l1_session_updated \(session_id=\? AND updated_time<\?\)$/),
      expect.stringMatching(/^SEARCH .*USING INDEX idx_memory_generation_sessions_session \(team_id=\? AND session_id=\? AND time_ms>\?\)$/),
      expect.stringMatching(/^SEARCH .*USING INDEX idx_memory_generation_sessions_session \(team_id=\? AND session_id=\? AND time_ms<\?\)$/),
    ]);
    for (const text of reads.sql) expect(text).toMatch(/LIMIT (1|10)\b/);
  });

  it("returns at most one page in each read, also when many users have one session id", async () => {
    for (let i = 0; i < 30; i++) {
      const of = owner("default", { userId: `user-${String(i).padStart(2, "0")}` });
      memory(1_000, of);
      for (let n = 0; n < 12; n++) run("l2", "failed", 2_000 + n, of);
    }
    const reads = watchReads();
    const { sessions } = await list();
    reads.restore();

    expect(sessions).toHaveLength(30);
    expect(sessions.every((s) => s.failedLogKeys.length === 12)).toBe(true);
    expect(Math.max(...reads.rowCounts)).toBe(10);
  });

  it("reads pages of 10 rows of every layer, so no read goes on until it finds scene runs", async () => {
    memory(1_000, owner("s-1"));
    for (let n = 0; n < 24; n++) run("l1", "succeeded", 2_000 + n, owner("s-1"));
    const key = run("l2", "failed", 3_000, owner("s-1"));
    const reads = watchReads();
    const { sessions } = await list();
    reads.restore();

    // One read for the newest memory, then the pages of run rows.
    expect(reads.rowCounts).toEqual([1, 10, 10, 5]);
    expect(sessions[0].failedLogKeys).toEqual([key]);
  });

  /** The conditions of the reads that take a page: only columns of their index may stand there. */
  const pageConditions = (sql: string[]) => sql.filter((text) => text.includes("LIMIT 10"))
    .map((text) => /WHERE (.*?) ORDER BY/s.exec(text)![1].replace(/\s+/g, " "));
  const INDEX_ONLY = /^session_id = \?( AND team_id = \?)? AND \((updated_time|time_ms), rowid\) [<>] \(\?, \?\)$/;

  it("reads pages to the newest memory of a session id that many users share", async () => {
    const mine = owner("default", { userId: "user-0" });
    run("l1", "succeeded", 990, mine);
    memory(1_000, mine);
    for (let i = 0; i < 12; i++) memory(2_000 + i, owner("default", { userId: `user-b${i}` }));
    const reads = watchReads();
    const { sessions } = await list();
    reads.restore();

    expect(sessions).toEqual([expect.objectContaining({ userId: "user-0", sessionId: "default" })]);
    // The first session in the list order is "user-0": its row is the 13th newest memory of the session id.
    expect(reads.rowCounts.slice(0, 2)).toEqual([10, 3]);
    expect(Math.max(...reads.rowCounts)).toBe(10);
    for (const condition of pageConditions(reads.sql)) expect(condition).toMatch(INDEX_ONLY);
    expect(pageConditions(reads.sql)).toHaveLength(3);
  });

  it.each([
    ["an extraction", "l1" as const, ["s-1"]],
    ["a scene run", "l2" as const, []],
  ])("reads pages over failed extraction rows to %s before the memory", async (_name, layer, due) => {
    run(layer, "succeeded", 100, owner("s-1"));
    for (let n = 0; n < 25; n++) run("l1", "failed", 200 + n, owner("s-1"));
    memory(1_000, owner("s-1"));
    const reads = watchReads();
    const { sessions, goodRunTimes } = await list();
    reads.restore();

    expect(sessions.map((s) => s.sessionId)).toEqual(due);
    expect(goodRunTimes).toEqual(layer === "l2" ? [100] : []);
    // The newest memory, no run row since it, then the pages before it.
    expect(reads.rowCounts).toEqual([1, 0, 10, 10, 6]);
    for (const condition of pageConditions(reads.sql)) expect(condition).toMatch(INDEX_ONLY);
  });

  it("gives other work a turn between two pages of the newest memory and of the row before it", async () => {
    const mine = owner("default", { userId: "user-0" });
    run("l1", "succeeded", 100, mine);
    for (let n = 0; n < 12; n++) run("l1", "failed", 200 + n, mine);
    memory(1_000, mine);
    for (let i = 0; i < 12; i++) memory(2_000 + i, owner("default", { userId: `user-b${i}` }));
    const reads = watchReads();
    const seen: number[] = [];
    let done = false;
    const look = () => {
      seen.push(reads.rowCounts.length);
      if (!done) setImmediate(look);
    };
    setImmediate(look);
    await list();
    done = true;
    reads.restore();

    // Between the two memory pages, between the two pages before the memory, and after the session.
    expect(seen.slice(0, 3)).toEqual([1, 4, 5]);
  });

  it("gives other work a turn after each page and each session", async () => {
    memory(1_000, owner("s-1"));
    memory(1_000, owner("s-2"));
    for (let n = 0; n < 15; n++) run("l2", "failed", 2_000 + n, owner("s-1"));
    const reads = watchReads();
    const seen: number[] = [];
    let done = false;
    const look = () => {
      seen.push(reads.rowCounts.length);
      if (!done) setImmediate(look);
    };
    setImmediate(look);
    await list();
    done = true;
    reads.restore();

    // A turn after the first page of run rows, after the second page of s-1, and before the reads of s-2.
    expect(seen.slice(0, 3)).toEqual([2, 3, 3]);
  });

  it("throws when a read fails", async () => {
    memory(1_000, owner("s-1"));
    store.getRawDb().exec("DROP TABLE memory_generation_sessions");
    await expect(list()).rejects.toThrow("no such table");
  });

  it("throws when the store is degraded", async () => {
    (store as unknown as { degraded: boolean }).degraded = true;
    await expect(list()).rejects.toThrow("degraded");
  });
});

describe("listSessionsWithoutSceneRun with the rows of the real runners", () => {
  const quiet = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
  const cfg = parseConfig({ extraction: { enableDedup: false } });

  /** One stored message without team and agent, extracted by the real runner. */
  async function extract() {
    vi.useFakeTimers({ now: 2_000, toFake: ["Date"] });
    const storage = new StorageAdapter(new LocalStorageBackend(dir));
    store.upsertL0({
      id: "msg-1", sessionKey: "s-real", sessionId: "s-real", teamId: "", agentId: "", userId: "",
      role: "user", messageText: "I keep a blue kite in the shed.", recordedAt: new Date(1_000).toISOString(), timestamp: 1_000,
    }, undefined);
    const reply = JSON.stringify([{
      scene_name: "shed", message_ids: [],
      memories: [{ content: "The user owns a kite.", type: "persona", priority: 50, source_message_ids: [], metadata: {} }],
    }]);
    await createL1Runner({
      pluginDataDir: dir, storage, vectorStore: store, embeddingService: undefined, openclawConfig: undefined, cfg,
      llmRunner: { run: async () => reply }, instanceId: "inst-a", getInstanceId: () => "inst-a", logger: quiet,
    } as never)({ sessionKey: "s-real" });
    return storage;
  }

  const sceneRun = (storage: StorageAdapter, llmRunner: LLMRunner, key: string) => createL2Runner({
    pluginDataDir: dir, storage, cfg, openclawConfig: undefined, vectorStore: store, instanceId: "inst-a",
    llmRunner, logger: quiet,
  })(key);

  const sceneKey = "profile:team:default|agent:default|session:s-real";

  it("lists the session after the extraction, and not after a good scene run", async () => {
    const storage = await extract();
    expect((await list()).sessions).toEqual([
      { teamId: "default", userId: "default", agentId: "default", sessionId: "s-real", newestMemoryAt: 2_000, failedLogKeys: [] },
    ]);

    await sceneRun(storage, { run: async () => "No scene to change." }, sceneKey);

    expect((await list()).sessions).toEqual([]);
  });

  it("lists the session with the log of a failed scene run", async () => {
    const storage = await extract();

    await expect(sceneRun(storage, { run: async () => { throw new Error("no answer"); } }, sceneKey)).rejects.toThrow("no answer");

    const [session] = (await list()).sessions;
    expect(session.failedLogKeys).toHaveLength(1);
    const log = await new MemoryGenerationLogStore(storage, "inst-a").getByKey(session.failedLogKeys[0]);
    expect(log).toMatchObject({ layer: "l2", status: "failed", error_message: "no answer" });
  });
});

import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MongoMemoryStore } from "./mongodb/memory-store.js";
import { VectorStore } from "./sqlite/memory-store.js";
import { TcvdbMemoryStore } from "./tcvdb/memory-store.js";
import type { L0CountFilter, SessionKey } from "./types.js";

const since = Date.parse("2026-11-15T02:00:00.000Z");
const until = Date.parse("2026-11-20T02:00:00.000Z");
const filter = { userId: "usr-1", timeStartMs: since, timeEndMs: until };

describe("TCVDB session count", () => {
  function storeWith(count: (collection: string, expression?: string) => Promise<number>): TcvdbMemoryStore {
    const store = new TcvdbMemoryStore({
      url: "http://127.0.0.1:1",
      username: "reader",
      apiKey: "not-a-secret",
      database: "mem",
      embeddingModel: "none",
      timeout: 1,
    });
    (store as unknown as { client: { count: typeof count } }).client = { count };
    return store;
  }

  it("filters timestamp and lets countL0 hide a failed read", async () => {
    let expression = "";
    const store = storeWith(async (_collection, value) => {
      expression = value ?? "";
      return 1;
    });
    await expect(store.countL0Exact(filter)).resolves.toBe(1);
    expect(expression).toContain('user_id = "usr-1"');
    expect(expression).toContain(`timestamp >= ${since}`);
    expect(expression).toContain(`timestamp <= ${until}`);
    expect(expression).not.toContain("recorded_at_ms");

    const failing = storeWith(async () => {
      throw new Error("tcvdb 503");
    });
    await expect(failing.countL0Exact(filter)).rejects.toThrow(/503/);
    await expect(failing.countL0(filter)).resolves.toBe(0);

    (store as unknown as { degraded: boolean }).degraded = true;
    await expect(store.countL0Exact(filter)).rejects.toThrow(/degraded/);
    await expect(store.countL0(filter)).resolves.toBe(0);
  });
});

describe("MongoDB session count", () => {
  function storeWith(
    countDocuments: (query: Record<string, unknown>, options?: { limit?: number }) => Promise<number>,
  ): MongoMemoryStore {
    const store = new MongoMemoryStore({ pool: {} as never, mongoConfig: {} as never });
    (store as unknown as { db: { collection: () => { countDocuments: typeof countDocuments } } }).db = {
      collection: () => ({ countDocuments }),
    };
    return store;
  }

  it("filters timestamp and propagates a failed read from both counts", async () => {
    let query: Record<string, unknown> = {};
    let options: { limit?: number } | undefined;
    const store = storeWith(async (value, valueOptions) => {
      query = value;
      options = valueOptions;
      return 1;
    });
    await expect(store.countL0Exact(filter, 1)).resolves.toBe(1);
    expect(query).toEqual({ user_id: "usr-1", timestamp: { $gte: since, $lte: until } });
    expect(options).toEqual({ limit: 1 });
    options = undefined;
    await expect(store.countL0Exact(filter)).resolves.toBe(1);
    expect(options).toBeUndefined();

    const failing = storeWith(async () => {
      throw new Error("mongo timeout");
    });
    await expect(failing.countL0Exact(filter)).rejects.toThrow(/timeout/);
    await expect(failing.countL0(filter)).rejects.toThrow(/timeout/);

    (store as unknown as { degraded: boolean }).degraded = true;
    await expect(store.countL0Exact(filter)).rejects.toThrow(/degraded/);
  });

  it("ensures a compound (user_id, timestamp) index on L0 for session presence queries", async () => {
    const store = new MongoMemoryStore({ pool: {} as never, mongoConfig: {} as never });
    const createdByCollection = new Map<string, Array<{ key: Record<string, number> }>>();
    const fakeDb = {
      collection: (name: string) => ({
        createIndexes: async (specs: Array<{ key: Record<string, number> }>) => {
          createdByCollection.set(name, specs);
          return [];
        },
      }),
    };
    await (store as unknown as { ensureSupportingIndexes(db: unknown): Promise<void> }).ensureSupportingIndexes(fakeDb);
    const l0Indexes = createdByCollection.get("l0_conversations") ?? [];
    expect(l0Indexes).toContainEqual({ key: { user_id: 1, timestamp: 1 } });
  });
});

describe("SQLite session count", () => {
  function storeInTempDir(): { store: VectorStore; dir: string } {
    const dir = mkdtempSync(join(tmpdir(), "l0-session-count-"));
    return { dir, store: new VectorStore(join(dir, "vectors.db"), 0) };
  }

  function row(id: string, overrides: Record<string, unknown> = {}) {
    return {
      id,
      sessionKey: "session-key",
      sessionId: "session-id",
      teamId: "team-id",
      userId: "user-id",
      agentId: "agent-id",
      taskId: "task-id",
      role: "user",
      messageText: "hello",
      recordedAt: "2026-11-15T02:00:00.000Z",
      timestamp: since,
      ...overrides,
    };
  }

  it("applies each filter when a limit is used", async () => {
    const { store, dir } = storeInTempDir();
    try {
      await store.init();
      await store.upsertL0(row("matching"));
      const cases: Array<[keyof L0CountFilter, string]> = [
        ["sessionId", "session-id"],
        ["teamId", "team-id"],
        ["userId", "user-id"],
        ["agentId", "agent-id"],
        ["taskId", "task-id"],
      ];
      for (const [field, value] of cases) {
        await store.upsertL0(row(`wrong-${field}`, { [field]: `other-${field}` }));
        expect(store.countL0Exact({ [field]: value } as L0CountFilter, 1), field).toBe(1);
        expect(store.countL0Exact({ [field]: `missing-${field}` } as L0CountFilter, 1), field).toBe(0);
      }
    } finally {
      try { store.getRawDb().close(); } catch {}
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("stops at the limit while the unbounded count stays exact", async () => {
    const { store, dir } = storeInTempDir();
    try {
      await store.init();
      for (let i = 0; i < 3; i += 1) await store.upsertL0(row(`match-${i}`));
      const filter = { userId: "user-id", timeStartMs: since, timeEndMs: until };
      expect(store.countL0Exact(filter, 1)).toBe(1);
      expect(store.countL0Exact(filter)).toBe(3);
    } finally {
      try { store.getRawDb().close(); } catch {}
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("drops a stale session presence index without losing messages", async () => {
    const { store, dir } = storeInTempDir();
    const dbPath = join(dir, "vectors.db");
    try {
      await store.init();
      await store.upsertL0(row("first"));
      await store.upsertL0(row("second", { timestamp: until }));
      store.getRawDb().exec("CREATE INDEX idx_l0_user_timestamp ON l0_conversations(user_id, timestamp)");
      store.getRawDb().close();

      const reopened = new VectorStore(dbPath, 0);
      try {
        await reopened.init();
        const indexes = reopened.getRawDb().prepare("PRAGMA index_list(l0_conversations)").all() as Array<{ name: string }>;
        expect(indexes.map((index) => index.name)).not.toContain("idx_l0_user_timestamp");
        expect(reopened.querySessionMessageIds({
          teamId: "team-id",
          userId: "user-id",
          agentId: "agent-id",
          sessionId: "session-id",
        })).toEqual(["first", "second"]);
      } finally {
        try { reopened.getRawDb().close(); } catch {}
      }
    } finally {
      try { store.getRawDb().close(); } catch {}
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not create the session presence index on a fresh file", async () => {
    const { store, dir } = storeInTempDir();
    try {
      await store.init();
      const indexes = store.getRawDb().prepare("PRAGMA index_list(l0_conversations)").all() as Array<{ name: string }>;
      expect(indexes.map((index) => index.name)).not.toContain("idx_l0_user_timestamp");
    } finally {
      try { store.getRawDb().close(); } catch {}
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("uses the user agent session index for session message ids", async () => {
    const { store, dir } = storeInTempDir();
    const dbPath = join(dir, "vectors.db");
    const key: SessionKey = { teamId: "team-id", userId: "user-id", agentId: "agent-id", sessionId: "session-id" };
    try {
      await store.init();
      await store.upsertL0(row("message"));
      store.getRawDb().exec("CREATE INDEX idx_l0_user_timestamp ON l0_conversations(user_id, timestamp)");
      store.getRawDb().close();

      const reopened = new VectorStore(dbPath, 0);
      try {
        await reopened.init();
        const db = reopened.getRawDb();
        const originalPrepare = db.prepare;
        const prepared: string[] = [];
        db.prepare = function (sql) {
          prepared.push(sql);
          return originalPrepare.call(this, sql);
        };
        try {
          expect(reopened.querySessionMessageIds(key)).toEqual(["message"]);
        } finally {
          db.prepare = originalPrepare;
        }
        expect(prepared).toHaveLength(1);
        const statement = prepared[0];
        expect(statement).toBeDefined();
        const details = reopened.getRawDb()
          .prepare(`EXPLAIN QUERY PLAN ${statement}`)
          .all(key.sessionId, key.teamId, key.userId, key.agentId) as Array<{ detail: string }>;
        expect(details.map((entry) => entry.detail).join("\n"))
          .toContain("USING INDEX idx_l0_user_agent_session");
      } finally {
        try { reopened.getRawDb().close(); } catch {}
      }
    } finally {
      try { store.getRawDb().close(); } catch {}
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

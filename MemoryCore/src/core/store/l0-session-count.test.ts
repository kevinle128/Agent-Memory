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
  function storeInTempDir(dimensions = 0): { store: VectorStore; dir: string } {
    const dir = mkdtempSync(join(tmpdir(), "l0-session-count-"));
    return { dir, store: new VectorStore(join(dir, "vectors.db"), dimensions) };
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

  function captureReads(store: VectorStore) {
    const db = store.getRawDb();
    const prepare = db.prepare;
    const statements = new Set<string>();
    db.prepare = function (sql) {
      const statement = prepare.call(this, sql);
      if (/\bl0_conversations\b/i.test(sql) && /\b(SELECT|DELETE)\b/i.test(sql)) statements.add(sql.trim());
      return statement;
    };
    return { statements, restore: () => { db.prepare = prepare; } };
  }

  function explain(db: ReturnType<VectorStore["getRawDb"]>, sql: string) {
    return db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((entry) => entry.detail).join("\n");
  }

  function combinations<T extends object>(values: T): Partial<T>[] {
    const fields = Object.entries(values);
    return Array.from({ length: 2 ** fields.length }, (_, mask) =>
      Object.fromEntries(fields.filter((_, index) => mask & (1 << index))),
    );
  }

  function scriptStatements() {
    // These scripts do not go through the store. The Tencent exporter uses the remote client.
    const statements = [
      "SELECT role, COUNT(*) AS cnt FROM l0_conversations GROUP BY role",
      "SELECT COUNT(*) FROM l0_conversations",
      "SELECT message_text, message_text, record_id, session_key, session_id, team_id, task_id, user_id, agent_id, role, recorded_at, timestamp FROM l0_conversations",
    ];
    for (const where of ["", "WHERE timestamp >= ? AND timestamp <= ? AND role = ?"]) {
      statements.push(`SELECT COUNT(*) AS cnt FROM l0_conversations ${where}`.trim());
      for (const order of ["ASC", "DESC"]) {
        statements.push(`SELECT * FROM l0_conversations ${where} ORDER BY timestamp ${order} LIMIT ? OFFSET ?`);
      }
    }
    for (const column of ["team_id", "user_id", "agent_id", "task_id", "session_id"]) {
      statements.push(`UPDATE l0_conversations SET ${column} = ? WHERE ${column} = '' OR ${column} IS NULL`);
    }
    return statements;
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

  it("uses the session question index for the limited count", async () => {
    const { store, dir } = storeInTempDir();
    try {
      await store.init();
      const db = store.getRawDb();
      expect(store.insertL0Batch(Array.from({ length: 100 }, (_, i) =>
        row(`message-${i}`, { userId: `usr-${i % 10}`, timestamp: since + i }),
      ))).toBe(100);
      const capture = captureReads(store);
      expect(store.countL0Exact(filter, 1)).toBe(1);
      capture.restore();
      expect(capture.statements.size).toBe(1);
      const [sql] = capture.statements;
      for (const analyze of [false, true]) {
        if (analyze) db.exec("ANALYZE");
        // SQLite versions differ on whether they call an expression index covering.
        expect(explain(db, sql)).toMatch(
          /SEARCH l0_conversations USING (?:COVERING )?INDEX idx_l0_session_question \(user_id=\? AND <expr>>\? AND <expr><\?\)/,
        );
      }
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps the timestamp range search for a limited count without a person", async () => {
    const { store, dir } = storeInTempDir();
    try {
      await store.init();
      const db = store.getRawDb();
      expect(store.insertL0Batch(Array.from({ length: 100 }, (_, i) =>
        row(`message-${i}`, { userId: `usr-${i % 10}`, timestamp: since + i }),
      ))).toBe(100);
      const capture = captureReads(store);
      expect(store.countL0Exact({ timeStartMs: since, timeEndMs: until }, 1)).toBe(1);
      expect(store.countL0Exact({ timeStartMs: until + 1, timeEndMs: until + 2 }, 1)).toBe(0);
      capture.restore();
      expect(capture.statements.size).toBe(1);
      const [sql] = capture.statements;
      for (const analyze of [false, true]) {
        if (analyze) db.exec("ANALYZE");
        expect(explain(db, sql)).toContain("SEARCH l0_conversations USING COVERING INDEX idx_l0_timestamp (timestamp>? AND timestamp<?)");
      }
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps the session question index away from other L0 reads", async () => {
    const { store, dir } = storeInTempDir(2);
    const capture = captureReads(store);
    try {
      // A new method that names this table needs a call below.
      const methods = Object.getOwnPropertyNames(VectorStore.prototype).filter((name) => {
        const source = String(Object.getOwnPropertyDescriptor(VectorStore.prototype, name)?.value);
        return name !== "constructor" && /\bl0_conversations\b/.test(source.replace(/\/\/.*$/gm, ""));
      });
      expect(methods.sort()).toEqual([
        "initSchema", "deleteL0Expired", "queryL0Count", "getAllL0Texts", "listL0SessionsWaiting",
        "queryL0Paginated", "listL0Sessions", "listSessionHistory", "querySessionMessageIds",
        "deleteL0BySession", "clearMemoryContent", "scopedFtsSearch", "rebuildFtsIndex",
      ].sort());

      await store.init();
      const db = store.getRawDb();
      // SQLite has no statistics for this file. Add each new index here and compare the other
      // read plans with and without it, as we do for the session question index below.
      const indexes = db.prepare("PRAGMA index_list(l0_conversations)").all();
      expect(indexes.filter((index) => index.origin !== "pk").map((index) => index.name).sort()).toEqual([
        "idx_l0_agent_recorded", "idx_l0_project_hash", "idx_l0_recorded", "idx_l0_session",
        "idx_l0_session_id", "idx_l0_session_question", "idx_l0_task", "idx_l0_team_agent",
        "idx_l0_timestamp", "idx_l0_user_agent_session", "idx_l0_user_recorded",
      ]);

      const scope = { teamId: "team-0", userId: "user-major", agentId: "agent-0", taskId: "task-0" };
      const session = { ...scope, sessionId: "session-0" };
      const isolation = { ...session, sessionKey: "session-key-0" };
      const vector = new Float32Array([1, 0]);
      expect(store.upsertL0(row("vector", isolation), vector)).toBe(true);
      store.rebuildFtsIndex();
      const rows = Array.from({ length: 2400 }, (_, i) => row(`bulk-${i}`, {
        sessionKey: `session-key-${i % 12}`,
        sessionId: `session-${i % 12}`,
        teamId: `team-${i % 3}`,
        agentId: `agent-${i % 4}`,
        userId: i < 1400 ? scope.userId : `user-${i % 5}`,
        taskId: `task-${i % 7}`,
        recordedAt: new Date(since + (i % 4)).toISOString(),
        timestamp: since + (i % 4),
      }));
      expect(store.insertL0Batch(rows)).toBe(rows.length);

      const page = { limit: 10, offset: 0 };
      const range = { timeStartMs: since, timeEndMs: until };
      const filters = combinations({ ...session, ...range });
      for (const fields of filters) {
        expect(store.countL0(fields)).toBeGreaterThan(0);
        expect(store.countL0Exact(fields)).toBeGreaterThan(0);
        for (const order of ["asc", "desc"] as const) {
          expect(store.queryL0Paginated({ ...fields, ...page, order }).rows.length).toBeGreaterThan(0);
        }
      }
      for (const fields of combinations({ ...scope, ...range })) {
        expect(store.listL0Sessions({ ...fields, ...page }).sessions.length).toBeGreaterThan(0);
      }
      for (const fields of combinations({ userId: scope.userId, sessionIdContains: session.sessionId, ...range })) {
        expect(store.listSessionHistory({ teamId: scope.teamId, ...fields, limit: 100, offset: 0 }).length).toBeGreaterThan(0);
      }
      for (const fields of combinations(isolation)) {
        // Node builds without FTS5 return no keyword results; the other plan checks still run.
        if (store.isFtsAvailable()) expect(store.searchL0Fts("hello", 10, fields).length).toBeGreaterThan(0);
        expect(store.searchL0Vector(vector, 10, undefined, fields)).toHaveLength(1);
      }
      for (const cursor of [undefined, since]) {
        store.queryL0ForL1(isolation.sessionKey, cursor);
        store.queryL0GroupedBySessionId(isolation.sessionKey, cursor);
        await store.listL0SessionsWaiting(() => cursor ?? 0);
      }
      store.queryL0RecordsCursor("", 10);
      store.getAllL0Texts();
      store.querySessionMessageIds(session);
      store.deleteL0("missing", scope);
      store.deleteL0BySession("missing");
      store.upsertL0(row("expired", { recordedAt: new Date(since - 1).toISOString() }), undefined);
      expect(store.deleteL0Expired(new Date(since).toISOString())).toBe(1);
      store.clearMemoryContent({ teamId: "missing", agentId: "missing" });
      store.clearMemoryContent({ teamId: "missing", agentId: "missing", userId: "missing" });

      const other = new Set(capture.statements);
      for (const sql of scriptStatements()) other.add(sql);
      capture.statements.clear();
      for (const fields of filters) expect(store.countL0Exact(fields, 1)).toBe(1);
      capture.restore();
      const limited = capture.statements;
      expect(limited.size).toBe(filters.length);
      for (const sql of limited) expect(sql).toContain("LIMIT ?");
      const statements = new Set([...other, ...limited]);
      const changed = new Set<string>();
      const counts: string[] = [];
      for (const analyze of [false, true]) {
        if (analyze) db.exec("ANALYZE");
        const before = new Map([...statements].map((sql) => [sql, explain(db, sql)]));
        // Rollback restores the exact index under test for the next comparison.
        db.exec("BEGIN; DROP INDEX idx_l0_session_question");
        const differences = [...statements].filter((sql) => before.get(sql) !== explain(db, sql));
        db.exec("ROLLBACK");
        const unexpected = differences.filter((sql) => other.has(sql));
        for (const sql of unexpected) changed.add(sql);
        const mode = analyze ? "with statistics" : "without statistics";
        const limitedChanges = differences.length - unexpected.length;
        counts.push(`${mode}: ${unexpected.length}/${other.size} other, ${limitedChanges}/${limited.size} limited`);
      }
      const [first] = changed;
      expect(changed.size, `${counts.join(", ")}. First change: ${first}`).toBe(0);
    } finally {
      capture.restore();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("replaces the old index once without losing messages", async () => {
    const { store, dir } = storeInTempDir();
    const dbPath = join(dir, "vectors.db");
    let current = store;
    try {
      await current.init();
      current.upsertL0(row("first"), undefined);
      current.upsertL0(row("second", { timestamp: until }), undefined);
      current.getRawDb().exec(`
        DROP INDEX IF EXISTS idx_l0_session_question;
        DROP INDEX IF EXISTS idx_l0_user_timestamp;
        CREATE INDEX idx_l0_user_timestamp ON l0_conversations(user_id, timestamp);
      `);
      current.close();

      current = new VectorStore(dbPath, 0);
      await current.init();
      const db = current.getRawDb();
      const indexes = db.prepare("PRAGMA index_list(l0_conversations)").all().map((index) => index.name);
      expect(indexes).not.toContain("idx_l0_user_timestamp");
      expect(indexes).toContain("idx_l0_session_question");
      expect(current.querySessionMessageIds({
        teamId: "team-id", userId: "user-id", agentId: "agent-id", sessionId: "session-id",
      })).toEqual(["first", "second"]);
      // Dropping the index also deletes its statistics.
      db.exec("ANALYZE idx_l0_session_question");
      const stats = "SELECT stat FROM sqlite_stat1 WHERE idx = 'idx_l0_session_question'";
      const before = db.prepare(stats).get();
      expect(before).toBeDefined();
      current.close();

      current = new VectorStore(dbPath, 0);
      await current.init();
      expect(current.getRawDb().prepare(stats).get()).toEqual(before);
    } finally {
      current.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("creates the session question index on a fresh file", async () => {
    const { store, dir } = storeInTempDir();
    try {
      await store.init();
      const indexes = store.getRawDb().prepare("PRAGMA index_list(l0_conversations)").all() as Array<{ name: string }>;
      expect(indexes.map((index) => index.name)).not.toContain("idx_l0_user_timestamp");
      expect(indexes.map((index) => index.name)).toContain("idx_l0_session_question");
    } finally {
      try { store.getRawDb().close(); } catch {}
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps equal-time message order in both directions", async () => {
    const { store, dir } = storeInTempDir();
    try {
      await store.init();
      store.upsertL0(row("first"), undefined);
      store.upsertL0(row("second"), undefined);
      const query = () => (["asc", "desc"] as const).map((order) =>
        store.queryL0Paginated({ userId: "user-id", limit: 10, offset: 0, order }).rows.map((value) => value.record_id),
      );
      const withIndex = query();
      for (const ids of withIndex) expect(ids).toHaveLength(2);
      store.getRawDb().exec("DROP INDEX idx_l0_session_question");
      expect(query()).toEqual(withIndex);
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
        const capture = captureReads(reopened);
        expect(reopened.querySessionMessageIds(key)).toEqual(["message"]);
        capture.restore();
        expect(capture.statements.size).toBe(1);
        const [sql] = capture.statements;
        expect(explain(db, sql)).toContain("USING INDEX idx_l0_user_agent_session");
      } finally {
        try { reopened.getRawDb().close(); } catch {}
      }
    } finally {
      try { store.getRawDb().close(); } catch {}
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

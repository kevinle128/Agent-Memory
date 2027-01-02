import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MongoMemoryStore } from "./mongodb/memory-store.js";
import { VectorStore } from "./sqlite/memory-store.js";
import { TcvdbMemoryStore } from "./tcvdb/memory-store.js";
import type { L0CountFilter, L0SessionListFilter, SessionHistoryListFilter, SessionKey } from "./types.js";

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

  const whereAll = (conditions: Array<[string, string | number | undefined]>) => {
    const used = conditions.filter((c): c is [string, string | number] => c[1] !== undefined);
    return { text: used.map(([sql]) => sql).join(" AND "), values: used.map(([, value]) => value) };
  };

  function expectedL0Sessions(store: VectorStore, filter: L0SessionListFilter) {
    const db = store.getRawDb();
    const { text, values } = whereAll([
      ["team_id = ?", filter.teamId], ["user_id = ?", filter.userId], ["agent_id = ?", filter.agentId],
      ["task_id = ?", filter.taskId], ["timestamp >= ?", filter.timeStartMs], ["timestamp <= ?", filter.timeEndMs],
    ]);
    const where = text ? `WHERE ${text}` : "";
    const and = where ? `${where} AND` : "WHERE";
    const total = db.prepare(`SELECT COUNT(DISTINCT session_id) AS cnt FROM l0_conversations ${where}`).get(...values)!.cnt;
    const groups = db.prepare(
      `SELECT session_id, MIN(timestamp) AS first_ts, MAX(timestamp) AS last_ts, COUNT(*) AS message_count
       FROM l0_conversations ${where} GROUP BY session_id ORDER BY last_ts DESC, session_id ASC LIMIT ? OFFSET ?`,
    ).all(...values, filter.limit, filter.offset);
    const sessions = groups.map((g) => {
      const question = db.prepare(
        `SELECT substr(message_text, 1, 60) AS text FROM l0_conversations ${and} session_id = ? AND role = 'user'
         ORDER BY timestamp ASC, recorded_at ASC LIMIT 1`,
      ).get(...values, g.session_id);
      const project = db.prepare(
        `SELECT project_key, project_hash, project_name FROM l0_conversations ${and} session_id = ? AND project_hash != ''
         ORDER BY timestamp DESC LIMIT 1`,
      ).get(...values, g.session_id);
      return {
        ...g,
        first_user_message: question?.text ?? "",
        project_key: project?.project_key ?? "",
        project_hash: project?.project_hash ?? "",
        project_name: project?.project_name ?? "",
        l1_count: 0,
      };
    });
    return { sessions, total };
  }

  function expectedSessionHistory(store: VectorStore, filter: SessionHistoryListFilter) {
    const db = store.getRawDb();
    const range = whereAll([["timestamp >= ?", filter.timeStartMs], ["timestamp <= ?", filter.timeEndMs]]);
    const inRange = range.text ? ` AND ${range.text}` : "";
    const list = whereAll([
      ["team_id = ?", filter.teamId], ["user_id = ?", filter.userId], ["instr(session_id, ?) > 0", filter.sessionIdContains],
    ]);
    const groups = db.prepare(
      `SELECT session_id, user_id, agent_id, MAX(timestamp) AS last_ts FROM l0_conversations
       WHERE ${list.text} AND session_id NOT IN ('', 'default')${inRange}
       GROUP BY session_id, user_id, agent_id
       ORDER BY last_ts DESC, session_id ASC, user_id ASC, agent_id ASC LIMIT ? OFFSET ?`,
    ).all(...list.values, ...range.values, filter.limit, filter.offset);
    const session = "session_id = ? AND team_id = ? AND user_id = ? AND agent_id = ?";
    return groups.map((g) => {
      const ids = [g.session_id, filter.teamId, g.user_id, g.agent_id, ...range.values];
      const totals = db.prepare(
        `SELECT MIN(timestamp) AS first_ts, COUNT(*) AS message_count FROM l0_conversations WHERE ${session}${inRange}`,
      ).get(...ids)!;
      const question = db.prepare(
        `SELECT substr(message_text, 1, 60) AS text FROM l0_conversations WHERE ${session} AND role = 'user'${inRange}
         ORDER BY timestamp ASC, recorded_at ASC LIMIT 1`,
      ).get(...ids);
      return { ...g, ...totals, first_user_message: question?.text ?? "", l1_count: 0, has_failed_run: false };
    });
  }

  async function withStore(test: (store: VectorStore, dir: string) => Promise<void>): Promise<void> {
    const { store, dir } = storeInTempDir();
    try {
      await store.init();
      await test(store, dir);
    } finally {
      vi.restoreAllMocks();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  function scriptStatements() {
    // These scripts do not go through the store. The Tencent exporter uses the remote client.
    const statements = [
      "SELECT role, COUNT(*) AS cnt FROM l0_conversations GROUP BY role",
      "SELECT COUNT(*) FROM l0_conversations",
      "SELECT message_text, message_text, record_id, session_key, session_id, team_id, task_id, user_id, agent_id, role, recorded_at, timestamp FROM l0_conversations",
    ];
    const readLocalMemoryColumns = ["record_id", "session_key", "session_id", "role", "message_text", "recorded_at", "timestamp"];
    const filters = [
      ...combinations(Object.fromEntries(readLocalMemoryColumns.map((column) => [column, `${column} = ?`]))).map((used) => Object.values(used)),
      ...readLocalMemoryColumns.flatMap((column) => ["<>", ">=", "<=", ">", "<"].map((operator) => [`${column} ${operator} ?`])),
    ];
    for (const range of combinations({ since: "timestamp >= ?", until: "timestamp <= ?" })) {
      for (const filter of filters) {
        const clauses = [...Object.values(range), ...filter];
        const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
        statements.push(`SELECT COUNT(*) AS cnt FROM l0_conversations ${where}`.trim());
        for (const order of ["ASC", "DESC"]) {
          statements.push(`SELECT * FROM l0_conversations ${where} ORDER BY timestamp ${order} LIMIT ? OFFSET ?`);
        }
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
        "idx_l0_session_id", "idx_l0_session_list", "idx_l0_session_question", "idx_l0_task", "idx_l0_team_agent",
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
        expect((await store.listL0Sessions({ ...fields, ...page })).sessions.length).toBeGreaterThan(0);
      }
      for (const fields of combinations({ userId: scope.userId, sessionIdContains: session.sessionId, ...range })) {
        expect((await store.listSessionHistory({ teamId: scope.teamId, ...fields, limit: 100, offset: 0 })).length).toBeGreaterThan(0);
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
        for (const index of ["idx_l0_session_question", "idx_l0_session_list"]) {
          // A statement that names an index cannot be prepared without it.
          const compared = [...statements].filter((sql) => !sql.includes(`INDEXED BY ${index}`));
          const before = new Map(compared.map((sql) => [sql, explain(db, sql)]));
          // Rollback restores the exact index under test for the next comparison.
          db.exec(`BEGIN; DROP INDEX ${index}`);
          const differences = compared.filter((sql) => before.get(sql) !== explain(db, sql));
          db.exec("ROLLBACK");
          const unexpected = differences.filter((sql) => index !== "idx_l0_session_question" || other.has(sql));
          for (const sql of unexpected) changed.add(sql);
          const mode = analyze ? "with statistics" : "without statistics";
          counts.push(`${index} ${mode}: ${unexpected.length}/${compared.length} unexpected`);
        }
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

  it("reads the page and the totals of the session history from the session list index alone", () => withStore(async (store) => {
    const db = store.getRawDb();
    await store.upsertL0(row("message"), undefined);
    const capture = captureReads(store);
    for (const fields of combinations({ userId: "user-id", sessionIdContains: "session", timeStartMs: since, timeEndMs: until })) {
      await store.listSessionHistory({ teamId: "team-id", ...fields, limit: 10, offset: 0 });
    }
    capture.restore();
    const numbers = [...capture.statements].filter((sql) => /AS (last_ts|message_count)\b/.test(sql));
    expect(numbers.length).toBeGreaterThan(16);
    for (const analyze of [false, true]) {
      if (analyze) db.exec("ANALYZE");
      for (const sql of numbers) {
        expect(sql).toContain("INDEXED BY idx_l0_session_list");
        expect(explain(db, sql)).toContain("USING COVERING INDEX idx_l0_session_list");
      }
    }
  }));

  it("reads the count and the page of a team session list from the session list index alone", () => withStore(async (store) => {
    const db = store.getRawDb();
    await store.upsertL0(row("message"), undefined);
    const capture = captureReads(store);
    const scopes = combinations({ userId: "user-id", agentId: "agent-id", timeStartMs: since, timeEndMs: until });
    for (const fields of scopes) await store.listL0Sessions({ teamId: "team-id", ...fields, limit: 10, offset: 0 });
    capture.restore();
    const numbers = [...capture.statements].filter((sql) => /COUNT\(DISTINCT session_id\)|AS message_count\b/.test(sql));
    expect(numbers).toHaveLength(2 * scopes.length);
    for (const analyze of [false, true]) {
      if (analyze) db.exec("ANALYZE");
      for (const sql of numbers) {
        expect(sql).toContain("INDEXED BY idx_l0_session_list");
        expect(explain(db, sql)).toContain("USING COVERING INDEX idx_l0_session_list");
      }
    }
  }));

  it("gives each scope the same sessions as plain statements on the table", () => withStore(async (store) => {
    const rows: Array<[string, Record<string, unknown>]> = [
      ["a1", { sessionId: "shared", projectHash: "p1", projectKey: "key-1", projectName: "one" }],
      ["a2", { sessionId: "shared", userId: "user-2", messageText: "of the second person" }],
      ["b1", { sessionId: "two-agents" }],
      ["b2", { sessionId: "two-agents", agentId: "agent-2", messageText: "to the second agent", projectHash: "p2" }],
      ["c1", { sessionId: "no-question", role: "assistant" }],
      ["d1", { sessionId: "default" }],
      ["e1", { sessionId: "no-session" }],
      ["f1", { sessionId: "other-task", taskId: "task-2" }],
      ["g1", { sessionId: "other-team", teamId: "team-2" }],
      ["h1", { sessionId: "shared", timestamp: since - 10_000, messageText: "before the range" }],
      ["i1", { sessionId: "shared", timestamp: until + 10_000, projectHash: "p3" }],
    ];
    for (const [i, [id, overrides]] of rows.entries()) await store.upsertL0(row(id, { timestamp: since + i, ...overrides }), undefined);
    store.getRawDb().exec("UPDATE l0_conversations SET session_id = NULL WHERE record_id = 'e1'");

    const filters = combinations({
      teamId: "team-id", userId: "user-id", agentId: "agent-id", taskId: "task-id", timeStartMs: since, timeEndMs: until,
    });
    for (const fields of filters) {
      for (const page of [{ limit: 100, offset: 0 }, { limit: 2, offset: 1 }]) {
        const filter = { ...fields, ...page };
        expect(await store.listL0Sessions(filter), JSON.stringify(filter)).toEqual(expectedL0Sessions(store, filter));
      }
    }
  }));

  it("takes the message that was stored first when times are equal", () => withStore(async (store) => {
    for (const [hash, text] of [["m", "stored first"], ["a", "stored second"], ["z", "stored third"]]) {
      await store.upsertL0(row(hash, { projectHash: hash, messageText: text }), undefined);
    }
    const scope = { teamId: "team-id", userId: "user-id", agentId: "agent-id", limit: 10, offset: 0 };
    const history = { teamId: "team-id", limit: 10, offset: 0 };
    for (const analyze of [false, true]) {
      if (analyze) store.getRawDb().exec("ANALYZE");
      const listed = await store.listL0Sessions(scope);
      expect(listed.sessions[0]).toMatchObject({ first_user_message: "stored first", project_hash: "m" });
      const [session] = await store.listSessionHistory(history);
      expect(session.first_user_message).toBe("stored first");
      // Plain statements leave equal times to the plan, and statistics change the plan.
      if (!analyze) {
        expect(listed).toEqual(expectedL0Sessions(store, scope));
        expect([session]).toEqual(expectedSessionHistory(store, history));
      }
    }
  }));

  it("gives the same session history as plain statements on the table, page by page", () => withStore(async (store) => {
    const day = 24 * 60 * 60 * 1000;
    const now = Date.now();
    const rows: Array<[string, Record<string, unknown>]> = [
      ["a1", { sessionId: "tie-b", timestamp: now }],
      ["a2", { sessionId: "tie-a", timestamp: now }],
      ["a3", { sessionId: "tie-a", userId: "user-2", timestamp: now }],
      ["a4", { sessionId: "tie-a", agentId: "agent-2", timestamp: now }],
      ["b1", { sessionId: "long", timestamp: now - 90 * day, messageText: "the first question" }],
      ["b2", { sessionId: "long", timestamp: now - day }],
      ["c1", { sessionId: "old", timestamp: now - 60 * day, role: "assistant" }],
      ["c2", { sessionId: "older", userId: "user-2", timestamp: now - 400 * day }],
      ["d1", { sessionId: "default", timestamp: now }],
      ["e1", { sessionId: "other-team", teamId: "team-2", timestamp: now }],
    ];
    for (const [id, overrides] of rows) await store.upsertL0(row(id, overrides), undefined);

    const filters = combinations({
      userId: "user-id", sessionIdContains: "ol", timeStartMs: now - 70 * day, timeEndMs: now - day,
    });
    const pages = [{ limit: 100, offset: 0 }, ...[0, 2, 4, 6].map((offset) => ({ limit: 2, offset }))];
    for (const fields of filters) {
      for (const page of pages) {
        const filter = { teamId: "team-id", ...fields, ...page };
        expect(await store.listSessionHistory(filter), JSON.stringify(filter)).toEqual(expectedSessionHistory(store, filter));
      }
    }
  }));

  async function threeSessions(store: VectorStore): Promise<void> {
    for (const [i, sessionId] of ["c", "b", "a"].entries()) {
      for (const n of [1, 2]) await store.upsertL0(row(`${sessionId}${n}`, { sessionId, timestamp: since + i * 10 + n }), undefined);
    }
  }

  const lists = {
    listSessionHistory: async (store: VectorStore) => await store.listSessionHistory({ teamId: "team-id", limit: 2, offset: 0 }),
    listL0Sessions: async (store: VectorStore) => (await store.listL0Sessions({ teamId: "team-id", limit: 2, offset: 0 })).sessions,
  };

  it.each(Object.entries(lists))("%s lets other work run while its sessions take long to read", (_name, list) => withStore(async (store) => {
    await threeSessions(store);
    let clock = 0;
    vi.spyOn(performance, "now").mockImplementation(() => (clock += 60));
    let turn = false;
    setImmediate(() => { turn = true; });

    await list(store);

    expect(turn).toBe(true);
  }));

  const losses = {
    "is deleted": { lost: ["b1", "b2"], kept: [], question: "", project: "" },
    "loses its newest message": { lost: ["b2"], kept: ["b1"], question: "asked anew", project: "new" },
  };

  describe.each(Object.entries(lists))("%s", (name, list) => {
    const title = "keeps the numbers of its start and reads the text after a pause between sessions when a session of the page %s";
    it.each(Object.entries(losses))(title, (_loss, { lost, kept, question, project }) => withStore(async (store) => {
      await threeSessions(store);
      let clock = 0;
      const lessThanAPauseMs = 30;
      vi.spyOn(performance, "now").mockImplementation(() => (clock += lessThanAPauseMs));
      const changed: boolean[] = [];
      setImmediate(() => {
        changed.push(...lost.map((id) => store.deleteL0(id)));
        changed.push(...kept.map((id) => store.upsertL0(
          row(id, { sessionId: "b", timestamp: since + 11, messageText: question, projectHash: project }), undefined,
        )));
      });

      const page = await list(store);

      expect(changed).toEqual([...lost, ...kept].map(() => true));
      expect(page[1]).toMatchObject({ first_user_message: question });
      if (name === "listL0Sessions") expect(page[1]).toMatchObject({ project_hash: project });
      expect(page.map(({ session_id, first_ts, last_ts, message_count }) => ({ session_id, first_ts, last_ts, message_count }))).toEqual([
        { session_id: "a", first_ts: since + 21, last_ts: since + 22, message_count: 2 },
        { session_id: "b", first_ts: since + 11, last_ts: since + 12, message_count: 2 },
      ]);
    }));
  });

  it("counts the sessions of a team before the pause", () => withStore(async (store) => {
    await threeSessions(store);
    let clock = 0;
    vi.spyOn(performance, "now").mockImplementation(() => (clock += 60));
    const deleted: boolean[] = [];
    setImmediate(() => { deleted.push(store.deleteL0("b1"), store.deleteL0("b2")); });

    const { total } = await store.listL0Sessions({ teamId: "team-id", limit: 2, offset: 0 });

    expect(deleted).toEqual([true, true]);
    expect(total).toBe(3);
  }));

  it("adds the session list index to a file that has none, and keeps its messages", () => withStore(async (store, dir) => {
    await store.upsertL0(row("message"), undefined);
    store.getRawDb().exec("DROP INDEX IF EXISTS idx_l0_session_list");
    store.close();

    const reopened = new VectorStore(join(dir, "vectors.db"), 0);
    try {
      await reopened.init();
      const indexes = reopened.getRawDb().prepare("PRAGMA index_list(l0_conversations)").all().map((index) => index.name);
      expect(indexes).toContain("idx_l0_session_list");
      expect(await reopened.listSessionHistory({ teamId: "team-id", limit: 10, offset: 0 })).toMatchObject([{ message_count: 1 }]);
    } finally {
      reopened.close();
    }
  }));
});

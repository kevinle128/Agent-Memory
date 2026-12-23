/**
 * The index from a session to its memory runs keeps one row for each user of a
 * session id. A database of an earlier release has the key (log_id, session_id);
 * the store rebuilds that table at start.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { generationSessionRows, type MemoryGenerationLog } from "../../memory-generation-log/types.js";
import { VectorStore } from "./memory-store.js";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");

/** The table and indexes as the earlier release created them. */
const OLD_SCHEMA = `
  CREATE TABLE memory_generation_sessions (
    log_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    team_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    layer TEXT NOT NULL CHECK (layer IN ('l1','l2','l3')),
    status TEXT NOT NULL,
    time_ms INTEGER NOT NULL,
    log_key TEXT NOT NULL,
    PRIMARY KEY (log_id, session_id)
  );
  CREATE INDEX idx_memory_generation_sessions_session
    ON memory_generation_sessions(team_id, session_id, time_ms);
  CREATE INDEX idx_memory_generation_sessions_scope
    ON memory_generation_sessions(team_id, user_id, agent_id, layer, time_ms);
  INSERT INTO memory_generation_sessions VALUES
    ('log-1', 's1', 'team-1', 'user-1', 'agent-1', 'l1', 'succeeded', 1000, 'key-1'),
    ('log-2', 's1', 'team-1', 'user-1', 'agent-1', 'l2', 'failed', 2000, 'key-2'),
    ('log-2', 's2', 'team-1', 'user-2', 'agent-1', 'l2', 'failed', 2000, 'key-2'),
    ('log-3', '', 'team-1', '', 'agent-1', 'l3', 'succeeded', 3000, 'key-3');
`;

const log = {
  log_id: "log-4", team_id: "team-1", agent_id: "agent-1", layer: "l2", status: "succeeded", finished_at_ms: 4000,
} as MemoryGenerationLog;
/** One run that read two users of the session id "shared". */
const twoUsers = () => generationSessionRows(log, "key-4", [
  { sessionId: "shared", userId: "user-1" },
  { sessionId: "shared", userId: "user-2" },
  { sessionId: "shared", userId: "user-1" },
]);

let dir: string;
let file: string;
let store: VectorStore | undefined;
const warnings: string[] = [];
const logger = { info: () => {}, warn: (m: string) => { warnings.push(m); }, error: () => {}, debug: () => {} };

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "session-index-"));
  file = path.join(dir, "memory.db");
  warnings.length = 0;
});
afterEach(() => {
  vi.restoreAllMocks();
  store?.close();
  store = undefined;
  fs.rmSync(dir, { recursive: true, force: true });
});

function read<T>(sql: string): T[] {
  const db = new DatabaseSync(file);
  try {
    return db.prepare(sql).all() as T[];
  } finally {
    db.close();
  }
}
const rows = () => read<Record<string, unknown>>("SELECT * FROM memory_generation_sessions ORDER BY log_id, session_id, user_id");
const schema = () => read<{ name: string; rootpage: number; sql: string | null }>(
  "SELECT name, rootpage, sql FROM sqlite_master WHERE tbl_name LIKE 'memory_generation_sessions%' ORDER BY name",
);
const keyColumns = () => read<{ name: string }>(
  "SELECT name FROM pragma_table_info('memory_generation_sessions') WHERE pk > 0 ORDER BY pk",
).map((c) => c.name);

function createOldDatabase(): Record<string, unknown>[] {
  const db = new DatabaseSync(file);
  db.exec(OLD_SCHEMA);
  db.close();
  return rows();
}

function open(): VectorStore {
  store?.close();
  store = new VectorStore(file, 0, logger);
  store.init();
  return store;
}

describe("session index of memory runs", () => {
  it("keeps one row for each user of a session id", () => {
    open().upsertMemoryGenerationSessions(twoUsers());

    expect(rows().map((r) => [r.session_id, r.user_id])).toEqual([["shared", "user-1"], ["shared", "user-2"]]);
  });

  it("keeps every row of a database with the old key, and then takes both users", () => {
    const before = createOldDatabase();

    const current = open();

    expect(rows()).toEqual(before);
    expect(keyColumns()).toEqual(["log_id", "session_id", "user_id"]);
    expect(schema().map((o) => o.name)).toEqual(expect.arrayContaining([
      "idx_memory_generation_sessions_scope", "idx_memory_generation_sessions_session", "memory_generation_sessions",
    ]));
    expect(schema().some((o) => o.name.includes("rebuild"))).toBe(false);
    current.upsertMemoryGenerationSessions(twoUsers());
    expect(rows()).toHaveLength(before.length + 2);
    expect(warnings).toEqual([]);
  });

  it("changes nothing at a second start", () => {
    createOldDatabase();
    open();
    const first = { schema: schema(), rows: rows() };

    open();

    expect({ schema: schema(), rows: rows() }).toEqual(first);
  });

  it("leaves a transaction of the caller open, and changes the key at the next start", () => {
    const before = createOldDatabase();
    store = new VectorStore(file, 0, logger);
    const db = store.getRawDb();
    db.exec("BEGIN");
    db.exec("INSERT INTO memory_generation_sessions VALUES ('log-caller', 's9', 'team-1', 'user-1', 'agent-1', 'l1', 'succeeded', 5000, 'key-9')");

    store.init();
    db.exec("COMMIT");

    expect(rows()).toHaveLength(before.length + 1);
    expect(keyColumns()).toEqual(["log_id", "session_id"]);
    expect(warnings).toEqual([expect.stringContaining("The session index keeps its old key")]);

    open();
    expect(keyColumns()).toEqual(["log_id", "session_id", "user_id"]);
    expect(rows()).toHaveLength(before.length + 1);
  });

  it("keeps the old table and a working store when the change fails in the middle", () => {
    const before = createOldDatabase();
    const exec = DatabaseSync.prototype.exec;
    // At the rename the old table is already dropped inside the transaction.
    vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: InstanceType<typeof DatabaseSync>, sql: string) {
      if (sql.includes("RENAME TO memory_generation_sessions")) throw new Error("disk is full");
      return exec.call(this, sql);
    });

    const current = open();

    expect(current.isDegraded()).toBe(false);
    expect(keyColumns()).toEqual(["log_id", "session_id"]);
    expect(rows()).toEqual(before);
    expect(schema().some((o) => o.name.includes("rebuild"))).toBe(false);
    expect(warnings).toEqual([expect.stringContaining("disk is full")]);
    expect(warnings[0]).not.toContain("user-1");
    current.upsertMemoryGenerationSessions(twoUsers());
    expect(current.querySessionHistoryRuns({ teamId: "team-1", userId: "user-2", agentId: "agent-1", sessionId: "shared" })).toHaveLength(1);

    vi.restoreAllMocks();
    open();
    expect(keyColumns()).toEqual(["log_id", "session_id", "user_id"]);
    expect(rows()).toHaveLength(before.length + 1);
  });
});

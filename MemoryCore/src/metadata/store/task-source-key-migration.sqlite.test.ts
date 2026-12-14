import { describe, it, expect } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { SqliteMetadataStore } from "./sqlite-adapter.js";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");

/** The task table as an earlier build made it: no source_key column, no index on it. */
const OLD_TASK_TABLE = `
  CREATE TABLE meta_tasks (
    task_id TEXT PRIMARY KEY,
    team_id TEXT NOT NULL,
    creator_user_id TEXT NOT NULL,
    title TEXT NOT NULL,
    description TEXT,
    source_type TEXT NOT NULL DEFAULT 'manual',
    source_url TEXT,
    status TEXT NOT NULL DEFAULT 'running',
    auto_assign_floating_assets INTEGER NOT NULL DEFAULT 0,
    risk_level TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    metadata_json TEXT NOT NULL DEFAULT '{}'
  );
  CREATE INDEX idx_meta_tasks_team_status ON meta_tasks(team_id, status, created_at DESC);
`;

describe("task source key on an existing sqlite database", () => {
  it("adds the column and the index at start, keeps every task, and starts again without error", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "task-source-key-"));
    const dbPath = path.join(dir, "metadata.db");
    try {
      const db = new DatabaseSync(dbPath);
      db.exec(OLD_TASK_TABLE);
      db.prepare(
        `INSERT INTO meta_tasks (task_id, team_id, creator_user_id, title, source_type, created_at, updated_at)
         VALUES ('task-old-1', 'team-old', 'usr-old', 'Old task', 'external', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
      ).run();
      db.close();

      for (let start = 0; start < 2; start++) {
        const store = new SqliteMetadataStore(dbPath);
        await store.init();
        const task = await store.getTaskById("task-old-1");
        expect(task).toMatchObject({ task_id: "task-old-1", title: "Old task", source_type: "external", source_key: null });
        expect((await store.listTasks({ creator_user_id: "usr-old" })).items).toHaveLength(1);
        await store.close();
      }

      const check = new DatabaseSync(dbPath, { readOnly: true });
      const indexes = check.prepare("SELECT name FROM pragma_index_list('meta_tasks')").all() as Array<{ name: string }>;
      expect(indexes.map((i) => i.name)).toContain("idx_meta_tasks_team_source_key");
      const columns = check.prepare("SELECT name FROM pragma_table_info('meta_tasks')").all() as Array<{ name: string }>;
      expect(columns.map((c) => c.name)).toContain("source_key");
      check.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { runTaskSessionsContract } from "./task-sessions.contract.js";
import { SqliteMetadataStore } from "./sqlite-adapter.js";

runTaskSessionsContract(
  "sqlite",
  async () => new SqliteMetadataStore(":memory:"),
  async (store) => {
    await store.close();
  },
);

describe("task session bindings of an older database", () => {
  it("an existing session gets one open binding from its last update, and a second start adds none", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "binds-"));
    const file = path.join(dir, "metadata.db");
    try {
      const first = new SqliteMetadataStore(file);
      await first.init();
      const owner = await first.createUser({ auth_provider: "local", external_id: "o", username: "o" });
      await first.close();
      // A session written by a build that had no history table.
      const raw = new DatabaseSync(file);
      raw.exec("DROP TABLE meta_task_session_binds");
      raw
        .prepare("INSERT INTO meta_task_sessions (session_id, team_id, task_id, user_id, state, turns, started_at, created_at, updated_at) VALUES ('s1','t1','k1',?, 'active', 0, '2026-12-14T08:00:00.000Z', '2026-12-14T08:00:00.000Z', '2026-12-14T09:00:00.000Z')")
        .run(owner.user_id);
      raw.close();
      for (let i = 0; i < 2; i++) {
        const store = new SqliteMetadataStore(file);
        await store.init();
        await store.close();
      }
      const check = new DatabaseSync(file);
      expect(check.prepare("SELECT bound_from, bound_to FROM meta_task_session_binds WHERE session_id = 's1'").all()).toEqual([{ bound_from: Date.parse("2026-12-14T09:00:00.000Z"), bound_to: null }]);
      check.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

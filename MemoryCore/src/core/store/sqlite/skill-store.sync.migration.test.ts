/**
 * A store made before synced copies existed gets the new table, columns and index condition at
 * init. A second init changes nothing, and the earlier init statements still run on the result.
 */
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";

import { SqliteSkillStore } from "./skill-store.js";

/**
 * The tables and indexes as the earlier release creates them, frozen as text on purpose: an
 * import of the current DDL would compare the new code with itself.
 */
const EARLIER_DDL = `
  CREATE TABLE IF NOT EXISTS skills (
    row_id          TEXT PRIMARY KEY,
    skill_id        TEXT NOT NULL,
    version         INTEGER NOT NULL,
    is_head         INTEGER NOT NULL DEFAULT 1,
    user_id         TEXT NOT NULL,
    owner_agent_id  TEXT NOT NULL,
    team_id         TEXT NOT NULL,
    task_id         TEXT NOT NULL DEFAULT '',
    name            TEXT NOT NULL,
    description     TEXT NOT NULL DEFAULT '',
    content         TEXT NOT NULL,
    content_hash    TEXT NOT NULL,
    manifest_json   TEXT NOT NULL DEFAULT '[]',
    storage_dir     TEXT NOT NULL,
    status          TEXT NOT NULL DEFAULT 'active',
    metadata_json   TEXT NOT NULL DEFAULT '{}',
    created_at_ms   INTEGER NOT NULL,
    updated_at_ms   INTEGER NOT NULL,
    scope TEXT NOT NULL DEFAULT 'global',
    project_key TEXT NOT NULL DEFAULT '',
    project_hash TEXT NOT NULL DEFAULT '',
    project_name TEXT NOT NULL DEFAULT '',
    origin TEXT NOT NULL DEFAULT 'extracted',
    source_session_id TEXT NOT NULL DEFAULT '',
    change_source TEXT NOT NULL DEFAULT '',
    change_reason TEXT NOT NULL DEFAULT '',
    change_summary TEXT NOT NULL DEFAULT '[]',
    approved_by TEXT NOT NULL DEFAULT '',
    approved_at_ms INTEGER NOT NULL DEFAULT 0,
    base_version INTEGER NOT NULL DEFAULT 0,
    proposal_id TEXT NOT NULL DEFAULT '',
    UNIQUE(skill_id, version)
  );
  CREATE UNIQUE INDEX IF NOT EXISTS uniq_skills_team_agent_name_head
    ON skills(team_id, owner_agent_id, name) WHERE is_head=1 AND status='active';
  CREATE INDEX IF NOT EXISTS idx_skills_team_head ON skills(team_id, is_head, status);
  CREATE INDEX IF NOT EXISTS idx_skills_owner_head ON skills(owner_agent_id, is_head, status);
  CREATE INDEX IF NOT EXISTS idx_skills_user ON skills(user_id, is_head);
  CREATE INDEX IF NOT EXISTS idx_skills_skill_version ON skills(skill_id, version DESC);
  CREATE INDEX IF NOT EXISTS idx_skills_task_audit ON skills(task_id, created_at_ms DESC);
  CREATE TABLE IF NOT EXISTS local_skill_usage_events (
    usage_id        INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id        TEXT NOT NULL,
    user_id         TEXT NOT NULL,
    machine_id      TEXT NOT NULL,
    harness         TEXT NOT NULL,
    source          TEXT NOT NULL,
    skill_name      TEXT NOT NULL,
    root_kind       TEXT,
    relative_path   TEXT,
    content_hash    TEXT,
    used_at_ms      INTEGER NOT NULL,
    received_at_ms  INTEGER NOT NULL,
    agent_id        TEXT,
    turn_id         TEXT,
    call_id         TEXT,
    UNIQUE(user_id, event_id)
  );
`;

const INDEX = "uniq_skills_team_agent_name_head";

let db: DatabaseSync | undefined;
afterEach(() => { try { db?.close(); } catch { /* closed */ } });

/** A row written the way the earlier release writes it: the origin column takes its default. */
function insertRow(d: DatabaseSync, skillId: string, name: string, origin?: string): void {
  const columns = ["row_id", "skill_id", "version", "is_head", "user_id", "owner_agent_id", "team_id", "name",
    "content", "content_hash", "storage_dir", "created_at_ms", "updated_at_ms"];
  const values: Array<string | number> = [`row-${skillId}`, skillId, 1, 1, "u", "agent-1", "team-1", name,
    "body", "h", "skills/x", 1, 2];
  if (origin !== undefined) {
    columns.push("origin");
    values.push(origin);
  }
  d.prepare(`INSERT INTO skills (${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})`).run(...values);
}

function indexSql(d: DatabaseSync): string {
  return (d.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name=?").get(INDEX) as { sql: string }).sql;
}

function columns(d: DatabaseSync, table: string): string[] {
  return (d.prepare(`PRAGMA table_info('${table}')`).all() as Array<{ name: string }>).map((c) => c.name);
}

function snapshot(d: DatabaseSync): unknown {
  return {
    schema: d.prepare("SELECT type, name, sql FROM sqlite_master ORDER BY type, name").all(),
    skills: d.prepare("SELECT * FROM skills ORDER BY row_id").all(),
  };
}

function earlierStore(): DatabaseSync {
  const d = new DatabaseSync(":memory:");
  d.exec(EARLIER_DDL);
  insertRow(d, "skl-old", "old-skill");
  return d;
}

describe("SqliteSkillStore.init on a store from before synced copies", () => {
  it("adds the binding table and columns and narrows the unique name index", async () => {
    db = earlierStore();
    const store = new SqliteSkillStore({ db, dimensions: 0 });
    store.init();

    expect(columns(db, "skills")).toContain("folder_hash");
    expect(columns(db, "local_skill_usage_events")).toContain("team_id");
    expect(columns(db, "skill_sync_folders")).toContain("folder_hashes_json");
    expect(columns(db, "skill_sync_folders")).not.toContain("stopped_at_ms");
    expect(columns(db, "skill_sync_stops"))
      .toEqual(["team_id", "owner_user_id", "skill_id", "stopped_by", "stopped_at_ms", "folder_hashes_json"]);
    expect(indexSql(db)).toContain("origin IS NOT 'machine_sync'");

    // An old row stays in every reader and under the unique rule.
    expect((await store.listSkills({ team_id: "team-1" })).items.map((s) => s.skill_id)).toEqual(["skl-old"]);
    expect(() => insertRow(db!, "skl-new", "old-skill")).toThrow(/UNIQUE/);
    // Two synced copies can share the name of an old skill and of each other.
    insertRow(db, "skl-sync-1", "old-skill", "machine_sync");
    insertRow(db, "skl-sync-2", "old-skill", "machine_sync");
    expect(() => db!.prepare("UPDATE skills SET origin=NULL WHERE skill_id='skl-old'").run()).toThrow(/NOT NULL/);
  });

  it("changes nothing on a second init", () => {
    db = earlierStore();
    new SqliteSkillStore({ db, dimensions: 0 }).init();
    const first = snapshot(db);

    new SqliteSkillStore({ db, dimensions: 0 }).init();

    expect(snapshot(db)).toEqual(first);
  });

  it("still runs the earlier init statements, and the earlier read returns a synced row", () => {
    db = earlierStore();
    new SqliteSkillStore({ db, dimensions: 0 }).init();
    insertRow(db, "skl-sync", "mine", "machine_sync");
    const narrowed = indexSql(db);

    db.exec(EARLIER_DDL);

    expect(indexSql(db)).toBe(narrowed);
    expect(db.prepare("SELECT origin FROM skills WHERE skill_id='skl-sync'").get()).toEqual({ origin: "machine_sync" });
  });

  it("does the same on an empty database", () => {
    db = new DatabaseSync(":memory:");
    new SqliteSkillStore({ db, dimensions: 0 }).init();

    expect(indexSql(db)).toContain("origin IS NOT 'machine_sync'");
    expect(columns(db, "skills")).toContain("folder_hash");
  });
});

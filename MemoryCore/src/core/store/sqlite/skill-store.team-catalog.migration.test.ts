/**
 * Opening a database that already has skills and local inventory must add
 * team_catalog_items and local_skill_usage_events without rewriting old rows.
 */
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";

import { LOCAL_SKILL_INVENTORY_DDL, TEAM_CATALOG_DDL } from "../../skill/skill-store-ddl.js";
import { SqliteSkillStore } from "./skill-store.js";

const OLD_SKILLS_DDL = `
  CREATE TABLE skills (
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
    UNIQUE(skill_id, version)
  );
`;

let db: DatabaseSync | undefined;
afterEach(() => { try { db?.close(); } catch { /* closed */ } });

describe("SqliteSkillStore.init adds team catalog and usage tables on an old database", () => {
  it("creates the tables and keeps the existing skill and inventory rows", () => {
    db = new DatabaseSync(":memory:");
    db.exec(OLD_SKILLS_DDL);
    db.exec(LOCAL_SKILL_INVENTORY_DDL);
    db.prepare(
      `INSERT INTO skills (row_id, skill_id, version, is_head, user_id, owner_agent_id, team_id,
         name, content, content_hash, storage_dir, created_at_ms, updated_at_ms)
       VALUES ('row-1', 'skl-old', 1, 1, 'u', 'a', 't', 'old-skill', 'body', 'h', 'skills/x', 1, 2)`,
    ).run();
    db.prepare(
      `INSERT INTO local_skill_inventory (
         user_id, machine_id, harness, source, name, root_kind, relative_path, content_hash, reported_at_ms, present
       ) VALUES ('u', 'm', 'cursor', 'user', 'demo', 'cursor_user', 'demo/SKILL.md', '${"ab".repeat(32)}', 4, 1)`,
    ).run();

    new SqliteSkillStore({ db, dimensions: 0 }).init();

    const skill = db.prepare("SELECT content, name FROM skills WHERE skill_id='skl-old'").get();
    expect(skill).toEqual({ content: "body", name: "old-skill" });
    expect(db.prepare("SELECT COUNT(*) AS c FROM skills").get()).toEqual({ c: 1 });
    const inventory = db.prepare(
      "SELECT harness, content_hash, present FROM local_skill_inventory WHERE user_id='u'",
    ).get();
    expect(inventory).toEqual({ harness: "cursor", content_hash: "ab".repeat(32), present: 1 });
    expect(db.prepare("SELECT COUNT(*) AS c FROM team_catalog_items").get()).toEqual({ c: 0 });
    expect(db.prepare("SELECT COUNT(*) AS c FROM local_skill_usage_events").get()).toEqual({ c: 0 });

    const catalogColumns = (db.prepare("PRAGMA table_info('team_catalog_items')").all() as Array<{ name: string }>).map((column) => column.name);
    expect(catalogColumns).toContain("content_hash");
    expect(catalogColumns).toContain("manifest_json");
    const usageSql = db.prepare(
      "SELECT sql FROM sqlite_master WHERE name='local_skill_usage_events'",
    ).get() as { sql: string };
    expect(usageSql.sql).toContain("UNIQUE(user_id, event_id)");
  });

  it("adds approved_by and the request table to an existing catalog without changing its rows", () => {
    db = new DatabaseSync(":memory:");
    db.exec(OLD_SKILLS_DDL);
    db.exec(TEAM_CATALOG_DDL);
    db.prepare(
      `INSERT INTO team_catalog_items (item_id, team_id, kind, name, version, content_hash, file_count,
         total_bytes, manifest_json, updated_by, created_at_ms, updated_at_ms)
       VALUES ('tcat-old', 't', 'plugin', 'p', 3, 'h', 1, 2, '[]', 'u', 1, 2)`,
    ).run();

    const store = new SqliteSkillStore({ db, dimensions: 0 });
    store.init();
    store.init();

    expect(store.getTeamCatalogItem("t", "plugin", "p")).toMatchObject({ version: 3, updated_by: "u", approved_by: null });
    expect(db.prepare("SELECT COUNT(*) AS c FROM team_catalog_requests").get()).toEqual({ c: 0 });
    const index = db.prepare(
      "SELECT sql FROM sqlite_master WHERE name='uniq_team_catalog_request_pending'",
    ).get() as { sql: string };
    expect(index.sql).toContain("WHERE status = 'pending'");
    expect(store.getTeamCatalogVersionFloor("t", "plugin", "p")).toBe(0);
    expect(store.deleteTeamCatalogItem("t", "plugin", "p")).toBe(true);
    expect(store.getTeamCatalogVersionFloor("t", "plugin", "p")).toBe(3);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name='idx_team_catalog_request_age'").get()).toBeTruthy();
  });
});

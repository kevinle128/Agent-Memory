/**
 * Opening a database that already has skills and local inventory must add
 * team_catalog_items and local_skill_usage_events without rewriting old rows.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";

import {
  LOCAL_SKILL_INVENTORY_DDL,
  TEAM_CATALOG_DDL,
  TEAM_CATALOG_REQUESTS_DDL,
  TEAM_CATALOG_VERSIONS_DDL,
} from "../../skill/skill-store-ddl.js";
import { seedTeamCatalogRow } from "../../skill/__contract__/team-catalog-seed.js";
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

  it("adds the history table and note columns and backfills one row per item once", () => {
    db = new DatabaseSync(":memory:");
    db.exec(OLD_SKILLS_DDL);
    db.exec(TEAM_CATALOG_DDL);
    const insert = db.prepare(
      `INSERT INTO team_catalog_items (item_id, team_id, kind, name, description, version, content_hash, file_count,
         total_bytes, manifest_json, updated_by, created_at_ms, updated_at_ms)
       VALUES (?, 't', 'plugin', ?, 'd', ?, ?, 1, 2, '[]', 'u', 1, ?)`,
    );
    insert.run("tcat-a", "a", 3, "ha", 20);
    insert.run("tcat-b", "b", 1, "hb", 30);

    const store = new SqliteSkillStore({ db, dimensions: 0 });
    store.init();
    const columns = (table: string) => (db!.prepare(`PRAGMA table_info('${table}')`).all() as Array<{ name: string }>).map((c) => c.name);
    expect(columns("team_catalog_items")).toContain("note");
    expect(columns("team_catalog_requests")).toContain("note");
    const rows = db.prepare(
      "SELECT item_id, version, content_hash, note, request_id, changes_json, created_at_ms FROM team_catalog_versions ORDER BY item_id",
    ).all();
    expect(rows).toEqual([
      { item_id: "tcat-a", version: 3, content_hash: "ha", note: "", request_id: null, changes_json: null, created_at_ms: 20 },
      { item_id: "tcat-b", version: 1, content_hash: "hb", note: "", request_id: null, changes_json: null, created_at_ms: 30 },
    ]);

    store.init();
    expect(db.prepare("SELECT COUNT(*) AS c FROM team_catalog_versions").get()).toEqual({ c: 2 });
    expect(store.listTeamCatalogVersions("t", "plugin", "a", 10)).toMatchObject([{ version: 3, changes: null }]);
  });

  const SOURCE_COLUMNS = ["upstream_url", "upstream_path", "upstream_commit", "upstream_entry"];
  const NO_SOURCE = Object.fromEntries(SOURCE_COLUMNS.map((column) => [column, null]));
  const TABLES = ["team_catalog_items", "team_catalog_versions", "team_catalog_requests"];

  /** The three catalog tables as the release before the source columns left them, one row in each. */
  function openCatalogWithoutSourceColumns(): DatabaseSync {
    const old = new DatabaseSync(":memory:");
    old.exec(OLD_SKILLS_DDL);
    old.exec(TEAM_CATALOG_DDL);
    old.exec("ALTER TABLE team_catalog_items ADD COLUMN approved_by TEXT");
    old.exec("ALTER TABLE team_catalog_items ADD COLUMN note TEXT NOT NULL DEFAULT ''");
    old.exec(TEAM_CATALOG_REQUESTS_DDL);
    old.exec("ALTER TABLE team_catalog_requests ADD COLUMN note TEXT NOT NULL DEFAULT ''");
    old.exec(TEAM_CATALOG_VERSIONS_DDL);
    old.exec(
      `INSERT INTO team_catalog_items (item_id, team_id, kind, name, version, content_hash, file_count,
         total_bytes, manifest_json, updated_by, created_at_ms, updated_at_ms)
       VALUES ('tcat-old', 't', 'plugin', 'p', 3, 'h', 1, 2, '[]', 'u', 1, 2);
       INSERT INTO team_catalog_versions (item_id, team_id, kind, name, version, content_hash, file_count,
         total_bytes, manifest_json, updated_by, created_at_ms)
       VALUES ('tcat-old', 't', 'plugin', 'p', 3, 'h', 1, 2, '[]', 'u', 2);
       INSERT INTO team_catalog_requests (request_id, team_id, kind, name, content_hash, file_count, total_bytes,
         manifest_json, base_version, submitted_by, submitted_at_ms, status)
       VALUES ('tcreq-old', 't', 'plugin', 'p', 'h', 1, 2, '[]', 3, 'u', 3, 'pending')`,
    );
    return old;
  }

  const rows = (table: string) => db!.prepare(`SELECT * FROM ${table}`).all() as Array<Record<string, unknown>>;
  const schema = () => db!.prepare("SELECT name, sql FROM sqlite_master ORDER BY name").all();

  it("adds the source columns as NULL, keeps every old value, and a second init changes nothing", () => {
    db = openCatalogWithoutSourceColumns();
    const before = TABLES.map(rows);
    const store = new SqliteSkillStore({ db, dimensions: 0 });
    store.init();
    TABLES.forEach((table, index) => {
      expect(rows(table), table).toEqual(before[index]!.map((row) => ({ ...row, ...NO_SOURCE })));
    });
    expect(store.getTeamCatalogItem("t", "plugin", "p")).toMatchObject({ version: 3, ...NO_SOURCE });
    expect(store.getTeamCatalogVersion("t", "plugin", "p", 3)).toMatchObject(NO_SOURCE);
    expect(store.getTeamCatalogRequest("tcreq-old")).toMatchObject(NO_SOURCE);

    const migrated = { schema: schema(), rows: TABLES.map(rows) };
    store.init();
    expect({ schema: schema(), rows: TABLES.map(rows) }).toEqual(migrated);
  });

  it("still serves the statements of the release without the source columns", () => {
    db = openCatalogWithoutSourceColumns();
    const oldColumns = TABLES.map((table) =>
      (db!.prepare(`PRAGMA table_info('${table}')`).all() as Array<{ name: string }>).map((c) => c.name).join(", "));
    new SqliteSkillStore({ db, dimensions: 0 }).init();

    TABLES.forEach((table, index) => {
      expect(db!.prepare(`SELECT ${oldColumns[index]} FROM ${table}`).all(), table).toHaveLength(1);
    });
    db.prepare(
      `INSERT INTO team_catalog_versions (item_id, team_id, kind, name, version, content_hash, file_count,
         total_bytes, manifest_json, updated_by, created_at_ms)
       VALUES ('tcat-old', 't', 'plugin', 'p', 4, 'h2', 1, 2, '[]', 'u', 4)`,
    ).run();
    expect(rows("team_catalog_versions")).toHaveLength(2);
  });

  it("enforces version and version-floor checks when no row exists in team_catalog_items", () => {
    db = new DatabaseSync(":memory:");
    db.exec(OLD_SKILLS_DDL);
    const store = new SqliteSkillStore({ db, dimensions: 0 });
    store.init();

    const seed = (row: ReturnType<typeof makeRow>, base: number) => seedTeamCatalogRow(db!, store, row, base);
    const makeRow = (version: number) => ({
      item_id: `tcat-v${version}`,
      team_id: "t",
      kind: "plugin" as const,
      name: "p",
      description: "d",
      version,
      content_hash: `h${version}`,
      file_count: 1,
      total_bytes: 2,
      updated_by: "u",
      approved_by: null,
      note: "",
      upstream_url: null, upstream_path: null, upstream_commit: null, upstream_entry: null,
      created_at_ms: 1,
      updated_at_ms: 2,
      files: [],
    });

    // Empty table: version > 1 must be rejected.
    expect(seed(makeRow(3), 0)).toBe(false);
    expect(store.getTeamCatalogItem("t", "plugin", "p")).toBeNull();

    // Create v1, then delete it so floor = 1 and row is absent.
    expect(seed(makeRow(1), 0)).toBe(true);
    expect(store.deleteTeamCatalogItem("t", "plugin", "p")).toBe(true);
    expect(store.getTeamCatalogVersionFloor("t", "plugin", "p")).toBe(1);

    // Stale create (v1 below floor) and stale update (baseVersion = 1 on absent row) must fail.
    expect(seed(makeRow(1), 0)).toBe(false);
    expect(seed(makeRow(2), 1)).toBe(false);
    expect(store.getTeamCatalogItem("t", "plugin", "p")).toBeNull();

    // Recreate at floor + 1 with baseVersion = 0 succeeds.
    expect(seed(makeRow(2), 0)).toBe(true);
    expect(store.getTeamCatalogItem("t", "plugin", "p")?.version).toBe(2);

    // Submit a request based on v2, then delete v2 (floor = 2, row absent): approval must be stale.
    const inserted = store.insertTeamCatalogRequest({
      request_id: "tcreq-stale",
      team_id: "t",
      kind: "plugin",
      name: "p",
      description: "d",
      content_hash: "h3",
      file_count: 1,
      total_bytes: 2,
      base_version: 2,
      note: "",
      submitted_by: "u",
      submitted_at_ms: 10,
      status: "pending",
      decided_by: null,
      decided_at_ms: null,
      reject_reason: null,
      result_version: null,
      upstream_url: null, upstream_path: null, upstream_commit: null, upstream_entry: null,
      files: [],
    }, 10);
    expect(inserted).toEqual({ ok: true, replaced: [] });
    expect(store.deleteTeamCatalogItem("t", "plugin", "p")).toBe(true);
    expect(store.commitTeamCatalogApproval({
      item: makeRow(3),
      advance: true,
      changes: [],
      request_id: "tcreq-stale",
      decided_by: "admin",
      decided_at_ms: 20,
    })).toBe("stale");
    expect(store.getTeamCatalogItem("t", "plugin", "p")).toBeNull();
  });
});

describe("SqliteSkillStore.init adds the upload parts table to an old database file", () => {
  it("creates the table and its two indexes, and leaves every other object and row as it was", () => {
    const dir = mkdtempSync(join(tmpdir(), "skill-store-upload-parts-"));
    const file = join(dir, "skills.db");
    try {
      // An old store is today's store without the new table: its DDL only gained that table.
      db = new DatabaseSync(file);
      new SqliteSkillStore({ db, dimensions: 0 }).init();
      db.exec("DROP TABLE IF EXISTS team_catalog_upload_parts");
      db.prepare(
        `INSERT INTO team_catalog_requests (
           request_id, team_id, kind, name, content_hash, file_count, total_bytes, manifest_json,
           base_version, submitted_by, submitted_at_ms, status, note
         ) VALUES ('tcreq-old', 't', 'plugin', 'tool', 'h', 1, 2, '[]', 0, 'u', 3, 'pending', 'kept')`,
      ).run();
      const objects = () => db!.prepare("SELECT type, name, sql FROM sqlite_master ORDER BY type, name")
        .all() as Array<{ type: string; name: string; sql: string | null }>;
      const before = objects();
      const row = db.prepare("SELECT * FROM team_catalog_requests").get();
      db.close();

      db = new DatabaseSync(file);
      new SqliteSkillStore({ db, dimensions: 0 }).init();

      const isNew = (object: { name: string }) => object.name.includes("team_catalog_upload_part");
      expect(objects().filter(isNew).map((object) => [object.type, object.name])).toEqual([
        ["index", "idx_team_catalog_upload_part_age"],
        ["index", "uniq_team_catalog_upload_part"],
        ["table", "team_catalog_upload_parts"],
      ]);
      expect(objects().filter((object) => !isNew(object))).toEqual(before);
      expect(db.prepare("SELECT * FROM team_catalog_requests").get()).toEqual(row);
    } finally {
      db?.close();
      db = undefined;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

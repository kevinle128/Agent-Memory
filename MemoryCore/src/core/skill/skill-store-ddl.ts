/**
 * DDL 常量 — Skill 数据层 v2 重构
 *
 * 详见 `docs/design/2026-06-17-skill-redesign-v2.md` §2.1 / §2.2。
 *
 * 三张本模块所有的物理对象：
 *   - skills      — 主表，每行 = (skill_id, version) 一个不可变快照
 *   - skill_fts   — fts5 虚拟表（基于 head 行的 name/description/content）
 *   - skill_vec   — vec0 虚拟表（仅 dimensions>0 时创建）
 *
 * 故意不在此 DDL 中创建：
 *   - skill_bindings / task_skill_drafts / task_floating_skills / task_fixed_skills（绑定/草稿/浮动概念已下沉到管控面）
 *   - skill_resources（manifest 收敛到 skills.manifest_json 列）
 *   - assets / task_asset_bindings（全局资产体系不在数据面落库）
 */

// ═════════════════════════════════════════════════════════════════════
//  skills 主表 — 单表多行多版本
// ═════════════════════════════════════════════════════════════════════

/**
 * Columns added after the first release of the `skills` table.
 * Single source for both `CREATE TABLE` (fresh database) and
 * `ALTER TABLE ... ADD COLUMN` (existing database), so they cannot drift.
 *
 * Defaults describe a row that existed before the column: global scope,
 * origin "extracted" (every skill so far came from the extractor, or is
 * registered as such), no project, no audit trail.
 */
export const SKILLS_ADDED_COLUMNS: ReadonlyArray<{ name: string; ddl: string }> = [
  { name: "scope", ddl: "scope TEXT NOT NULL DEFAULT 'global'" },
  { name: "project_key", ddl: "project_key TEXT NOT NULL DEFAULT ''" },
  { name: "project_hash", ddl: "project_hash TEXT NOT NULL DEFAULT ''" },
  { name: "project_name", ddl: "project_name TEXT NOT NULL DEFAULT ''" },
  { name: "origin", ddl: "origin TEXT NOT NULL DEFAULT 'extracted'" },
  // Hash of the whole folder of a synced version; empty on every other version.
  { name: "folder_hash", ddl: "folder_hash TEXT NOT NULL DEFAULT ''" },
  { name: "source_session_id", ddl: "source_session_id TEXT NOT NULL DEFAULT ''" },
  { name: "change_source", ddl: "change_source TEXT NOT NULL DEFAULT ''" },
  { name: "change_reason", ddl: "change_reason TEXT NOT NULL DEFAULT ''" },
  // JSON array of 1-5 short strings.
  { name: "change_summary", ddl: "change_summary TEXT NOT NULL DEFAULT '[]'" },
  { name: "approved_by", ddl: "approved_by TEXT NOT NULL DEFAULT ''" },
  { name: "approved_at_ms", ddl: "approved_at_ms INTEGER NOT NULL DEFAULT 0" },
  { name: "base_version", ddl: "base_version INTEGER NOT NULL DEFAULT 0" },
  { name: "proposal_id", ddl: "proposal_id TEXT NOT NULL DEFAULT ''" },
];

const SKILLS_COLUMN_DDL = SKILLS_ADDED_COLUMNS.map((c) => `    ${c.ddl},`).join("\n");

export const SKILLS_DDL = `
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

    -- Scope and audit columns, generated from SKILLS_ADDED_COLUMNS. A database
    -- created before these columns existed gets them by ALTER at store init.
${SKILLS_COLUMN_DDL}

    UNIQUE(skill_id, version)
  );

  CREATE INDEX IF NOT EXISTS idx_skills_team_head
    ON skills(team_id, is_head, status);

  CREATE INDEX IF NOT EXISTS idx_skills_owner_head
    ON skills(owner_agent_id, is_head, status);

  CREATE INDEX IF NOT EXISTS idx_skills_user
    ON skills(user_id, is_head);

  CREATE INDEX IF NOT EXISTS idx_skills_skill_version
    ON skills(skill_id, version DESC);

  CREATE INDEX IF NOT EXISTS idx_skills_task_audit
    ON skills(task_id, created_at_ms DESC);
`;

/**
 * One active head per name and agent. Synced copies are outside the rule: one person can hold two
 * of them with one name. The store creates it after the column migration, because it names `origin`.
 */
export const SKILLS_NAME_INDEX_NAME = "uniq_skills_team_agent_name_head";
export const SKILLS_NAME_INDEX_CONDITION = "origin IS NOT 'machine_sync'";
export const SKILLS_NAME_INDEX_DDL = `
  CREATE UNIQUE INDEX ${SKILLS_NAME_INDEX_NAME}
    ON skills(team_id, owner_agent_id, name)
    WHERE is_head=1 AND status='active' AND ${SKILLS_NAME_INDEX_CONDITION};
`;

/**
 * Index for scope-aware reads. Kept apart from `SKILLS_DDL` because it names
 * columns that an old database only has after the ALTER step; run it after
 * the migration.
 */
export const SKILLS_SCOPE_INDEX_DDL = `
  CREATE INDEX IF NOT EXISTS idx_skills_scope_project
    ON skills(team_id, owner_agent_id, is_head, status, scope, project_hash);
`;

// ═════════════════════════════════════════════════════════════════════
//  skill_change_proposals — changes that wait for a person to approve
// ═════════════════════════════════════════════════════════════════════

/**
 * Columns added after the first release of `skill_change_proposals`. Single
 * source for `CREATE TABLE` (fresh database) and `ALTER TABLE ... ADD COLUMN`
 * (existing database). Defaults describe a proposal made before the column.
 */
export const PROPOSALS_ADDED_COLUMNS: ReadonlyArray<{ name: string; ddl: string }> = [
  // JSON array of SkillProposalToolCall.
  { name: "tool_calls_json", ddl: "tool_calls_json TEXT NOT NULL DEFAULT '[]'" },
  { name: "decision_reason", ddl: "decision_reason TEXT NOT NULL DEFAULT ''" },
];

const PROPOSALS_COLUMN_DDL = PROPOSALS_ADDED_COLUMNS.map((c) => `    ${c.ddl}`).join(",\n");

export const SKILL_PROPOSALS_DDL = `
  CREATE TABLE IF NOT EXISTS skill_change_proposals (
    proposal_id           TEXT PRIMARY KEY,
    team_id               TEXT NOT NULL,
    owner_agent_id        TEXT NOT NULL,
    skill_id              TEXT NOT NULL,
    skill_name            TEXT NOT NULL,
    base_version          INTEGER NOT NULL,
    proposed_content      TEXT NOT NULL,
    proposed_description  TEXT NOT NULL DEFAULT '',
    proposed_files_json   TEXT NOT NULL DEFAULT '{"write":[],"remove":[]}',
    change_reason         TEXT NOT NULL DEFAULT '',
    change_summary        TEXT NOT NULL DEFAULT '[]',
    source_session_id     TEXT NOT NULL DEFAULT '',
    created_by            TEXT NOT NULL DEFAULT '',
    status                TEXT NOT NULL DEFAULT 'pending',
    created_at_ms         INTEGER NOT NULL,
    decided_at_ms         INTEGER NOT NULL DEFAULT 0,
    decided_by            TEXT NOT NULL DEFAULT '',
    result_version        INTEGER NOT NULL DEFAULT 0,
${PROPOSALS_COLUMN_DDL}
  );

  CREATE INDEX IF NOT EXISTS idx_skill_proposals_team_status
    ON skill_change_proposals(team_id, status, created_at_ms DESC);

  CREATE INDEX IF NOT EXISTS idx_skill_proposals_skill
    ON skill_change_proposals(skill_id, status);
`;

// ═════════════════════════════════════════════════════════════════════
//  local_skill_inventory — latest folder report for one user and machine
// ═════════════════════════════════════════════════════════════════════

/**
 * One row is one skill folder the client reported. The row stores a hash and
 * a path under a named root. It does not store file bytes, and it is not a
 * `skills` version.
 *
 * An old database gains this table on store init. `CREATE TABLE IF NOT EXISTS`
 * leaves `skills` and `skill_change_proposals` rows in place.
 */
export const LOCAL_SKILL_INVENTORY_DDL = `
  CREATE TABLE IF NOT EXISTS local_skill_inventory (
    inventory_id    INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id         TEXT NOT NULL,
    machine_id      TEXT NOT NULL,
    harness         TEXT NOT NULL,
    source          TEXT NOT NULL,
    name            TEXT NOT NULL,
    root_kind       TEXT NOT NULL,
    relative_path   TEXT NOT NULL,
    content_hash    TEXT NOT NULL,
    reported_at_ms  INTEGER NOT NULL,
    present         INTEGER NOT NULL DEFAULT 1,
    UNIQUE(user_id, machine_id, harness, root_kind, relative_path)
  );

  CREATE INDEX IF NOT EXISTS idx_local_skill_inventory_user_present
    ON local_skill_inventory(user_id, machine_id, present);
`;

/**
 * One current package per (team_id, kind, name). File bytes live in
 * SkillResourceStore; manifest_json keeps path, size, and the executable bit
 * because readResource does not return that bit.
 *
 * CREATE TABLE IF NOT EXISTS leaves skills, proposals, and local inventory rows
 * in place on an older database.
 */
export const TEAM_CATALOG_DDL = `
  CREATE TABLE IF NOT EXISTS team_catalog_items (
    item_id         TEXT PRIMARY KEY,
    team_id         TEXT NOT NULL,
    kind            TEXT NOT NULL,
    name            TEXT NOT NULL,
    description     TEXT NOT NULL DEFAULT '',
    version         INTEGER NOT NULL,
    content_hash    TEXT NOT NULL,
    file_count      INTEGER NOT NULL,
    total_bytes     INTEGER NOT NULL,
    manifest_json   TEXT NOT NULL,
    updated_by      TEXT NOT NULL,
    created_at_ms   INTEGER NOT NULL,
    updated_at_ms   INTEGER NOT NULL,
    UNIQUE(team_id, kind, name)
  );

  CREATE INDEX IF NOT EXISTS idx_team_catalog_team
    ON team_catalog_items(team_id, kind, name);
`;

/** Columns added to team_catalog_items after its first release. Additive and nullable. */
export const TEAM_CATALOG_ADDED_COLUMNS: ReadonlyArray<{ name: string; ddl: string }> = [
  { name: "approved_by", ddl: "approved_by TEXT" },
  { name: "note", ddl: "note TEXT NOT NULL DEFAULT ''" },
];

/**
 * GitHub source of a plugin package, on the request, on the version and, as the current value, on the item.
 * Core stores and returns these values and never opens the address.
 */
export const TEAM_CATALOG_SOURCE_COLUMNS: ReadonlyArray<{ name: string; ddl: string }> = [
  { name: "upstream_url", ddl: "upstream_url TEXT" },
  { name: "upstream_path", ddl: "upstream_path TEXT" },
  { name: "upstream_commit", ddl: "upstream_commit TEXT" },
  { name: "upstream_entry", ddl: "upstream_entry TEXT" },
];

/**
 * One row per version that Core created, so the version list keeps its note, people, time and
 * change list after the next publish overwrites team_catalog_items. changes_json is NULL on the row
 * that the first backfill wrote: history starts at the version present at rollout.
 */
export const TEAM_CATALOG_VERSIONS_DDL = `
  CREATE TABLE IF NOT EXISTS team_catalog_versions (
    item_id         TEXT NOT NULL,
    team_id         TEXT NOT NULL,
    kind            TEXT NOT NULL,
    name            TEXT NOT NULL,
    version         INTEGER NOT NULL,
    content_hash    TEXT NOT NULL,
    file_count      INTEGER NOT NULL,
    total_bytes     INTEGER NOT NULL,
    manifest_json   TEXT NOT NULL,
    description     TEXT NOT NULL DEFAULT '',
    note            TEXT NOT NULL DEFAULT '',
    updated_by      TEXT NOT NULL,
    approved_by     TEXT,
    request_id      TEXT,
    changes_json    TEXT,
    created_at_ms   INTEGER NOT NULL,
    PRIMARY KEY (item_id, version)
  );

  CREATE INDEX IF NOT EXISTS idx_team_catalog_versions_name
    ON team_catalog_versions(team_id, kind, name, version DESC);
`;

/** Columns added to team_catalog_requests after its first release. */
export const TEAM_CATALOG_REQUEST_ADDED_COLUMNS: ReadonlyArray<{ name: string; ddl: string }> = [
  { name: "note", ddl: "note TEXT NOT NULL DEFAULT ''" },
];

/**
 * A member's package waiting for a team admin. The partial unique index keeps
 * one pending request per (team_id, kind, name, submitted_by). Rows are never
 * deleted; a decision only changes status and the decided_* columns.
 */
export const TEAM_CATALOG_REQUESTS_DDL = `
  CREATE TABLE IF NOT EXISTS team_catalog_requests (
    request_id      TEXT PRIMARY KEY,
    team_id         TEXT NOT NULL,
    kind            TEXT NOT NULL,
    name            TEXT NOT NULL,
    description     TEXT NOT NULL DEFAULT '',
    content_hash    TEXT NOT NULL,
    file_count      INTEGER NOT NULL,
    total_bytes     INTEGER NOT NULL,
    manifest_json   TEXT NOT NULL,
    base_version    INTEGER NOT NULL,
    submitted_by    TEXT NOT NULL,
    submitted_at_ms INTEGER NOT NULL,
    status          TEXT NOT NULL,
    decided_by      TEXT,
    decided_at_ms   INTEGER,
    reject_reason   TEXT,
    result_version  INTEGER
  );

  CREATE UNIQUE INDEX IF NOT EXISTS uniq_team_catalog_request_pending
    ON team_catalog_requests(team_id, kind, name, submitted_by) WHERE status = 'pending';

  CREATE INDEX IF NOT EXISTS idx_team_catalog_request_team
    ON team_catalog_requests(team_id, status, submitted_at_ms DESC);

  CREATE INDEX IF NOT EXISTS idx_team_catalog_request_submitter
    ON team_catalog_requests(submitted_by, submitted_at_ms DESC);

  CREATE INDEX IF NOT EXISTS idx_team_catalog_request_age
    ON team_catalog_requests(status, submitted_at_ms);

  -- Highest version a deleted catalog item reached. Versions of a name never restart, so a
  -- request or expected_version based on the deleted line cannot match a recreated item.
  CREATE TABLE IF NOT EXISTS team_catalog_version_floor (
    team_id  TEXT NOT NULL,
    kind     TEXT NOT NULL,
    name     TEXT NOT NULL,
    version  INTEGER NOT NULL,
    PRIMARY KEY (team_id, kind, name)
  );
`;

/**
 * Parts of a package zip that a member uploads before the submit. A row lives until the submit
 * joins its upload, or until it is older than the age limit.
 */
export const TEAM_CATALOG_UPLOAD_PARTS_DDL = `
  CREATE TABLE IF NOT EXISTS team_catalog_upload_parts (
    user_id     TEXT NOT NULL,
    team_id     TEXT NOT NULL,
    upload_id   TEXT NOT NULL,
    idx         INTEGER NOT NULL,
    total       INTEGER NOT NULL,
    size        INTEGER NOT NULL,
    sha256      TEXT NOT NULL,
    data        TEXT NOT NULL,
    received_at INTEGER NOT NULL
  );

  CREATE UNIQUE INDEX IF NOT EXISTS uniq_team_catalog_upload_part
    ON team_catalog_upload_parts(user_id, team_id, upload_id, idx);

  CREATE INDEX IF NOT EXISTS idx_team_catalog_upload_part_age
    ON team_catalog_upload_parts(received_at);
`;

/**
 * One row is one usage event for the caller. UNIQUE(user_id, event_id) makes
 * INSERT OR IGNORE the duplicate count.
 */
export const LOCAL_SKILL_USAGE_DDL = `
  CREATE TABLE IF NOT EXISTS local_skill_usage_events (
    usage_id        INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id         TEXT NOT NULL,
    event_id        TEXT NOT NULL,
    machine_id      TEXT NOT NULL,
    harness         TEXT NOT NULL,
    source          TEXT NOT NULL,
    skill_name      TEXT NOT NULL,
    root_kind       TEXT,
    relative_path   TEXT,
    content_hash    TEXT,
    used_at_ms      INTEGER NOT NULL,
    UNIQUE(user_id, event_id)
  );

  CREATE INDEX IF NOT EXISTS idx_local_skill_usage_user_time
    ON local_skill_usage_events(user_id, used_at_ms DESC, usage_id DESC);
`;

/** The session, turn and tool call of a usage event, when the client sends them. Additive and nullable. */
export const LOCAL_SKILL_USAGE_ADDED_COLUMNS: ReadonlyArray<{ name: string; ddl: string }> = [
  { name: "agent_id", ddl: "agent_id TEXT" },
  { name: "turn_id", ddl: "turn_id TEXT" },
  { name: "call_id", ddl: "call_id TEXT" },
  // The team of the use, stored only when the caller is an active member of it.
  { name: "team_id", ddl: "team_id TEXT" },
];

/**
 * One row is one skill folder on one machine of one user, for one team. It says which skill the
 * folder feeds and which folder hashes it reached, oldest first.
 */
export const SKILL_SYNC_FOLDERS_DDL = `
  CREATE TABLE IF NOT EXISTS skill_sync_folders (
    team_id             TEXT NOT NULL,
    user_id             TEXT NOT NULL,
    machine_id          TEXT NOT NULL,
    harness             TEXT NOT NULL,
    root_kind           TEXT NOT NULL,
    relative_path       TEXT NOT NULL,
    git_remote          TEXT,
    repo_path           TEXT,
    marketplace         TEXT,
    plugin              TEXT,
    skill_path          TEXT,
    skill_id            TEXT,
    catalog_item_id     TEXT,
    catalog_path        TEXT,
    folder_hashes_json  TEXT NOT NULL DEFAULT '[]',
    reason_code         TEXT,
    reason_path         TEXT,
    PRIMARY KEY (team_id, user_id, machine_id, harness, root_kind, relative_path)
  );

  CREATE INDEX IF NOT EXISTS idx_skill_sync_folders_skill
    ON skill_sync_folders(skill_id);
`;

/**
 * One row is one synced copy that an admin removed. It holds ids and the folder hashes of the copy
 * only, never a name, a file or any skill text.
 */
export const SKILL_SYNC_STOPS_DDL = `
  CREATE TABLE IF NOT EXISTS skill_sync_stops (
    team_id             TEXT NOT NULL,
    owner_user_id       TEXT NOT NULL,
    skill_id            TEXT NOT NULL,
    stopped_by          TEXT NOT NULL,
    stopped_at_ms       INTEGER NOT NULL,
    folder_hashes_json  TEXT NOT NULL,
    PRIMARY KEY (team_id, owner_user_id, skill_id)
  );
`;

// ═════════════════════════════════════════════════════════════════════
//  skill_fts — FTS5 虚拟表（仅索引 head 行）
// ═════════════════════════════════════════════════════════════════════

export const SKILL_FTS_DDL = `
  CREATE VIRTUAL TABLE IF NOT EXISTS skill_fts USING fts5(
    name,
    description,
    content,
    skill_id UNINDEXED,
    team_id UNINDEXED,
    owner_agent_id UNINDEXED,
    task_id UNINDEXED,
    user_id UNINDEXED,
    tokenize = 'unicode61 remove_diacritics 1'
  );
`;

// ═════════════════════════════════════════════════════════════════════
//  skill_vec — vec0 虚拟表（dimensions>0 时调用方负责 exec）
// ═════════════════════════════════════════════════════════════════════

/**
 * `__DIM__` 在 init 时被替换为实际维度（如 1536）。
 */
export const SKILL_VEC_DDL_TEMPLATE = `
  CREATE VIRTUAL TABLE IF NOT EXISTS skill_vec USING vec0(
    skill_id TEXT PRIMARY KEY,
    embedding float[__DIM__] distance_metric=cosine
  );
`;

// ═════════════════════════════════════════════════════════════════════
//  常量
// ═════════════════════════════════════════════════════════════════════

/** FTS 索引中 content 的最大字符数（避免巨大 SKILL.md 撑爆 fts5）。 */
export const FTS_CONTENT_MAX = 4000;

// ═════════════════════════════════════════════════════════════════════
//  skill_copies — requests to copy a teammate's personal skill
// ═════════════════════════════════════════════════════════════════════

/**
 * File bytes live in SkillResourceStore under copy_id while the row is `ready`;
 * manifest_json lists them. The partial unique index keeps one open request per
 * requester machine and source folder.
 */
export const SKILL_COPIES_DDL = `
  CREATE TABLE IF NOT EXISTS skill_copies (
    copy_id              TEXT PRIMARY KEY,
    name                 TEXT NOT NULL,
    owner_user_id        TEXT NOT NULL,
    owner_machine_id     TEXT NOT NULL,
    harness              TEXT NOT NULL,
    root_kind            TEXT NOT NULL,
    relative_path        TEXT NOT NULL,
    requested_hash       TEXT NOT NULL,
    requester_user_id    TEXT NOT NULL,
    requester_machine_id TEXT NOT NULL,
    status               TEXT NOT NULL,
    reason               TEXT,
    sent_hash            TEXT,
    manifest_json        TEXT NOT NULL DEFAULT '[]',
    created_at_ms        INTEGER NOT NULL,
    updated_at_ms        INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_skill_copies_owner
    ON skill_copies(owner_user_id, owner_machine_id, status);

  CREATE INDEX IF NOT EXISTS idx_skill_copies_requester
    ON skill_copies(requester_user_id, requester_machine_id, status);

  CREATE UNIQUE INDEX IF NOT EXISTS uniq_skill_copy_open
    ON skill_copies(requester_user_id, requester_machine_id, owner_user_id, owner_machine_id,
                    harness, root_kind, relative_path)
    WHERE status IN ('waiting', 'ready');
`;

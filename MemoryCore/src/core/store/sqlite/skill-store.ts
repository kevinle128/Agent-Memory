/**
 * SqliteSkillStore — 新版 skill 数据访问层。
 *
 * 设计目标：
 *   - 单表多行多版本：每条 (skill_id, version) 一行，is_head=1 标记当前版本
 *   - 五元组身份硬字段：user_id / owner_agent_id / team_id / task_id / skill_id
 *   - 不感知绑定 / 浮动 / 草稿 / 冲突
 *   - 写入路径：旧 head 改 0 → INSERT 新行 → fts5 同步（事务原子）
 *   - 读取路径：所有查询强制 team_id 过滤
 *
 * 详见 docs/design/2026-06-17-skill-redesign-v2.md §2 / §5.
 *
 * 注：此文件是 Phase 2 新增。Phase 10 清理时旧 `skill-store.ts` 删除，
 * 本文件改名为 `skill-store.ts`。
 */

import type { DatabaseSync } from "node:sqlite";

import { randomBase62 } from "../../../utils/short-id.js";
import {
  SKILLS_DDL,
  SKILLS_ADDED_COLUMNS,
  SKILLS_SCOPE_INDEX_DDL,
  SKILLS_NAME_INDEX_NAME,
  SKILLS_NAME_INDEX_CONDITION,
  SKILLS_NAME_INDEX_DDL,
  SKILL_SYNC_FOLDERS_DDL,
  SKILL_SYNC_STOPS_DDL,
  SKILL_PROPOSALS_DDL,
  PROPOSALS_ADDED_COLUMNS,
  LOCAL_SKILL_INVENTORY_DDL,
  TEAM_CATALOG_DDL,
  TEAM_CATALOG_ADDED_COLUMNS,
  TEAM_CATALOG_SOURCE_COLUMNS,
  TEAM_CATALOG_REQUESTS_DDL,
  TEAM_CATALOG_REQUEST_ADDED_COLUMNS,
  TEAM_CATALOG_UPLOAD_PARTS_DDL,
  TEAM_CATALOG_VERSIONS_DDL,
  LOCAL_SKILL_USAGE_ADDED_COLUMNS,
  LOCAL_SKILL_USAGE_DDL,
  SKILL_COPIES_DDL,
  SKILL_FTS_DDL,
  SKILL_VEC_DDL_TEMPLATE,
  FTS_CONTENT_MAX,
} from "../../skill/skill-store-ddl.js";
import { auditFor, placementFor, readAudit, readPlacement, serializeChangeSummary } from "../../skill/skill-audit.js";
import type {
  ListProposalsOptions,
  ProposalTransitionPatch,
  SkillChangeProposal,
  SkillProposalFiles,
  SkillProposalStatus,
} from "../../skill/skill-proposal-types.js";
import { readToolCalls } from "../../skill/skill-proposal-types.js";
import { SYNCED_ORIGIN } from "../../skill/types.js";
import type { SkillSyncStop, SkillSyncStore, SyncFolder, SyncFolderKey } from "../../skill/skill-sync.js";
import { buildFtsQuery, tokenizeForFts } from "../tokenize.js";
import type { ISkillStore, ExpiredVersionMeta, SkillStoreCapabilities, SkillSearchResult } from "../../skill/skill-store.interface.js";
import { SkillStoreError } from "../../skill/skill-store.interface.js";
import {
  relativeSkillPathError,
  type ListLocalSkillInventoryInput,
  type LocalSkillInventoryRow,
  type LocalSkillInventoryStore,
  type ReplaceLocalSkillInventoryInput,
} from "../../skill/local-skill-inventory.js";
import {
  type ListLocalSkillUsageInput,
  type LocalSkillUsageRow,
  type LocalSkillUsageStore,
  type RecordLocalSkillUsageInput,
} from "../../skill/local-skill-usage.js";
import {
  type ListTeamCatalogRequestsInput,
  type TeamCatalogApprovalCommit,
  type TeamCatalogFileChange,
  type TeamCatalogFileMeta,
  type TeamCatalogInsertResult,
  type TeamCatalogKind,
  type TeamCatalogRecord,
  type TeamCatalogRequestRecord,
  type TeamCatalogRequestStatus,
  type TeamCatalogRequestTransition,
  teamCatalogSource,
  type TeamCatalogSource,
  type TeamCatalogStore,
  type TeamCatalogUploadKey,
  type TeamCatalogUploadPart,
  type TeamCatalogUploadRef,
  TEAM_CATALOG_UPLOAD_PART_TTL_MS,
  type TeamCatalogVersionRecord,
  type TeamCatalogVersionSummary,
} from "../../skill/team-catalog.js";
import type {
  SkillCopyPatch,
  SkillCopyRecord,
  SkillCopyStatus,
  SkillCopyStore,
  TeamSkillEntry,
} from "../../skill/skill-copy.js";
import type {
  AppendVersionInput,
  ListSkillsOptions,
  SearchSkillsOptions,
  SkillManifestEntry,
  SkillStatus,
  Skill,
} from "../../skill/types.js";

// ═══════════════════════════════════════════════════════════════════════
//  Logger 接口
// ═══════════════════════════════════════════════════════════════════════

export interface StoreLogger {
  debug?(msg: string): void;
  info(msg: string): void;
  warn(msg: string): void;
  error(msg: string): void;
}

// ═══════════════════════════════════════════════════════════════════════
//  Options
// ═══════════════════════════════════════════════════════════════════════

export interface SqliteSkillStoreOptions {
  db: DatabaseSync;
  /** Embedding 维度。0 = 不创建 skill_vec 虚拟表。 */
  dimensions: number;
  logger?: StoreLogger;
  /** 注入的 now（毫秒）。默认 Date.now。便于测试。 */
  now?: () => number;
  /** 注入的 ULID 生成器。默认见 mkUlid()。便于测试。 */
  ulid?: () => string;
}

// ═══════════════════════════════════════════════════════════════════════
//  内部辅助
// ═══════════════════════════════════════════════════════════════════════

/**
 * row_id 生成器 —— 每行的物理主键（TEXT PRIMARY KEY）。
 * 与 skill_id 分离：skill_id 在版本间共享，row_id 每一行唯一。
 * base62 12 字符（~71 bit CSPRNG 真熵）；无 base36 的伪随机隐患。
 */
function defaultUlid(): string {
  return randomBase62(12);
}

interface SkillRowRaw {
  row_id: string;
  skill_id: string;
  version: number;
  is_head: number;

  user_id: string;
  owner_agent_id: string;
  team_id: string;
  task_id: string;

  name: string;
  description: string;
  content: string;
  content_hash: string;
  manifest_json: string;
  storage_dir: string;

  status: string;
  metadata_json: string;
  created_at_ms: number;
  updated_at_ms: number;

  // Scope and audit columns. A row from an old database holds the column
  // defaults after the ALTER step, so these are always present.
  scope: string;
  project_key: string;
  project_hash: string;
  project_name: string;
  origin: string;
  source_session_id: string;
  change_source: string;
  change_reason: string;
  change_summary: string;
  approved_by: string;
  approved_at_ms: number;
  base_version: number;
  proposal_id: string;
  folder_hash: string;
}

interface ProposalRowRaw {
  proposal_id: string;
  team_id: string;
  owner_agent_id: string;
  skill_id: string;
  skill_name: string;
  base_version: number;
  proposed_content: string;
  proposed_description: string;
  proposed_files_json: string;
  change_reason: string;
  change_summary: string;
  source_session_id: string;
  created_by: string;
  status: string;
  created_at_ms: number;
  decided_at_ms: number;
  decided_by: string;
  result_version: number;
  tool_calls_json?: string;
  decision_reason?: string;
}

function toProposal(raw: ProposalRowRaw): SkillChangeProposal {
  let files: SkillProposalFiles = { write: [], remove: [] };
  try {
    const parsed = JSON.parse(raw.proposed_files_json) as Partial<SkillProposalFiles>;
    files = {
      write: Array.isArray(parsed.write) ? parsed.write : [],
      remove: Array.isArray(parsed.remove) ? parsed.remove : [],
    };
  } catch { /* damaged payload reads as no file change */ }
  return {
    proposal_id: raw.proposal_id,
    team_id: raw.team_id,
    owner_agent_id: raw.owner_agent_id,
    skill_id: raw.skill_id,
    skill_name: raw.skill_name,
    base_version: raw.base_version,
    proposed_content: raw.proposed_content,
    proposed_description: raw.proposed_description,
    proposed_files: files,
    change_reason: raw.change_reason,
    change_summary: readAudit({ change_summary: raw.change_summary }).change_summary,
    source_session_id: raw.source_session_id,
    created_by: raw.created_by,
    status: raw.status as SkillProposalStatus,
    created_at_ms: raw.created_at_ms,
    decided_at_ms: raw.decided_at_ms,
    decided_by: raw.decided_by,
    result_version: raw.result_version,
    tool_calls: readToolCalls(raw.tool_calls_json ?? "[]"),
    decision_reason: raw.decision_reason ?? "",
  };
}

/** NULL-safe, so that an old row can never leave a reader. */
const NOT_SYNCED = `origin IS NOT '${SYNCED_ORIGIN}'`;

function toSkill(raw: SkillRowRaw): Skill {
  let manifest: SkillManifestEntry[];
  try {
    manifest = JSON.parse(raw.manifest_json);
    if (!Array.isArray(manifest)) manifest = [];
  } catch {
    manifest = [];
  }
  return {
    row_id: raw.row_id,
    skill_id: raw.skill_id,
    version: raw.version,
    is_head: raw.is_head === 1,
    user_id: raw.user_id,
    owner_agent_id: raw.owner_agent_id,
    team_id: raw.team_id,
    task_id: raw.task_id,
    name: raw.name,
    description: raw.description,
    content: raw.content,
    content_hash: raw.content_hash,
    manifest,
    storage_dir: raw.storage_dir,
    status: raw.status as SkillStatus,
    metadata_json: raw.metadata_json,
    created_at_ms: raw.created_at_ms,
    updated_at_ms: raw.updated_at_ms,
    ...readPlacement(raw),
    ...readAudit(raw),
    ...(raw.folder_hash ? { folder_hash: raw.folder_hash } : {}),
  };
}

// ═══════════════════════════════════════════════════════════════════════
//  Store 实现
// ═══════════════════════════════════════════════════════════════════════

export class SqliteSkillStore implements ISkillStore, LocalSkillInventoryStore, TeamCatalogStore, LocalSkillUsageStore, SkillCopyStore, SkillSyncStore {
  private readonly db: DatabaseSync;
  private readonly dimensions: number;
  private readonly logger?: StoreLogger;
  private readonly now: () => number;
  private readonly ulid: () => string;
  private vecAvailable = false;
  private degraded = false;

  constructor(opts: SqliteSkillStoreOptions) {
    this.db = opts.db;
    this.dimensions = Math.max(0, Math.floor(opts.dimensions ?? 0));
    this.logger = opts.logger;
    this.now = opts.now ?? (() => Date.now());
    this.ulid = opts.ulid ?? defaultUlid;
  }

  /** 创建表与索引。幂等。同时迁移旧索引与 FTS schema。 */
  init(): void {
    this.db.exec(SKILLS_DDL);
    // Old databases hold a `skills` table without the scope and audit columns.
    this.migrateSkillColumns();
    this.migrateNameIndex();
    this.db.exec(SKILL_SYNC_FOLDERS_DDL);
    this.db.exec(SKILL_SYNC_STOPS_DDL);
    this.db.exec(SKILLS_SCOPE_INDEX_DDL);
    this.db.exec(SKILL_PROPOSALS_DDL);
    this.migrateProposalColumns();
    // New table only. This statement does not change skills or skill_change_proposals.
    this.db.exec(LOCAL_SKILL_INVENTORY_DDL);
    this.db.exec(TEAM_CATALOG_DDL);
    this.addMissingColumns("team_catalog_items", TEAM_CATALOG_ADDED_COLUMNS);
    this.db.exec(TEAM_CATALOG_REQUESTS_DDL);
    this.db.exec(TEAM_CATALOG_UPLOAD_PARTS_DDL);
    this.addMissingColumns("team_catalog_requests", TEAM_CATALOG_REQUEST_ADDED_COLUMNS);
    this.db.exec(TEAM_CATALOG_VERSIONS_DDL);
    this.backfillTeamCatalogVersions();
    for (const table of ["team_catalog_items", "team_catalog_requests", "team_catalog_versions"]) {
      this.addMissingColumns(table, TEAM_CATALOG_SOURCE_COLUMNS);
    }
    this.db.exec(LOCAL_SKILL_USAGE_DDL);
    this.addMissingColumns("local_skill_usage_events", LOCAL_SKILL_USAGE_ADDED_COLUMNS);
    this.db.exec(SKILL_COPIES_DDL);
    // 迁移：删除旧版 (team_id, name) 唯一索引（v2 重构后改为 team_id + owner_agent_id + name）
    this.db.exec("DROP INDEX IF EXISTS uniq_skills_team_name_head");
    this.db.exec(SKILL_FTS_DDL);
    // 迁移：检测 skill_fts 是否缺少 owner_agent_id 列（旧 schema 只有 5 列）
    this.migrateFtsSchema();
    if (this.dimensions > 0) {
      try {
        const ddl = SKILL_VEC_DDL_TEMPLATE.replace(/__DIM__/g, String(this.dimensions));
        this.db.exec(ddl);
        this.vecAvailable = true;
      } catch (e) {
        this.logger?.warn(`[skill-store] vec0 init failed: ${(e as Error).message}; downgrade to bm25-only`);
        this.vecAvailable = false;
      }
    }
    // Unfinished uploads can outlive the process that received them.
    this.deleteTeamCatalogUploadPartsBefore(this.now() - TEAM_CATALOG_UPLOAD_PART_TTL_MS);
  }

  /**
   * Add the scope and audit columns to a `skills` table that lacks them.
   * Safe to run again: a column that exists is skipped, and a concurrent
   * process that adds the same column first is tolerated.
   */
  private migrateSkillColumns(): void {
    const existing = new Set(
      (this.db.prepare("PRAGMA table_info('skills')").all() as Array<{ name: string }>).map((c) => c.name),
    );
    for (const col of SKILLS_ADDED_COLUMNS) {
      if (existing.has(col.name)) continue;
      try {
        this.db.exec(`ALTER TABLE skills ADD COLUMN ${col.ddl}`);
        this.logger?.info(`[skill-store] migrated skills: added column ${col.name}`);
      } catch (e) {
        if (!/duplicate column name/i.test((e as Error).message)) throw e;
      }
    }
  }

  /**
   * SQLite cannot change an index, so a name index without the synced-copy condition is dropped and
   * made again in one transaction. Rows that exist keep the same unique rule.
   */
  private migrateNameIndex(): void {
    const read = () => this.db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name=?")
      .get(SKILLS_NAME_INDEX_NAME) as { sql: string } | undefined;
    if (read()?.sql.includes(SKILLS_NAME_INDEX_CONDITION)) return;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      // Another process can finish the same change before this one holds the write lock.
      if (!read()?.sql.includes(SKILLS_NAME_INDEX_CONDITION)) {
        this.db.exec(`DROP INDEX IF EXISTS ${SKILLS_NAME_INDEX_NAME}`);
        this.db.exec(SKILLS_NAME_INDEX_DDL);
      }
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  /**
   * History starts at the version that exists at rollout: one row per item, without a change list.
   * OR IGNORE keeps it idempotent, so a restart adds nothing and never touches a row that a real approval wrote.
   */
  private backfillTeamCatalogVersions(): void {
    this.db.exec(
      `INSERT OR IGNORE INTO team_catalog_versions (
         item_id, team_id, kind, name, version, content_hash, file_count, total_bytes, manifest_json,
         description, note, updated_by, approved_by, request_id, changes_json, created_at_ms
       )
       SELECT item_id, team_id, kind, name, version, content_hash, file_count, total_bytes, manifest_json,
              description, note, updated_by, approved_by, NULL, NULL, updated_at_ms
         FROM team_catalog_items`,
    );
  }

  /** Additive column migration; safe to run again and with a concurrent process that adds the same column first. */
  private addMissingColumns(table: string, columns: ReadonlyArray<{ name: string; ddl: string }>): void {
    const existing = new Set(
      (this.db.prepare(`PRAGMA table_info('${table}')`).all() as Array<{ name: string }>).map((c) => c.name),
    );
    for (const col of columns) {
      if (existing.has(col.name)) continue;
      try {
        this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${col.ddl}`);
        this.logger?.info(`[skill-store] migrated ${table}: added column ${col.name}`);
      } catch (e) {
        if (!/duplicate column name/i.test((e as Error).message)) throw e;
      }
    }
  }

  /**
   * Add the columns of PROPOSALS_ADDED_COLUMNS to a `skill_change_proposals`
   * table that lacks them. Additive only; safe to run again and with a
   * concurrent process that adds the same column first.
   */
  private migrateProposalColumns(): void {
    const existing = new Set(
      (this.db.prepare("PRAGMA table_info('skill_change_proposals')").all() as Array<{ name: string }>).map((c) => c.name),
    );
    for (const col of PROPOSALS_ADDED_COLUMNS) {
      if (existing.has(col.name)) continue;
      try {
        this.db.exec(`ALTER TABLE skill_change_proposals ADD COLUMN ${col.ddl}`);
        this.logger?.info(`[skill-store] migrated skill_change_proposals: added column ${col.name}`);
      } catch (e) {
        if (!/duplicate column name/i.test((e as Error).message)) throw e;
      }
    }
  }

  /**
   * 检测并迁移 skill_fts 表 schema。
   *
   * 问题背景：旧版 FTS DDL 只有 5 列（name, description, content, skill_id, team_id），
   * 新版增加了 owner_agent_id / task_id / user_id 三列。但 CREATE VIRTUAL TABLE IF NOT EXISTS
   * 不会修改已存在的表，导致新代码中按 8 列查询/写入时出现 "no such column" 错误。
   *
   * 迁移策略：检测缺少 owner_agent_id → DROP 旧 FTS 表 → 重建 → 从 skills 主表回填 head 行。
   * 这比 ALTER 安全（FTS5 不支持 ALTER），且不丢失任何数据（主表是唯一数据源）。
   */
  private migrateFtsSchema(): void {
    // 检测：如果 skill_fts 表不存在则跳过（首次启动会由 SKILL_FTS_DDL 自动创建）
    const tableCheck = this.db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='skill_fts'")
      .get() as { name: string } | undefined;
    if (!tableCheck) return;

    // 检测现有 skill_fts 是否包含 owner_agent_id 列
    const cols = this.db
      .prepare("PRAGMA table_info('skill_fts')")
      .all() as Array<{ cid: number; name: string; type: string; notnull: number; dflt_value: unknown; pk: number }>;
    const colNames = new Set(cols.map((c) => c.name));

    // 新版需要 owner_agent_id / task_id / user_id，旧版只有 5 列缺这 3 个
    if (colNames.has("owner_agent_id")) return; // 已是新版 schema，无需迁移

    this.logger?.info("[skill-store] migrating skill_fts schema: old columns missing owner_agent_id/task_id/user_id");

    // Step 1: 从主表读取所有 head 行（回填用）
    interface HeadRow {
      skill_id: string;
      name: string;
      description: string;
      content: string;
      team_id: string;
      owner_agent_id: string;
      task_id: string;
      user_id: string;
    }
    const headRows = this.db
      .prepare(`SELECT skill_id, name, description, content, team_id, owner_agent_id, task_id, user_id FROM skills WHERE is_head=1 AND status='active' AND ${NOT_SYNCED}`)
      .all() as unknown as HeadRow[];

    // Step 2: DROP 旧表 → 重建新 schema（事务内原子操作）
    this.db.exec("BEGIN");
    try {
      this.db.exec("DROP TABLE IF EXISTS skill_fts");
      this.db.exec(SKILL_FTS_DDL);

      // Step 3: 回填所有 head 行到 FTS
      const insertStmt = this.db.prepare(
        "INSERT INTO skill_fts (name, description, content, skill_id, team_id, owner_agent_id, task_id, user_id) VALUES (?,?,?,?,?,?,?,?)",
      );
      for (const row of headRows) {
        const ftsContent = row.content.length > FTS_CONTENT_MAX
          ? row.content.slice(0, FTS_CONTENT_MAX)
          : row.content;
        insertStmt.run(
          tokenizeForFts(row.name),
          tokenizeForFts(row.description),
          tokenizeForFts(ftsContent),
          row.skill_id,
          row.team_id,
          row.owner_agent_id,
          row.task_id,
          row.user_id,
        );
      }

      this.db.exec("COMMIT");
      this.logger?.info(`[skill-store] fts migration done: rebuilt skill_fts with ${headRows.length} head rows`);
    } catch (e) {
      this.db.exec("ROLLBACK");
      this.logger?.error(`[skill-store] fts migration failed: ${(e as Error).message}`);
      // 即使迁移失败也不抛异常——gateway 仍可启动，只是 skill search 可能降级
      // 下次重启会重试（因为 skill_fts 被 drop 后 SKILL_FTS_DDL 会重建空表）
    }
  }

  /** 是否处于降级模式（SQLite 连接异常等） */
  isDegraded(): boolean {
    return this.degraded;
  }

  /** 获取 store 能力声明 */
  getCapabilities(): SkillStoreCapabilities {
    return {
      vectorSearch: this.vecAvailable,
      ftsSearch: true,
      nativeHybridSearch: false,
      sparseVectors: false,
    };
  }

  /** 关闭 store（SQLite 模式下为 no-op，连接由外部管理） */
  close(): void {
    this.degraded = true;
  }

  // ────────────────────────────────────────────────────────────────────
  //  appendVersion
  //
  //  注意：store 不再做 content_hash 的幂等检查 —— 这一层只管"写一行新版本"。
  //  幂等语义（content + manifest 都没变 → 不写新版本）由 skill-versioning 在
  //  上层判断，因为只有它同时知道 content_hash 与新 manifest_json。
  // ────────────────────────────────────────────────────────────────────
  async appendVersion(input: AppendVersionInput): Promise<Skill> {
    const tid = input.team_id ?? "default";
    const head = await this.getHead(input.skill_id, tid);

    const placement = placementFor(input, head);
    const audit = auditFor(input);
    const synced = placement.origin === SYNCED_ORIGIN;

    // [4] 同 team 同 agent 同 name 已 active head（且不是同一 skill_id 的更新） → 重名
    if (!head && !synced) {
      const oid = input.owner_agent_id ?? "default";
      const dupRaw = this.db
        .prepare(
          `SELECT * FROM skills WHERE team_id=? AND owner_agent_id=? AND name=? AND is_head=1 AND status='active'
             AND ${NOT_SYNCED} LIMIT 1`,
        )
        .get(tid, oid, input.name) as SkillRowRaw | undefined;
      if (dupRaw) {
        // The unique index spans all scopes. A clash with a skill of another
        // scope or project gets its own code, so the writer can pick a
        // different name instead of treating it as a plain duplicate.
        if (dupRaw.scope !== placement.scope || dupRaw.project_hash !== placement.project_hash) {
          throw new SkillStoreError(
            "SKILL_NAME_SCOPE_CONFLICT",
            `name '${input.name}' is used by a ${dupRaw.scope} skill of this agent`,
          );
        }
        throw new SkillStoreError("SKILL_NAME_DUPLICATE", `name '${input.name}' already exists for agent in team`);
      }
    } else if (head) {
      // 已有同 skill_id 的历史 → name 不可变
      if (head.name !== input.name) {
        throw new SkillStoreError("SKILL_NAME_DUPLICATE", "name change is not allowed across versions");
      }
    }

    const newVersion = head ? head.version + 1 : 1;
    const ownerForRow = head ? head.owner_agent_id : (input.owner_agent_id ?? "default");
    // user_id 记录的是本次操作者，而非首次创建者。后续版本取 input.user_id。
    const userIdForRow = input.user_id ?? "default";
    const ts = this.now();
    const newRowId = this.ulid();

    // 事务：旧 head 翻 0 → INSERT 新行 → 同步 fts5
    // node:sqlite 暂无 db.transaction() helper，使用 BEGIN/COMMIT 手写。
    // 必须保持 synchronous（不要在中间 await），与 sqlite-transaction-guard 同思路。
    this.db.exec("BEGIN IMMEDIATE");
    try {
      // The head read above happened before the write lock. Check it again under
      // the lock, so two writers on the same base cannot both create the next version.
      if (input.expected_head_version !== undefined) {
        const cur = this.db
          .prepare("SELECT version FROM skills WHERE skill_id=? AND is_head=1 ORDER BY version DESC LIMIT 1")
          .get(input.skill_id) as { version: number } | undefined;
        if ((cur?.version ?? 0) !== input.expected_head_version) {
          throw new SkillStoreError(
            "SKILL_VERSION_STALE",
            `expected version ${input.expected_head_version}, head is ${cur?.version ?? 0}`,
          );
        }
      }
      if (head) {
        this.db
          .prepare("UPDATE skills SET is_head=0 WHERE skill_id=? AND version=?")
          .run(head.skill_id, head.version);
      }

      this.db
        .prepare(
          `INSERT INTO skills (
            row_id, skill_id, version, is_head,
            user_id, owner_agent_id, team_id, task_id,
            name, description, content, content_hash, manifest_json, storage_dir,
            status, metadata_json, created_at_ms, updated_at_ms,
            scope, project_key, project_hash, project_name, origin, source_session_id,
            change_source, change_reason, change_summary, approved_by, approved_at_ms, base_version, proposal_id,
            folder_hash
          ) VALUES (?,?,?,?, ?,?,?,?, ?,?,?,?,?,?, ?,?,?,?, ?,?,?,?,?,?, ?,?,?,?,?,?,?, ?)`,
        )
        .run(
          newRowId,
          input.skill_id,
          newVersion,
          1,
          userIdForRow,
          ownerForRow,
          tid,
          input.task_id ?? "default",
          input.name,
          input.description,
          input.content,
          input.content_hash,
          JSON.stringify(input.manifest ?? []),
          input.storage_dir,
          "active",
          input.metadata_json ?? "{}",
          ts,
          ts,
          placement.scope,
          placement.project_key,
          placement.project_hash,
          placement.project_name,
          placement.origin,
          placement.source_session_id,
          audit.change_source,
          audit.change_reason,
          serializeChangeSummary(audit.change_summary),
          audit.approved_by,
          audit.approved_at_ms,
          audit.base_version,
          audit.proposal_id,
          input.folder_hash ?? "",
        );

      // FTS 同步：删除该 skill_id 的所有旧索引行 → 仅插入新 head
      this.db.prepare("DELETE FROM skill_fts WHERE skill_id=?").run(input.skill_id);
      // Nothing searches a synced copy, so it gets no search row.
      if (!synced) {
        const ftsContent = input.content.length > FTS_CONTENT_MAX
          ? input.content.slice(0, FTS_CONTENT_MAX)
          : input.content;
        // 使用 jieba 预分词（与 L0/L1 FTS 一致的方案），让 unicode61 tokenizer 能按空格切中文。
        // 如果 jieba 不可用，tokenizeForFts 会直接返回原文。
        const ftsName = tokenizeForFts(input.name);
        const ftsDescription = tokenizeForFts(input.description);
        const ftsContentTokenized = tokenizeForFts(ftsContent);
        this.db
          .prepare(
            "INSERT INTO skill_fts (name, description, content, skill_id, team_id, owner_agent_id, task_id, user_id) VALUES (?,?,?,?,?,?,?,?)",
          )
          .run(ftsName, ftsDescription, ftsContentTokenized, input.skill_id, tid, ownerForRow, input.task_id ?? "default", userIdForRow);
      }

      this.db.exec("COMMIT");
    } catch (e) {
      try { this.db.exec("ROLLBACK"); } catch { /* ignore */ }
      throw e;
    }

    // 取回新行（事务外读取，节省持锁时间）
    const inserted = this.db
      .prepare("SELECT * FROM skills WHERE row_id=?")
      .get(newRowId) as SkillRowRaw;
    return toSkill(inserted);
  }

  // ────────────────────────────────────────────────────────────────────
  //  archiveHead
  // ────────────────────────────────────────────────────────────────────
  async archiveHead(skillId: string, teamId?: string): Promise<{ archived: boolean }> {
    const where = teamId ? "skill_id=? AND team_id=? AND is_head=1" : "skill_id=? AND is_head=1";
    const args: unknown[] = teamId ? [this.now(), skillId, teamId] : [this.now(), skillId];
    const r = this.db
      .prepare(`UPDATE skills SET status='archived', updated_at_ms=? WHERE ${where}`)
      .run(...args);

    // archived 后从 fts 中移除（不再可搜索到）
    if ((r.changes ?? 0) > 0) {
      this.db.prepare("DELETE FROM skill_fts WHERE skill_id=?").run(skillId);
      return { archived: true };
    }

    // 检查是否之前已 archived（仍算成功 / 幂等）
    const checkWhere = teamId
      ? "skill_id=? AND team_id=? AND is_head=1 AND status='archived'"
      : "skill_id=? AND is_head=1 AND status='archived'";
    const checkArgs = teamId ? [skillId, teamId] : [skillId];
    const exists = this.db.prepare(`SELECT 1 FROM skills WHERE ${checkWhere} LIMIT 1`).get(...checkArgs);
    return { archived: !!exists };
  }

  // ────────────────────────────────────────────────────────────────────
  //  getHead / getByVersion / listVersions
  // ────────────────────────────────────────────────────────────────────
  /**
   * 获取当前 head，且强制 `status='active'`。archived skill 视同不存在。
   *
   * 与 TCVDB 侧 `_getHeadAsync` 语义对齐（那边 filter 一直带 `status="active"`）。
   * 想拿到 archived 行请用 {@link getHeadIncludingArchived}。
   */
  async getHead(skillId: string, teamId?: string): Promise<Skill | null> {
    if (teamId) {
      const raw = this.db
        .prepare("SELECT * FROM skills WHERE skill_id=? AND team_id=? AND is_head=1 AND status='active' LIMIT 1")
        .get(skillId, teamId) as SkillRowRaw | undefined;
      return raw ? toSkill(raw) : null;
    }
    const raw = this.db
      .prepare("SELECT * FROM skills WHERE skill_id=? AND is_head=1 AND status='active' LIMIT 1")
      .get(skillId) as SkillRowRaw | undefined;
    return raw ? toSkill(raw) : null;
  }

  /**
   * 获取当前 head，不管 status。仅供 delete 幂等回读 / 补偿任务 / 管控台使用。
   * 普通读写路径 **不应** 调用本方法。
   */
  async getHeadIncludingArchived(skillId: string, teamId?: string): Promise<Skill | null> {
    if (teamId) {
      const raw = this.db
        .prepare("SELECT * FROM skills WHERE skill_id=? AND team_id=? AND is_head=1 LIMIT 1")
        .get(skillId, teamId) as SkillRowRaw | undefined;
      return raw ? toSkill(raw) : null;
    }
    const raw = this.db
      .prepare("SELECT * FROM skills WHERE skill_id=? AND is_head=1 LIMIT 1")
      .get(skillId) as SkillRowRaw | undefined;
    return raw ? toSkill(raw) : null;
  }

  async getByVersion(skillId: string, version: number, teamId?: string): Promise<Skill | null> {
    if (teamId) {
      const raw = this.db
        .prepare("SELECT * FROM skills WHERE skill_id=? AND version=? AND team_id=? LIMIT 1")
        .get(skillId, version, teamId) as SkillRowRaw | undefined;
      return raw ? toSkill(raw) : null;
    }
    const raw = this.db
      .prepare("SELECT * FROM skills WHERE skill_id=? AND version=? LIMIT 1")
      .get(skillId, version) as SkillRowRaw | undefined;
    return raw ? toSkill(raw) : null;
  }

  async listVersions(
    skillId: string,
    teamId?: string,
    opts: { limit?: number; offset?: number } = {},
  ): Promise<Skill[]> {
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 1000);
    const offset = Math.max(opts.offset ?? 0, 0);
    if (teamId) {
      const rows = this.db
        .prepare("SELECT * FROM skills WHERE skill_id=? AND team_id=? ORDER BY version DESC LIMIT ? OFFSET ?")
        .all(skillId, teamId, limit, offset) as SkillRowRaw[];
      return rows.map(toSkill);
    }
    const rows = this.db
      .prepare("SELECT * FROM skills WHERE skill_id=? ORDER BY version DESC LIMIT ? OFFSET ?")
      .all(skillId, limit, offset) as SkillRowRaw[];
    return rows.map(toSkill);
  }

  /** 该 skill_id 下的版本总数（team_id 可选过滤）。 */
  async countVersions(skillId: string, teamId?: string): Promise<number> {
    if (teamId) {
      const row = this.db
        .prepare("SELECT COUNT(*) AS c FROM skills WHERE skill_id=? AND team_id=?")
        .get(skillId, teamId) as { c: number };
      return row.c;
    }
    const row = this.db
      .prepare("SELECT COUNT(*) AS c FROM skills WHERE skill_id=?")
      .get(skillId) as { c: number };
    return row.c;
  }

  // ────────────────────────────────────────────────────────────────────
  //  listSkills
  // ────────────────────────────────────────────────────────────────────
  async listSkills(opts: ListSkillsOptions): Promise<{ items: Skill[]; total: number }> {
    const status = opts.status?.length ? opts.status : (["active"] as SkillStatus[]);
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 1000);
    const offset = Math.max(opts.offset ?? 0, 0);

    const where: string[] = ["is_head=1", NOT_SYNCED];
    const args: unknown[] = [];

    // 四个 ID：传了就过滤，不传不限制
    if (opts.team_id) {
      where.push("team_id=?");
      args.push(opts.team_id);
    }
    if (opts.owner_agent_id) {
      where.push("owner_agent_id=?");
      args.push(opts.owner_agent_id);
    }
    if (opts.user_id) {
      where.push("user_id=?");
      args.push(opts.user_id);
    }
    if (opts.task_id) {
      where.push("task_id=?");
      args.push(opts.task_id);
    }

    where.push(`status IN (${status.map(() => "?").join(",")})`);
    args.push(...status);

    if (opts.name_prefix) {
      where.push("name LIKE ?");
      args.push(`${opts.name_prefix}%`);
    }

    const whereSql = where.join(" AND ");

    const totalRow = this.db.prepare(`SELECT COUNT(*) AS c FROM skills WHERE ${whereSql}`).get(...args) as { c: number };
    const rows = this.db
      .prepare(`SELECT * FROM skills WHERE ${whereSql} ORDER BY updated_at_ms DESC LIMIT ? OFFSET ?`)
      .all(...args, limit, offset) as SkillRowRaw[];

    return { items: rows.map(toSkill), total: totalRow.c };
  }

  // ────────────────────────────────────────────────────────────────────
  //  searchSkills（仅 BM25 实现；vec 部分由 hybrid 调用方组合）
  // ────────────────────────────────────────────────────────────────────
  async searchSkills(opts: SearchSkillsOptions): Promise<SkillSearchResult[]> {
    const topK = Math.min(Math.max(opts.topK ?? 10, 1), 50);
    const query = (opts.query ?? "").trim();
    if (!query) return [];

    // mode 透传：当前 store 仅实现 BM25 路径。
    // - 'bm25' / 未传  → 直接走 BM25（默认）
    // - 'embedding' / 'hybrid' 但 vec 不可用或未给 queryEmbedding → 降级到 BM25 + 一条 warn
    // 真实 hybrid (RRF) / 纯 vec 路径是后置项；契约层面 mode 不会被静默吞掉。
    const requestedMode = opts.mode ?? "bm25";
    const wantsVec = requestedMode === "embedding" || requestedMode === "hybrid";
    if (wantsVec && (!this.vecAvailable || !opts.queryEmbedding)) {
      this.logger?.warn(
        `[skill-store] search mode='${requestedMode}' downgraded to 'bm25' ` +
          `(vec_available=${this.vecAvailable}, has_embedding=${!!opts.queryEmbedding})`,
      );
    }
    // pure embedding 路径暂未实现 → 仍回 BM25；hybrid 同样回 BM25（后续 RRF 融合）。

    // FTS5 查询：使用 buildFtsQuery（与 L0/L1 一致的 jieba 分词 + 引号包裹 + OR 连接）。
    // jieba cutForSearch 能正确处理中文分词；fallback 到 Unicode 正则切分。
    // 每个 token 用双引号包裹，避免 FTS5 保留词（AND/OR/NOT/NEAR）被误解析为布尔运算符。
    const ftsQuery = buildFtsQuery(query);
    if (!ftsQuery) return [];

    // FTS5 snippet(table, col, prefix, suffix, ellipsis, tokenCount)
    // col=2 → skill_fts.content（DDL 列序：name=0, description=1, content=2, skill_id=3, team_id=4, owner_agent_id=5, task_id=6, user_id=7）。
    // 16 token 片段，带 <mark> 高亮。
    //
    // 四个 ID 在 FTS5 层直接过滤（传了就加），避免先搜全集再回查过滤的低效路径。
    let ftsRows: Array<{ skill_id: string; bm25: number; snippet: string }>;
    try {
      const ftsArgs: Array<string | number> = [ftsQuery];
      let ftsWhere = "skill_fts MATCH ?";
      if (opts.team_id) {
        ftsWhere += " AND team_id=?";
        ftsArgs.push(opts.team_id);
      }
      if (opts.agent_id) {
        ftsWhere += " AND owner_agent_id=?";
        ftsArgs.push(opts.agent_id);
      }
      if (opts.task_id) {
        ftsWhere += " AND task_id=?";
        ftsArgs.push(opts.task_id);
      }
      if (opts.user_id) {
        ftsWhere += " AND user_id=?";
        ftsArgs.push(opts.user_id);
      }
      ftsArgs.push(topK * 2);
      ftsRows = this.db
        .prepare(
          `SELECT skill_id,
                  bm25(skill_fts) AS bm25,
                  snippet(skill_fts, 2, '<mark>', '</mark>', '…', 16) AS snippet
           FROM skill_fts
           WHERE ${ftsWhere}
           ORDER BY bm25 LIMIT ?`,
        )
        .all(...ftsArgs) as Array<{ skill_id: string; bm25: number; snippet: string }>;
    } catch (e) {
      this.logger?.warn(`[skill-store] fts query failed: ${(e as Error).message}`);
      return [];
    }

    // 回查主表：验证 is_head=1 AND status='active'（FTS5 没有这两个字段）
    const hits: Array<{ skill: Skill; score: number; snippet: string }> = [];
    for (const r of ftsRows) {
      const row = this.db
        .prepare(
          `SELECT * FROM skills WHERE skill_id=? AND is_head=1 AND status='active' AND ${NOT_SYNCED} LIMIT 1`,
        )
        .get(r.skill_id) as SkillRowRaw | undefined;
      if (!row) continue;
      // bm25 越小越相关 → 转为越大越好的 score
      hits.push({
        skill: toSkill(row),
        score: -r.bm25,
        snippet: r.snippet ?? "",
      });
      if (hits.length >= topK) break;
    }
    return hits;
  }

  // ────────────────────────────────────────────────────────────────────
  //  TTL 清理
  // ────────────────────────────────────────────────────────────────────

  /** 查询 created_at_ms < cutoffMs 的过期非 head 版本。 */
  async findExpiredVersions(cutoffMs: number): Promise<ExpiredVersionMeta[]> {
    const rows = this.db
      .prepare(
        `SELECT skill_id, version, is_head, status, storage_dir, created_at_ms
         FROM skills WHERE is_head=0 AND status='active' AND created_at_ms < ?
         ORDER BY skill_id ASC, version ASC`,
      )
      .all(cutoffMs) as Array<{
        skill_id: string;
        version: number;
        is_head: number;
        status: string;
        storage_dir: string;
        created_at_ms: number;
      }>;
    return rows.map((r) => ({
      skill_id: r.skill_id,
      version: r.version,
      is_head: r.is_head === 1,
      status: r.status as SkillStatus,
      storage_dir: r.storage_dir,
      created_at_ms: r.created_at_ms,
    }));
  }

  /** 物理删除指定版本行（仅 is_head=0 安全锁）。 */
  async deleteVersion(skillId: string, version: number): Promise<boolean> {
    const r = this.db
      .prepare("DELETE FROM skills WHERE skill_id=? AND version=? AND is_head=0")
      .run(skillId, version);
    return (r.changes ?? 0) > 0;
  }

  /**
   * 物理删除同 skill_id 下的所有版本行（含 head + archived）+ 清 fts / vec。
   * 返回实际删除的行数。`SkillCore.delete` 走此路径，权限校验由调用方负责。
   */
  async deleteAllVersions(skillId: string, teamId?: string): Promise<number> {
    const where = teamId ? "skill_id=? AND team_id=?" : "skill_id=?";
    const args: unknown[] = teamId ? [skillId, teamId] : [skillId];
    const r = this.db.prepare(`DELETE FROM skills WHERE ${where}`).run(...args);
    const changes = r.changes ?? 0;
    // 仅当主表真的删掉了行时才 DELETE 附属表 —— 避免跨 team 校验失败时误清 fts
    if (changes > 0) {
      try {
        this.db.prepare("DELETE FROM skill_fts WHERE skill_id=?").run(skillId);
      } catch {
        // fts 可能已被 archiveHead 清过，二次删除幂等
      }
      if (this.vecAvailable) {
        try {
          this.db.prepare("DELETE FROM skill_vec WHERE skill_id=?").run(skillId);
        } catch {
          /* non-fatal */
        }
      }
    }
    return changes;
  }

  // ────────────────────────────────────────────────────────────────────
  //  Change proposals
  // ────────────────────────────────────────────────────────────────────

  async insertProposal(p: SkillChangeProposal): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO skill_change_proposals (
           proposal_id, team_id, owner_agent_id, skill_id, skill_name, base_version,
           proposed_content, proposed_description, proposed_files_json,
           change_reason, change_summary, source_session_id, created_by,
           status, created_at_ms, decided_at_ms, decided_by, result_version,
           tool_calls_json, decision_reason
         ) VALUES (?,?,?,?,?,?, ?,?,?, ?,?,?,?, ?,?,?,?,?, ?,?)`,
      )
      .run(
        p.proposal_id, p.team_id, p.owner_agent_id, p.skill_id, p.skill_name, p.base_version,
        p.proposed_content, p.proposed_description, JSON.stringify(p.proposed_files),
        p.change_reason, serializeChangeSummary(p.change_summary), p.source_session_id, p.created_by,
        p.status, p.created_at_ms, p.decided_at_ms, p.decided_by, p.result_version,
        JSON.stringify(p.tool_calls ?? []), p.decision_reason ?? "",
      );
  }

  async getProposal(proposalId: string, teamId?: string): Promise<SkillChangeProposal | null> {
    const raw = (teamId
      ? this.db.prepare("SELECT * FROM skill_change_proposals WHERE proposal_id=? AND team_id=?").get(proposalId, teamId)
      : this.db.prepare("SELECT * FROM skill_change_proposals WHERE proposal_id=?").get(proposalId)) as
      | ProposalRowRaw
      | undefined;
    return raw ? toProposal(raw) : null;
  }

  async listProposals(opts: ListProposalsOptions): Promise<{ items: SkillChangeProposal[]; total: number }> {
    const where: string[] = [];
    const args: Array<string | number> = [];
    if (opts.team_id) { where.push("team_id=?"); args.push(opts.team_id); }
    if (opts.owner_agent_id) { where.push("owner_agent_id=?"); args.push(opts.owner_agent_id); }
    if (opts.skill_id) { where.push("skill_id=?"); args.push(opts.skill_id); }
    if (opts.source_session_id) { where.push("source_session_id=?"); args.push(opts.source_session_id); }
    if (opts.status?.length) {
      where.push(`status IN (${opts.status.map(() => "?").join(",")})`);
      args.push(...opts.status);
    }
    if (opts.created_before_ms !== undefined) { where.push("created_at_ms < ?"); args.push(opts.created_before_ms); }
    if (opts.result_version !== undefined) { where.push("result_version=?"); args.push(opts.result_version); }
    const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 1000);
    const offset = Math.max(opts.offset ?? 0, 0);

    const total = (this.db
      .prepare(`SELECT COUNT(*) AS c FROM skill_change_proposals ${whereSql}`)
      .get(...args) as { c: number }).c;
    const rows = this.db
      .prepare(`SELECT * FROM skill_change_proposals ${whereSql} ORDER BY created_at_ms DESC, proposal_id DESC LIMIT ? OFFSET ?`)
      .all(...args, limit, offset) as unknown as ProposalRowRaw[];
    return { items: rows.map(toProposal), total };
  }

  async transitionProposal(
    proposalId: string,
    from: SkillProposalStatus[],
    patch: ProposalTransitionPatch,
  ): Promise<SkillChangeProposal | null> {
    if (from.length === 0) return null;
    // One UPDATE with the status test in WHERE: the database decides who wins.
    const r = this.db
      .prepare(
        `UPDATE skill_change_proposals
            SET status=?, decided_at_ms=?, decided_by=?, result_version=?,
                decision_reason=COALESCE(?, decision_reason)
          WHERE proposal_id=? AND status IN (${from.map(() => "?").join(",")})`,
      )
      .run(
        patch.status, patch.decided_at_ms, patch.decided_by, patch.result_version,
        patch.decision_reason ?? null, proposalId, ...from,
      );
    if ((r.changes ?? 0) === 0) return null;
    return this.getProposal(proposalId);
  }

  // ────────────────────────────────────────────────────────────────────
  //  Local folder report. These writes do not insert a skills row.
  // ────────────────────────────────────────────────────────────────────

  /**
   * Save one full snapshot for this user and machine.
   * Rows in the snapshot are updated in place and marked present.
   * Every other row for that user and machine is marked not present.
   */
  replaceLocalSkillInventory(input: ReplaceLocalSkillInventoryInput): { machine_id: string; count: number } {
    for (const item of input.items) {
      if (relativeSkillPathError(item.relative_path)) throw new Error("LOCAL_SKILL_PATH_REJECTED");
    }
    const reportedAt = this.now();
    const clearAbsent = this.db.prepare(
      `UPDATE local_skill_inventory
          SET present=0, reported_at_ms=?
        WHERE user_id=? AND machine_id=? AND present=1`,
    );
    const upsert = this.db.prepare(
      `INSERT INTO local_skill_inventory (
         user_id, machine_id, harness, source, name, root_kind, relative_path,
         content_hash, reported_at_ms, present
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
       ON CONFLICT(user_id, machine_id, harness, root_kind, relative_path)
       DO UPDATE SET
         source=excluded.source,
         name=excluded.name,
         content_hash=excluded.content_hash,
         reported_at_ms=excluded.reported_at_ms,
         present=1`,
    );

    this.db.exec("BEGIN IMMEDIATE");
    try {
      clearAbsent.run(reportedAt, input.user_id, input.machine_id);
      for (const item of input.items) {
        upsert.run(
          input.user_id,
          input.machine_id,
          item.harness,
          item.source,
          item.name,
          item.root_kind,
          item.relative_path,
          item.content_hash,
          reportedAt,
        );
      }
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    return { machine_id: input.machine_id, count: input.items.length };
  }

  /** List this user's rows. Rows with present=0 stay hidden. */
  listLocalSkillInventory(input: ListLocalSkillInventoryInput): LocalSkillInventoryRow[] {
    const machineId = input.machine_id ?? "";
    const rows = this.db.prepare(
      `SELECT inventory_id, machine_id, harness, source, name, root_kind, relative_path,
              content_hash, reported_at_ms, present
         FROM local_skill_inventory
        WHERE user_id=? AND present=1 AND (? = '' OR machine_id=?)
        ORDER BY machine_id, harness, root_kind, relative_path`,
    ).all(input.user_id, machineId, machineId) as Array<LocalSkillInventoryRow>;
    return rows
      .filter((row) => relativeSkillPathError(row.relative_path) === null)
      .map((row) => ({ ...row, inventory_id: Number(row.inventory_id), present: Number(row.present) }));
  }

  // ────────────────────────────────────────────────────────────────────
  //  Copies of a teammate's skill. File bytes stay in SkillResourceStore.
  // ────────────────────────────────────────────────────────────────────

  getTeamSkillEntry(inventoryId: number): TeamSkillEntry | null {
    const row = this.db.prepare(
      `SELECT ${TEAM_SKILL_ENTRY_COLUMNS} FROM local_skill_inventory
        WHERE inventory_id=? AND present=1 AND source='user'`,
    ).get(inventoryId) as TeamSkillEntry | undefined;
    if (!row || relativeSkillPathError(row.relative_path) !== null) return null;
    return toTeamSkillEntry(row);
  }

  listTeamSkillEntries(userIds: readonly string[]): TeamSkillEntry[] {
    if (userIds.length === 0) return [];
    const rows = this.db.prepare(
      `SELECT ${TEAM_SKILL_ENTRY_COLUMNS} FROM local_skill_inventory
        WHERE present=1 AND source='user' AND user_id IN (SELECT value FROM json_each(?))`,
    ).all(JSON.stringify(userIds)) as unknown as TeamSkillEntry[];
    return rows.filter((row) => relativeSkillPathError(row.relative_path) === null).map(toTeamSkillEntry);
  }

  insertSkillCopy(row: SkillCopyRecord): SkillCopyRecord {
    return this.immediate(() => {
      const open = this.db.prepare(
        `SELECT ${SKILL_COPY_COLUMNS} FROM skill_copies
          WHERE requester_user_id=? AND requester_machine_id=? AND owner_user_id=? AND status IN ('waiting', 'ready')
            AND ((owner_machine_id=? AND harness=? AND root_kind=? AND relative_path=?)
              OR (name=? AND requested_hash=?))`,
      ).get(
        row.requester_user_id, row.requester_machine_id, row.owner_user_id,
        row.owner_machine_id, row.harness, row.root_kind, row.relative_path, row.name, row.requested_hash,
      ) as unknown as SkillCopyRowRaw | undefined;
      if (open) return toSkillCopyRecord(open);
      this.db.prepare(
        `INSERT INTO skill_copies (${SKILL_COPY_COLUMNS})
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        row.copy_id, row.name, row.owner_user_id, row.owner_machine_id, row.harness, row.root_kind,
        row.relative_path, row.requested_hash, row.requester_user_id, row.requester_machine_id,
        row.status, row.reason, row.sent_hash, JSON.stringify(row.files), row.created_at_ms, row.updated_at_ms,
      );
      return row;
    });
  }

  getSkillCopy(copyId: string): SkillCopyRecord | null {
    const row = this.db.prepare(`SELECT ${SKILL_COPY_COLUMNS} FROM skill_copies WHERE copy_id=?`)
      .get(copyId) as unknown as SkillCopyRowRaw | undefined;
    return row ? toSkillCopyRecord(row) : null;
  }

  listSkillCopiesForMachine(userId: string, machineId: string, closedSinceMs: number): SkillCopyRecord[] {
    const rows = this.db.prepare(
      `SELECT ${SKILL_COPY_COLUMNS} FROM skill_copies
        WHERE (owner_user_id=? AND owner_machine_id=? AND status='waiting')
           OR (requester_user_id=? AND requester_machine_id=?
               AND (status IN ('waiting', 'ready') OR updated_at_ms >= ?))
        ORDER BY created_at_ms, copy_id`,
    ).all(userId, machineId, userId, machineId, closedSinceMs) as unknown as SkillCopyRowRaw[];
    return rows.map(toSkillCopyRecord);
  }

  updateSkillCopy(copyId: string, from: readonly SkillCopyStatus[], patch: SkillCopyPatch): boolean {
    const result = this.db.prepare(
      `UPDATE skill_copies
          SET status=?, reason=?, sent_hash=COALESCE(?, sent_hash),
              manifest_json=COALESCE(?, manifest_json), updated_at_ms=?
        WHERE copy_id=? AND status IN (SELECT value FROM json_each(?))`,
    ).run(
      patch.status, patch.reason, patch.sent_hash ?? null,
      patch.files ? JSON.stringify(patch.files) : null, patch.updated_at_ms, copyId, JSON.stringify(from),
    );
    return Number(result.changes) > 0;
  }

  expireReadySkillCopies(cutoffMs: number, nowMs: number): void {
    this.db.prepare(
      `UPDATE skill_copies SET status='failed', reason='expired', updated_at_ms=?
        WHERE status='ready' AND updated_at_ms < ?`,
    ).run(nowMs, cutoffMs);
  }

  listEndedSkillCopiesWithFiles(): SkillCopyRecord[] {
    const rows = this.db.prepare(
      `SELECT ${SKILL_COPY_COLUMNS} FROM skill_copies WHERE status != 'ready' AND manifest_json != '[]'`,
    ).all() as unknown as SkillCopyRowRaw[];
    return rows.map(toSkillCopyRecord);
  }

  clearSkillCopyFiles(copyId: string): void {
    this.db.prepare(`UPDATE skill_copies SET manifest_json='[]' WHERE copy_id=? AND status != 'ready'`).run(copyId);
  }

  // ────────────────────────────────────────────────────────────────────
  //  Team catalog metadata. File bytes stay in SkillResourceStore.
  // ────────────────────────────────────────────────────────────────────

  getTeamCatalogItem(teamId: string, kind: TeamCatalogKind, name: string): TeamCatalogRecord | null {
    const row = this.db.prepare(
      `SELECT ${TEAM_CATALOG_ITEM_COLUMNS}
         FROM team_catalog_items
        WHERE team_id=? AND kind=? AND name=?`,
    ).get(teamId, kind, name) as TeamCatalogRowRaw | undefined;
    return row ? toTeamCatalogRecord(row) : null;
  }

  listTeamCatalogItems(teamIds: string[], kind?: TeamCatalogKind): TeamCatalogRecord[] {
    if (teamIds.length === 0) return [];
    const placeholders = teamIds.map(() => "?").join(",");
    const args: string[] = [...teamIds];
    let kindSql = "";
    if (kind) {
      kindSql = " AND kind=?";
      args.push(kind);
    }
    const rows = this.db.prepare(
      `SELECT ${TEAM_CATALOG_ITEM_COLUMNS}
         FROM team_catalog_items
        WHERE team_id IN (${placeholders})${kindSql}`,
    ).all(...args) as unknown as TeamCatalogRowRaw[];
    return rows.map(toTeamCatalogRecord);
  }

  listTeamCatalogVersions(teamId: string, kind: TeamCatalogKind, name: string, limit: number): TeamCatalogVersionSummary[] {
    const rows = this.db.prepare(
      `SELECT ${TEAM_CATALOG_VERSION_COLUMNS} FROM team_catalog_versions
        WHERE team_id=? AND kind=? AND name=?
        ORDER BY version DESC LIMIT ?`,
    ).all(teamId, kind, name, limit) as unknown as TeamCatalogVersionRowRaw[];
    return rows.map(toTeamCatalogVersionSummary);
  }

  getTeamCatalogVersion(teamId: string, kind: TeamCatalogKind, name: string, version: number): TeamCatalogVersionRecord | null {
    const row = this.db.prepare(
      `SELECT ${TEAM_CATALOG_VERSION_COLUMNS} FROM team_catalog_versions
        WHERE team_id=? AND kind=? AND name=? AND version=?`,
    ).get(teamId, kind, name, version) as TeamCatalogVersionRowRaw | undefined;
    return row ? { ...toTeamCatalogVersionSummary(row), files: parseCatalogManifest(row.manifest_json) } : null;
  }

  listTeamCatalogVersionsWithFile(teamId: string, kind: TeamCatalogKind, path: string, limit: number): Array<{ item_id: string; version: number; file: TeamCatalogFileMeta }> {
    // A deleted item keeps no version rows, so every row here belongs to a current item.
    const rows = this.db.prepare(
      `SELECT v.item_id, v.version, f.value AS file FROM team_catalog_versions v, json_each(v.manifest_json) f
        WHERE v.team_id=? AND v.kind=? AND json_extract(f.value, '$.path')=?
        ORDER BY v.item_id, v.version DESC`,
    ).all(teamId, kind, path) as unknown as Array<{ item_id: string; version: number; file: string }>;
    const count = new Map<string, number>();
    return rows
      .filter((row) => {
        count.set(row.item_id, (count.get(row.item_id) ?? 0) + 1);
        return count.get(row.item_id)! <= limit;
      })
      .map((row) => ({ item_id: row.item_id, version: Number(row.version), file: JSON.parse(row.file) as TeamCatalogFileMeta }));
  }

  /**
   * Writes the item row and, only when that row changed, the version row of the same version.
   * Callers must run inside a write transaction.
   */
  private writeTeamCatalogRow(
    row: TeamCatalogRecord,
    baseVersion: number,
    history: { request_id: string; changes: TeamCatalogFileChange[] | null },
  ): boolean {
    if (!this.writeTeamCatalogItemRow(row, baseVersion)) return false;
    this.db.prepare(
      `INSERT INTO team_catalog_versions (${TEAM_CATALOG_VERSION_COLUMNS})
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      row.item_id, row.team_id, row.kind, row.name, row.version, row.content_hash, row.file_count,
      row.total_bytes, JSON.stringify(row.files), row.description, row.note, row.updated_by,
      row.approved_by, history.request_id, history.changes === null ? null : JSON.stringify(history.changes), row.updated_at_ms,
      row.upstream_url, row.upstream_path, row.upstream_commit, row.upstream_entry,
    );
    return true;
  }

  /**
   * Enforces compare-and-set for both existing-row updates and absent-row inserts (checking
   * `team_catalog_version_floor`). Callers must run inside a write transaction.
   */
  private writeTeamCatalogItemRow(row: TeamCatalogRecord, baseVersion: number): boolean {
    const manifestJson = JSON.stringify(row.files);
    if (baseVersion > 0) {
      if (row.version !== baseVersion + 1) return false;
      const updated = this.db.prepare(
        `UPDATE team_catalog_items
            SET description=?, version=?, content_hash=?, file_count=?, total_bytes=?,
                manifest_json=?, updated_by=?, approved_by=?, note=?, updated_at_ms=?,
                upstream_url=?, upstream_path=?, upstream_commit=?, upstream_entry=?
          WHERE team_id=? AND kind=? AND name=? AND version=?`,
      ).run(
        row.description,
        row.version,
        row.content_hash,
        row.file_count,
        row.total_bytes,
        manifestJson,
        row.updated_by,
        row.approved_by,
        row.note,
        row.updated_at_ms,
        row.upstream_url,
        row.upstream_path,
        row.upstream_commit,
        row.upstream_entry,
        row.team_id,
        row.kind,
        row.name,
        row.version - 1,
      );
      return (updated.changes ?? 0) > 0;
    }
    const inserted = this.db.prepare(
      `INSERT INTO team_catalog_items (
         ${TEAM_CATALOG_ITEM_COLUMNS}
       )
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
        WHERE NOT EXISTS (
          SELECT 1 FROM team_catalog_items WHERE team_id=? AND kind=? AND name=?
        )
          AND COALESCE((
            SELECT version FROM team_catalog_version_floor WHERE team_id=? AND kind=? AND name=?
          ), 0) = ? - 1`,
    ).run(
      row.item_id,
      row.team_id,
      row.kind,
      row.name,
      row.description,
      row.version,
      row.content_hash,
      row.file_count,
      row.total_bytes,
      manifestJson,
      row.updated_by,
      row.approved_by,
      row.note,
      row.created_at_ms,
      row.updated_at_ms,
      row.upstream_url,
      row.upstream_path,
      row.upstream_commit,
      row.upstream_entry,
      row.team_id,
      row.kind,
      row.name,
      row.team_id,
      row.kind,
      row.name,
      row.version,
    );
    return (inserted.changes ?? 0) > 0;
  }

  deleteTeamCatalogItem(teamId: string, kind: TeamCatalogKind, name: string): boolean {
    return this.immediate(() => {
      const row = this.db.prepare(
        "SELECT item_id, version FROM team_catalog_items WHERE team_id=? AND kind=? AND name=?",
      ).get(teamId, kind, name) as { item_id: string; version: number } | undefined;
      if (!row) return false;
      this.db.prepare(
        `INSERT INTO team_catalog_version_floor (team_id, kind, name, version) VALUES (?, ?, ?, ?)
         ON CONFLICT(team_id, kind, name) DO UPDATE SET version = MAX(version, excluded.version)`,
      ).run(teamId, kind, name, Number(row.version));
      this.db.prepare("DELETE FROM team_catalog_versions WHERE item_id=?").run(row.item_id);
      const result = this.db.prepare(
        "DELETE FROM team_catalog_items WHERE team_id=? AND kind=? AND name=?",
      ).run(teamId, kind, name);
      return (result.changes ?? 0) > 0;
    });
  }

  getTeamCatalogVersionFloor(teamId: string, kind: TeamCatalogKind, name: string): number {
    const row = this.db.prepare(
      "SELECT version FROM team_catalog_version_floor WHERE team_id=? AND kind=? AND name=?",
    ).get(teamId, kind, name) as { version: number } | undefined;
    return row ? Number(row.version) : 0;
  }

  /** Runs `fn` in one write transaction. A throw rolls everything back. */
  private immediate<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const out = fn();
      this.db.exec("COMMIT");
      return out;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  getTeamCatalogRequest(requestId: string): TeamCatalogRequestRecord | null {
    const row = this.db.prepare(
      `SELECT ${TEAM_CATALOG_REQUEST_COLUMNS} FROM team_catalog_requests WHERE request_id=?`,
    ).get(requestId) as TeamCatalogRequestRowRaw | undefined;
    return row ? toTeamCatalogRequestRecord(row) : null;
  }

  listTeamCatalogRequests(input: ListTeamCatalogRequestsInput): TeamCatalogRequestRecord[] {
    const where: string[] = [];
    const args: Array<string | number> = [];
    if (input.team_ids) {
      if (input.team_ids.length === 0) return [];
      where.push(`team_id IN (${input.team_ids.map(() => "?").join(",")})`);
      args.push(...input.team_ids);
    }
    if (input.submitted_by) {
      where.push("submitted_by=?");
      args.push(input.submitted_by);
    }
    if (input.status) {
      where.push("status=?");
      args.push(input.status);
    }
    const rows = this.db.prepare(
      `SELECT ${TEAM_CATALOG_REQUEST_COLUMNS} FROM team_catalog_requests
        ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
        ORDER BY submitted_at_ms DESC, request_id DESC
        LIMIT ?`,
    ).all(...args, input.limit) as unknown as TeamCatalogRequestRowRaw[];
    return rows.map(toTeamCatalogRequestRecord);
  }

  insertTeamCatalogRequest(row: TeamCatalogRequestRecord, maxPending: number): TeamCatalogInsertResult {
    return this.immediate((): TeamCatalogInsertResult => {
      const current = this.db.prepare(
        "SELECT version FROM team_catalog_items WHERE team_id=? AND kind=? AND name=?",
      ).get(row.team_id, row.kind, row.name) as { version: number } | undefined;
      const currentVersion = current ? Number(current.version) : 0;
      if (currentVersion !== row.base_version) return { ok: false, reason: "stale", current_version: currentVersion };
      const others = this.db.prepare(
        `SELECT COUNT(*) AS c FROM team_catalog_requests
          WHERE team_id=? AND submitted_by=? AND status='pending' AND NOT (kind=? AND name=?)`,
      ).get(row.team_id, row.submitted_by, row.kind, row.name) as { c: number };
      if (Number(others.c) >= maxPending) return { ok: false, reason: "limit" };
      const previous = this.db.prepare(
        `SELECT request_id FROM team_catalog_requests
          WHERE team_id=? AND kind=? AND name=? AND submitted_by=? AND status='pending'`,
      ).all(row.team_id, row.kind, row.name, row.submitted_by) as Array<{ request_id: string }>;
      this.db.prepare(
        `UPDATE team_catalog_requests SET status='withdrawn', decided_by=?, decided_at_ms=?
          WHERE team_id=? AND kind=? AND name=? AND submitted_by=? AND status='pending'`,
      ).run(row.submitted_by, row.submitted_at_ms, row.team_id, row.kind, row.name, row.submitted_by);
      this.db.prepare(
        `INSERT INTO team_catalog_requests (${TEAM_CATALOG_REQUEST_COLUMNS})
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        row.request_id, row.team_id, row.kind, row.name, row.description, row.content_hash,
        row.file_count, row.total_bytes, JSON.stringify(row.files), row.base_version, row.note,
        row.submitted_by, row.submitted_at_ms, row.status, row.decided_by, row.decided_at_ms,
        row.reject_reason, row.result_version,
        row.upstream_url, row.upstream_path, row.upstream_commit, row.upstream_entry,
      );
      return { ok: true, replaced: previous.map((entry) => entry.request_id) };
    });
  }

  commitTeamCatalogApproval(input: TeamCatalogApprovalCommit): "ok" | "stale" | "not_pending" {
    try {
      return this.immediate(() => {
        const reqRow = this.db.prepare(
          "SELECT base_version FROM team_catalog_requests WHERE request_id=?",
        ).get(input.request_id) as { base_version: number } | undefined;
        if (!reqRow) return "not_pending";
        const claimed = this.db.prepare(
          `UPDATE team_catalog_requests
              SET status='approved', decided_by=?, decided_at_ms=?, result_version=?
            WHERE request_id=? AND (status='pending' OR (status='approved' AND result_version IS NULL))`,
        ).run(input.decided_by, input.decided_at_ms, input.item.version, input.request_id);
        if ((claimed.changes ?? 0) === 0) return "not_pending";
        const wrote = input.advance
          ? this.writeTeamCatalogRow(input.item, Number(reqRow.base_version), input)
          : (this.db.prepare(
            `UPDATE team_catalog_items SET updated_by=?, approved_by=?, updated_at_ms=?,
                upstream_url=?, upstream_path=?, upstream_commit=?, upstream_entry=?
              WHERE item_id=? AND version=?`,
          ).run(
            input.item.updated_by, input.item.approved_by, input.item.updated_at_ms,
            input.item.upstream_url, input.item.upstream_path, input.item.upstream_commit, input.item.upstream_entry,
            input.item.item_id, input.item.version,
          ).changes ?? 0) > 0;
        if (!wrote) throw new ApprovalConflict();
        return "ok";
      });
    } catch (err) {
      if (err instanceof ApprovalConflict) return "stale";
      throw err;
    }
  }

  expireTeamCatalogRequests(cutoffMs: number, nowMs: number): TeamCatalogRequestRecord[] {
    return this.immediate(() => {
      const rows = this.db.prepare(
        `SELECT ${TEAM_CATALOG_REQUEST_COLUMNS} FROM team_catalog_requests
          WHERE status='pending' AND submitted_at_ms < ?`,
      ).all(cutoffMs) as unknown as TeamCatalogRequestRowRaw[];
      if (rows.length === 0) return [];
      this.db.prepare(
        `UPDATE team_catalog_requests SET status='expired', decided_at_ms=?
          WHERE status='pending' AND submitted_at_ms < ?`,
      ).run(nowMs, cutoffMs);
      return rows.map((row) => ({ ...toTeamCatalogRequestRecord(row), status: "expired" as const, decided_at_ms: nowMs }));
    });
  }

  listClosedTeamCatalogRequestsWithFiles(): TeamCatalogRequestRecord[] {
    const rows = this.db.prepare(
      `SELECT ${TEAM_CATALOG_REQUEST_COLUMNS} FROM team_catalog_requests
        WHERE ${CLOSED_REQUEST_SQL} AND manifest_json != '[]'`,
    ).all() as unknown as TeamCatalogRequestRowRaw[];
    return rows.map(toTeamCatalogRequestRecord);
  }

  clearTeamCatalogRequestFiles(requestId: string): void {
    this.db.prepare(
      `UPDATE team_catalog_requests SET manifest_json='[]' WHERE request_id=? AND ${CLOSED_REQUEST_SQL}`,
    ).run(requestId);
  }

  purgeClosedTeamCatalogRequests(cutoffMs: number): number {
    const result = this.db.prepare(
      `DELETE FROM team_catalog_requests
        WHERE ${CLOSED_REQUEST_SQL} AND COALESCE(decided_at_ms, submitted_at_ms) < ?`,
    ).run(cutoffMs);
    return Number(result.changes ?? 0);
  }

  transitionTeamCatalogRequest(
    requestId: string,
    from: TeamCatalogRequestStatus[],
    patch: TeamCatalogRequestTransition,
  ): TeamCatalogRequestRecord | null {
    if (from.length === 0) return null;
    // One UPDATE with the status test in WHERE: the database decides who wins.
    const result = this.db.prepare(
      `UPDATE team_catalog_requests
          SET status=?, decided_by=?, decided_at_ms=?,
              reject_reason=COALESCE(?, reject_reason), result_version=COALESCE(?, result_version)
        WHERE request_id=? AND status IN (${from.map(() => "?").join(",")})`,
    ).run(
      patch.status, patch.decided_by, patch.decided_at_ms,
      patch.reject_reason ?? null, patch.result_version ?? null, requestId, ...from,
    );
    if ((result.changes ?? 0) === 0) return null;
    return this.getTeamCatalogRequest(requestId);
  }

  putTeamCatalogUploadPart(part: TeamCatalogUploadPart, maxUserBytes: number): boolean {
    return this.immediate(() => {
      const held = this.db.prepare(
        "SELECT 1 FROM team_catalog_upload_parts WHERE user_id=? AND team_id=? AND upload_id=? AND idx=?",
      ).get(part.user_id, part.team_id, part.upload_id, part.idx);
      if (held) return true;
      const staged = this.db.prepare(
        "SELECT COALESCE(SUM(length(data)), 0) AS bytes FROM team_catalog_upload_parts WHERE user_id=?",
      ).get(part.user_id) as { bytes: number };
      if (Number(staged.bytes) + part.data.length > maxUserBytes) return false;
      this.db.prepare(
        `INSERT INTO team_catalog_upload_parts (user_id, team_id, upload_id, idx, total, size, sha256, data, received_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        part.user_id, part.team_id, part.upload_id, part.idx,
        part.total, part.size, part.sha256, part.data, part.received_at,
      );
      return true;
    });
  }

  getTeamCatalogUploadStats(upload: TeamCatalogUploadKey & TeamCatalogUploadRef): { n: number; bytes: number; bad: number } {
    const row = this.db.prepare(
      `SELECT COUNT(*) AS n, COALESCE(SUM(length(data)), 0) AS bytes,
              COALESCE(SUM(total != ? OR size != ? OR sha256 != ?), 0) AS bad
         FROM team_catalog_upload_parts WHERE user_id=? AND team_id=? AND upload_id=?`,
    ).get(
      upload.total, upload.size, upload.sha256, upload.user_id, upload.team_id, upload.upload_id,
    ) as { n: number; bytes: number; bad: number };
    return { n: Number(row.n), bytes: Number(row.bytes), bad: Number(row.bad) };
  }

  listTeamCatalogUploadPartIndexes(key: TeamCatalogUploadKey): number[] {
    const rows = this.db.prepare(
      "SELECT idx FROM team_catalog_upload_parts WHERE user_id=? AND team_id=? AND upload_id=? ORDER BY idx",
    ).all(key.user_id, key.team_id, key.upload_id) as Array<{ idx: number }>;
    return rows.map((row) => Number(row.idx));
  }

  readTeamCatalogUploadParts(key: TeamCatalogUploadKey): string[] {
    const rows = this.db.prepare(
      "SELECT data FROM team_catalog_upload_parts WHERE user_id=? AND team_id=? AND upload_id=? ORDER BY idx",
    ).all(key.user_id, key.team_id, key.upload_id) as Array<{ data: string }>;
    return rows.map((row) => row.data);
  }

  deleteTeamCatalogUpload(key: TeamCatalogUploadKey): void {
    this.db.prepare(
      "DELETE FROM team_catalog_upload_parts WHERE user_id=? AND team_id=? AND upload_id=?",
    ).run(key.user_id, key.team_id, key.upload_id);
  }

  deleteTeamCatalogUploadPartsBefore(cutoffMs: number): void {
    this.db.prepare("DELETE FROM team_catalog_upload_parts WHERE received_at < ?").run(cutoffMs);
  }

  // ────────────────────────────────────────────────────────────────────
  //  Copies synced from a machine
  // ────────────────────────────────────────────────────────────────────

  getSyncFolder(key: SyncFolderKey): SyncFolder | null {
    const row = this.db.prepare(
      `SELECT * FROM skill_sync_folders
        WHERE team_id=? AND user_id=? AND machine_id=? AND harness=? AND root_kind=? AND relative_path=?`,
    ).get(key.team_id, key.user_id, key.machine_id, key.harness, key.root_kind, key.relative_path) as SyncFolderRowRaw | undefined;
    return row ? toSyncFolder(row) : null;
  }

  saveSyncFolder(folder: SyncFolder): void {
    this.db.prepare(
      `INSERT OR REPLACE INTO skill_sync_folders (${SYNC_FOLDER_COLUMNS.join(", ")})
       VALUES (${SYNC_FOLDER_COLUMNS.map(() => "?").join(", ")})`,
    ).run(...SYNC_FOLDER_COLUMNS.map((column) =>
      column === "folder_hashes_json" ? JSON.stringify(folder.folder_hashes) : folder[column]));
  }

  findSyncFolders(filter: Parameters<SkillSyncStore["findSyncFolders"]>[0]): SyncFolder[] {
    const where: string[] = [];
    const args: Array<string | null> = [];
    for (const column of ["team_id", "user_id", "skill_id", "git_remote", "repo_path", "marketplace", "plugin", "skill_path"] as const) {
      const value = filter[column];
      if (value === undefined) continue;
      where.push(`${column} IS ?`);
      args.push(value);
    }
    const rows = this.db.prepare(
      `SELECT * FROM skill_sync_folders WHERE ${where.join(" AND ")} ORDER BY machine_id, harness, root_kind, relative_path, user_id`,
    ).all(...args) as SyncFolderRowRaw[];
    return rows.map(toSyncFolder);
  }

  findSyncedVersions(input: { team_id: string; folder_hash: string }): Array<{ skill_id: string; version: number }> {
    return this.db.prepare(
      `SELECT skill_id, version FROM skills
        WHERE team_id=? AND folder_hash=? AND origin='${SYNCED_ORIGIN}' AND status='active'
        ORDER BY created_at_ms, skill_id, version`,
    ).all(input.team_id, input.folder_hash) as Array<{ skill_id: string; version: number }>;
  }

  findSyncedVersionsByHashes(input: Parameters<SkillSyncStore["findSyncedVersionsByHashes"]>[0]): ReturnType<SkillSyncStore["findSyncedVersionsByHashes"]> {
    // The hashes go in as one JSON parameter: their number has no bound, and SQLite limits the parameters of a statement.
    return this.db.prepare(
      `SELECT skill_id, version, folder_hash, created_at_ms FROM skills
        WHERE team_id=? AND folder_hash IN (SELECT value FROM json_each(?)) AND origin='${SYNCED_ORIGIN}' AND status='active'
        ORDER BY created_at_ms, skill_id, version`,
    ).all(input.team_id, JSON.stringify(input.folder_hashes)) as ReturnType<SkillSyncStore["findSyncedVersionsByHashes"]>;
  }

  syncLinkExists(folder: SyncFolder): boolean {
    if (folder.catalog_item_id) {
      return this.db.prepare("SELECT 1 FROM team_catalog_items WHERE item_id=? AND team_id=?")
        .get(folder.catalog_item_id, folder.team_id) !== undefined;
    }
    return folder.skill_id !== null && this.db.prepare("SELECT 1 FROM skills WHERE skill_id=? AND team_id=? AND is_head=1 AND status='active'")
      .get(folder.skill_id, folder.team_id) !== undefined;
  }

  removeSyncedSkill(input: Parameters<SkillSyncStore["removeSyncedSkill"]>[0]): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (input.stop) {
        // Read before the versions go: the record is then the only place that holds their hashes.
        const hashes = (this.db.prepare(
          "SELECT DISTINCT folder_hash FROM skills WHERE skill_id=? AND team_id=? AND folder_hash<>'' ORDER BY folder_hash",
        ).all(input.skill_id, input.team_id) as Array<{ folder_hash: string }>).map((r) => r.folder_hash);
        this.db.prepare(
          `INSERT INTO skill_sync_stops (team_id, owner_user_id, skill_id, stopped_by, stopped_at_ms, folder_hashes_json)
           VALUES (?, ?, ?, ?, ?, ?)`,
        ).run(input.team_id, input.stop.owner_user_id, input.skill_id, input.stop.stopped_by, input.stop.stopped_at_ms, JSON.stringify(hashes));
      }
      this.db.prepare("DELETE FROM skills WHERE skill_id=? AND team_id=?").run(input.skill_id, input.team_id);
      this.db.prepare("DELETE FROM skill_fts WHERE skill_id=?").run(input.skill_id);
      if (this.vecAvailable) this.db.prepare("DELETE FROM skill_vec WHERE skill_id=?").run(input.skill_id);
      // A proposal holds the skill text.
      this.db.prepare("DELETE FROM skill_change_proposals WHERE skill_id=?").run(input.skill_id);
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  allowSyncedSkill(teamId: string, skillId: string): number {
    const r = this.db.prepare("DELETE FROM skill_sync_stops WHERE team_id=? AND skill_id=?").run(teamId, skillId);
    return Number(r.changes ?? 0) === 0 ? 0 : this.findSyncFolders({ team_id: teamId, skill_id: skillId }).length;
  }

  findSyncStops(teamId: string): SkillSyncStop[] {
    const rows = this.db.prepare(
      "SELECT * FROM skill_sync_stops WHERE team_id=? ORDER BY stopped_at_ms, skill_id",
    ).all(teamId) as Array<Omit<SkillSyncStop, "folder_hashes"> & { folder_hashes_json: string }>;
    return rows.map((row) => ({
      skill_id: row.skill_id,
      owner_user_id: row.owner_user_id,
      stopped_by: row.stopped_by,
      stopped_at_ms: Number(row.stopped_at_ms),
      folder_hashes: JSON.parse(row.folder_hashes_json) as string[],
    }));
  }

  // ────────────────────────────────────────────────────────────────────
  //  Usage events. INSERT OR IGNORE counts duplicates inside one transaction.
  // ────────────────────────────────────────────────────────────────────

  recordLocalSkillUsage(input: RecordLocalSkillUsageInput): { recorded: number; duplicates: number } {
    const insert = this.db.prepare(
      `INSERT OR IGNORE INTO local_skill_usage_events (
         user_id, event_id, machine_id, harness, source, skill_name,
         root_kind, relative_path, content_hash, used_at_ms, agent_id, turn_id, call_id, team_id
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    let recorded = 0;
    let duplicates = 0;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const event of input.events) {
        const result = insert.run(
          input.user_id,
          event.event_id,
          event.machine_id,
          event.harness,
          event.source,
          event.skill_name,
          event.root_kind,
          event.relative_path,
          event.content_hash,
          event.used_at_ms,
          event.agent_id ?? null,
          event.turn_id ?? null,
          event.call_id ?? null,
          event.team_id ?? null,
        );
        if ((result.changes ?? 0) === 0) duplicates += 1;
        else recorded += 1;
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    return { recorded, duplicates };
  }

  listLocalSkillUsage(input: ListLocalSkillUsageInput): LocalSkillUsageRow[] {
    const where = ["user_id=?"];
    const args: Array<string | number> = [input.user_id];
    if (input.team_id) {
      where.push("team_id=?");
      args.push(input.team_id);
    }
    if (input.machine_id) {
      where.push("machine_id=?");
      args.push(input.machine_id);
    }
    if (input.harness) {
      where.push("harness=?");
      args.push(input.harness);
    }
    if (input.skill_name) {
      where.push("skill_name=?");
      args.push(input.skill_name);
    }
    const limit = input.limit ?? 100;
    const rows = this.db.prepare(
      `SELECT usage_id, event_id, machine_id, harness, source, skill_name,
              root_kind, relative_path, content_hash, used_at_ms
         FROM local_skill_usage_events
        WHERE ${where.join(" AND ")}
        ORDER BY used_at_ms DESC, usage_id DESC
        LIMIT ?`,
    ).all(...args, limit) as unknown as LocalSkillUsageRow[];
    return rows.map((row) => ({
      ...row,
      usage_id: Number(row.usage_id),
      used_at_ms: Number(row.used_at_ms),
      root_kind: row.root_kind ?? null,
      relative_path: row.relative_path ?? null,
      content_hash: row.content_hash ?? null,
    }));
  }

  // ────────────────────────────────────────────────────────────────────
  //  Embedding 维护
  // ────────────────────────────────────────────────────────────────────
  upsertEmbedding(skillId: string, embedding: Float32Array): void {
    if (!this.vecAvailable) return;
    if (embedding.length !== this.dimensions) {
      this.logger?.warn(`[skill-store] embedding dim mismatch: ${embedding.length} vs ${this.dimensions}`);
      return;
    }
    try {
      this.db.prepare("DELETE FROM skill_vec WHERE skill_id=?").run(skillId);
      this.db.prepare("INSERT INTO skill_vec (skill_id, embedding) VALUES (?, ?)").run(skillId, Buffer.from(embedding.buffer));
    } catch (e) {
      this.logger?.warn(`[skill-store] upsertEmbedding failed: ${(e as Error).message}`);
    }
  }

  deleteEmbedding(skillId: string): void {
    if (!this.vecAvailable) return;
    try {
      this.db.prepare("DELETE FROM skill_vec WHERE skill_id=?").run(skillId);
    } catch (e) {
      this.logger?.warn(`[skill-store] deleteEmbedding failed: ${(e as Error).message}`);
    }
  }
}

/** Thrown inside the approval transaction to roll it back when the catalog row did not advance. */
const TEAM_SKILL_ENTRY_COLUMNS = `inventory_id, user_id, machine_id, harness, name, root_kind, relative_path,
  content_hash, reported_at_ms`;

function toTeamSkillEntry(row: TeamSkillEntry): TeamSkillEntry {
  return { ...row, inventory_id: Number(row.inventory_id), reported_at_ms: Number(row.reported_at_ms) };
}

const SKILL_COPY_COLUMNS = `copy_id, name, owner_user_id, owner_machine_id, harness, root_kind, relative_path,
  requested_hash, requester_user_id, requester_machine_id, status, reason, sent_hash, manifest_json,
  created_at_ms, updated_at_ms`;

const SYNC_FOLDER_COLUMNS = [
  "team_id", "user_id", "machine_id", "harness", "root_kind", "relative_path",
  "git_remote", "repo_path", "marketplace", "plugin", "skill_path",
  "skill_id", "catalog_item_id", "catalog_path", "folder_hashes_json",
  "reason_code", "reason_path",
] as const;

type SyncFolderRowRaw = Omit<SyncFolder, "folder_hashes"> & { folder_hashes_json: string };

function toSyncFolder({ folder_hashes_json, ...row }: SyncFolderRowRaw): SyncFolder {
  return { ...row, folder_hashes: JSON.parse(folder_hashes_json) as string[] };
}

type SkillCopyRowRaw = Omit<SkillCopyRecord, "files"> & { manifest_json: string };

function toSkillCopyRecord({ manifest_json, ...row }: SkillCopyRowRaw): SkillCopyRecord {
  return {
    ...row,
    files: JSON.parse(manifest_json) as SkillCopyRecord["files"],
    created_at_ms: Number(row.created_at_ms),
    updated_at_ms: Number(row.updated_at_ms),
  };
}

class ApprovalConflict extends Error {}

const TEAM_CATALOG_ITEM_COLUMNS = `item_id, team_id, kind, name, description, version, content_hash, file_count,
  total_bytes, manifest_json, updated_by, approved_by, note, created_at_ms, updated_at_ms,
  upstream_url, upstream_path, upstream_commit, upstream_entry`;

const TEAM_CATALOG_VERSION_COLUMNS = `item_id, team_id, kind, name, version, content_hash, file_count, total_bytes,
  manifest_json, description, note, updated_by, approved_by, request_id, changes_json, created_at_ms,
  upstream_url, upstream_path, upstream_commit, upstream_entry`;

interface TeamCatalogVersionRowRaw extends TeamCatalogSource {
  item_id: string;
  team_id: string;
  kind: string;
  name: string;
  version: number;
  content_hash: string;
  file_count: number;
  total_bytes: number;
  manifest_json: string;
  description: string;
  note: string;
  updated_by: string;
  approved_by: string | null;
  request_id: string | null;
  changes_json: string | null;
  created_at_ms: number;
}

function toTeamCatalogVersionSummary(row: TeamCatalogVersionRowRaw): TeamCatalogVersionSummary {
  return {
    item_id: row.item_id,
    team_id: row.team_id,
    kind: row.kind === "plugin" ? "plugin" : "skill",
    name: row.name,
    version: Number(row.version),
    content_hash: row.content_hash,
    file_count: Number(row.file_count),
    total_bytes: Number(row.total_bytes),
    description: row.description,
    note: row.note,
    updated_by: row.updated_by,
    approved_by: row.approved_by ?? null,
    request_id: row.request_id ?? null,
    changes: row.changes_json === null ? null : (JSON.parse(row.changes_json) as TeamCatalogFileChange[]),
    created_at_ms: Number(row.created_at_ms),
    ...teamCatalogSource(row),
  };
}

interface TeamCatalogRowRaw extends TeamCatalogSource {
  item_id: string;
  team_id: string;
  kind: string;
  name: string;
  description: string;
  version: number;
  content_hash: string;
  file_count: number;
  total_bytes: number;
  manifest_json: string;
  updated_by: string;
  approved_by: string | null;
  note: string;
  created_at_ms: number;
  updated_at_ms: number;
}

function toTeamCatalogRecord(row: TeamCatalogRowRaw): TeamCatalogRecord {
  return {
    item_id: row.item_id,
    team_id: row.team_id,
    kind: row.kind === "plugin" ? "plugin" : "skill",
    name: row.name,
    description: row.description,
    version: Number(row.version),
    content_hash: row.content_hash,
    file_count: Number(row.file_count),
    total_bytes: Number(row.total_bytes),
    updated_by: row.updated_by,
    approved_by: row.approved_by ?? null,
    note: row.note,
    created_at_ms: Number(row.created_at_ms),
    updated_at_ms: Number(row.updated_at_ms),
    files: parseCatalogManifest(row.manifest_json),
    ...teamCatalogSource(row),
  };
}

/** A request that is decided and does not wait for an approval retry: its staged bytes are not needed. */
const CLOSED_REQUEST_SQL = "(status != 'pending' AND NOT (status='approved' AND result_version IS NULL))";

function parseCatalogManifest(json: string): TeamCatalogRecord["files"] {
  const parsed = JSON.parse(json) as Array<{ path: string; size_bytes: number; is_executable: boolean; key?: string }>;
  return parsed.map((file) => ({
    path: file.path,
    size_bytes: Number(file.size_bytes),
    is_executable: file.is_executable === true,
    ...(typeof file.key === "string" ? { key: file.key } : {}),
  }));
}

const TEAM_CATALOG_REQUEST_COLUMNS = `request_id, team_id, kind, name, description, content_hash, file_count,
  total_bytes, manifest_json, base_version, note, submitted_by, submitted_at_ms, status, decided_by,
  decided_at_ms, reject_reason, result_version, upstream_url, upstream_path, upstream_commit, upstream_entry`;

interface TeamCatalogRequestRowRaw extends TeamCatalogSource {
  request_id: string;
  team_id: string;
  kind: string;
  name: string;
  description: string;
  content_hash: string;
  file_count: number;
  total_bytes: number;
  manifest_json: string;
  base_version: number;
  note: string;
  submitted_by: string;
  submitted_at_ms: number;
  status: string;
  decided_by: string | null;
  decided_at_ms: number | null;
  reject_reason: string | null;
  result_version: number | null;
}

function toTeamCatalogRequestRecord(row: TeamCatalogRequestRowRaw): TeamCatalogRequestRecord {
  const nullableNumber = (value: number | null) => (value === null || value === undefined ? null : Number(value));
  return {
    request_id: row.request_id,
    team_id: row.team_id,
    kind: row.kind === "plugin" ? "plugin" : "skill",
    name: row.name,
    description: row.description,
    content_hash: row.content_hash,
    file_count: Number(row.file_count),
    total_bytes: Number(row.total_bytes),
    base_version: Number(row.base_version),
    note: row.note,
    submitted_by: row.submitted_by,
    submitted_at_ms: Number(row.submitted_at_ms),
    status: row.status as TeamCatalogRequestStatus,
    decided_by: row.decided_by ?? null,
    decided_at_ms: nullableNumber(row.decided_at_ms),
    reject_reason: row.reject_reason ?? null,
    result_version: nullableNumber(row.result_version),
    files: parseCatalogManifest(row.manifest_json),
    ...teamCatalogSource(row),
  };
}

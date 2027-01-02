/**
 * SkillCore — 6 个 manage action 的编排门面
 *
 * 编排逻辑：
 *   1. 解析 + 校验 SKILL.md（frontmatter）
 *   2. 取 head（如有）
 *   3. assertTeamMatch / assertOwner / assertVersionFresh
 *   4. 调 SkillVersioning.appendNextVersion / createNewSkill
 *
 * 6 个写动作：
 *   - create        新建 skill v1
 *   - update        替换 SKILL.md
 *   - patch         单点串替
 *   - delete        head status=archived
 *   - writeFiles    增/改资源
 *   - removeFiles   删资源
 *
 * 4 个读动作：
 *   - get           返回 detail（默认 head；可指定 version）
 *   - list          按 team_id + filters 返回 head 行
 *   - search        FTS 命中
 *   - listVersions  历史版本元信息
 *   - readFile      读资源字节
 */

import { parseSkillFile, readSyncedChange, validateSkillFile } from "./skill-format.js";
import { SkillApprovalRequiredError, SkillCoreError, type SkillCoreErrorCode } from "./skill-errors.js";
import {
  assertNotSyncedCopy,
  SkillChangeService,
  type ChangePlacement,
  type SubmitResult,
  type ApproveResult,
} from "./skill-change-service.js";
import { diffLines, type LineDiff } from "./skill-diff.js";
import type { ChangeApprovalPolicy } from "./change-approval-policy.js";
import type { ListProposalsOptions, SkillChangeProposal, SkillProposalStatus, SkillProposalToolCall } from "./skill-proposal-types.js";
import type { MemoryPromptMode } from "../../config.js";
import { SkillResourceStore, type SkillResourcePayload } from "./skill-resource-store.js";
import type { ISkillStore, SkillSearchResult } from "./skill-store.interface.js";
import {
  asLocalSkillInventoryStore,
  type ListLocalSkillInventoryInput,
  type LocalSkillInventoryRow,
  type ReplaceLocalSkillInventoryInput,
} from "./local-skill-inventory.js";
import {
  asLocalSkillUsageStore,
  type ListLocalSkillUsageInput,
  type LocalSkillUsageEventWrite,
  type LocalSkillUsageRow,
} from "./local-skill-usage.js";
import {
  answerSyncedFolder,
  findServedForStoppedUse,
  asSkillSyncStore,
  assertCopyOwner,
  assertRemovableCopy,
  listSyncedSkills,
  approveCopy,
  undoCopy,
  mergeSyncedCopy,
  type MergeSyncedSkillInput,
  ownedBy,
  receiveSyncedFolder,
  type SkillOwnerLookup,
  type SyncedCopyAssets,
  type SyncFolder,
  type SyncFolderKey,
  reportUnsyncedFolder,
  SkillSyncError,
  type ReceiveSyncedSkillInput,
  type ReceiveSyncedSkillResult,
  type SkillSyncAnswer,
  type SkillSyncStore,
  type SyncedSkillView,
} from "./skill-sync.js";
import { obsLogger } from "../report/obs-logger.js";
import { SYNCED_ORIGIN } from "./types.js";
import {
  asTeamCatalogStore,
  assertTeamCatalogPackage,
  compareTeamCatalogItems,
  describeTeamCatalogPackage,
  loadTeamCatalogFiles,
  teamCatalogFileChanges,
  teamCatalogContentHash,
  teamCatalogRequestSummary,
  teamCatalogFileKey,
  teamCatalogStorageKey,
  teamCatalogSummary,
  teamCatalogSource,
  type TeamCatalogSource,
  TEAM_CATALOG_MAX_PENDING_PER_SUBMITTER,
  TEAM_CATALOG_CLOSED_REQUEST_RETENTION_MS,
  TEAM_CATALOG_REQUEST_TTL_MS,
  TeamCatalogError,
  TEAM_CATALOG_UPLOAD_PART_MAX_CHARS,
  TEAM_CATALOG_UPLOAD_PART_TTL_MS,
  TEAM_CATALOG_UPLOAD_USER_MAX_BYTES,
  type TeamCatalogUploadKey,
  type TeamCatalogUploadRef,
  type TeamCatalogBytesFile,
  type TeamCatalogFileChange,
  type TeamCatalogItemSummary,
  type TeamCatalogKind,
  type TeamCatalogRecord,
  type TeamCatalogRequestRecord,
  type TeamCatalogRequestSummary,
  type TeamCatalogSourceFile,
  type TeamCatalogVersionSummary,
} from "./team-catalog.js";
import {
  SKILL_COPY_CLOSED_LIST_MS,
  SKILL_COPY_READY_TTL_MS,
  SkillCopyError,
  asSkillCopyStore,
  isSecretSkillFile,
  skillCopyCloseSources,
  type SkillCopyCloseResult,
  type SkillCopyRecord,
  type SkillCopySendReason,
  type SkillCopyStatus,
  type TeamSkillEntry,
} from "./skill-copy.js";
import { SkillVersioning } from "./skill-versioning.js";
import { createHash } from "node:crypto";
import { randomBase62 } from "../../utils/short-id.js";
import { strToU8, zipSync } from "fflate";
import {
  SkillPermissionError,
  assertOwner,
  assertTeamMatch,
  assertVersionFresh,
} from "./skill-permission.js";
import type {
  IdFields,
  ListSkillsOptions,
  SearchSkillsOptions,
  SkillStatus,
  Skill,
  SkillSimilarityResult,
  SkillProposeResult,
} from "./types.js";


const TAG = "[skill-core]";

// ═════════════════════════════════════════════════════════════════════
//  错误类型（用于 gateway 映射 HTTP 错误码）
// ═════════════════════════════════════════════════════════════════════


// Error classes live in skill-errors.ts; re-exported so existing imports keep working.
export { SkillCoreError, SkillApprovalRequiredError, type SkillCoreErrorCode } from "./skill-errors.js";

// 工具：把下层抛的各类错误统一翻译为 SkillCoreError（保留原 message）
function toCoreError(e: unknown): never {
  if (e instanceof SkillCoreError) throw e;
  const code = (e as { code?: string }).code as SkillCoreErrorCode | undefined;
  const msg = (e as Error).message;
  if (code) {
    throw new SkillCoreError(code, msg);
  }
  throw e as Error;
}

// ═════════════════════════════════════════════════════════════════════
//  Options
// ═════════════════════════════════════════════════════════════════════

export interface SkillCoreOptions {
  store: ISkillStore;
  resources: SkillResourceStore;
  versioning: SkillVersioning;
  /**
   * 用于 skill_id 生成。默认 `skl-` + 12 字符 base62（CSPRNG，71 bit 真熵）。
   * 保持与老 sid 相同长度 (16 字符)，仅字符集从 base36 扩到 base62 且用真随机源。
   * 测试可注入固定值。
   */
  ulid?: () => string;
  /** Date.now 的注入。默认 Date.now。 */
  now?: () => number;
  /** 旧版本 TTL 秒数。0 = 关闭。 */
  versionTtlSeconds?: number;
  /** 每个 skill 最多保留的非 head 版本数。0 = 关闭。 */
  maxNonHeadVersions?: number;
  /**
   * Prompt mode of the instance, read on each write. Decides the scope rule
   * and the approval policy. Absent means `chat` (the earlier behavior).
   */
  getPromptMode?: () => MemoryPromptMode;
  /** Approval rule. Absent means `DefaultChangeApprovalPolicy`. */
  policy?: ChangeApprovalPolicy;
  /**
   * Change service to use. Absent means one built from the options above.
   * A host passes its own only to share one service between several cores.
   */
  changes?: SkillChangeService;
  /**
   * `delete` 成功归档 head 后同步触发。fire-and-forget：钩子抛异常
   * 会被吞掉，不影响 delete 返回值（asset 状态漂移可容忍：skill 已经
   * archived，asset 慢一步同步不影响业务）。
   *
   * 与 `SkillVersioning.onSkillCreated` 成对：一个负责 v1 登记，一个
   * 负责整 skill 归档，二者共同覆盖 asset 生命周期两端。
   */
  onSkillArchived?: (params: { skill_id: string; team_id?: string }) => void;
  /**
   * 读路径自愈补登记钩子。
   *
   * 触发时机：`get` / `readFile` 成功返回单个 skill 之后。
   * 不触发：`list` / `search` / `listing` / `listVersions`（浏览类，一次 N 条，
   * 走 LRU 也偏贵；且这些接口不必然代表"使用"）。
   *
   * 契约：
   *  - fire-and-forget：抛异常吞掉，不影响 read 的返回
   *  - 上层实现须幂等且带 LRU（同一 skill_id 只有首次真正查 store）
   *  - 用途：兜底修复 asset 缺失（历史数据 / 迁移遗漏 / 人工误删），
   *    保证下次前端管控页能看到这个 skill
   */
  onSkillAccessed?: (skill: Skill) => void;
}

/**
 * Why and by whom a write is made. Stored on the new version row.
 * The default source is `manual`: a person (Hub, Panel) made the change.
 * The extractor passes `extracted`, which the approval policy treats as a
 * proposal of the system.
 */
export interface ChangeMeta {
  change_source?: "extracted" | "manual";
  change_reason?: string;
  /** 1-5 short strings. */
  change_summary?: string[];
  source_session_id?: string;
  /** Tool calls of the extraction run; kept only when the change becomes a proposal. */
  change_tool_calls?: SkillProposalToolCall[];
}

// 各 action 入参类型（四个 ID 全部可选）
export interface CreateInput extends IdFields, ChangeMeta, ChangePlacement {
  name: string;
  content: string;
  resources?: SkillResourcePayload[];
  metadata?: Record<string, unknown>;
}

export interface UpdateInput extends IdFields, ChangeMeta {
  skill_id: string;
  expected_version: number;
  content: string;
}

export interface PatchInput extends IdFields, ChangeMeta {
  skill_id: string;
  expected_version: number;
  old_string: string;
  new_string: string;
  replace_all?: boolean;
}

export interface RollbackInput extends IdFields {
  skill_id: string;
  /** Version whose content, files and manifest are copied into a new version. */
  target_version: number;
  /** Why the skill is rolled back. Required. */
  reason: string;
  /** When set, the head must still be this version. */
  expected_version?: number;
  owner_of_copy?: boolean;
}

export interface PromoteInput extends IdFields {
  skill_id: string;
  /** Why the skill becomes global. Optional; a fixed text is used when absent. */
  reason?: string;
  /** When set, the head must still be this version. */
  expected_version?: number;
}

export interface DiffVersionsInput extends IdFields {
  skill_id: string;
  from_version: number;
  to_version: number;
}

export interface DiffVersionsResult extends LineDiff {
  skill_id: string;
  from_version: number;
  to_version: number;
}

export interface ListProposalsInput extends IdFields {
  skill_id?: string;
  status?: SkillProposalStatus[];
  source_session_id?: string;
  pagination?: { limit?: number; offset?: number };
}

export interface DecideProposalInput {
  proposal_id: string;
  team_id?: string;
  /** User who decides. */
  user_id: string;
  /** Why the user decides so. Optional. */
  reason?: string;
  copy?: { folder_hash: string };
}

export interface DeleteInput extends IdFields {
  skill_id: string;
}

export interface GetInput extends IdFields {
  skill_id: string;
  version?: number;
  include_content?: boolean;
  include_manifest?: boolean;
}

export interface WriteFilesInput extends IdFields, ChangeMeta {
  skill_id: string;
  expected_version: number;
  files: SkillResourcePayload[];
}

export interface RemoveFilesInput extends IdFields, ChangeMeta {
  skill_id: string;
  expected_version: number;
  paths: string[];
}

export interface ReadFileInput extends IdFields {
  skill_id: string;
  version?: number;
  path: string;
  encoding?: "utf-8" | "base64";
  /** For a read that is no use of the skill. Not in the request schema. */
  skipAccessNotice?: boolean;
}

export interface ExportInput extends IdFields {
  skill_id: string;
  version?: number;
  format?: "zip";
}

export interface ListInput extends IdFields {
  filters?: {
    owner_agent_id?: string;
    name_prefix?: string;
    status?: SkillStatus[];
  };
  pagination?: { limit?: number; offset?: number };
}

export interface SearchInput extends IdFields {
  query: string;
  top_k?: number;
  mode?: "bm25" | "embedding" | "hybrid";
}

export interface ListVersionsInput extends IdFields {
  skill_id: string;
  pagination?: { limit?: number; offset?: number };
}

// ═════════════════════════════════════════════════════════════════════
//  Implementation
// ═════════════════════════════════════════════════════════════════════

export class SkillCore {
  private readonly store: ISkillStore;
  private readonly resources: SkillResourceStore;
  private readonly versioning: SkillVersioning;
  private readonly ulid: () => string;
  private readonly now: () => number;
  private readonly versionTtlSeconds: number;
  private readonly maxNonHeadVersions: number;
  /** Single door for every change of skill content. */
  readonly changes: SkillChangeService;
  private readonly onSkillArchived?: SkillCoreOptions["onSkillArchived"];
  private readonly onSkillAccessed?: SkillCoreOptions["onSkillAccessed"];
  private catalogWriteQueue: Promise<unknown> = Promise.resolve();

  constructor(opts: SkillCoreOptions) {
    this.store = opts.store;
    this.resources = opts.resources;
    this.versioning = opts.versioning;
    // 默认 sid = `skl-` + 12 字符 base62（CSPRNG，~71 bit 真熵）；总长 16。
    // 与旧 `skl-${Math.random().toString(36).slice(2,14)}` 相同长度，
    // 碰撞概率从单实例 100 万条时的 ~1.1e-4 降至 ~1.5e-10（详见 utils/short-id.ts）。
    this.ulid = opts.ulid ?? (() => `skl-${randomBase62(12)}`);
    this.now = opts.now ?? (() => Date.now());
    this.versionTtlSeconds = opts.versionTtlSeconds ?? 0;
    this.maxNonHeadVersions = opts.maxNonHeadVersions ?? 0;
    this.onSkillArchived = opts.onSkillArchived;
    this.onSkillAccessed = opts.onSkillAccessed;
    this.changes =
      opts.changes ??
      new SkillChangeService({
        store: opts.store,
        versioning: opts.versioning,
        policy: opts.policy,
        getPromptMode: opts.getPromptMode,
        versionTtlSeconds: this.versionTtlSeconds,
        maxNonHeadVersions: this.maxNonHeadVersions,
        now: this.now,
      });
  }

  /** 读路径读到具体 skill 后 fire。异常吞掉，不阻塞读。 */
  private notifyAccessed(skill: Skill): void {
    if (!this.onSkillAccessed) return;
    try { this.onSkillAccessed(skill); } catch { /* swallow */ }
  }

  // ───────────────────────────────────────────────────────────────────
  //  WRITE actions
  // ───────────────────────────────────────────────────────────────────

  async create(input: CreateInput): Promise<Skill> {
    // 1) parse + validate
    const file = this.parseAndValidate(input.content);
    if (file.frontmatter.name !== input.name) {
      throw new SkillCoreError("INVALID_FRONTMATTER", `frontmatter.name '${file.frontmatter.name}' != body.name '${input.name}'`);
    }

    // 2) 生成 sid 并做碰撞检测
    //
    // 背景：默认 ulid 走 CSPRNG base62 12 字符（~71 bit 真熵，单实例 100 万
    // skill 时碰撞概率 ~1.5e-10），工程上"永远不会撞"；但仍加一层 preflight
    // 防御，把"撞了静默覆盖"变成"撞了 retry"。为什么不上 DB UNIQUE 约束：
    //   - SQLite skills 表 UNIQUE(skill_id, version) 已存在，v1 碰撞会被物理挡住
    //   - TCVDB 主键是 row_id（每行唯一），无法给 skill_id 加"仅 v1 唯一"约束
    //     （skill 天生多版本，version 2/3 就是同 skill_id 共存）
    // → 应用层 preflight 是唯一可移植到两种 store 的方案。
    //
    // 注：注入的 ulid 工厂可能不带 'skl-' 前缀，这里兜底拼上。
    const MAX_ID_ATTEMPTS = 3;
    let sid = "";
    for (let attempt = 1; attempt <= MAX_ID_ATTEMPTS; attempt++) {
      const u = this.ulid();
      sid = u.startsWith("skl-") ? u : `skl-${u}`;

      // 全 team 范围查（不带 team_id）：只要 skill_id 全局撞了就重试。
      // 用 getHeadIncludingArchived 覆盖 archived 行——归档不代表 sid 空闲，
      // 版本表 UNIQUE(skill_id, version) 仍会挡住写入。
      const existing = await this.store.getHeadIncludingArchived(sid);
      if (!existing) break;

      if (attempt >= MAX_ID_ATTEMPTS) {
        // 连续 3 次撞 —— 只可能是 ulid 注入器坏了（比如测试里固定返回同一值）
        // 或熵源崩了，不是概率事件，直接抛。
        throw new SkillCoreError(
          "SKILL_ID_COLLISION",
          `failed to generate a unique skill_id after ${MAX_ID_ATTEMPTS} attempts`,
        );
      }
    }

    try {
      return this.settle(await this.changes.submit({
        kind: "create",
        skill_id: sid,
        // agent_id stays as given: the asset hook skips a create without an agent.
        actor: { user_id: input.user_id, team_id: input.team_id, agent_id: input.agent_id, task_id: input.task_id },
        head: null,
        mutation: {
          content: input.content,
          name: input.name,
          description: file.frontmatter.description,
          resourcesToWrite: input.resources,
          metadata_json: input.metadata ? JSON.stringify(input.metadata) : undefined,
        },
        ...this.metaOf(input),
        placement: {
          scope: input.scope,
          project_key: input.project_key,
          project_hash: input.project_hash,
          project_name: input.project_name,
          origin: input.origin,
        },
      }));
    } catch (e) {
      toCoreError(e);
    }
  }

  async update(input: UpdateInput): Promise<Skill> {
    const head = await this.requireWritableHead(input.skill_id, input.team_id);
    if (input.agent_id) assertOwnerWrap(head, input.agent_id, input.team_id);
    assertVersionFreshWrap(head, input.expected_version);

    const file = this.parseAndValidate(input.content);
    if (file.frontmatter.name !== head.name) {
      throw new SkillCoreError("INVALID_FRONTMATTER", "name change is not allowed across versions");
    }

    try {
      return this.settle(await this.changes.submit({
        kind: "update",
        skill_id: head.skill_id,
        actor: this.ctxOf(input, head),
        head,
        mutation: { content: input.content, name: head.name, description: file.frontmatter.description },
        ...this.metaOf(input),
      }));
    } catch (e) {
      toCoreError(e);
    }
  }

  async patch(input: PatchInput): Promise<Skill> {
    const head = await this.requireWritableHead(input.skill_id, input.team_id);
    if (input.agent_id) assertOwnerWrap(head, input.agent_id, input.team_id);
    assertVersionFreshWrap(head, input.expected_version);

    // count occurrences
    const occ = countOccurrences(head.content, input.old_string);
    if (occ === 0) {
      throw new SkillCoreError("SKILL_PATCH_NOT_UNIQUE", `old_string not found`);
    }
    if (occ > 1 && !input.replace_all) {
      throw new SkillCoreError("SKILL_PATCH_NOT_UNIQUE", `old_string occurs ${occ} times; pass replace_all=true to replace all`);
    }

    const newContent = input.replace_all
      ? splitJoin(head.content, input.old_string, input.new_string)
      : head.content.replace(input.old_string, input.new_string);

    // re-parse + validate
    const file = this.parseAndValidate(newContent);
    if (file.frontmatter.name !== head.name) {
      throw new SkillCoreError("INVALID_FRONTMATTER", "patch attempted to rename skill");
    }

    try {
      return this.settle(await this.changes.submit({
        kind: "update",
        skill_id: head.skill_id,
        actor: this.ctxOf(input, head),
        head,
        mutation: { content: newContent, name: head.name, description: file.frontmatter.description },
        ...this.metaOf(input),
      }));
    } catch (e) {
      toCoreError(e);
    }
  }

  /** The team of the synced copy with this id, or null. Reading it is not an access of the skill. */
  async syncedCopyTeam(skillId: string): Promise<string | null> {
    if (!asSkillSyncStore(this.store)) return null;
    const [latest] = await this.store.listVersions(skillId, undefined, { limit: 1 });
    return latest?.origin === SYNCED_ORIGIN ? latest.team_id : null;
  }

  async delete(input: DeleteInput): Promise<{ skill_id: string; archived: boolean }> {
    // 语义：物理真删除（2026-07 变更，原为软删）。
    // - head 不存在（skill 不存在 / 已被删）→ SKILL_NOT_FOUND
    // - 用 getHeadIncludingArchived 兼容历史遗留 archived 行：老数据里可能还有
    //   未被清理的 archived head（旧软删语义留下的），此时 delete 应视为"补物理删"
    //   而不是 404。
    const head = await this.store.getHeadIncludingArchived(input.skill_id, input.team_id);
    if (input.team_id) assertTeamMatchWrap(head, input.team_id);
    if (!head) throw new SkillCoreError("SKILL_NOT_FOUND");
    if (input.agent_id) assertOwnerWrap(head, input.agent_id, input.team_id);

    // 物理删除所有版本 + 清 storage + 汇总上报 shark(-N)
    // A synced copy goes with its proposals, in the same transaction as its versions.
    const sync = head.origin === SYNCED_ORIGIN ? asSkillSyncStore(this.store) : null;
    const deleted = await this.versioning.deleteSkill(input.skill_id, input.team_id, sync
      ? { removeRows: () => sync.removeSyncedSkill({ team_id: head.team_id, skill_id: input.skill_id }) }
      : undefined);

    // fire-and-forget：asset 状态同步失败不回滚 delete
    // deleted > 0 才触发 —— 与 store.deleteAllVersions 语义对齐
    if (deleted > 0 && this.onSkillArchived) {
      try { this.onSkillArchived({ skill_id: input.skill_id, team_id: input.team_id }); }
      catch { /* swallow */ }
    }

    // 返回结构保持 wire 兼容：archived=true 表示"已完成删除"（真删也复用该字段）
    return { skill_id: input.skill_id, archived: deleted > 0 };
  }

  async writeFiles(input: WriteFilesInput): Promise<Skill> {
    const head = await this.requireWritableHead(input.skill_id, input.team_id);
    if (input.agent_id) assertOwnerWrap(head, input.agent_id, input.team_id);
    assertVersionFreshWrap(head, input.expected_version);

    try {
      return this.settle(await this.changes.submit({
        kind: "files",
        skill_id: head.skill_id,
        actor: this.ctxOf(input, head),
        head,
        mutation: {
          content: head.content,
          name: head.name,
          description: head.description,
          resourcesToWrite: input.files,
        },
        ...this.metaOf(input),
      }));
    } catch (e) {
      toCoreError(e);
    }
  }

  async removeFiles(input: RemoveFilesInput): Promise<Skill> {
    const head = await this.requireWritableHead(input.skill_id, input.team_id);
    if (input.agent_id) assertOwnerWrap(head, input.agent_id, input.team_id);
    assertVersionFreshWrap(head, input.expected_version);

    // 过滤出真实存在于 head manifest 中的 path（避免无效的资源变更触发空 v+1）
    const manifestPaths = new Set(head.manifest.map((m) => m.path));
    const toRemove = input.paths.filter((p) => manifestPaths.has(p));

    if (toRemove.length === 0) {
      return head; // 幂等
    }

    try {
      return this.settle(await this.changes.submit({
        kind: "files",
        skill_id: head.skill_id,
        actor: this.ctxOf(input, head),
        head,
        mutation: {
          content: head.content,
          name: head.name,
          description: head.description,
          resourcesToRemove: toRemove,
        },
        ...this.metaOf(input),
      }));
    } catch (e) {
      toCoreError(e);
    }
  }

  // ───────────────────────────────────────────────────────────────────
  //  Rollback, diff and proposals
  // ───────────────────────────────────────────────────────────────────

  /**
   * Restore an older version as a new version. History is kept: the older
   * version and every version after it stay. Returns the new head.
   */
  async rollback(input: RollbackInput): Promise<Skill> {
    const reason = input.reason?.trim() ?? "";
    if (reason === "") throw new SkillCoreError("SKILL_CHANGE_INVALID", "a rollback needs a reason");

    const head = await this.requireHead(input.skill_id, input.team_id);
    if (input.agent_id) assertOwnerWrap(head, input.agent_id, input.team_id);
    if (typeof input.expected_version === "number") assertVersionFreshWrap(head, input.expected_version);

    if (input.target_version === head.version) {
      throw new SkillCoreError("SKILL_CHANGE_INVALID", `v${input.target_version} is already the current version`);
    }
    const target = await this.store.getByVersion(input.skill_id, input.target_version, input.team_id);
    if (!target) {
      throw new SkillCoreError(
        "SKILL_NOT_FOUND",
        `version ${input.target_version} not found (may have been GC'd); current head is v${head.version}`,
      );
    }
    this.assertVersionNotExpired(target, head.version);

    try {
      return this.settle(await this.changes.submit({
        kind: "rollback",
        skill_id: head.skill_id,
        actor: this.ctxOf(input, head),
        head,
        mutation: { content: target.content, name: head.name, description: target.description },
        source: "rollback",
        reason,
        restore_from: target,
        ...(input.owner_of_copy ? { owner_of_copy: true, folder_hash: target.folder_hash } : {}),
      }));
    } catch (e) {
      toCoreError(e);
    }
  }

  /**
   * Make a project skill global. A person does this from the Hub; the content
   * stays the same and a new version records the change. After this the
   * extractor can only propose changes to the skill.
   */
  async promote(input: PromoteInput): Promise<Skill> {
    const head = await this.requireHead(input.skill_id, input.team_id);
    if (input.agent_id) assertOwnerWrap(head, input.agent_id, input.team_id);
    if (typeof input.expected_version === "number") assertVersionFreshWrap(head, input.expected_version);
    try {
      const reason = input.reason?.trim();
      return this.settle(await this.changes.promote(head, this.ctxOf(input, head), reason || undefined));
    } catch (e) {
      toCoreError(e);
    }
  }

  /**
   * Mark a skill as a template: global scope, origin `template`, same content.
   * Used when seeding or cleaning the template skills of an agent; a new
   * version records the change.
   */
  async markTemplate(input: PromoteInput): Promise<Skill> {
    const head = await this.requireHead(input.skill_id, input.team_id);
    if (input.agent_id) assertOwnerWrap(head, input.agent_id, input.team_id);
    if (typeof input.expected_version === "number") assertVersionFreshWrap(head, input.expected_version);
    try {
      const reason = input.reason?.trim();
      return this.settle(await this.changes.markTemplate(head, this.ctxOf(input, head), reason || undefined));
    } catch (e) {
      toCoreError(e);
    }
  }

  /** Line diff of the SKILL.md of two versions of one skill, in either order. */
  async diffVersions(input: DiffVersionsInput): Promise<DiffVersionsResult> {
    await this.requireHead(input.skill_id, input.team_id);
    const [from, to] = await Promise.all([
      this.store.getByVersion(input.skill_id, input.from_version, input.team_id),
      this.store.getByVersion(input.skill_id, input.to_version, input.team_id),
    ]);
    const missing = !from ? input.from_version : !to ? input.to_version : undefined;
    if (!from || !to) {
      throw new SkillCoreError("SKILL_NOT_FOUND", `version ${missing} not found (may have been GC'd)`);
    }
    return {
      skill_id: input.skill_id,
      from_version: from.version,
      to_version: to.version,
      ...diffLines(from.content, to.content),
    };
  }

  listProposals(input: ListProposalsInput): Promise<{ items: SkillChangeProposal[]; total: number }> {
    const opts: ListProposalsOptions = {
      team_id: input.team_id,
      owner_agent_id: input.agent_id,
      skill_id: input.skill_id,
      status: input.status,
      source_session_id: input.source_session_id,
      limit: input.pagination?.limit,
      offset: input.pagination?.offset,
    };
    return this.changes.listProposals(opts);
  }

  getProposal(proposalId: string, teamId?: string): Promise<SkillChangeProposal | null> {
    return this.changes.getProposal(proposalId, teamId);
  }

  async approveProposal(input: DecideProposalInput): Promise<ApproveResult> {
    try {
      return await this.changes.approveProposal({
        proposal_id: input.proposal_id,
        team_id: input.team_id,
        approver: input.user_id,
        reason: input.reason,
        copy: input.copy,
      });
    } catch (e) {
      toCoreError(e);
    }
  }

  /** For the owner of a private copy only: the caller checked who that is. Null when `mayWrite` refused a new version. */
  approveSyncedCopy(input: DecideProposalInput & { team_id: string }, mayWrite: () => Promise<boolean>): Promise<ApproveResult | null> {
    const store = this.requireSkillSyncStore();
    return this.serializeCatalogWrite(() => approveCopy(this, store, input, {
      mayWrite,
      completeFiles: (version) => this.versioning.completeFiles(version),
      loadPackage: (files) => this.loadCatalogPackage("skill", { files }),
    }));
  }

  /** Same contract as `approveSyncedCopy`. */
  undoSyncedCopy(input: RollbackInput & { team_id: string }, mayWrite: () => Promise<boolean>): Promise<Skill | null> {
    const store = this.requireSkillSyncStore();
    return this.serializeCatalogWrite(() => undoCopy(this, store, input, {
      mayWrite,
      completeFiles: (version) => this.versioning.completeFiles(version),
    }));
  }

  /** A suggestion of the system for a synced copy, which the write routes refuse: it only waits for a person. */
  async suggestForSyncedCopy(input: {
    skill_id: string;
    team_id: string;
    base_version: number;
    content: string;
    reason: string;
    kind: string;
  }): Promise<SkillChangeProposal> {
    // In line with the writes of the machine: one between the read of the head and the insert would leave it waiting on an old version.
    return this.serializeCatalogWrite(async () => {
      const head = await this.requireHead(input.skill_id, input.team_id);
      // Every other skill can take a change of the system at once.
      if (head.origin !== SYNCED_ORIGIN) throw new SkillCoreError("SKILL_CHANGE_INVALID", "a suggestion of this kind is for a synced copy only");
      assertVersionFreshWrap(head, input.base_version);
      const next = readSyncedChange(input.content, head.content);
      if ("fault" in next) {
        if (next.fault === "renamed") throw new SkillCoreError("SKILL_CHANGE_INVALID", "a suggestion cannot rename the skill");
        throw new SkillCoreError("SKILL_FRONTMATTER_INVALID", next.reason);
      }
      const result = await this.changes.submit({
        kind: "update",
        skill_id: head.skill_id,
        actor: { team_id: head.team_id, agent_id: head.owner_agent_id },
        head,
        mutation: { content: input.content, name: head.name, description: next.file.frontmatter.description },
        source: "extracted",
        reason: input.reason,
        summary: [input.kind],
      });
      if (result.outcome !== "pending_approval") throw new SkillCoreError("SKILL_CHANGE_INVALID", "the suggestion changes nothing");
      return result.proposal;
    });
  }

  /** See `SkillChangeService.withdrawProposal`. */
  withdrawProposal(proposalId: string, reason: string): Promise<SkillChangeProposal | null> {
    return this.changes.withdrawProposal(proposalId, reason);
  }

  async rejectProposal(input: DecideProposalInput): Promise<SkillChangeProposal> {
    try {
      return await this.changes.rejectProposal({
        proposal_id: input.proposal_id,
        team_id: input.team_id,
        decided_by: input.user_id,
        reason: input.reason,
      });
    } catch (e) {
      toCoreError(e);
    }
  }

  // ───────────────────────────────────────────────────────────────────
  //  READ actions
  // ───────────────────────────────────────────────────────────────────

  async get(input: GetInput): Promise<Skill> {
    if (typeof input.version === "number") {
      // 指定版本查询：先确认 skill 存在（通过 head），再查指定版本
      const head = await this.store.getHead(input.skill_id, input.team_id);
      if (input.team_id) assertTeamMatchWrap(head, input.team_id);
      if (!head) throw new SkillCoreError("SKILL_NOT_FOUND");
      const row = await this.store.getByVersion(input.skill_id, input.version, input.team_id);
      if (!row) {
        throw new SkillCoreError(
          "SKILL_NOT_FOUND",
          `version ${input.version} not found (may have been GC'd); current head is v${head.version}`,
        );
      }
      this.assertVersionNotExpired(row, head.version);
      // 读时自愈：即使拿的是历史版本，也用 head 触发（asset 只认 skill_id）
      this.notifyAccessed(head);
      return row;
    }
    // 不传 version → 返回最新 head
    const row = await this.store.getHead(input.skill_id, input.team_id);
    if (input.team_id) assertTeamMatchWrap(row, input.team_id);
    if (!row) throw new SkillCoreError("SKILL_NOT_FOUND");
    this.notifyAccessed(row);
    return row;
  }

  async list(input: ListInput): Promise<{ items: Skill[]; total: number }> {
    const opts: ListSkillsOptions = {
      team_id: input.team_id,
      owner_agent_id: input.filters?.owner_agent_id ?? input.agent_id,
      // user_id is an audit column (who wrote the skill), NOT an ownership filter.
      // When team_id is present, skills are team-shared — filtering by user_id
      // would exclude skills written by other team members.
      // Only apply user_id filter when there is no team_id (personal scope).
      user_id: input.team_id ? undefined : input.user_id,
      // task_id 与 user_id 同性质，是写审计字段（记 skill 首次落库时的对话上下文），
      // 不参与"哪些 skill 可用"的检索。传了会造成抽取器每次新对话（新 task_id）
      // 都看不到已有 skill → LLM 走 skill_create → 撞 SKILL_NAME_DUPLICATE →
      // 加后缀 (foo-v2, foo-v3, …) 产生大量同族 skill_id。
      // Store 层保留按 task_id 过滤的能力（供审计接口显式使用）。
      task_id: undefined,
      name_prefix: input.filters?.name_prefix,
      status: input.filters?.status,
      limit: input.pagination?.limit,
      offset: input.pagination?.offset,
    };
    return this.store.listSkills(opts);
  }

  async search(input: SearchInput): Promise<SkillSearchResult[]> {
    const opts: SearchSkillsOptions = {
      team_id: input.team_id,
      query: input.query,
      topK: input.top_k,
      mode: input.mode,
      agent_id: input.agent_id,
      // Same rationale as list(): task_id is audit-only, not a read filter.
      // See list() 上的详细注释。
      task_id: undefined,
      // Same rationale as list(): user_id is audit-only, not a read filter
      // when team-scoped. Skills are team-shared assets.
      user_id: input.team_id ? undefined : input.user_id,
    };
    return this.store.searchSkills(opts);
  }

  async listVersions(input: ListVersionsInput): Promise<{
    items: Array<Skill & { is_expired: boolean }>;
    total: number;
  }> {
    const items = await this.store.listVersions(input.skill_id, input.team_id, {
      limit: input.pagination?.limit,
      offset: input.pagination?.offset,
    });
    const total = await this.store.countVersions(input.skill_id, input.team_id);
    return {
      items: items.map((s) => ({ ...s, is_expired: this.isVersionExpired(s) })),
      total,
    };
  }

  async readFile(input: ReadFileInput): Promise<{
    path: string; content: string; encoding: "utf-8" | "base64";
    size_bytes: number; mime_type: string; version: number;
  }> {
    const head = await this.store.getHead(input.skill_id, input.team_id);
    if (input.team_id) assertTeamMatchWrap(head, input.team_id);
    if (!head) throw new SkillCoreError("SKILL_NOT_FOUND");
    const ver = input.version ?? head.version;
    // 校验 path 是否在该版本的 manifest 中（如果是 head 直接看 head.manifest，否则查 by version）
    const target = typeof input.version === "number" && input.version !== head.version
      ? await this.store.getByVersion(input.skill_id, input.version, input.team_id)
      : head;
    if (!target) {
      // head 存在但指定版本查不到 → 版本已被 GC，不是 skill 不存在
      throw new SkillCoreError(
        "STORAGE_NOT_FOUND",
        `version ${input.version} not found (may have been GC'd); current head is v${head.version}`,
      );
    }
    // TTL 检查：指定旧版本资源时拦截
    if (typeof input.version === "number" && input.version !== head.version) {
      this.assertVersionNotExpired(target, head.version);
    }
    const exists = target.manifest.some((m) => m.path === input.path);
    if (!exists) throw new SkillCoreError("SKILL_NOT_FOUND", `path ${input.path} not in manifest of v${ver}`);

    const r = await this.resources.readResource(input.skill_id, ver, input.path, input.encoding ?? "utf-8");
    if (!r) throw new SkillCoreError("STORAGE_NOT_FOUND", "version directory missing (may be GC'd)");
    if (!input.skipAccessNotice) this.notifyAccessed(head);
    return {
      path: r.path,
      content: r.content,
      encoding: r.encoding,
      size_bytes: r.size_bytes,
      mime_type: r.mime_type,
      version: ver,
    };
  }

  async exportSkill(input: ExportInput): Promise<{
    zip_base64: string;
    filename: string;
    name: string;
    version: number;
    file_count: number;
    total_bytes: number;
    warnings: string[];
  }> {
    // 1. 取目标版本
    const head = await this.store.getHead(input.skill_id, input.team_id);
    if (input.team_id) assertTeamMatchWrap(head, input.team_id);
    if (!head) throw new SkillCoreError("SKILL_NOT_FOUND");

    let target: Skill;
    if (typeof input.version === "number" && input.version !== head.version) {
      const byVersion = await this.store.getByVersion(input.skill_id, input.version, input.team_id);
      if (!byVersion) {
        throw new SkillCoreError(
          "SKILL_NOT_FOUND",
          `version ${input.version} not found`,
        );
      }
      target = byVersion;
      this.assertVersionNotExpired(target, head.version);
    } else {
      target = head;
    }

    // 2. 读 SKILL.md 内容（DB 权威源）
    const content = target.content;

    // 3. 读资源文件
    const warnings: string[] = [];
    const resources: Array<{
      path: string; content: string; encoding: "base64"; is_executable: boolean;
    }> = [];

    for (const entry of target.manifest) {
      const r = await this.resources.readResource(
        input.skill_id, target.version, entry.path, "base64",
      );
      if (!r) {
        warnings.push(`${entry.path}: missing in storage, skipped`);
        continue;
      }
      resources.push({
        path: entry.path,
        content: r.content,
        encoding: "base64",
        is_executable: entry.is_executable,
      });
    }

    // 4. 打包 zip
    const zipBuf = buildZip(target.name, content, resources);

    // 5. 上限防护
    if (zipBuf.length > this.resources.getMaxSkillTotalBytes()) {
      throw new SkillCoreError(
        "SKILL_EXPORT_TOO_LARGE",
        `exported zip ${zipBuf.length} bytes exceeds max ${this.resources.getMaxSkillTotalBytes()} bytes`,
      );
    }

    return {
      zip_base64: zipBuf.toString("base64"),
      filename: `${target.name}.zip`,
      name: target.name,
      version: target.version,
      file_count: resources.length,
      total_bytes: zipBuf.length,
      warnings,
    };
  }

  // ───────────────────────────────────────────────────────────────────
  //  helpers
  // ───────────────────────────────────────────────────────────────────

  private parseAndValidate(raw: string) {
    let file;
    try {
      file = parseSkillFile(raw);
      validateSkillFile(file);
    } catch (e) {
      // Parse / 长度 / regex 失败 → 42203（设计 §3.6）
      throw new SkillCoreError("SKILL_FRONTMATTER_INVALID", (e as Error).message);
    }
    return file;
  }

  /**
   * The head for a write request. A synced copy is refused here, before a change can wait as a proposal:
   * a proposal from a write request would make an open proposal of the copy stale.
   */
  private async requireWritableHead(skillId: string, teamId?: string): Promise<Skill> {
    const head = await this.requireHead(skillId, teamId);
    assertNotSyncedCopy(head);
    return head;
  }

  private async requireHead(skillId: string, teamId?: string): Promise<Skill> {
    const head = await this.store.getHead(skillId, teamId);
    if (teamId) assertTeamMatchWrap(head, teamId);
    if (!head) throw new SkillCoreError("SKILL_NOT_FOUND");
    return head;
  }

  /** The legacy write methods return a `Skill`; a proposal is not one, so it surfaces as an error. */
  private settle(result: SubmitResult): Skill {
    if (result.outcome === "pending_approval") throw new SkillApprovalRequiredError(result.proposal);
    return result.skill;
  }

  /** Audit fields of a write request. A request without a source is a person's change. */
  private metaOf(input: ChangeMeta): {
    source: "extracted" | "manual";
    reason?: string;
    summary?: string[];
    source_session_id?: string;
    tool_calls?: SkillProposalToolCall[];
  } {
    return {
      source: input.change_source ?? "manual",
      reason: input.change_reason,
      summary: input.change_summary,
      source_session_id: input.source_session_id,
      ...(input.change_tool_calls ? { tool_calls: input.change_tool_calls } : {}),
    };
  }

  private ctxOf(
    input: { user_id?: string; team_id?: string; agent_id?: string; task_id?: string },
    head?: { team_id: string },
  ) {
    return {
      user_id: input.user_id,
      // #1577: write paths locate the head by skill_id (team_id optional). The
      // version row must land in the team the head actually lives in - silently
      // falling back to "default" appends to the wrong team and trips the
      // (skill_id, version) UNIQUE constraint with a misleading version-conflict
      // error.
      team_id: input.team_id ?? head?.team_id,
      agent_id: input.agent_id,
      task_id: input.task_id,
    };
  }

  // ── TTL helpers ──

  /** 判断非 head 版本是否过期。head 永不过期；ttlSeconds=0 关闭。 */
  private isVersionExpired(skill: Skill): boolean {
    if (skill.is_head) return false;
    if (!this.versionTtlSeconds) return false;
    return this.now() - skill.created_at_ms > this.versionTtlSeconds * 1000;
  }

  /**
   * Save one machine snapshot. The user id comes from the caller, not from the row.
   * A store that is not sqlite cannot keep this table.
   */
  replaceLocalSkillInventory(input: ReplaceLocalSkillInventoryInput): { machine_id: string; count: number } {
    const store = asLocalSkillInventoryStore(this.store);
    if (!store) throw new Error("LOCAL_SKILL_INVENTORY_UNSUPPORTED");
    return store.replaceLocalSkillInventory(input);
  }

  /** The sync row of one folder, or null when there is none or the store keeps no synced copies. */
  getSyncFolder(key: SyncFolderKey): SyncFolder | null {
    return asSkillSyncStore(this.store)?.getSyncFolder(key) ?? null;
  }

  /** The folders of all persons, or of one, that feed a synced copy now. */
  findSyncFolders(filter: { team_id: string; skill_id?: string; user_id?: string }): SyncFolder[] {
    return asSkillSyncStore(this.store)?.findSyncFolders(filter) ?? [];
  }

  /** Rows for this user only. Hidden rows (present=0) are not returned. */
  listLocalSkillInventory(input: ListLocalSkillInventoryInput): LocalSkillInventoryRow[] {
    const store = asLocalSkillInventoryStore(this.store);
    if (!store) throw new Error("LOCAL_SKILL_INVENTORY_UNSUPPORTED");
    return store.listLocalSkillInventory(input);
  }

  async deleteTeamCatalog(input: { team_id: string; kind: TeamCatalogKind; name: string }): Promise<boolean> {
    const store = this.requireTeamCatalogStore();
    return this.serializeCatalogWrite(async () => {
      const existing = store.getTeamCatalogItem(input.team_id, input.kind, input.name);
      if (!existing) return false;
      const deleted = store.deleteTeamCatalogItem(input.team_id, input.kind, input.name);
      if (!deleted) return false;
      await this.removeTeamCatalogBytes(existing);
      return true;
    });
  }

  /**
   * Stage a member's package for admin review. The package is checked with the same loader,
   * limits, and manifest rules as upsert. Refuses with STALE when base_version is not the
   * current catalog version, so the member learns it before an admin looks.
   */
  async submitTeamCatalogRequest(input: {
    team_id: string;
    kind: TeamCatalogKind;
    name: string;
    description?: string;
    base_version: number;
    note?: string;
    submitted_by: string;
    files?: TeamCatalogSourceFile[];
    zip_base64?: string;
    /** A zip that the submitter sent in parts before this call. */
    zip_upload?: TeamCatalogUploadRef;
  } & Partial<TeamCatalogSource>): Promise<{ request: TeamCatalogRequestSummary; replaced_request_ids: string[] }> {
    this.requireTeamCatalogStore();
    const files = await this.loadCatalogPackage(input.kind, {
      files: input.files,
      zip_base64: input.zip_base64,
      zip_upload: input.zip_upload && { ...input.zip_upload, user_id: input.submitted_by, team_id: input.team_id },
    });
    return this.stageTeamCatalogRequest(input, files);
  }

  /**
   * Store one part of a package upload; a call without `data` stores nothing. Answers the indexes that
   * the caller holds for this upload. The content is checked when the submit joins the parts.
   */
  putTeamCatalogUploadPart(
    input: TeamCatalogUploadKey & TeamCatalogUploadRef & { index: number; data?: string },
  ): { have: number[] } {
    const store = this.requireTeamCatalogStore();
    const now = this.now();
    store.deleteTeamCatalogUploadPartsBefore(now - TEAM_CATALOG_UPLOAD_PART_TTL_MS);
    this.assertUploadTotal(input.total);
    if (input.data !== undefined) {
      const stored = store.putTeamCatalogUploadPart({
        user_id: input.user_id,
        team_id: input.team_id,
        upload_id: input.upload_id,
        idx: input.index,
        total: input.total,
        size: input.size,
        sha256: input.sha256.toLowerCase(),
        data: input.data,
        received_at: now,
      }, TEAM_CATALOG_UPLOAD_USER_MAX_BYTES);
      if (!stored) throw new TeamCatalogError("TOO_LARGE", "unfinished uploads of this user exceed the limit");
    }
    return { have: store.listTeamCatalogUploadPartIndexes(input) };
  }

  /** Refuse a part count whose full parts can be longer than the package limit as base64 text. */
  private assertUploadTotal(total: number): void {
    const maxChars = Math.ceil(this.resources.getMaxSkillTotalBytes() / 3) * 4;
    if (total * TEAM_CATALOG_UPLOAD_PART_MAX_CHARS > maxChars) {
      throw new TeamCatalogError("TOO_LARGE", "upload exceeds the package size limit");
    }
  }

  /**
   * The base64 zip of an upload, joined and checked. A complete upload is deleted here, so no later
   * refusal leaves its parts. Parts of an incomplete upload stay, because the others can still arrive.
   */
  private joinUploadedZip(upload: TeamCatalogUploadKey & TeamCatalogUploadRef): string {
    const store = this.requireTeamCatalogStore();
    this.assertUploadTotal(upload.total);
    const sha256 = upload.sha256.toLowerCase();
    // A kept row is never written again, so rows that cannot be right must go before a new send.
    const restart = () => {
      store.deleteTeamCatalogUpload(upload);
      return new TeamCatalogError("UPLOAD_PARTS_MISSING", "the stored parts do not match the upload", { restart: true });
    };
    const stats = store.getTeamCatalogUploadStats({ ...upload, sha256 });
    if (stats.bad > 0) throw restart();
    if (stats.n !== upload.total) {
      const have = new Set(store.listTeamCatalogUploadPartIndexes(upload));
      const missing = Array.from({ length: upload.total }, (_, i) => i).filter((i) => !have.has(i));
      throw new TeamCatalogError("UPLOAD_PARTS_MISSING", `${stats.n} of ${upload.total} parts are stored`, { missing });
    }
    // SQL gives the length, so a size that is too small cannot make Core read more than it states.
    if (stats.bytes !== upload.size) throw restart();
    const text = store.readTeamCatalogUploadParts(upload).join("");
    if (createHash("sha256").update(Buffer.from(text, "base64")).digest("hex") !== sha256) throw restart();
    store.deleteTeamCatalogUpload(upload);
    return text;
  }

  /**
   * Stage a request from the changes of the live version. The built package gets the same checks as a
   * full submit, and its hash must be the hash of the package that the member has.
   */
  async submitTeamCatalogChanges(input: {
    team_id: string;
    kind: TeamCatalogKind;
    name: string;
    description?: string;
    base_version: number;
    note?: string;
    submitted_by: string;
    content_hash: string;
    files: TeamCatalogSourceFile[];
    deleted: string[];
  }): Promise<{ request: TeamCatalogRequestSummary; replaced_request_ids: string[] }> {
    const existing = this.requireTeamCatalogStore().getTeamCatalogItem(input.team_id, input.kind, input.name);
    // Stale comes before the hash check: a moved catalog must not read as a damaged package.
    if (!existing || existing.version !== input.base_version) {
      throw staleBase(existing?.version ?? 0, input.base_version);
    }
    const base: TeamCatalogSourceFile[] = await this.readCatalogFiles(existing.item_id, existing.version, existing.files);
    const built = new Map(base.map((file) => [file.path, file]));
    for (const path of input.deleted) {
      if (!built.delete(path)) {
        throw new TeamCatalogError("INVALID", `deleted path is not in the base version or is listed twice: ${path}`);
      }
    }
    const listed = new Set(input.deleted);
    for (const file of input.files) {
      if (listed.has(file.path)) throw new TeamCatalogError("INVALID", `path is listed twice: ${file.path}`);
      listed.add(file.path);
      built.set(file.path, file);
    }
    const files = await this.loadCatalogPackage(input.kind, { files: [...built.values()] });
    if (teamCatalogContentHash(files) !== input.content_hash.toLowerCase()) {
      throw new TeamCatalogError("INVALID", "the built package does not match the sent content_hash");
    }
    return this.stageTeamCatalogRequest(input, files);
  }

  /** Store a checked package as a pending request. */
  private async stageTeamCatalogRequest(
    input: {
      team_id: string;
      kind: TeamCatalogKind;
      name: string;
      description?: string;
      base_version: number;
      note?: string;
      submitted_by: string;
    } & Partial<TeamCatalogSource>,
    files: TeamCatalogBytesFile[],
  ): Promise<{ request: TeamCatalogRequestSummary; replaced_request_ids: string[] }> {
    const store = this.requireTeamCatalogStore();
    return this.serializeCatalogWrite(async () => {
      await this.sweepRequests();
      const existing = store.getTeamCatalogItem(input.team_id, input.kind, input.name);
      const description = input.description !== undefined
        ? input.description
        : existing
          ? existing.description
          : describeTeamCatalogPackage(input.kind, files);
      const requestId = `tcreq-${randomBase62(12)}`;
      let record: TeamCatalogRequestRecord;
      let replaced: string[];
      try {
        const metas = await this.writeCatalogVersion(requestId, 1, files);
        record = {
          request_id: requestId,
          team_id: input.team_id,
          kind: input.kind,
          name: input.name,
          description,
          content_hash: teamCatalogContentHash(files),
          file_count: metas.length,
          total_bytes: metas.reduce((sum, file) => sum + file.size_bytes, 0),
          base_version: input.base_version,
          note: input.note ?? "",
          submitted_by: input.submitted_by,
          submitted_at_ms: this.now(),
          status: "pending",
          decided_by: null,
          decided_at_ms: null,
          reject_reason: null,
          result_version: null,
          files: metas,
          ...teamCatalogSource(input),
        };
        // The store re-checks base_version and the per-submitter cap in the same transaction as the insert.
        const inserted = store.insertTeamCatalogRequest(record, TEAM_CATALOG_MAX_PENDING_PER_SUBMITTER);
        if (!inserted.ok && inserted.reason === "limit") {
          throw new TeamCatalogError(
            "REQUEST_LIMIT",
            `at most ${TEAM_CATALOG_MAX_PENDING_PER_SUBMITTER} pending requests per submitter and team`,
            { limit: TEAM_CATALOG_MAX_PENDING_PER_SUBMITTER },
          );
        }
        if (!inserted.ok) throw staleBase(inserted.current_version, input.base_version);
        replaced = inserted.replaced;
      } catch (err) {
        await this.removeCatalogVersion(requestId, 1);
        throw err;
      }
      for (const id of replaced) {
        const old = store.getTeamCatalogRequest(id);
        if (old) await this.removeRequestBytes(old);
      }
      return { request: teamCatalogRequestSummary(record), replaced_request_ids: replaced };
    });
  }

  getTeamCatalogRequestRecord(requestId: string): TeamCatalogRequestSummary | null {
    const found = this.requireTeamCatalogStore().getTeamCatalogRequest(requestId);
    return found ? teamCatalogRequestSummary(found) : null;
  }

  /** Expires pending requests older than the TTL first, so the caller never sees them as pending. */
  async listTeamCatalogRequests(input: Parameters<ReturnType<SkillCore["requireTeamCatalogStore"]>["listTeamCatalogRequests"]>[0]): Promise<TeamCatalogRequestSummary[]> {
    const store = this.requireTeamCatalogStore();
    await this.serializeCatalogWrite(() => this.sweepRequests());
    return store.listTeamCatalogRequests(input).map(teamCatalogRequestSummary);
  }

  /** Request plus staged files. Files are empty once the request left pending (staged bytes are dropped then). */
  async getTeamCatalogRequest(requestId: string): Promise<{
    request: TeamCatalogRequestSummary;
    files: Array<{ path: string; content: string; encoding: "base64"; size_bytes: number; is_executable: boolean }>;
  } | null> {
    const store = this.requireTeamCatalogStore();
    return this.serializeCatalogWrite(async () => {
      await this.sweepRequests();
      const found = store.getTeamCatalogRequest(requestId);
      if (!found) return null;
      if (found.status !== "pending") return { request: teamCatalogRequestSummary(found), files: [] };
      return {
        request: teamCatalogRequestSummary(found),
        files: await this.readCatalogFiles(found.request_id, 1, found.files),
      };
    });
  }

  /**
   * Publish a pending request. Bytes go to a new version key first (nothing references it yet), then
   * one database transaction writes the catalog row and marks the request approved with result_version.
   * A crash before the commit leaves the request pending; a retry rewrites the same keys. A request
   * that an older build left approved without result_version is finished by the same call.
   *
   * Version rule: a new catalog version is written when the bytes or the description differ from the
   * stored item. When both are identical the version stays, only updated_by (submitter),
   * approved_by (admin) and updated_at_ms change, and result_version is the stored version
   * (`unchanged: true`). A catalog that moved past base_version turns the request stale.
   */
  async approveTeamCatalogRequest(input: { request_id: string; approved_by: string }): Promise<{
    request: TeamCatalogRequestSummary;
    item: TeamCatalogItemSummary;
    unchanged: boolean;
  }> {
    const store = this.requireTeamCatalogStore();
    return this.serializeCatalogWrite(async () => {
      await this.sweepRequests();
      const found = store.getTeamCatalogRequest(input.request_id);
      if (!found) throw new TeamCatalogError("REQUEST_NOT_FOUND", `request ${input.request_id} not found`);
      if (!(found.status === "pending" || (found.status === "approved" && found.result_version === null))) {
        throw notPending(found);
      }
      const existing = store.getTeamCatalogItem(found.team_id, found.kind, found.name);
      const currentVersion = existing?.version ?? 0;
      if (currentVersion !== found.base_version) return this.failStaleRequest(found, input.approved_by, currentVersion);

      const staged = await this.readCatalogFiles(found.request_id, 1, found.files);
      const files = staged.map((file) => ({
        path: file.path,
        bytes: Buffer.from(file.content, "base64"),
        is_executable: file.is_executable,
      }));
      const contentHash = teamCatalogContentHash(files);
      const now = this.now();
      const advance = !existing || existing.content_hash !== contentHash || existing.description !== found.description;
      // Edits and suggestions send no source, so they keep the item's. A request that sends any of
      // the four replaces all four: an old address must not pair with a new commit.
      const sent = Object.values(teamCatalogSource(found)).some((value) => value !== null);
      const source = teamCatalogSource(sent ? found : existing ?? {});
      let item: TeamCatalogRecord;
      let changes: TeamCatalogFileChange[] | null = [];
      if (advance) {
        // The change list is history only: missing bytes of the previous version must not block every later approval.
        const previous = existing
          ? await this.readCatalogFiles(existing.item_id, existing.version, existing.files).then(
            (read) => read.map((file) => ({ path: file.path, bytes: Buffer.from(file.content, "base64"), is_executable: file.is_executable })),
            (error: unknown) => {
              if (error instanceof TeamCatalogError && error.code === "STORAGE") return null;
              throw error;
            },
          )
          : [];
        changes = previous ? teamCatalogFileChanges(previous, files) : null;
        // A new item gets an id derived from the request, so a retry after a crash reuses the same keys.
        const itemId = existing?.item_id ?? `tcat-${found.request_id.slice("tcreq-".length)}`;
        const version = existing
          ? existing.version + 1
          : store.getTeamCatalogVersionFloor(found.team_id, found.kind, found.name) + 1;
        const metas = await this.writeCatalogVersion(itemId, version, files);
        item = {
          item_id: itemId,
          team_id: found.team_id,
          kind: found.kind,
          name: found.name,
          description: found.description,
          version,
          content_hash: contentHash,
          file_count: metas.length,
          total_bytes: metas.reduce((sum, file) => sum + file.size_bytes, 0),
          updated_by: found.submitted_by,
          approved_by: input.approved_by,
          note: found.note,
          created_at_ms: existing?.created_at_ms ?? now,
          updated_at_ms: now,
          files: metas,
          ...source,
        };
      } else {
        item = { ...existing!, updated_by: found.submitted_by, approved_by: input.approved_by, updated_at_ms: now, ...source };
      }
      const outcome = store.commitTeamCatalogApproval({
        item,
        advance,
        changes,
        request_id: found.request_id,
        decided_by: input.approved_by,
        decided_at_ms: now,
      });
      if (outcome !== "ok") {
        // Same rule as publish: only a new item's key is ours alone.
        if (advance && !existing) await this.removeCatalogVersion(item.item_id, item.version);
        const latest = store.getTeamCatalogRequest(found.request_id) ?? found;
        if (outcome === "not_pending") throw notPending(latest);
        return this.failStaleRequest(found, input.approved_by, store.getTeamCatalogItem(found.team_id, found.kind, found.name)?.version ?? 0);
      }
      const final = store.getTeamCatalogRequest(found.request_id) ?? { ...found, status: "approved" as const, result_version: item.version };
      await this.removeRequestBytes(final);
      return { request: teamCatalogRequestSummary(final), item: teamCatalogSummary(item), unchanged: !advance };
    });
  }

  private async failStaleRequest(found: TeamCatalogRequestRecord, decidedBy: string, currentVersion: number): Promise<never> {
    const store = this.requireTeamCatalogStore();
    const stale = store.transitionTeamCatalogRequest(found.request_id, ["pending", "approved"], {
      status: "stale",
      decided_by: decidedBy,
      decided_at_ms: this.now(),
    });
    if (!stale) throw notPending(store.getTeamCatalogRequest(found.request_id) ?? found);
    await this.removeRequestBytes(stale);
    throw new TeamCatalogError(
      "STALE",
      `catalog item is at v${currentVersion}, the package was based on v${found.base_version}`,
      { current_version: currentVersion, request: teamCatalogRequestSummary(stale) },
    );
  }

  /**
   * Housekeeping that runs before list, get, submit, approve, reject and withdraw answer:
   * expires pending requests older than the TTL, deletes the staged files of every request that no
   * longer needs them (this also finishes a cleanup that a crash cut short), purges closed
   * requests older than the retention period, and deletes old upload parts. Each step is safe to repeat.
   */
  private async sweepRequests(): Promise<void> {
    const store = this.requireTeamCatalogStore();
    const now = this.now();
    store.expireTeamCatalogRequests(now - TEAM_CATALOG_REQUEST_TTL_MS, now);
    for (const request of store.listClosedTeamCatalogRequestsWithFiles()) await this.removeRequestBytes(request);
    store.purgeClosedTeamCatalogRequests(now - TEAM_CATALOG_CLOSED_REQUEST_RETENTION_MS);
    store.deleteTeamCatalogUploadPartsBefore(now - TEAM_CATALOG_UPLOAD_PART_TTL_MS);
  }

  async rejectTeamCatalogRequest(input: { request_id: string; decided_by: string; reason?: string }): Promise<TeamCatalogRequestSummary> {
    return this.closeTeamCatalogRequest(input.request_id, {
      status: "rejected",
      decided_by: input.decided_by,
      decided_at_ms: this.now(),
      reject_reason: input.reason ?? "",
    });
  }

  async withdrawTeamCatalogRequest(input: { request_id: string; withdrawn_by: string }): Promise<TeamCatalogRequestSummary> {
    return this.closeTeamCatalogRequest(input.request_id, {
      status: "withdrawn",
      decided_by: input.withdrawn_by,
      decided_at_ms: this.now(),
    });
  }

  private async closeTeamCatalogRequest(
    requestId: string,
    patch: Parameters<ReturnType<SkillCore["requireTeamCatalogStore"]>["transitionTeamCatalogRequest"]>[2],
  ): Promise<TeamCatalogRequestSummary> {
    const store = this.requireTeamCatalogStore();
    return this.serializeCatalogWrite(async () => {
      await this.sweepRequests();
      const found = this.requirePendingRequest(requestId);
      const closed = store.transitionTeamCatalogRequest(found.request_id, ["pending"], patch);
      if (!closed) throw notPending(store.getTeamCatalogRequest(found.request_id) ?? found);
      await this.removeRequestBytes(closed);
      return teamCatalogRequestSummary(closed);
    });
  }

  private requirePendingRequest(requestId: string): TeamCatalogRequestRecord {
    const found = this.requireTeamCatalogStore().getTeamCatalogRequest(requestId);
    if (!found) throw new TeamCatalogError("REQUEST_NOT_FOUND", `request ${requestId} not found`);
    if (found.status !== "pending") throw notPending(found);
    return found;
  }

  private async loadCatalogPackage(
    kind: TeamCatalogKind,
    input: {
      files?: TeamCatalogSourceFile[];
      zip_base64?: string;
      zip_upload?: TeamCatalogUploadKey & TeamCatalogUploadRef;
    },
  ): Promise<TeamCatalogBytesFile[]> {
    const zipBase64 = input.zip_upload ? this.joinUploadedZip(input.zip_upload) : input.zip_base64;
    const files = await loadTeamCatalogFiles(
      { files: input.files, zip_base64: zipBase64 },
      {
        maxFileBytes: this.resources.getMaxResourceSizeBytes(),
        maxTotalBytes: this.resources.getMaxSkillTotalBytes(),
      },
    );
    assertTeamCatalogPackage(kind, files);
    return files;
  }

  private async readCatalogFiles(
    id: string,
    version: number,
    metas: TeamCatalogRecord["files"],
  ): Promise<Array<{ path: string; content: string; encoding: "base64"; size_bytes: number; is_executable: boolean }>> {
    const sorted = [...metas].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const files = [];
    for (const meta of sorted) {
      const read = await this.resources.readResource(id, version, teamCatalogStorageKey(meta), "base64");
      if (!read) throw new TeamCatalogError("STORAGE", `missing bytes for ${meta.path}`);
      files.push({
        path: meta.path,
        content: read.content,
        encoding: "base64" as const,
        size_bytes: meta.size_bytes,
        is_executable: meta.is_executable,
      });
    }
    return files;
  }

  /**
   * Deletes exactly the keys in the manifest of a closed request, then empties the manifest so the
   * sweep does not repeat it. A crash between the two steps repeats the delete, which is idempotent.
   */
  private async removeRequestBytes(request: TeamCatalogRequestRecord): Promise<void> {
    for (const meta of request.files) {
      await this.resources.removeResource(request.request_id, 1, teamCatalogStorageKey(meta)).catch(() => undefined);
    }
    this.requireTeamCatalogStore().clearTeamCatalogRequestFiles(request.request_id);
  }

  /**
   * Write the files of one version under hash keys (see teamCatalogFileKey), so no package path can
   * collide with backend metadata or with another path. Anything already under that version key is removed first, so a retry
   * after a crash leaves exactly these files. Returns the manifest, sorted by path.
   */
  private async writeCatalogVersion(
    id: string,
    version: number,
    files: TeamCatalogBytesFile[],
  ): Promise<TeamCatalogRecord["files"]> {
    await this.removeCatalogVersion(id, version);
    for (const file of files) {
      await this.resources.writeResource(id, version, {
        path: teamCatalogFileKey(file.path),
        content: file.bytes.toString("base64"),
        encoding: "base64",
        is_executable: file.is_executable,
      });
    }
    return files
      .map((file) => ({
        path: file.path,
        size_bytes: file.bytes.length,
        is_executable: file.is_executable,
        key: teamCatalogFileKey(file.path),
      }))
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  }

  /** Remove every file stored under one version key. Never throws: a leftover byte is harmless. */
  private async removeCatalogVersion(id: string, version: number): Promise<void> {
    let listed: Array<{ path: string }> = [];
    try {
      listed = await this.resources.listResources(id, version);
    } catch {
      /* nothing to remove when the key cannot be listed */
    }
    for (const entry of listed) {
      await this.resources.removeResource(id, version, entry.path).catch(() => undefined);
    }
  }

  /**
   * Catalog writes in this process run one at a time, so the version read, the byte writes, and
   * the row write of one publish do not interleave with another. The sqlite store is single-process.
   */
  private serializeCatalogWrite<T>(task: () => Promise<T>): Promise<T> {
    const run = this.catalogWriteQueue.then(task, task);
    this.catalogWriteQueue = run.catch(() => undefined);
    return run;
  }

  listTeamCatalog(teamIds: string[], kind?: TeamCatalogKind): TeamCatalogItemSummary[] {
    const store = this.requireTeamCatalogStore();
    return store.listTeamCatalogItems(teamIds, kind).map(teamCatalogSummary).sort(compareTeamCatalogItems);
  }

  async getTeamCatalog(input: { team_id: string; kind: TeamCatalogKind; name: string }): Promise<{
    item: TeamCatalogItemSummary;
    files: Array<{ path: string; content: string; encoding: "base64"; size_bytes: number; is_executable: boolean }>;
  } | null> {
    const store = this.requireTeamCatalogStore();
    const existing = store.getTeamCatalogItem(input.team_id, input.kind, input.name);
    if (!existing) return null;
    const files = await this.readCatalogFiles(existing.item_id, existing.version, existing.files);
    return { item: teamCatalogSummary(existing), files };
  }

  /** Version rows of one item, newest first. */
  /** The text of one file in every stored version of the team's items that hold it. No other file is read. */
  async readTeamCatalogFileVersions(input: { team_id: string; kind: TeamCatalogKind; path: string; limit: number }): Promise<Array<{ item_id: string; version: number; text: string }>> {
    const found = this.requireTeamCatalogStore().listTeamCatalogVersionsWithFile(input.team_id, input.kind, input.path, input.limit);
    const out = [];
    for (const { item_id, version, file } of found) {
      const [read] = await this.readCatalogFiles(item_id, version, [file]);
      out.push({ item_id, version, text: Buffer.from(read!.content, "base64").toString("utf8") });
    }
    return out;
  }

  listTeamCatalogVersions(input: { team_id: string; kind: TeamCatalogKind; name: string; limit: number }): TeamCatalogVersionSummary[] {
    return this.requireTeamCatalogStore().listTeamCatalogVersions(input.team_id, input.kind, input.name, input.limit);
  }

  /** One version with its bytes. Versions are immutable, so the bytes never change after the version was written. */
  async getTeamCatalogVersion(input: { team_id: string; kind: TeamCatalogKind; name: string; version: number }): Promise<{
    version: TeamCatalogVersionSummary;
    files: Array<{ path: string; content: string; encoding: "base64"; size_bytes: number; is_executable: boolean }>;
  } | null> {
    const found = this.requireTeamCatalogStore().getTeamCatalogVersion(input.team_id, input.kind, input.name, input.version);
    if (!found) return null;
    const { files: metas, ...version } = found;
    return { version, files: await this.readCatalogFiles(found.item_id, found.version, metas) };
  }

  async recordLocalSkillUsage(input: {
    user_id: string;
    events: Array<Omit<LocalSkillUsageEventWrite, "used_at_ms" | "root_kind" | "relative_path" | "content_hash"> & {
      used_at_ms?: number;
      root_kind?: string | null;
      relative_path?: string | null;
      content_hash?: string | null;
      /** A team that the caller checked: the user is an active member of it. */
      team_id?: string | null;
      folder_hash?: string | null;
    }>;
  }, ownerOf: SkillOwnerLookup): Promise<{ recorded: number; duplicates: number; answers: Array<SkillSyncAnswer | null> }> {
    const store = asLocalSkillUsageStore(this.store);
    if (!store) throw new Error("LOCAL_SKILL_USAGE_UNSUPPORTED");
    const sync = asSkillSyncStore(this.store);
    // Owners are read before the insert: a failed read then stores nothing, and the plugin can send the
    // batch again. Nothing waits after this, so a stop cannot come between the read and the write of a binding.
    const owned = await ownedBy(ownerOf, input.user_id, input.events.flatMap((event) =>
      sync && event.team_id && event.folder_hash
        ? sync.findSyncedVersions({ team_id: event.team_id, folder_hash: event.folder_hash }).map((v) => v.skill_id)
        : []));
    const folderKey = (event: (typeof input.events)[number]) =>
      sync && event.team_id && event.folder_hash && event.root_kind && event.relative_path
        ? {
            team_id: event.team_id, user_id: input.user_id, machine_id: event.machine_id, harness: event.harness,
            root_kind: event.root_kind, relative_path: event.relative_path,
          }
        : null;
    // Only a content that a stop holds needs a search of the server's own skills. Undefined: it failed.
    const served = await Promise.all(input.events.map(async (event) => {
      const key = folderKey(event);
      if (!key) return null;
      try {
        return await findServedForStoppedUse(this, sync!, key, event.folder_hash!, event.skill_name);
      } catch (e) {
        obsLogger.warn("skill.usage.answer_failed", { team_id: key.team_id, error: (e as Error).name });
        return undefined;
      }
    }));
    const now = this.now();
    const saved = store.recordLocalSkillUsage({
      user_id: input.user_id,
      events: input.events.map((event) => ({
        event_id: event.event_id,
        machine_id: event.machine_id,
        harness: event.harness,
        source: event.source,
        skill_name: event.skill_name,
        root_kind: event.root_kind ?? null,
        relative_path: event.relative_path ?? null,
        content_hash: event.content_hash ?? null,
        used_at_ms: event.used_at_ms ?? now,
        team_id: event.team_id ?? null,
        agent_id: event.agent_id,
        turn_id: event.turn_id,
        call_id: event.call_id,
      })),
    });
    // Answered after the insert and for a duplicate too: a plugin that lost the reply sends the event again.
    const answers = input.events.map((event, i) => {
      const key = folderKey(event);
      const link = served[i];
      if (!key || link === undefined) return null;
      try {
        return answerSyncedFolder(sync!, key, event.folder_hash!, owned, link);
      } catch (e) {
        // The events are stored. A failed call would tell the plugin that nothing was.
        obsLogger.warn("skill.usage.answer_failed", { team_id: key.team_id, error: (e as Error).name });
        return null;
      }
    });
    return { ...saved, answers };
  }

  // ───────────────────────────────────────────────────────────────────
  //  Copies synced from a machine. Writes run one at a time: two sends of one content make one copy.
  // ───────────────────────────────────────────────────────────────────

  async receiveSyncedSkill(
    input: Omit<ReceiveSyncedSkillInput, "files"> & { files: TeamCatalogSourceFile[] },
    copies: SyncedCopyAssets,
  ): Promise<ReceiveSyncedSkillResult> {
    const store = this.requireSkillSyncStore();
    const files = await this.loadCatalogPackage("skill", { files: input.files });
    return this.serializeCatalogWrite(async () => {
      const owned = await copies.listOf(input.team_id, input.user_id);
      await this.sweepRemovedCopyFiles(store, input.team_id, owned.map((c) => c.skill_id));
      try {
        return await receiveSyncedFolder(this, store, { ...input, files }, copies.ownerOf);
      } catch (e) {
        if (e instanceof SkillSyncError) throw e;
        toCoreError(e);
      }
    });
  }

  /** The owner's merge of two machine lines into one new version. The caller checked the team membership. */
  async mergeSyncedSkill(
    input: Omit<MergeSyncedSkillInput, "files"> & { files: TeamCatalogSourceFile[] },
    copies: SyncedCopyAssets,
  ): Promise<{ skill_id: string; version: number }> {
    const store = this.requireSkillSyncStore();
    // Before the files are read, so that another caller learns nothing from a refusal of the package.
    await assertCopyOwner(store, input, copies.ownerOf);
    const files = await this.loadCatalogPackage("skill", { files: input.files });
    return this.serializeCatalogWrite(async () => {
      try {
        return await mergeSyncedCopy(this, store, { ...input, files }, copies);
      } catch (e) {
        if (e instanceof SkillSyncError) throw e;
        toCoreError(e);
      }
    });
  }

  reportUnsyncedSkill(input: Parameters<typeof reportUnsyncedFolder>[1]): Promise<void> {
    const store = this.requireSkillSyncStore();
    return this.serializeCatalogWrite(async () => reportUnsyncedFolder(store, input));
  }

  listSyncedSkills(
    input: { team_id: string; user_id: string },
    copies: SyncedCopyAssets,
    withSteps = false,
  ): Promise<SyncedSkillView[]> {
    const store = this.requireSkillSyncStore();
    if (!withSteps) return listSyncedSkills(this, store, input, copies);
    return listSyncedSkills(this, store, input, copies, async (version) =>
      (await this.versioning.hasFiles(version).catch(() => false))
      || this.serializeCatalogWrite(() => this.versioning.completeFiles(version)));
  }

  /** Removes the content of a synced copy and keeps the stop record. Safe to repeat. */
  stopSkillSync(input: { team_id: string; skill_id: string; admin_user_id: string }, copies: SyncedCopyAssets): Promise<void> {
    const store = this.requireSkillSyncStore();
    return this.serializeCatalogWrite(async () => {
      const ownerId = await copies.ownerOf(input.skill_id);
      const owned = ownerId ? await copies.listOf(input.team_id, ownerId) : [];
      const ids = owned.map((c) => c.skill_id);
      const asset = owned.find((c) => c.skill_id === input.skill_id);
      if (await assertRemovableCopy(this, store, input.team_id, input.skill_id, asset)) {
        await this.versioning.removeSyncedCopy(input.skill_id, input.team_id, () => store.removeSyncedSkill({
          team_id: input.team_id,
          skill_id: input.skill_id,
          // A copy with no asset has no owner: only the folders bound to it are then stopped.
          stop: { owner_user_id: ownerId ?? "", stopped_by: input.admin_user_id, stopped_at_ms: this.now() },
        }));
        ids.push(input.skill_id);
      }
      await this.sweepRemovedCopyFiles(store, input.team_id, ids);
    });
  }

  /** Throws when the skill is the shared third-party copy, which no route removes. */
  async assertDeletableSkill(
    input: { skill_id: string; team_id?: string },
    copiesOf: () => Promise<SyncedCopyAssets | undefined>,
  ): Promise<void> {
    const head = await this.store.getHead(input.skill_id, input.team_id);
    if (head?.origin !== SYNCED_ORIGIN) return;
    // A copy is made only through the metadata service, which holds the asset of the copy.
    const copies = await copiesOf();
    if (!copies) return;
    const ownerId = await copies.ownerOf(input.skill_id);
    const asset = ownerId ? (await copies.listOf(head.team_id!, ownerId)).find((c) => c.skill_id === input.skill_id) : undefined;
    await assertRemovableCopy(this, this.requireSkillSyncStore(), head.team_id!, input.skill_id, asset);
  }

  /** Removes the stop record, so that the next use sends the folder again. */
  allowSkillSync(input: { team_id: string; skill_id: string }): Promise<{ folders: number }> {
    const store = this.requireSkillSyncStore();
    return this.serializeCatalogWrite(async () => {
      // Before the record goes: it is what names the directories that still have to be removed.
      await this.sweepRemovedCopyFiles(store, input.team_id);
      return { folders: store.allowSyncedSkill(input.team_id, input.skill_id) };
    });
  }

  /**
   * Removes the files of copies whose rows are gone. A copy with a stop record is named by that record.
   * A copy with no folder is named only by its asset, so the asset goes after the files and a failure is tried again.
   */
  private async sweepRemovedCopyFiles(store: SkillSyncStore, teamId: string, assetIds: string[] = []): Promise<void> {
    const gone = new Set<string>();
    for (const id of assetIds) {
      // A person can make an asset row with a chosen id, but not with the prefix of a skill id.
      if (/^skl-[0-9A-Za-z]+$/.test(id) && !(await this.store.getHeadIncludingArchived(id))) gone.add(id);
    }
    for (const id of new Set([...gone, ...store.findSyncStops(teamId).map((stop) => stop.skill_id)])) {
      if (!(await this.versioning.removeSkillFiles(id)) || !gone.has(id)) continue;
      try { this.onSkillArchived?.({ skill_id: id, team_id: teamId }); }
      catch { /* swallow */ }
    }
  }

  private requireSkillSyncStore(): SkillSyncStore {
    const store = asSkillSyncStore(this.store);
    if (!store) throw new SkillSyncError("UNSUPPORTED", "skill sync requires the sqlite skill store");
    return store;
  }

  /** The team catalog of the store, or null when the store keeps none. */
  teamCatalogStore() {
    return asTeamCatalogStore(this.store);
  }

  listLocalSkillUsage(input: ListLocalSkillUsageInput): LocalSkillUsageRow[] {
    const store = asLocalSkillUsageStore(this.store);
    if (!store) throw new Error("LOCAL_SKILL_USAGE_UNSUPPORTED");
    return store.listLocalSkillUsage(input);
  }

  // ── Copies of a teammate's skill. The handlers check who the caller is and who shares a team. ──

  getTeamSkillEntry(inventoryId: number): TeamSkillEntry | null {
    return this.requireSkillCopyStore().getTeamSkillEntry(inventoryId);
  }

  listTeamSkillEntries(userIds: readonly string[]): TeamSkillEntry[] {
    return this.requireSkillCopyStore().listTeamSkillEntries(userIds);
  }

  requestSkillCopy(input: { source: TeamSkillEntry; requester_user_id: string; requester_machine_id: string }): SkillCopyRecord {
    const { source } = input;
    const now = this.now();
    return this.requireSkillCopyStore().insertSkillCopy({
      copy_id: `skcp-${randomBase62(12)}`,
      name: source.name,
      owner_user_id: source.user_id,
      owner_machine_id: source.machine_id,
      harness: source.harness,
      root_kind: source.root_kind,
      relative_path: source.relative_path,
      requested_hash: source.content_hash,
      requester_user_id: input.requester_user_id,
      requester_machine_id: input.requester_machine_id,
      status: "waiting",
      reason: null,
      sent_hash: null,
      files: [],
      created_at_ms: now,
      updated_at_ms: now,
    });
  }

  findSkillCopy(copyId: string): SkillCopyRecord | null {
    return this.requireSkillCopyStore().getSkillCopy(copyId);
  }

  async listSkillCopies(userId: string, machineId: string): Promise<SkillCopyRecord[]> {
    const store = this.requireSkillCopyStore();
    return this.serializeCatalogWrite(async () => {
      await this.sweepSkillCopies();
      return store.listSkillCopiesForMachine(userId, machineId, this.now() - SKILL_COPY_CLOSED_LIST_MS);
    });
  }

  /**
   * Store the owner's files (`ready`) or the reason there are none (`failed`). The state check, the byte
   * write and the row write run under one lock, so a second send never touches the bytes of the first.
   */
  async sendSkillCopy(input: {
    copy_id: string;
    files?: TeamCatalogSourceFile[];
    reason?: SkillCopySendReason;
  }): Promise<SkillCopyRecord> {
    const store = this.requireSkillCopyStore();
    const files = input.files ? await this.loadCatalogPackage("skill", { files: input.files }) : null;
    if (files?.some((file) => isSecretSkillFile(file.path))) {
      throw new TeamCatalogError("INVALID", "package holds a secret file");
    }
    const target: SkillCopyStatus = files ? "ready" : "failed";
    const reason = files ? null : input.reason!;
    return this.serializeCatalogWrite(async () => {
      await this.sweepSkillCopies();
      const copy = this.requireSkillCopy(input.copy_id);
      if (copy.status !== "waiting") {
        // A repeat of the same result is a success and writes nothing.
        if (copy.status === target && copy.reason === reason) return copy;
        throw new SkillCopyError("STATE_INVALID", `skill copy is ${copy.status}`, copy.status);
      }
      // A send that stopped after some writes left bytes that no manifest lists: a failed copy drops them too.
      if (!files) await this.removeCatalogVersion(copy.copy_id, 1);
      const metas = files ? await this.writeCatalogVersion(copy.copy_id, 1, files) : [];
      const skillMd = files?.find((file) => file.path === "SKILL.md");
      const moved = store.updateSkillCopy(copy.copy_id, ["waiting"], {
        status: target,
        reason,
        ...(skillMd ? { sent_hash: createHash("sha256").update(skillMd.bytes).digest("hex"), files: metas } : {}),
        updated_at_ms: this.now(),
      });
      if (!moved) throw new SkillCopyError("STATE_INVALID", "skill copy changed", this.requireSkillCopy(copy.copy_id).status);
      return this.requireSkillCopy(copy.copy_id);
    });
  }

  async getSkillCopyFiles(copyId: string) {
    this.requireSkillCopyStore();
    return this.serializeCatalogWrite(async () => {
      await this.sweepSkillCopies();
      const copy = this.requireSkillCopy(copyId);
      if (copy.status !== "ready") {
        throw new SkillCopyError("STATE_INVALID", `skill copy is ${copy.status}`, copy.status);
      }
      return { copy, files: await this.readCatalogFiles(copy.copy_id, 1, copy.files) };
    });
  }

  async closeSkillCopy(input: { copy_id: string; result: SkillCopyCloseResult; reason?: string }): Promise<SkillCopyRecord> {
    const store = this.requireSkillCopyStore();
    return this.serializeCatalogWrite(async () => {
      await this.sweepSkillCopies();
      const copy = this.requireSkillCopy(input.copy_id);
      if (copy.status === input.result) return copy;
      const from = skillCopyCloseSources(input.result);
      const moved = from.includes(copy.status) && store.updateSkillCopy(copy.copy_id, from, {
        status: input.result,
        reason: input.reason ?? null,
        updated_at_ms: this.now(),
      });
      if (!moved) throw new SkillCopyError("STATE_INVALID", `skill copy is ${copy.status}`, copy.status);
      await this.removeSkillCopyBytes(copy.copy_id);
      return this.requireSkillCopy(copy.copy_id);
    });
  }

  /** Ends copies that waited too long to be taken, and drops the bytes of every copy that is no longer `ready`. */
  private async sweepSkillCopies(): Promise<void> {
    const store = this.requireSkillCopyStore();
    const now = this.now();
    store.expireReadySkillCopies(now - SKILL_COPY_READY_TTL_MS, now);
    for (const copy of store.listEndedSkillCopiesWithFiles()) await this.removeSkillCopyBytes(copy.copy_id);
  }

  private async removeSkillCopyBytes(copyId: string): Promise<void> {
    await this.removeCatalogVersion(copyId, 1);
    // A delete that failed keeps the manifest, so the next sweep tries again.
    if ((await this.resources.listResources(copyId, 1)).length > 0) return;
    this.requireSkillCopyStore().clearSkillCopyFiles(copyId);
  }

  private requireSkillCopy(copyId: string): SkillCopyRecord {
    const copy = this.requireSkillCopyStore().getSkillCopy(copyId);
    if (!copy) throw new SkillCopyError("NOT_FOUND", "skill copy not found");
    return copy;
  }

  private requireSkillCopyStore() {
    const store = asSkillCopyStore(this.store);
    if (!store) throw new SkillCopyError("UNSUPPORTED", "skill copy requires the sqlite skill store");
    return store;
  }

  private requireTeamCatalogStore() {
    const store = asTeamCatalogStore(this.store);
    if (!store) throw new TeamCatalogError("UNSUPPORTED", "team catalog requires the sqlite skill store");
    return store;
  }

  private async removeTeamCatalogBytes(record: TeamCatalogRecord): Promise<void> {
    for (let version = 1; version <= record.version; version += 1) {
      const paths = new Set(version === record.version ? record.files.map(teamCatalogStorageKey) : []);
      try {
        for (const entry of await this.resources.listResources(record.item_id, version)) paths.add(entry.path);
      } catch {
        /* The current manifest is enough when listing the version fails. */
      }
      for (const path of paths) {
        try {
          await this.resources.removeResource(record.item_id, version, path);
        } catch {
          /* Deleting the row already succeeded. A leftover byte is reported by the caller only if this throws. */
        }
      }
    }
  }

  private assertVersionNotExpired(skill: Skill, headVersion: number): void {
    if (!this.isVersionExpired(skill)) return;
    const ageDays = ((this.now() - skill.created_at_ms) / 86400000).toFixed(1);
    const ttlDays = this.versionTtlSeconds / 86400;
    throw new SkillCoreError(
      "SKILL_VERSION_EXPIRED",
      `Skill '${skill.name}' version v${skill.version} has expired ` +
      `(created ${ageDays} days ago, TTL is ${ttlDays} days). ` +
      `Please use the latest version v${headVersion}.`,
    );
  }
}

// ═════════════════════════════════════════════════════════════════════
//  内部小工具
// ═════════════════════════════════════════════════════════════════════

function assertOwnerWrap(head: Skill, agentId: string, teamId?: string): void {
  try { assertOwner(head, agentId, teamId); }
  catch (e) {
    if (e instanceof SkillPermissionError) throw new SkillCoreError(e.code as SkillCoreErrorCode, e.message);
    throw e;
  }
}

function assertTeamMatchWrap(row: Skill | null, teamId: string): asserts row is Skill {
  try { assertTeamMatch(row, teamId); }
  catch (e) {
    if (e instanceof SkillPermissionError) throw new SkillCoreError(e.code as SkillCoreErrorCode, e.message);
    throw e;
  }
}

function assertVersionFreshWrap(head: Skill, expected: number): void {
  try { assertVersionFresh(head, expected); }
  catch (e) {
    if (e instanceof SkillPermissionError) throw new SkillCoreError(e.code as SkillCoreErrorCode, e.message);
    throw e;
  }
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let idx = 0;
  while ((idx = haystack.indexOf(needle, idx)) !== -1) {
    count++;
    idx += needle.length;
  }
  return count;
}

function splitJoin(s: string, find: string, replace: string): string {
  return s.split(find).join(replace);
}

function notPending(request: TeamCatalogRequestRecord): TeamCatalogError {
  return new TeamCatalogError("REQUEST_NOT_PENDING", `request ${request.request_id} is ${request.status}`, {
    request: teamCatalogRequestSummary(request),
  });
}

// ═════════════════════════════════════════════════════════════════════
//  zip 打包
// ═════════════════════════════════════════════════════════════════════

function buildZip(
  name: string,
  skillMdContent: string,
  resources: Array<{ path: string; content: string; encoding: "base64"; is_executable: boolean }>,
): Buffer {
  const files: Record<string, [Uint8Array, { level?: number; mtime?: Date; mode?: number }?]> = {};

  // 1. SKILL.md
  files[`${name}/SKILL.md`] = [strToU8(skillMdContent)];

  // 2. 资源文件（直接放在 name/ 下，与导入源目录结构一致）
  for (const r of resources) {
    const key = `${name}/${r.path}`;
    const buf = r.encoding === "base64"
      ? Uint8Array.from(Buffer.from(r.content, "base64"))
      : strToU8(r.content);
    files[key] = [buf, {
      mode: r.is_executable ? 0o755 : 0o644,
    }];
  }

  // fflate 的 Zippable 类型对 value 的约束与我们的 Record 不完全一致，
  // 但运行时完全兼容（Uint8Array + opts tuple 就是合法的 ZippableFile）。
  const zipped = zipSync(files as unknown as Parameters<typeof zipSync>[0]);
  return Buffer.from(zipped);
}

function staleBase(currentVersion: number, baseVersion: number): TeamCatalogError {
  return new TeamCatalogError(
    "STALE",
    `catalog item is at v${currentVersion}, the package was based on v${baseVersion}`,
    { current_version: currentVersion },
  );
}

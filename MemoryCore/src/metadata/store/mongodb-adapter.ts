/**
 * MongoDB 实现的 IMetadataStore。
 *
 * 对应设计文档 §6.1 / §6.4（MongoDB 事务处理）。
 * 复合写入（createTeam + admin、createTask + linkAgents、setAgentFixedAssets 全量替换、
 * deleteAssets 级联）使用 multi-document transaction（需副本集）保证原子性。
 *
 * 集合命名与 SQLite 表对齐（meta_*）。读操作统一投影掉 `_id`。
 */

import { errorLogText, redactLogText } from "../../utils/redact-log-text.js";
import type {
  AnyBulkWriteOperation,
  MongoClient,
  Db,
  Collection,
  ClientSession,
  Document,
} from "mongodb";
import { mapTeamMemberWithProfile } from "./team-member-view.js";
import { randomUUID } from "node:crypto";
import { generateId, generateRelationId, ID_PREFIX } from "../utils/id-generator.js";
import { buildSessionUpsertedPayload } from "../webhook/session-event.js";
import {
  isMongoRelationIdCollision,
  runWithGeneratedRelationId,
  RELATION_ID_RETRY_LIMIT,
} from "./relation-id-insert.js";
import { generateUserKey } from "../utils/crypto.js";
import { isUserKeyExpired } from "../utils/user-key.js";
import type {
  UserEntity,
  UserKeyEntity,
  TeamEntity,
  TeamMemberEntity,
  TeamMemberView,
  AgentEntity,
  TaskEntity,
  TaskAgentEntity,
  ParticipationLogEntity,
  AppendParticipationLogInput,
  ParticipationLogFilter,
  AssetEntity,
  FixedAssetBindingEntity,
  AclEntity,
  CreateUserInput,
  CreateUserKeyInput,
  CreateTeamInput,
  AddTeamMemberInput,
  TeamRole,
  CreateAgentInput,
  CreateTaskInput,
  UpsertTaskInput,
  UpsertTaskResult,
  WebhookRecord,
  TeamLangfuseEntity,
  UpsertTeamLangfuseInput,
  TeamSkillAnalysisEntity,
  UpsertTeamSkillAnalysisInput,
  TeamMemoryExtractionEntity,
  UpsertTeamMemoryExtractionInput,
  TaskSessionEntity,
  WebhookOutboxRow,
  ClaimedOutboxRow,
  BindSessionInput,
  BindSessionResult,
  UpdateSessionInput,
  UpdateSessionResult,
  RegisterWebhookInput,
  RegisterWebhookResult,
  CreateAssetInput,
  FixedAssetBindingInput,
  GrantAclInput,
  AgentFilter,
  TaskFilter,
  AssetFilter,
  BatchDeleteResult,
  DeleteTeamsResult,
  ListPage,
  PaginationParams,
  InstanceUserListFilter,
  AgentFixedAssetCountRow,
  AssetType,
  ConfigParamEntity,
  UpsertConfigParamInput,
  ListConfigParamsFilter,
  UserSessionDefaultEntity,
  UpsertUserSessionDefaultInput,
  DeviceSetupEntity,
  DecisionRecord,
  ListDecisionRecordsQuery,
  UpsertDeviceSetupInput,
  InstanceUpstreamConfigEntity,
  SourceModelEntry,
  InstanceUpstreamConfigFilter,
  CreateInstanceUpstreamGroupInput,
  UpdateInstanceUpstreamGroupInput,
  SourceModelsPatch,
  ToggleInstanceUpstreamGroupInput,
  DeleteInstanceUpstreamGroupInput,
  MoveAgentBetweenUpstreamGroupsInput,
  MoveAgentBetweenUpstreamGroupsResult,
  SupportedAgent,
  GroupType,
  UpstreamMode,
  SubscriptionAccountEntity,
  SubscriptionAccountStatus,
  SubscriptionAccountUsage,
  SubscriptionProvider,
  UpsertSubscriptionAccountInput,
  UpsertSubscriptionAccountResult,
  UpdateSubscriptionAccountPatch,
} from "../types.js";
import {
  DEFAULT_GROUP_NAME,
  EMBEDDING_GROUP_NAME,
  InstanceUpstreamWriteConflictError,
  nextSwitchPeriods,
  readTeamSkillAnalysis,
  SINGLETON_EXISTS_REASON,
  SubscriptionAccountWriteConflictError,
} from "../types.js";
import { DEFAULT_PAGINATION } from "../pagination.js";
import { buildChatMemoryAssetId } from "../utils/chat-memory-asset.js";
import { DuplicateUserKeyError } from "./interface.js";
import { parseStoredPlan, planLabelMigration } from "./account-plan-codec.js";
import { parseStoredResetCredits } from "./reset-credits-codec.js";
import {
  DEFAULT_ACCOUNT_THRESHOLD_PCT,
  DEFAULT_ACCOUNT_USER_LIMIT_PCT,
  INSTANCE_UPSTREAM_SCOPE,
  defaultTeamSearchNames,
  logSubscriptionPoolTeamBackfill,
  parseStoredThresholdPct,
  pickDefaultTeam,
  sameUpstreamScope,
  upstreamGroupScope,
  type PoolTeamBackfillOutcome,
  type UpstreamGroupScope,
} from "./pool-team-scope.js";

function nowIso(): string {
  return new Date().toISOString();
}

const PK_RETRY_LIMIT = 3;

/** Returns true if the error is a MongoDB E11000 duplicate key on a primary key (xxx_id) field. */
function isPkCollision(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const e = err as { code?: number; keyPattern?: Record<string, unknown> };
  if (e.code !== 11000) return false;
  const keys = e.keyPattern ? Object.keys(e.keyPattern) : [];
  return keys.some((k) => k.endsWith("_id") && k !== "_id");
}

function isStorePkCollision(err: unknown): boolean {
  return isPkCollision(err) || isMongoRelationIdCollision(err);
}

const SUBSCRIPTION_ACCOUNT_COLLECTION = "meta_upstream_subscription_account";

/** Returns true if the error is an E11000 duplicate key on an index that has all the given fields. */
function isDuplicateOnFields(err: unknown, fields: string[]): boolean {
  if (typeof err !== "object" || err === null) return false;
  const e = err as { code?: number; keyPattern?: Record<string, unknown> };
  if (e.code !== 11000 || !e.keyPattern) return false;
  const keys = Object.keys(e.keyPattern);
  return fields.length === keys.length && fields.every((f) => keys.includes(f));
}

/** E11000 on meta_user_keys.key_value (调用方显式指定 default_key_value 时并发命中)。 */
function isUserKeyValueCollision(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const e = err as { code?: number; keyPattern?: Record<string, unknown> };
  return e.code === 11000 && !!e.keyPattern && "key_value" in e.keyPattern;
}

const PROJECT_NO_ID = { projection: { _id: 0 } } as const;

/** Documents written before the source key existed have no such field. */
function mapTaskDoc(d: Document): TaskEntity {
  const task = d as TaskEntity;
  return { ...task, source_key: task.source_key ?? null };
}

export interface MongoMetadataStoreOptions {
  /** 是否启用多文档事务（需副本集）。默认 true。 */
  useTransactions?: boolean;
  /** false 时 close() 不关闭 client（MetadataStorePool 共享连接）。 */
  ownsClient?: boolean;
  /**
   * Name of the team that gets the pool groups without a team at start
   * (env TDAI_METADATA_DEFAULT_TEAM_NAME). Unset: the team named `default`, else `default-team`.
   */
  defaultTeamName?: string;
}

export class MongoMetadataStore implements IMetadataStore {
  private readonly client: MongoClient;
  private readonly db: Db;
  private readonly useTransactions: boolean;
  private readonly ownsClient: boolean;
  private readonly defaultTeamName: string | undefined;
  /**
   * v1→v2 legacy sweep 一次性标记。true 表示本进程已在 list 路径上做过 index/文档
   * 清理,后续 list 直接跳过 —— sweep 是历史迁移动作 (dropIndex + deleteMany),
   * 数据面已在 v2 后就永远不会再回退,不需要每次 list 都跑一遍 (每次要 2 次
   * Mongo 网络往返,是 400ms 稳态延迟的主贡献者)。进程重启会再跑一次做兜底。
   */
  private legacyV1Swept = false;
  /**
   * v1 user_key 迁移一次性标记(与 legacyV1Swept 同套路)。init() 每次都跑
   * `find(all users)` + 逐个 `findOne(user_key)`,存量实例首次冷启动 ~1s,
   * 老实例更贵(要拉全部 users)。也是历史迁移动作,首次 init 跑完就 mark。
   */
  private legacyUserKeysMigrated = false;

  constructor(client: MongoClient, dbName: string, opts: MongoMetadataStoreOptions = {}) {
    this.client = client;
    this.db = client.db(dbName);
    this.useTransactions = opts.useTransactions ?? true;
    this.ownsClient = opts.ownsClient ?? true;
    this.defaultTeamName = opts.defaultTeamName;
    if (!this.useTransactions) {
      console.warn(
        "[META-STORE] WARNING: MongoDB transactions disabled (useTransactions=false). " +
        "Composite writes (createTeam, createTask+linkAgents, setFixedAssets) will NOT be atomic. " +
        "Production deployments MUST use a replica set with transactions enabled.",
      );
    }
  }

  private col<T extends Document = Document>(name: string): Collection<T> {
    return this.db.collection<T>(name);
  }

  private async paginatedFind<T>(
    col: string,
    filter: Document,
    pagination: PaginationParams | null | undefined,
    sort: Document,
    mapper: (doc: Document) => T,
  ): Promise<ListPage<T>> {
    const c = this.col(col);
    const total = await c.countDocuments(filter);
    const p = pagination ?? DEFAULT_PAGINATION;
    let cursor = c.find(filter, PROJECT_NO_ID).sort(sort).skip(p.offset).limit(p.limit);
    const docs = await cursor.toArray();
    return { items: docs.map(mapper), total };
  }

  private async paginatedJoin<T>(
    fromCol: string,
    match: Document,
    lookupFrom: string,
    localField: string,
    foreignField: string,
    sort: Document,
    pagination: PaginationParams | null | undefined,
    joinedMatch?: Document,
  ): Promise<ListPage<T>> {
    const base: Document[] = [
      { $match: match },
      { $lookup: { from: lookupFrom, localField, foreignField, as: "_joined" } },
      { $unwind: "$_joined" },
      { $replaceRoot: { newRoot: "$_joined" } },
      { $project: { _id: 0 } },
    ];
    if (joinedMatch && Object.keys(joinedMatch).length > 0) {
      base.push({ $match: joinedMatch });
    }
    const c = this.col(fromCol);
    const countResult = await c.aggregate([...base, { $count: "total" }]).toArray();
    const total = (countResult[0] as { total?: number })?.total ?? 0;
    const p = pagination ?? DEFAULT_PAGINATION;
    const pipeline: Document[] = [...base, { $sort: sort }, { $skip: p.offset }, { $limit: p.limit }];
    const docs = await c.aggregate(pipeline).toArray();
    return { items: docs as T[], total };
  }

  async init(): Promise<void> {
    // These steps change data or drop an index, so they run before the parallel index block.
    await this.migrateSubscriptionPoolTeam();
    await this.migrateSubscriptionAccountPlanLabels();
    await this.seedTaskSessionBinds();

    // 25 个 ensureIndex 全部并行:createIndex 幂等,不同 collection/index 互不冲突,
    // 服务器侧原来就是各自 create,唯一开销是 RTT。串行 25 × ~70ms ≈ 1.8s,
    // 并行 max(独立 RTT) ≈ 100~300ms(空库首建更贵些)。
    await Promise.all([
      // ── meta_users ──
      this.ensureIndex("meta_users", { user_id: 1 }, { unique: true }),
      this.ensureIndex("meta_users",
        { user_type: 1 },
        { unique: true, partialFilterExpression: { user_type: "system_admin" } },
      ),
      this.ensureIndex("meta_users", { auth_provider: 1, username: 1 }),
      this.ensureIndex("meta_users",
        { auth_provider: 1, external_id: 1 },
        { sparse: true },
      ),
      this.ensureIndex("meta_users", { email: 1 }, { sparse: true }),
      this.ensureIndex("meta_users", { created_at: -1 }),

      // ── meta_user_keys ──
      this.ensureIndex("meta_user_keys", { key_id: 1 }, { unique: true }),
      this.ensureIndex("meta_user_keys", { key_value: 1 }, { unique: true }),
      this.ensureIndex("meta_user_keys", { user_id: 1, status: 1 }),
      this.ensureIndex("meta_user_keys", { user_id: 1, created_at: -1 }),

      // ── meta_teams ──
      this.ensureIndex("meta_teams", { team_id: 1 }, { unique: true }),
      this.ensureIndex("meta_teams", { created_at: -1 }),

      // ── meta_team_members ──
      this.ensureIndex("meta_team_members", { team_id: 1, user_id: 1 }, { unique: true }),
      this.ensureIndex("meta_team_members", { team_id: 1, status: 1, joined_at: -1 }),
      this.ensureIndex("meta_team_members", { user_id: 1, status: 1 }),

      // ── meta_agents ──
      this.ensureIndex("meta_agents", { agent_id: 1 }, { unique: true }),
      this.ensureIndex("meta_agents", { team_id: 1, status: 1, created_at: -1 }),
      this.ensureIndex("meta_agents", { owner_user_id: 1, status: 1, created_at: -1 }),

      // ── meta_tasks ──
      this.ensureIndex("meta_tasks", { task_id: 1 }, { unique: true }),
      this.ensureIndex("meta_tasks", { team_id: 1, status: 1, created_at: -1 }),
      this.ensureIndex("meta_tasks", { creator_user_id: 1, status: 1, created_at: -1 }),
      this.ensureIndex("meta_tasks", { team_id: 1, source_key: 1 }),

      // ── meta_task_sessions ──
      this.ensureIndex("meta_task_sessions", { session_id: 1 }, { unique: true }),
      this.ensureIndex("meta_task_sessions", { task_id: 1, started_at: -1 }),
      this.ensureIndex("meta_task_sessions", { team_id: 1, updated_at: -1 }),
      this.ensureIndex("meta_task_session_binds", { session_id: 1, user_id: 1, bound_from: 1 }),

      // ── meta_team_langfuse ──
      this.ensureIndex("meta_team_langfuse", { team_id: 1 }, { unique: true }),

      // ── meta_team_skill_analysis ──
      this.ensureIndex("meta_team_skill_analysis", { team_id: 1 }, { unique: true }),
      this.ensureIndex("meta_team_memory_extraction", { team_id: 1 }, { unique: true }),

      // ── meta_webhook_outbox ──
      this.ensureIndex("meta_webhook_outbox", { id: 1 }, { unique: true }),
      this.ensureIndex("meta_webhook_outbox", { webhook_id: 1, session_id: 1 }, { unique: true }),
      this.ensureIndex("meta_webhook_outbox", { status: 1, next_attempt_at: 1 }),

      // ── meta_webhooks ──
      this.ensureIndex("meta_webhooks", { webhook_id: 1 }, { unique: true }),
      this.ensureIndex("meta_webhooks", { plane_host: 1, workspace_slug: 1 }, { unique: true }),
      this.ensureIndex("meta_webhooks", { team_id: 1 }, { unique: true }),

      // ── meta_task_agents ──
      this.ensureIndex("meta_task_agents", { task_id: 1, agent_id: 1 }, { unique: true }),
      this.ensureIndex("meta_task_agents", { task_id: 1, status: 1, created_at: -1 }),

      // ── meta_participation_logs ──
      this.ensureIndex("meta_participation_logs", { team_id: 1, created_at: -1 }, { name: "ix_pl_team_created" }),
      this.ensureIndex(
        "meta_participation_logs",
        { team_id: 1, task_id: 1, agent_id: 1, created_at: -1 },
        { name: "ix_pl_team_task_agent_created" },
      ),
      this.ensureIndex(
        "meta_participation_logs",
        { team_id: 1, user_id: 1, created_at: -1 },
        { name: "ix_pl_team_user_created" },
      ),
      this.ensureIndex(
        "meta_participation_logs",
        { team_id: 1, task_id: 1, agent_id: 1, user_id: 1, created_at: -1 },
        { name: "ix_pl_team_dims_created" },
      ),

      // ── meta_assets ──
      this.ensureIndex("meta_assets", { asset_id: 1 }, { unique: true }),
      this.ensureIndex("meta_assets", { team_id: 1, status: 1, created_at: -1 }),

      // ── meta_agent_fixed_assets ──
      this.ensureIndex("meta_agent_fixed_assets", { agent_id: 1, asset_id: 1 }, { unique: true }),
      this.ensureIndex("meta_agent_fixed_assets", { agent_id: 1, priority: -1, created_at: -1 }),

      // ── meta_asset_acl ──
      this.ensureIndex("meta_asset_acl",
        { asset_id: 1, subject_type: 1, subject_id: 1, permission: 1 },
        { unique: true },
      ),
      this.ensureIndex("meta_asset_acl", { id: 1 }, { unique: true }),
      this.ensureIndex("meta_asset_acl", { asset_id: 1, created_at: -1 }),
      this.ensureIndex("meta_asset_acl", { subject_type: 1, subject_id: 1, created_at: -1 }),

      // ── meta_config_params ──
      this.ensureIndex("meta_config_params",
        { scope: 1, user_id: 1, module: 1, param_name: 1 },
        { unique: true },
      ),
      this.ensureIndex("meta_config_params", { module: 1 }),
      this.ensureIndex("meta_config_params",
        { user_id: 1, module: 1 },
        { partialFilterExpression: { scope: "user" } },
      ),

      // ── meta_user_session_defaults (v3.3) ──
      // user_id 是 PK (unique); task_id 存 "default" 字面量或真实 id (非空),
      // 用普通索引即可(不需 sparse)。
      this.ensureIndex("meta_user_session_defaults",
        { user_id: 1 }, { unique: true }),
      this.ensureIndex("meta_user_session_defaults", { team_id: 1 }),
      this.ensureIndex("meta_user_session_defaults", { agent_id: 1 }),
      this.ensureIndex("meta_user_session_defaults", { task_id: 1 }),

      // ── meta_device_setups ──
      // The unique key matches the SQLite primary key. The second index serves
      // the list query (one user, newest last_seen_at first).
      this.ensureIndex("meta_device_setups",
        { user_id: 1, device_id: 1, client: 1 }, { unique: true }),
      this.ensureIndex("meta_device_setups", { user_id: 1, last_seen_at: -1 }),

      this.ensureIndex("meta_decision_records", { record_id: 1 }, { unique: true }),
      this.ensureIndex("meta_decision_records", { feature: 1, created_at: -1 }),

      // ── meta_instance_upstream_config (v2 模型组) ──
      this.ensureIndex("meta_instance_upstream_config",
        { group_id: 1 },
        { unique: true },
      ),
      // 单例约束:default / extraction 每实例最多 1 行。
      // ⚠️ MongoDB partial index filter 只支持 equality/$exists/$gt/$gte/$lt/$lte/$type/$and
      // (顶层),**不支持 `$in`**。之前用 `partialFilterExpression: {group_type: {$in: [...]}}`
      // 会被 mongo 抛 code=67 "unsupported expression",ensureIndex 里 console.warn 静默吞,
      // 结果实际上根本没这个 unique index → default 并发 seed 会插出 2 行(mem-orooh93g
      // 现场实证)。改成两个独立 partial index,filter 用 equality。
      // 显式 name 避免同 spec 撞名。
      this.ensureIndex("meta_instance_upstream_config",
        { group_type: 1 },
        { unique: true, partialFilterExpression: { group_type: "default" }, name: "ux_group_type_default" },
      ),
      this.ensureIndex("meta_instance_upstream_config",
        { group_type: 1 },
        { unique: true, partialFilterExpression: { group_type: "extraction" }, name: "ux_group_type_extraction" },
      ),
      this.ensureIndex("meta_instance_upstream_config",
        { group_type: 1 },
        { unique: true, partialFilterExpression: { group_type: "embedding" }, name: "ux_group_type_embedding" },
      ),
      this.ensureIndex("meta_instance_upstream_config",
        { group_type: 1 },
        { unique: true, partialFilterExpression: { group_type: "decision" }, name: "ux_group_type_decision" },
      ),

      // A source name is unique among the groups of one team_id that have one. The filter uses
      // $gt because a partial index does not support $ne. The index has a new name: an index with
      // the old name and other keys fails with an options conflict.
      this.ensureIndex("meta_instance_upstream_config",
        { team_id: 1, source_name: 1 },
        { unique: true, partialFilterExpression: { source_name: { $gt: "" } }, name: "ux_team_source_name" },
      ),

      // ── meta_upstream_subscription_account ──
      // The two compound unique indexes keep the provider identity and the display name
      // unique inside one group.
      this.ensureIndex(SUBSCRIPTION_ACCOUNT_COLLECTION, { account_id: 1 }, { unique: true }),
      this.ensureIndex(SUBSCRIPTION_ACCOUNT_COLLECTION, { group_id: 1 }),
      this.ensureIndex(SUBSCRIPTION_ACCOUNT_COLLECTION,
        { group_id: 1, provider_account_id: 1 },
        { unique: true },
      ),
      this.ensureIndex(SUBSCRIPTION_ACCOUNT_COLLECTION,
        { group_id: 1, display_name: 1 },
        { unique: true },
      ),
    ]);

    await this.migrateLegacyUserKeys();
  }

  /**
   * Earlier builds put the plan into the account label and into the name the label gave. This step
   * removes that suffix and keeps the plan in `plan` (rules: `planLabelMigration`). It runs on each
   * start and changes nothing once every row is done.
   */
  private async migrateSubscriptionAccountPlanLabels(): Promise<void> {
    const docs = await this.col(SUBSCRIPTION_ACCOUNT_COLLECTION)
      .find({}, { projection: { _id: 0, account_id: 1, group_id: 1, provider: 1, display_name: 1, account_label: 1, plan: 1, created_at: 1 } })
      .sort({ created_at: 1, account_id: 1 })
      .toArray();
    const changes = planLabelMigration(docs.map((doc) => ({
      account_id: String(doc.account_id),
      group_id: String(doc.group_id),
      provider: String(doc.provider),
      display_name: String(doc.display_name),
      account_label: String(doc.account_label ?? ""),
      plan: parseStoredPlan(doc.plan),
    })));
    for (const change of changes) {
      const set: Document = { account_label: change.account_label };
      if (change.display_name !== undefined) set.display_name = change.display_name;
      if (change.plan) set.plan = change.plan;
      await this.col(SUBSCRIPTION_ACCOUNT_COLLECTION).updateOne({ account_id: change.account_id } as Document, { $set: set });
    }
  }

  /**
   * Bring the pool data up to date for team-scoped pools. Each step is idempotent and runs on
   * each start:
   *   1. a group without the `team_id` field gets `''`;
   *   2. an account without `threshold_pct` gets the global value (else 95). Only accounts made
   *      before the field existed lack it, because every insert writes it;
   *   3. the old index on the source name alone is dropped: pool groups of two teams use the
   *      same fixed source names;
   *   4. the pool groups without a team go to the default team (see backfillSubscriptionPoolTeam).
   */
  private async migrateSubscriptionPoolTeam(): Promise<void> {
    await this.col("meta_instance_upstream_config").updateMany(
      { team_id: { $exists: false } } as Document,
      { $set: { team_id: "" } },
    );
    const globalThreshold = await this.getConfigParam("global", null, "subscription_pool", "threshold_pct");
    await this.col(SUBSCRIPTION_ACCOUNT_COLLECTION).updateMany(
      { threshold_pct: { $exists: false } } as Document,
      { $set: { threshold_pct: parseStoredThresholdPct(globalThreshold?.param_value) } },
    );
    try {
      await this.col("meta_instance_upstream_config").dropIndex("ux_source_name");
    } catch (err) {
      const code = (err as { code?: number })?.code;
      // 27 = IndexNotFound, 26 = NamespaceNotFound (a new database has no collection yet).
      if (code !== 27 && code !== 26) {
        // Same rule as ensureIndex: the start continues, but the line tells why a second team
        // cannot use a fixed pool source name while the old index stays.
        console.error(
          `[mongodb-adapter] dropIndex ux_source_name failed (code=${code}): ${errorLogText(err)}`,
        );
      }
    }
    await this.backfillSubscriptionPoolTeam();
  }

  /**
   * Give the pool groups without a team to the default team. Same rule as the SQLite store:
   * first each pooled agent that is in no instance group goes back to the default group (always),
   * then the default team is found by name; when there is not exactly one, the groups stay
   * without a team and an error line gives the candidate team ids.
   */
  private async backfillSubscriptionPoolTeam(): Promise<void> {
    const cfg = this.col("meta_instance_upstream_config");
    const outcome = await this.withTx(async (session): Promise<PoolTeamBackfillOutcome> => {
      const now = nowIso();
      const restored = await this.restorePooledAgentsToDefaultGroup(now, session);
      const unassigned = await cfg.countDocuments(
        { mode: "subscription_pool", team_id: "" } as Document,
        { session },
      );
      if (unassigned === 0) return { restored, unassigned, pick: null, assigned: 0, sourceClash: false };

      const candidates = [];
      for (const name of defaultTeamSearchNames(this.defaultTeamName)) {
        const teams = await this.col("meta_teams")
          .find({ name, status: "active" } as Document, { projection: { _id: 0, team_id: 1 }, session })
          .toArray();
        candidates.push({ name, team_ids: teams.map((t) => String((t as Document).team_id)) });
      }
      const pick = pickDefaultTeam(candidates);
      if (pick.status !== "found") return { restored, unassigned, pick, assigned: 0, sourceClash: false };

      // A clash on the team source name index would stop the update half way; leave the groups instead.
      const names = (await cfg
        .find({ mode: "subscription_pool", team_id: "", source_name: { $gt: "" } } as Document, {
          projection: { _id: 0, source_name: 1 },
          session,
        })
        .toArray()).map((d) => String((d as Document).source_name));
      if (names.length > 0) {
        const clash = await cfg.findOne(
          { team_id: pick.team_id, source_name: { $in: names } } as Document,
          { projection: { _id: 1 }, session },
        );
        if (clash) return { restored, unassigned, pick, assigned: 0, sourceClash: true };
      }

      const result = await cfg.updateMany(
        { mode: "subscription_pool", team_id: "" } as Document,
        { $set: { team_id: pick.team_id, updated_at: now }, $inc: { version: 1 } },
        { session },
      );
      return { restored, unassigned, pick, assigned: result.modifiedCount ?? 0, sourceClash: false };
    });
    logSubscriptionPoolTeamBackfill(outcome);
  }

  /** Add to the default group each pooled agent that no instance group holds. Returns those agents. */
  private async restorePooledAgentsToDefaultGroup(now: string, session?: ClientSession): Promise<string[]> {
    const cfg = this.col("meta_instance_upstream_config");
    const defaultDoc = await cfg.findOne(
      { group_type: "default" } as Document,
      { projection: { _id: 0, group_id: 1 }, session },
    );
    if (!defaultDoc) return [];
    const homed = new Set<string>();
    const homes = await cfg
      .find(
        { group_type: { $in: ["default", "custom"] }, mode: { $ne: "subscription_pool" } } as Document,
        { projection: { _id: 0, agents: 1 }, session },
      )
      .toArray();
    for (const d of homes) {
      for (const a of Array.isArray((d as Document).agents) ? ((d as Document).agents as string[]) : []) homed.add(a);
    }
    const missing: string[] = [];
    const pools = await cfg
      .find({ mode: "subscription_pool" } as Document, { projection: { _id: 0, agents: 1 }, session })
      .sort({ id: 1 })
      .toArray();
    for (const d of pools) {
      for (const a of Array.isArray((d as Document).agents) ? ((d as Document).agents as string[]) : []) {
        if (!homed.has(a) && !missing.includes(a)) missing.push(a);
      }
    }
    if (missing.length === 0) return [];
    await cfg.updateOne(
      { group_id: String((defaultDoc as Document).group_id) } as Document,
      { $addToSet: { agents: { $each: missing } }, $set: { updated_at: now }, $inc: { version: 1 } },
      { session },
    );
    return missing;
  }

  /**
   * 安全创建索引：索引创建失败不会中断初始化流程，但会记录日志便于线上排查。
   *
   * ★ E11000 自愈:当 partial unique index 因存量脏数据(dupe)建不成功时,
   * 检测目标 spec 是不是我们已知的单例约束(default / extraction 单例),
   * 是就调 _dedupSingletonRows 挑 winner 删其他,重试 createIndex。
   * 只对 meta_instance_upstream_config 的 group_type=1 spec 生效,其他 collection
   * 走静默 error(不认识的 spec 不敢乱删数据)。
   */
  private async ensureIndex(
    colName: string,
    spec: Record<string, number>,
    options?: Record<string, unknown>,
  ): Promise<void> {
    try {
      await this.col(colName).createIndex(spec, options);
      return;
    } catch (err: unknown) {
      const code = (err as { code?: number })?.code;
      const msg = redactLogText((err as { errmsg?: string })?.errmsg
        ?? (err instanceof Error ? err.message : String(err)));
      const specStr = `${colName}(${JSON.stringify(spec)})`;
      if (code === 85 || code === 86) {
        // 索引已存在但定义不同（如 options 变化），索引创建被跳过，功能不受影响
        console.warn(`[mongodb-adapter] ensureIndex skipped (index exists with different options) ${specStr}: ${msg}`);
        return;
      }
      if (code === 67) {
        // 索引规范本身非法(e.g. partial filter 里用了不支持的操作符 $in / $or 等)。
        // **这是代码 bug**,unique 索引根本没建成 → 应用层并发写会绕过约束。
        // 之前 group_type $in partial filter 就是这类 bug (mem-orooh93g 出 2 行 default)。
        console.error(`[mongodb-adapter] ⚠ ensureIndex REJECTED (invalid spec — CODE BUG) ${specStr}: ${msg}`);
        return;
      }
      if (code === 11000) {
        // 尝试自愈:识别 meta_instance_upstream_config 的 default/extraction 单例约束
        const partial = (options as { partialFilterExpression?: Record<string, unknown> } | undefined)?.partialFilterExpression;
        const targetGroupType =
          colName === "meta_instance_upstream_config" &&
          spec.group_type === 1 &&
          partial &&
          (partial.group_type === "default" || partial.group_type === "extraction")
            ? String(partial.group_type)
            : null;

        if (targetGroupType) {
          console.error(`[mongodb-adapter] ensureIndex blocked by duplicate ${targetGroupType} rows ${specStr}, attempting auto-heal…`);
          try {
            const kept = await this._dedupSingletonRows(targetGroupType);
            // 重试 createIndex,dedup 完再撞 11000 说明 dedup 有 bug,升级 error
            await this.col(colName).createIndex(spec, options);
            console.warn(`[mongodb-adapter] ✅ auto-healed ${targetGroupType} singleton (kept group_id=${kept}) and index built`);
            return;
          } catch (retryErr: unknown) {
            const rcode = (retryErr as { code?: number })?.code;
            const rmsg = redactLogText((retryErr as { errmsg?: string })?.errmsg
              ?? (retryErr instanceof Error ? retryErr.message : String(retryErr)));
            console.error(`[mongodb-adapter] ⚠ auto-heal for ${targetGroupType} FAILED (code=${rcode}) ${specStr}: ${rmsg} — unique invariant still NOT enforced`);
            return;
          }
        }
        // 不认识的 collection/spec 的 E11000,不敢乱删数据,只报警
        console.error(`[mongodb-adapter] ⚠ ensureIndex BLOCKED by duplicate data ${specStr}: ${msg} — unique invariant is NOT enforced until dupes are cleaned`);
        return;
      }
      // 非预期错误（网络超时、权限不足等），需要人工排查
      console.warn(`[mongodb-adapter] ensureIndex failed (unexpected error, code=${code}) ${specStr}: ${msg}`);
    }
  }

  /**
   * Auto-heal helper: meta_instance_upstream_config 里同 group_type (default/extraction)
   * 出现多行(历史脏数据 or 并发 double-seed 遗留)时,挑 winner 保留,删其他。
   *
   * Winner 规则(确定性 tiebreaker,多次跑结果一致):
   *   1. 最早 created_at(先 seed 的留下 —— 正常并发场景先到者一般没被 update)
   *   2. 平局 → 最早 updated_at
   *   3. 再平 → 最小 id (auto-increment 递增号)
   *
   * 返回保留的 group_id。若只有 0 或 1 行,不动数据,返回可能存在的那一行的 group_id 或 null。
   */
  private async _dedupSingletonRows(groupType: string): Promise<string | null> {
    const rows = await this.col<Document>("meta_instance_upstream_config")
      .find({ group_type: groupType } as Document, { projection: { _id: 1, id: 1, group_id: 1, created_at: 1, updated_at: 1 } as unknown as Document })
      .toArray();
    if (rows.length <= 1) return (rows[0] as { group_id?: string })?.group_id ?? null;

    // 确定性排序,winner 排第一
    rows.sort((a, b) => {
      const ca = String((a as Document).created_at ?? "");
      const cb = String((b as Document).created_at ?? "");
      if (ca !== cb) return ca.localeCompare(cb);
      const ua = String((a as Document).updated_at ?? "");
      const ub = String((b as Document).updated_at ?? "");
      if (ua !== ub) return ua.localeCompare(ub);
      const ia = Number((a as Document).id ?? Number.MAX_SAFE_INTEGER);
      const ib = Number((b as Document).id ?? Number.MAX_SAFE_INTEGER);
      return ia - ib;
    });
    const winner = rows[0] as Document;
    const loserIds = rows.slice(1).map((r) => (r as Document)._id);
    const loserGroupIds = rows.slice(1).map((r) => String((r as { group_id?: string }).group_id));
    console.warn(`[mongodb-adapter] dedup ${groupType}: keeping group_id=${(winner as { group_id?: string }).group_id} (created_at=${(winner as { created_at?: string }).created_at}), deleting ${loserIds.length}: ${loserGroupIds.join(",")}`);
    await this.col("meta_instance_upstream_config").deleteMany({ _id: { $in: loserIds } } as Document);
    return String((winner as { group_id?: string }).group_id);
  }

  private async migrateLegacyUserKeys(): Promise<void> {
    if (this.legacyUserKeysMigrated) return;
    // 只捞 **含 legacy user_key 字段** 的 users(v2 用户走 meta_user_keys 表,
    // 根本没这个字段)。原来是 find({}) 全表 → 逐个 findOne(user_keys) 打 N 次
    // 网络往返(存量老库 ~1s;新库还是 40ms 但每 store 首次都白付)。
    // 换成 $exists 过滤:老库只捞真需要迁的少量 doc;全 v2 的实例直接空数组,
    // 只花 1 次 count-level 查询 (~40ms) 就 mark 完事。
    const users = await this.col<UserEntity & { user_key?: string }>("meta_users")
      .find({ user_key: { $exists: true } } as Document, PROJECT_NO_ID)
      .toArray();
    for (const u of users) {
      const existing = await this.col<UserKeyEntity>("meta_user_keys").findOne({ user_id: u.user_id } as Document, PROJECT_NO_ID);
      if (existing) continue;
      const legacyKey = (u as { user_key?: string }).user_key;
      if (!legacyKey) continue;
      await this.insertUserKeyDoc({
        user_id: u.user_id,
        key_value: legacyKey,
        is_default: true,
        created_at: u.created_at,
      });
    }
    this.legacyUserKeysMigrated = true;
  }

  private async insertUserKeyDoc(input: {
    user_id: string;
    key_value: string;
    name?: string | null;
    is_default?: boolean;
    expires_at?: string | null;
    created_at?: string;
    metadata_json?: string;
  }): Promise<UserKeyEntity> {
    const now = input.created_at ?? nowIso();
    for (let attempt = 0; attempt < PK_RETRY_LIMIT; attempt++) {
      const doc: UserKeyEntity = {
        key_id: generateId(ID_PREFIX.userKey),
        user_id: input.user_id,
        key_value: input.key_value,
        name: input.name ?? null,
        status: "active",
        is_default: input.is_default ?? false,
        last_used_at: null,
        expires_at: input.expires_at ?? null,
        created_at: now,
        revoked_at: null,
        metadata_json: input.metadata_json ?? "{}",
      };
      try {
        await this.col("meta_user_keys").insertOne({ ...doc });
        return doc;
      } catch (err) {
        if (isPkCollision(err)) continue;
        throw err;
      }
    }
    throw new Error("user key PK collision after max retries");
  }

  async close(): Promise<void> {
    if (this.ownsClient) {
      await this.client.close();
    }
  }

  private async withTx<T>(fn: (session?: ClientSession) => Promise<T>): Promise<T> {
    if (!this.useTransactions) return fn(undefined);
    const session = this.client.startSession();
    try {
      let result!: T;
      await session.withTransaction(async () => {
        result = await fn(session);
      });
      return result;
    } finally {
      await session.endSession();
    }
  }

  // ============================================================
  // User
  // ============================================================
  async createUser(input: CreateUserInput): Promise<UserEntity> {
    const now = nowIso();
    const defaultKeyValue = input.default_key_value ?? generateUserKey();
    for (let attempt = 0; attempt < PK_RETRY_LIMIT; attempt++) {
      const doc: UserEntity = {
        user_id: input.user_id ?? generateId(ID_PREFIX.user),
        password: input.password ?? null,
        auth_provider: input.auth_provider,
        external_id: input.external_id,
        username: input.username,
        display_name: input.display_name ?? null,
        raw_profile_json: input.raw_profile_json ?? "{}",
        status: input.status ?? "active",
        user_type: input.user_type ?? "normal",
        created_at: now,
        updated_at: now,
        metadata_json: input.metadata_json ?? "{}",
      };
      if (input.email) {
        doc.email = input.email;
      }
      try {
        await this.col("meta_users").insertOne({ ...doc });
        await this.insertUserKeyDoc({
          user_id: doc.user_id,
          key_value: defaultKeyValue,
          is_default: true,
          created_at: now,
        });
        return doc;
      } catch (err) {
        // 调用方显式指定 default_key_value 命中 UNIQUE:翻译业务错(HTTP 409),不 retry。
        if (isUserKeyValueCollision(err)) {
          throw new DuplicateUserKeyError();
        }
        if (isPkCollision(err) && !input.user_id) continue;
        throw err;
      }
    }
    throw new Error("PK collision after max retries");
  }

  async getUserById(userId: string): Promise<UserEntity | null> {
    return this.col<UserEntity>("meta_users").findOne({ user_id: userId } as Document, PROJECT_NO_ID) as Promise<UserEntity | null>;
  }

  async getUserByKey(userKey: string): Promise<UserEntity | null> {
    const keyDoc = await this.col<UserKeyEntity>("meta_user_keys").findOne(
      { key_value: userKey, status: "active" } as Document,
      PROJECT_NO_ID,
    ) as UserKeyEntity | null;
    if (!keyDoc || isUserKeyExpired(keyDoc.expires_at)) return null;
    await this.touchUserKeyUsage(keyDoc.key_id);
    return this.getUserById(keyDoc.user_id);
  }

  async getDefaultUserKey(userId: string): Promise<UserKeyEntity | null> {
    return this.col<UserKeyEntity>("meta_user_keys").findOne(
      { user_id: userId, is_default: true, status: "active" } as Document,
      PROJECT_NO_ID,
    ) as Promise<UserKeyEntity | null>;
  }

  async getUserByUsername(authProvider: string, username: string): Promise<UserEntity | null> {
    return this.col<UserEntity>("meta_users").findOne(
      { auth_provider: authProvider, username } as Document,
      PROJECT_NO_ID,
    ) as Promise<UserEntity | null>;
  }

  async getUserByEmail(email: string): Promise<UserEntity | null> {
    return this.col<UserEntity>("meta_users").findOne({ email } as Document, PROJECT_NO_ID) as Promise<UserEntity | null>;
  }

  async getUserByExternalId(authProvider: string, externalId: string): Promise<UserEntity | null> {
    return this.col<UserEntity>("meta_users").findOne(
      { auth_provider: authProvider, external_id: externalId } as Document,
      PROJECT_NO_ID,
    ) as Promise<UserEntity | null>;
  }

  async updateUser(userId: string, patch: Partial<UserEntity>): Promise<UserEntity | null> {
    // external_id / auth_provider：外部认证（如 WOA）绑定存量账号时写入，
    // 用于下次登录判断是否初次。白名单漏掉 auth_provider 会导致绑定"看似成功、
    // 实际没写域"，下次按域反查落空 → 401，属静默失效，务必保留。
    const allowed = ["password", "display_name", "email", "raw_profile_json", "status", "metadata_json", "username", "external_id", "auth_provider"];
    await this.patchOne("meta_users", { user_id: userId }, patch, allowed, true);
    return this.getUserById(userId);
  }

  async deleteUsers(userIds: string[]): Promise<BatchDeleteResult> {
    const result = await this.batchDelete("meta_users", "user_id", userIds);
    if (result.deleted_ids.length > 0) {
      await this.col("meta_user_keys").deleteMany({ user_id: { $in: result.deleted_ids } } as Document);
      await this.col("meta_team_members").deleteMany({ user_id: { $in: result.deleted_ids } } as Document);
      await this.col("meta_asset_acl").deleteMany({ subject_type: "user", subject_id: { $in: result.deleted_ids } } as Document);
    }
    return result;
  }

  async listUsersByTeam(
    teamId: string,
    pagination?: PaginationParams | null,
    filter?: InstanceUserListFilter,
  ): Promise<ListPage<UserEntity>> {
    const joinedMatch: Document = {};
    if (filter?.user_ids?.length) joinedMatch.user_id = { $in: filter.user_ids };
    if (filter?.username) {
      joinedMatch.username = filter.username;
    }
    return this.paginatedJoin<UserEntity>(
      "meta_team_members",
      { team_id: teamId, status: "active" },
      "meta_users",
      "user_id",
      "user_id",
      { created_at: -1 },
      pagination,
      joinedMatch,
    );
  }

  async listUsers(
    pagination?: PaginationParams | null,
    filter?: InstanceUserListFilter,
  ): Promise<ListPage<UserEntity>> {
    const q: Document = {};
    if (filter?.status) q.status = filter.status;
    if (filter?.user_type) q.user_type = filter.user_type;
    if (filter?.user_ids?.length) q.user_id = { $in: filter.user_ids };
    if (filter?.username) {
      q.username = filter.username;
    }
    return this.paginatedFind("meta_users", q, pagination, { created_at: -1 }, (d) => d as UserEntity);
  }

  async countUsers(): Promise<number> {
    return this.col("meta_users").countDocuments({});
  }

  async countSystemAdmins(): Promise<number> {
    return this.col("meta_users").countDocuments({ user_type: "system_admin" } as Document);
  }

  async countTeams(): Promise<number> {
    return this.col("meta_teams").countDocuments({});
  }

  // ============================================================
  // UserKey
  // ============================================================
  async createUserKey(input: CreateUserKeyInput): Promise<UserKeyEntity> {
    if (input.is_default) {
      await this.col("meta_user_keys").updateMany(
        { user_id: input.user_id, status: "active" } as Document,
        { $set: { is_default: false } },
      );
    }
    return this.insertUserKeyDoc({
      user_id: input.user_id,
      key_value: input.key_value ?? generateUserKey(),
      name: input.name,
      is_default: input.is_default,
      expires_at: input.expires_at,
      metadata_json: input.metadata_json,
    });
  }

  async getUserKeyById(keyId: string): Promise<UserKeyEntity | null> {
    return this.col<UserKeyEntity>("meta_user_keys").findOne({ key_id: keyId } as Document, PROJECT_NO_ID) as Promise<UserKeyEntity | null>;
  }

  async listUserKeys(userId: string, pagination?: PaginationParams | null): Promise<ListPage<UserKeyEntity>> {
    return this.paginatedFind(
      "meta_user_keys",
      { user_id: userId },
      pagination,
      { created_at: -1 },
      (d) => d as UserKeyEntity,
    );
  }

  async countActiveUserKeys(userId: string): Promise<number> {
    return this.col("meta_user_keys").countDocuments({ user_id: userId, status: "active" } as Document);
  }

  async revokeUserKey(keyId: string, options?: { promoteNextDefault?: boolean }): Promise<UserKeyEntity | null> {
    const promoteNextDefault = options?.promoteNextDefault ?? true;
    const existing = await this.getUserKeyById(keyId);
    if (!existing) return null;

    if (existing.is_default && promoteNextDefault) {
      const next = await this.col<UserKeyEntity>("meta_user_keys")
        .find({ user_id: existing.user_id, status: "active", key_id: { $ne: keyId } } as Document, PROJECT_NO_ID)
        .sort({ created_at: 1 })
        .limit(1)
        .next();
      if (next) {
        await this.col("meta_user_keys").updateOne({ key_id: next.key_id } as Document, { $set: { is_default: true } });
      }
    }

    await this.col("meta_user_keys").deleteOne({ key_id: keyId } as Document);
    return existing;
  }

  async updateUserKey(
    keyId: string,
    patch: Partial<Pick<UserKeyEntity, "name" | "expires_at" | "is_default" | "metadata_json">>,
  ): Promise<UserKeyEntity | null> {
    const existing = await this.getUserKeyById(keyId);
    if (!existing) return null;
    if (patch.is_default === true) {
      await this.col("meta_user_keys").updateMany(
        { user_id: existing.user_id, status: "active" } as Document,
        { $set: { is_default: false } },
      );
    }
    const $set: Record<string, unknown> = {};
    if (patch.name !== undefined) $set.name = patch.name;
    if (patch.expires_at !== undefined) $set.expires_at = patch.expires_at;
    if (patch.is_default !== undefined) $set.is_default = patch.is_default;
    if (patch.metadata_json !== undefined) $set.metadata_json = patch.metadata_json;
    if (Object.keys($set).length > 0) {
      await this.col("meta_user_keys").updateOne({ key_id: keyId } as Document, { $set });
    }
    return this.getUserKeyById(keyId);
  }

  async updateUserKeyIf(
    keyId: string,
    expect: { user_id: string; expires_at: string | null },
    patch: Partial<Pick<UserKeyEntity, "name" | "expires_at" | "metadata_json">>,
  ): Promise<UserKeyEntity | null> {
    const $set: Record<string, unknown> = {};
    if (patch.name !== undefined) $set.name = patch.name;
    if (patch.expires_at !== undefined) $set.expires_at = patch.expires_at;
    if (patch.metadata_json !== undefined) $set.metadata_json = patch.metadata_json;
    if (Object.keys($set).length === 0) return null;
    // One filtered update; `expires_at: null` matches a missing or null field.
    const r = await this.col("meta_user_keys").updateOne(
      { key_id: keyId, user_id: expect.user_id, status: "active", expires_at: expect.expires_at } as Document,
      { $set },
    );
    return r.matchedCount > 0 ? this.getUserKeyById(keyId) : null;
  }

  async touchUserKeyUsage(keyId: string): Promise<void> {
    await this.col("meta_user_keys").updateOne({ key_id: keyId } as Document, { $set: { last_used_at: nowIso() } });
  }

  async revokeAllUserKeysForUser(userId: string): Promise<void> {
    await this.col("meta_user_keys").deleteMany(
      { user_id: userId, status: "active" } as Document,
    );
  }

  // ============================================================
  // Team
  // ============================================================
  async createTeam(input: CreateTeamInput): Promise<TeamEntity> {
    const now = nowIso();
    for (let attempt = 0; attempt < PK_RETRY_LIMIT; attempt++) {
      const team: TeamEntity = {
        team_id: input.team_id ?? generateId(ID_PREFIX.team),
        name: input.name,
        description: input.description ?? null,
        owner_user_id: input.owner_user_id,
        status: input.status ?? "active",
        created_at: now,
        updated_at: now,
        metadata_json: input.metadata_json ?? "{}",
      };
      try {
        await this.withTx(async (session) => {
          await this.col("meta_teams").insertOne({ ...team }, { session });
          await this.col("meta_team_members").insertOne(
            {
              id: generateRelationId(),
              team_id: team.team_id,
              user_id: team.owner_user_id,
              role: "admin",
              joined_at: now,
              status: "active",
            },
            { session },
          );
        });
        return team;
      } catch (err) {
        if (isStorePkCollision(err) && !input.team_id) continue;
        if (isMongoRelationIdCollision(err)) continue;
        throw err;
      }
    }
    throw new Error("PK collision after max retries");
  }

  async getTeamById(teamId: string): Promise<TeamEntity | null> {
    return this.col<TeamEntity>("meta_teams").findOne({ team_id: teamId } as Document, PROJECT_NO_ID) as Promise<TeamEntity | null>;
  }

  async updateTeam(teamId: string, patch: Partial<TeamEntity>): Promise<TeamEntity | null> {
    await this.patchOne("meta_teams", { team_id: teamId }, patch, ["name", "description", "status", "metadata_json"], true);
    return this.getTeamById(teamId);
  }

  async deleteTeams(teamIds: string[]): Promise<DeleteTeamsResult> {
    // MongoDB has no foreign keys. With transactions the whole delete is atomic; without them the
    // pools, their accounts and the child rows go first, then the members and the team row last,
    // so a failure part way leaves the team and its admins in place and a retry through the team
    // delete route (which looks the team and the caller's membership up first) can finish the cleanup.
    const ids = teamIds.filter((id) => id !== "");
    return this.withTx(async (session) => {
      let deletedPoolAccountIds: string[] = [];
      if (ids.length > 0) {
        const cfg = this.col("meta_instance_upstream_config");
        const groupIds = (await cfg
          .find({ mode: "subscription_pool", team_id: { $in: ids } } as Document, {
            projection: { _id: 0, group_id: 1 },
            session,
          })
          .toArray()).map((d) => String((d as Document).group_id));
        if (groupIds.length > 0) {
          const accounts = this.col(SUBSCRIPTION_ACCOUNT_COLLECTION);
          deletedPoolAccountIds = (await accounts
            .find({ group_id: { $in: groupIds } } as Document, { projection: { _id: 0, account_id: 1 }, session })
            .toArray()).map((d) => String((d as Document).account_id)).sort();
          // Delete the accounts first, so a failure between the two deletes leaves an empty group
          // and never an account without a group.
          await accounts.deleteMany({ group_id: { $in: groupIds } } as Document, { session });
          await cfg.deleteMany({ group_id: { $in: groupIds } } as Document, { session });
        }
        await this.col("meta_agents").deleteMany({ team_id: { $in: ids } } as Document, { session });
        await this.col("meta_tasks").deleteMany({ team_id: { $in: ids } } as Document, { session });
        const hookIds = (await this.col("meta_webhooks")
          .find({ team_id: { $in: ids } } as Document, { projection: { _id: 0, webhook_id: 1 }, session })
          .toArray()).map((d) => String((d as Document).webhook_id));
        if (hookIds.length > 0) {
          await this.col("meta_webhook_outbox").deleteMany({ webhook_id: { $in: hookIds } } as Document, { session });
        }
        await this.col("meta_webhooks").deleteMany({ team_id: { $in: ids } } as Document, { session });
        await this.col("meta_team_langfuse").deleteMany({ team_id: { $in: ids } } as Document, { session });
        await this.col("meta_team_skill_analysis").deleteMany({ team_id: { $in: ids } } as Document, { session });
        await this.col("meta_team_memory_extraction").deleteMany({ team_id: { $in: ids } } as Document, { session });
        await this.col("meta_task_session_binds").deleteMany({ team_id: { $in: ids } } as Document, { session });
        await this.col("meta_task_sessions").deleteMany({ team_id: { $in: ids } } as Document, { session });
        await this.col("meta_assets").deleteMany({ team_id: { $in: ids } } as Document, { session });
        // Members go last before the team row: the team admin check reads them, so a failed
        // non-transactional run must leave them for the retry.
        await this.col("meta_team_members").deleteMany({ team_id: { $in: ids } } as Document, { session });
      }
      const result = await this.batchDelete("meta_teams", "team_id", teamIds, session);
      return { ...result, deleted_pool_account_ids: deletedPoolAccountIds };
    });
  }

  async listTeamsByUser(userId: string, pagination?: PaginationParams | null, filter?: { name?: string }): Promise<ListPage<TeamEntity>> {
    const joinedMatch: Document = {};
    if (filter?.name) joinedMatch.name = filter.name;
    return this.paginatedJoin<TeamEntity>(
      "meta_team_members",
      { user_id: userId, status: "active" },
      "meta_teams",
      "team_id",
      "team_id",
      { created_at: -1 },
      pagination,
      Object.keys(joinedMatch).length > 0 ? joinedMatch : undefined,
    );
  }

  // ============================================================
  // TeamMember
  // ============================================================
  async addTeamMember(input: AddTeamMemberInput): Promise<TeamMemberEntity> {
    const now = nowIso();
    await runWithGeneratedRelationId(input.id, isMongoRelationIdCollision, async (id) => {
      await this.col("meta_team_members").updateOne(
        { team_id: input.team_id, user_id: input.user_id },
        {
          $set: { role: input.role ?? "member", status: input.status ?? "active" },
          $setOnInsert: { id, team_id: input.team_id, user_id: input.user_id, joined_at: now },
        },
        { upsert: true },
      );
    });
    return (await this.getTeamMember(input.team_id, input.user_id))!;
  }

  async removeTeamMember(teamId: string, userId: string): Promise<void> {
    await this.col("meta_team_members").deleteOne({ team_id: teamId, user_id: userId });
  }

  async updateTeamMemberRole(teamId: string, userId: string, role: TeamRole): Promise<TeamMemberEntity | null> {
    await this.col("meta_team_members").updateOne(
      { team_id: teamId, user_id: userId, status: "active" },
      { $set: { role } },
    );
    const member = await this.getTeamMember(teamId, userId);
    return member?.status === "active" ? member : null;
  }

  async listTeamMembers(teamId: string, pagination?: PaginationParams | null): Promise<ListPage<TeamMemberEntity>> {
    return this.paginatedFind(
      "meta_team_members",
      { team_id: teamId, status: "active" },
      pagination,
      { joined_at: -1 },
      (d) => d as TeamMemberEntity,
    );
  }

  async getTeamMember(teamId: string, userId: string): Promise<TeamMemberEntity | null> {
    return this.col<TeamMemberEntity>("meta_team_members").findOne(
      { team_id: teamId, user_id: userId } as Document,
      PROJECT_NO_ID,
    ) as Promise<TeamMemberEntity | null>;
  }

  async listTeamMembersWithProfile(
    teamId: string,
    pagination?: PaginationParams | null,
  ): Promise<ListPage<TeamMemberView>> {
    const match = { team_id: teamId, status: "active" };
    const c = this.col("meta_team_members");
    const countResult = await c.aggregate([{ $match: match }, { $count: "total" }]).toArray();
    const total = (countResult[0] as { total?: number })?.total ?? 0;
    const p = pagination ?? DEFAULT_PAGINATION;
    const docs = await c
      .aggregate([
        { $match: match },
        { $lookup: { from: "meta_users", localField: "user_id", foreignField: "user_id", as: "_user" } },
        {
          $addFields: {
            username: { $ifNull: [{ $arrayElemAt: ["$_user.username", 0] }, ""] },
          },
        },
        { $project: { _id: 0, _user: 0 } },
        { $sort: { joined_at: -1 } },
        { $skip: p.offset },
        { $limit: p.limit },
      ])
      .toArray();
    return { items: docs.map((d) => mapTeamMemberWithProfile(d as TeamMemberEntity & { username?: string })), total };
  }

  async getTeamMemberWithProfile(teamId: string, userId: string): Promise<TeamMemberView | null> {
    const member = await this.getTeamMember(teamId, userId);
    if (!member) return null;
    const user = await this.getUserById(userId);
    return mapTeamMemberWithProfile({ ...member, username: user?.username ?? "" });
  }

  // ============================================================
  // Agent
  // ============================================================
  async createAgent(input: CreateAgentInput): Promise<AgentEntity> {
    const now = nowIso();
    for (let attempt = 0; attempt < PK_RETRY_LIMIT; attempt++) {
      const agent: AgentEntity = {
        agent_id: input.agent_id ?? generateId(ID_PREFIX.agent),
        team_id: input.team_id,
        owner_user_id: input.owner_user_id,
        name: input.name,
        description: input.description ?? null,
        prompt: input.prompt ?? null,
        visibility: input.visibility ?? "team",
        status: input.status ?? "active",
        created_at: now,
        updated_at: now,
        metadata_json: input.metadata_json ?? "{}",
      };
      try {
        await this.col("meta_agents").insertOne({ ...agent });
        return agent;
      } catch (err) {
        if (isPkCollision(err) && !input.agent_id) continue;
        throw err;
      }
    }
    throw new Error("PK collision after max retries");
  }

  async getAgentById(agentId: string): Promise<AgentEntity | null> {
    return this.col<AgentEntity>("meta_agents").findOne({ agent_id: agentId } as Document, PROJECT_NO_ID) as Promise<AgentEntity | null>;
  }

  async updateAgent(agentId: string, patch: Partial<AgentEntity>): Promise<AgentEntity | null> {
    await this.patchOne("meta_agents", { agent_id: agentId }, patch, ["name", "description", "prompt", "visibility", "status", "metadata_json"], true);
    return this.getAgentById(agentId);
  }

  async deleteAgents(agentIds: string[]): Promise<BatchDeleteResult> {
    const agents = await this.col<AgentEntity>("meta_agents")
      .find({ agent_id: { $in: agentIds } } as Document, { projection: PROJECT_NO_ID })
      .toArray();
    const selfMemoryByAgent = new Map(
      agents.map((agent) => [agent.agent_id, buildChatMemoryAssetId(agent.team_id, agent.agent_id)]),
    );

    const result = await this.batchDelete("meta_agents", "agent_id", agentIds);
    if (result.deleted_ids.length > 0) {
      await this.col("meta_task_agents").deleteMany({ agent_id: { $in: result.deleted_ids } } as Document);
      await this.col("meta_agent_fixed_assets").deleteMany({ agent_id: { $in: result.deleted_ids } } as Document);
      const selfMemoryAssetIds = result.deleted_ids
        .map((agentId) => selfMemoryByAgent.get(agentId))
        .filter((assetId): assetId is string => !!assetId);
      if (selfMemoryAssetIds.length > 0) {
        await this.deleteAssets(selfMemoryAssetIds);
      }
    }
    return result;
  }

  async listAgentsByTeam(teamId: string, pagination?: PaginationParams | null, filter?: AgentFilter): Promise<ListPage<AgentEntity>> {
    const q: Document = { team_id: teamId };
    if (filter?.status) q.status = filter.status;
    if (filter?.owner_user_id) q.owner_user_id = filter.owner_user_id;
    if (filter?.name) q.name = filter.name;
    return this.paginatedFind("meta_agents", q, pagination, { created_at: -1 }, (d) => d as AgentEntity);
  }

  async listAgentsByOwner(userId: string, pagination?: PaginationParams | null, filter?: AgentFilter): Promise<ListPage<AgentEntity>> {
    const q: Document = { owner_user_id: userId };
    if (filter?.status) q.status = filter.status;
    if (filter?.name) q.name = filter.name;
    return this.paginatedFind("meta_agents", q, pagination, { created_at: -1 }, (d) => d as AgentEntity);
  }

  // ============================================================
  // Task
  // ============================================================
  async createTask(input: CreateTaskInput): Promise<TaskEntity> {
    const now = nowIso();
    for (let attempt = 0; attempt < PK_RETRY_LIMIT; attempt++) {
      const task: TaskEntity = {
        task_id: input.task_id ?? generateId(ID_PREFIX.task),
        team_id: input.team_id,
        creator_user_id: input.creator_user_id,
        title: input.title,
        description: input.description ?? null,
        source_type: input.source_type ?? "manual",
        source_url: input.source_url ?? null,
        source_key: input.source_key ?? null,
        status: input.status ?? "running",
        auto_assign_floating_assets: input.auto_assign_floating_assets ?? false,
        risk_level: input.risk_level ?? null,
        created_at: now,
        updated_at: now,
        metadata_json: input.metadata_json ?? "{}",
      };
      try {
        await this.withTx(async (session) => {
          await this.col("meta_tasks").insertOne({ ...task }, { session });
          const links = input.linked_agents ?? [];
          if (links.length > 0) {
            await this.col("meta_task_agents").insertMany(
              links.map((l) => ({
                id: generateRelationId(),
                task_id: task.task_id,
                agent_id: l.agent_id,
                role_in_task: l.role_in_task ?? null,
                status: "active",
                created_at: now,
              })),
              { session },
            );
          }
        });
        return task;
      } catch (err) {
        if (isStorePkCollision(err) && !input.task_id) continue;
        if (isMongoRelationIdCollision(err)) continue;
        throw err;
      }
    }
    throw new Error("PK collision after max retries");
  }

  async getTaskById(taskId: string, session?: ClientSession): Promise<TaskEntity | null> {
    const doc = await this.col<TaskEntity>("meta_tasks").findOne(
      { task_id: taskId } as Document,
      { ...PROJECT_NO_ID, session },
    );
    // Documents written before the source key existed have no such field.
    return doc ? { ...(doc as TaskEntity), source_key: (doc as TaskEntity).source_key ?? null } : null;
  }

  async updateTask(taskId: string, patch: Partial<TaskEntity>, expectedTeamId?: string): Promise<TaskEntity | null> {
    const filter: Document = expectedTeamId === undefined ? { task_id: taskId } : { task_id: taskId, team_id: expectedTeamId };
    await this.patchOne("meta_tasks", filter, patch, ["title", "description", "source_type", "source_url", "source_key", "status", "auto_assign_floating_assets", "risk_level", "metadata_json"], true);
    const task = await this.getTaskById(taskId);
    if (expectedTeamId !== undefined && task && task.team_id !== expectedTeamId) return null;
    return task;
  }

  async upsertTask(input: UpsertTaskInput): Promise<UpsertTaskResult> {
    // Two upserts of a new id race on the unique task id. The loser's insert fails with a duplicate
    // key (which also aborts its transaction), so it runs once more and then updates the winner's row.
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.withTx(async (session) => this.upsertTaskOnce(input, session));
      } catch (err) {
        if (attempt === 0 && (err as { code?: number }).code === 11000) continue;
        throw err;
      }
    }
  }

  private async upsertTaskOnce(input: UpsertTaskInput, session?: ClientSession): Promise<UpsertTaskResult> {
    const mapping = await this.col("meta_webhooks").findOne(
      { plane_host: input.plane_host, workspace_slug: input.workspace_slug } as Document,
      { ...PROJECT_NO_ID, session },
    );
    if (!mapping || (mapping as Document).team_id !== input.team_id) return { conflict: "not_mapped" };
    const member = await this.col("meta_team_members").findOne(
      { team_id: input.team_id, user_id: input.creator_user_id } as Document,
      { ...PROJECT_NO_ID, session },
    );
    if (!member || (member as Document).status !== "active") return { conflict: "not_member" };

    const tasks = this.col("meta_tasks");
    const existing = await tasks.findOne({ task_id: input.task_id } as Document, { ...PROJECT_NO_ID, session });
    const now = nowIso();
    if (!existing) {
      const task: TaskEntity = {
        task_id: input.task_id,
        team_id: input.team_id,
        creator_user_id: input.creator_user_id,
        title: input.title,
        description: null,
        source_type: "plane",
        source_url: input.source_url ?? null,
        source_key: input.source_key,
        status: "running",
        auto_assign_floating_assets: false,
        risk_level: null,
        created_at: now,
        updated_at: now,
        metadata_json: "{}",
      };
      await tasks.insertOne({ ...task }, { session });
      return { task };
    }
    if ((existing as Document).source_type !== "plane") return { conflict: "source" };
    if ((existing as Document).team_id !== input.team_id) return { conflict: "team" };
    const updated = await tasks.findOneAndUpdate(
      { task_id: input.task_id, team_id: input.team_id, source_type: "plane" } as Document,
      { $set: { source_key: input.source_key, title: input.title, source_url: input.source_url ?? null, updated_at: now } },
      { returnDocument: "after", projection: { _id: 0 }, session },
    );
    if (!updated) return { conflict: "team" };
    return { task: updated as unknown as TaskEntity };
  }

  // ============================================================
  // Task session
  // ============================================================
  /**
   * Update stage for `updated_at`: the clock, but at least one millisecond after the previous value,
   * so two writes of one session in one millisecond still order. It runs on the server, so the read
   * of the previous value and the write are one step.
   */
  private static nextSessionUpdatedAt(now: string): Document {
    return {
      $dateToString: {
        date: { $max: [{ $toDate: now }, { $add: [{ $toDate: "$updated_at" }, 1] }] },
        format: "%Y-%m-%dT%H:%M:%S.%LZ",
        timezone: "UTC",
      },
    };
  }

  /**
   * A session bound before the history existed gets one open row from its last update. That time is not earlier than the
   * real bind, so a turn before it gets no task instead of a wrong one. A session with a history row is left alone.
   */
  private async seedTaskSessionBinds(): Promise<void> {
    // The lookup by session id needs its index before the seed, or each upsert scans the history.
    await this.ensureIndex("meta_task_session_binds", { session_id: 1, user_id: 1, bound_from: 1 });
    const binds = this.col("meta_task_session_binds");
    const sessions = this.col("meta_task_sessions").find({}, { projection: { _id: 0, session_id: 1, user_id: 1, team_id: 1, task_id: 1, updated_at: 1 } });
    // One round trip per 1000 sessions, not one per session.
    let ops: AnyBulkWriteOperation[] = [];
    const flush = async () => {
      if (ops.length > 0) await binds.bulkWrite(ops, { ordered: false });
      ops = [];
    };
    for await (const d of sessions) {
      const r = d as Document;
      ops.push({
        updateOne: {
          filter: { session_id: r.session_id },
          update: { $setOnInsert: { session_id: r.session_id, user_id: r.user_id, team_id: r.team_id, task_id: r.task_id, bound_from: Date.parse(String(r.updated_at)), bound_to: null } },
          upsert: true,
        },
      });
      if (ops.length >= 1000) await flush();
    }
    await flush();
  }

  async sessionBindingAt(sessionId: string, userId: string, atMs: number): Promise<{ task_id: string; team_id: string } | null> {
    const row = await this.col("meta_task_session_binds").findOne(
      { session_id: sessionId, user_id: userId, bound_from: { $lte: atMs }, $or: [{ bound_to: null }, { bound_to: { $gt: atMs } }] } as Document,
      { projection: { _id: 0, task_id: 1, team_id: 1 }, sort: { bound_from: -1 } },
    );
    return row ? { task_id: String((row as Document).task_id), team_id: String((row as Document).team_id) } : null;
  }

  async bindSession(input: BindSessionInput): Promise<BindSessionResult> {
    // Two binds of a new session id race on the unique session id. The loser's insert fails with a
    // duplicate key (which also aborts its transaction), so it runs once more and finds the row.
    for (let attempt = 0; ; attempt++) {
      try {
        const result = await this.withTx(async (session) => this.bindSessionOnce(input, session));
        if (!("session" in result)) return result;
        // The task may have been deleted while this transaction ran (see deleteTasks); a session
        // never outlives its task.
        if (await this.col("meta_tasks").findOne({ task_id: input.task_id } as Document, { projection: { _id: 1 } })) return result;
        await this.col("meta_webhook_outbox").deleteMany({ session_id: input.session_id } as Document);
        await this.col("meta_task_sessions").deleteOne({ session_id: input.session_id, task_id: input.task_id } as Document);
        await this.col("meta_task_session_binds").deleteMany({ session_id: input.session_id } as Document);
        return { missing: "task" };
      } catch (err) {
        if (attempt === 0 && isDuplicateOnFields(err, ["session_id"])) continue;
        throw err;
      }
    }
  }

  private async openBind(b: { session_id: string; user_id: string; team_id: string; task_id: string }, at: number, session?: ClientSession): Promise<void> {
    await this.col("meta_task_session_binds").insertOne(
      { session_id: b.session_id, user_id: b.user_id, team_id: b.team_id, task_id: b.task_id, bound_from: at, bound_to: null },
      { session },
    );
  }

  private async bindSessionOnce(input: BindSessionInput, session?: ClientSession): Promise<BindSessionResult> {
    const task = await this.col("meta_tasks").findOne({ task_id: input.task_id } as Document, { ...PROJECT_NO_ID, session });
    if (!task || (task as Document).team_id !== input.team_id) return { missing: "task" };
    const member = await this.col("meta_team_members").findOne(
      { team_id: input.team_id, user_id: input.user_id } as Document,
      { ...PROJECT_NO_ID, session },
    );
    if (!member || (member as Document).status !== "active") return { denied: true };

    const sessions = this.col("meta_task_sessions");
    const existing = await sessions.findOne({ session_id: input.session_id } as Document, { ...PROJECT_NO_ID, session });
    const now = nowIso();
    if (!existing) {
      const created: TaskSessionEntity = {
        session_id: input.session_id,
        team_id: input.team_id,
        task_id: input.task_id,
        user_id: input.user_id,
        state: "active",
        harness: null,
        repo: null,
        turns: 0,
        started_at: now,
        ended_at: null,
        created_at: now,
        updated_at: now,
      };
      await sessions.insertOne({ ...created }, { session });
      await this.openBind(created, Date.parse(now), session);
      await this.enqueueSessionEvent(created, session);
      return { session: created };
    }
    if ((existing as Document).user_id !== input.user_id) return { denied: true };
    if ((existing as Document).task_id !== input.task_id || (existing as Document).team_id !== input.team_id) {
      await this.col("meta_task_session_binds").updateMany({ session_id: input.session_id, bound_to: null } as Document, { $set: { bound_to: Date.parse(now) } }, { session });
      await this.openBind(input, Date.parse(now), session);
    }
    const moved = await sessions.findOneAndUpdate(
      { session_id: input.session_id, user_id: input.user_id } as Document,
      [{ $set: { task_id: { $literal: input.task_id }, team_id: { $literal: input.team_id }, updated_at: MongoMetadataStore.nextSessionUpdatedAt(now) } }],
      { returnDocument: "after", projection: { _id: 0 }, session },
    );
    if (!moved) return { denied: true };
    await this.enqueueSessionEvent(moved as unknown as TaskSessionEntity, session);
    return { session: moved as unknown as TaskSessionEntity };
  }

  async updateSession(input: UpdateSessionInput): Promise<UpdateSessionResult> {
    return this.withTx(async (session) => {
      const member = await this.col("meta_team_members").findOne(
        { team_id: input.team_id, user_id: input.user_id } as Document,
        { ...PROJECT_NO_ID, session },
      );
      if (!member || (member as Document).status !== "active") return { denied: true };

      const set: Document = {};
      const { patch } = input;
      for (const key of ["state", "harness", "repo", "turns", "started_at", "ended_at"] as const) {
        if (patch[key] !== undefined) set[key] = { $literal: patch[key] };
      }
      set.updated_at = MongoMetadataStore.nextSessionUpdatedAt(nowIso());
      const updated = await this.col("meta_task_sessions").findOneAndUpdate(
        { session_id: input.session_id, user_id: input.user_id, team_id: input.team_id } as Document,
        [{ $set: set }],
        { returnDocument: "after", projection: { _id: 0 }, session },
      );
      if (updated) {
        await this.enqueueSessionEvent(updated as unknown as TaskSessionEntity, session);
        return { session: updated as unknown as TaskSessionEntity };
      }
      const current = await this.getSession(input.session_id, session);
      return current ? { denied: true } : { missing: "session" };
    });
  }

  /**
   * Put the newest snapshot of a session into the outbox of each webhook of its team, in the
   * transaction of the session write. One row per webhook and session: a new snapshot replaces the
   * old one and is due at once. The lease fields are left alone, so a row a worker is sending is not
   * taken twice.
   */
  private async enqueueSessionEvent(snapshot: TaskSessionEntity, session?: ClientSession): Promise<void> {
    const hooks = await this.col("meta_webhooks")
      .find({ team_id: snapshot.team_id } as Document, { projection: { _id: 0, webhook_id: 1 }, session })
      .toArray();
    if (hooks.length === 0) return;
    const task = await this.col<TaskEntity>("meta_tasks").findOne({ task_id: snapshot.task_id } as Document, { ...PROJECT_NO_ID, session });
    const user = await this.col<UserEntity>("meta_users").findOne({ user_id: snapshot.user_id } as Document, { ...PROJECT_NO_ID, session });
    if (!task || !user) return;
    const now = nowIso();
    for (const hook of hooks) {
      const webhookId = String((hook as Document).webhook_id);
      const eventId = randomUUID();
      const payload = JSON.stringify(buildSessionUpsertedPayload({ eventId, session: snapshot, task, user }));
      await this.col("meta_webhook_outbox").updateOne(
        { webhook_id: webhookId, session_id: snapshot.session_id } as Document,
        {
          $set: { event_id: eventId, payload, status: "pending", attempts: 0, next_attempt_at: now, last_error: null, updated_at: now },
          $setOnInsert: { id: generateRelationId(), created_at: now, lease_until: null, lease_token: null },
        },
        { upsert: true, session },
      );
    }
  }

  async getSession(sessionId: string, session?: ClientSession): Promise<TaskSessionEntity | null> {
    return this.col("meta_task_sessions").findOne(
      { session_id: sessionId } as Document,
      { ...PROJECT_NO_ID, session },
    ) as Promise<TaskSessionEntity | null>;
  }

  // ============================================================
  // Langfuse connection of a team
  // ============================================================
  async getTeamLangfuse(teamId: string): Promise<TeamLangfuseEntity | null> {
    return await this.col("meta_team_langfuse").findOne({ team_id: teamId } as Document, PROJECT_NO_ID) as TeamLangfuseEntity | null;
  }

  async upsertTeamLangfuse(input: UpsertTeamLangfuseInput): Promise<TeamLangfuseEntity> {
    const conflict = () => new InstanceUpstreamWriteConflictError("version_mismatch", "the Langfuse connection was changed by someone else");
    const { expected_version, ...fields } = input;
    const current = await this.getTeamLangfuse(input.team_id);
    if (expected_version !== undefined && expected_version !== current?.version) throw conflict();
    const row: TeamLangfuseEntity = { ...fields, version: (current?.version ?? 0) + 1, updated_at: nowIso() };
    const table = this.col("meta_team_langfuse");
    try {
      // The version in the filter refuses a write that another one passed; the unique index refuses a second first row.
      if (!current) await table.insertOne({ ...row } as Document);
      else if ((await table.replaceOne({ team_id: input.team_id, version: current.version } as Document, { ...row } as Document)).matchedCount === 0) throw conflict();
    } catch (err) {
      if (isDuplicateOnFields(err, ["team_id"])) throw conflict();
      throw err;
    }
    return row;
  }

  async listEnabledTeamLangfuse(): Promise<TeamLangfuseEntity[]> {
    return await this.col("meta_team_langfuse").find({ enabled: true } as Document, PROJECT_NO_ID).sort({ team_id: 1 }).toArray() as unknown as TeamLangfuseEntity[];
  }

  // ============================================================
  // Task analysis switch of a team
  // ============================================================
  async getTeamSkillAnalysis(teamId: string): Promise<TeamSkillAnalysisEntity | null> {
    const row = await this.col("meta_team_skill_analysis").findOne({ team_id: teamId } as Document, PROJECT_NO_ID) as TeamSkillAnalysisEntity | null;
    return row && readTeamSkillAnalysis(row);
  }

  async upsertTeamSkillAnalysis(input: UpsertTeamSkillAnalysisInput): Promise<TeamSkillAnalysisEntity> {
    const conflict = () => new InstanceUpstreamWriteConflictError("version_mismatch", "the task analysis switch was changed by someone else");
    const current = await this.getTeamSkillAnalysis(input.team_id);
    if (input.expected_version !== undefined && input.expected_version !== current?.version) throw conflict();
    const row = {
      // An earlier version reads `enabled` and does not know members, so only the whole team is on for it.
      team_id: input.team_id, enabled: input.mode === "all", periods: nextSwitchPeriods(current?.periods ?? [], input.mode, input.user_ids, Date.now()),
      version: (current?.version ?? 0) + 1, updated_at: nowIso(),
    };
    const table = this.col("meta_team_skill_analysis");
    try {
      // The version in the filter refuses a write that another one passed; the unique index refuses a second first row.
      if (!current) await table.insertOne({ ...row } as Document);
      else if ((await table.replaceOne({ team_id: input.team_id, version: current.version } as Document, { ...row } as Document)).matchedCount === 0) throw conflict();
    } catch (err) {
      if (isDuplicateOnFields(err, ["team_id"])) throw conflict();
      throw err;
    }
    return readTeamSkillAnalysis(row);
  }

  async getTeamMemoryExtraction(teamId: string): Promise<TeamMemoryExtractionEntity | null> {
    return await this.col("meta_team_memory_extraction").findOne({ team_id: teamId } as Document, PROJECT_NO_ID) as TeamMemoryExtractionEntity | null;
  }

  async anyMemoryExtractionPeriod(): Promise<boolean> {
    return !!(await this.col("meta_team_memory_extraction").findOne({ periods: { $ne: [] } } as Document, { projection: { _id: 1 } }));
  }

  async upsertTeamMemoryExtraction(input: UpsertTeamMemoryExtractionInput): Promise<TeamMemoryExtractionEntity> {
    const conflict = () => new InstanceUpstreamWriteConflictError("version_mismatch", "the memory extraction switch was changed by someone else");
    const current = await this.getTeamMemoryExtraction(input.team_id);
    if (input.expected_version !== undefined && input.expected_version !== current?.version) throw conflict();
    const row: TeamMemoryExtractionEntity = {
      team_id: input.team_id, mode: input.mode, user_ids: input.user_ids,
      periods: nextSwitchPeriods(current?.periods ?? [], input.mode, input.user_ids, Date.now()),
      version: (current?.version ?? 0) + 1, updated_at: nowIso(),
    };
    const table = this.col("meta_team_memory_extraction");
    try {
      if (!current) await table.insertOne({ ...row } as Document);
      else if ((await table.replaceOne({ team_id: input.team_id, version: current.version } as Document, { ...row } as Document)).matchedCount === 0) throw conflict();
    } catch (err) {
      if (isDuplicateOnFields(err, ["team_id"])) throw conflict();
      throw err;
    }
    return row;
  }

  // ============================================================
  // Webhook
  // ============================================================
  supportsAtomicOutbox(): boolean {
    return this.useTransactions;
  }

  async upsertWebhook(input: RegisterWebhookInput): Promise<RegisterWebhookResult> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.withTx(async (session) => this.upsertWebhookOnce(input, session));
      } catch (err) {
        if (isDuplicateOnFields(err, ["team_id"])) return { conflict: "team" };
        // Two first registrations of one workspace raced; the second now finds the row and updates it.
        if (attempt === 0 && isDuplicateOnFields(err, ["plane_host", "workspace_slug"])) continue;
        throw err;
      }
    }
  }

  private async upsertWebhookOnce(input: RegisterWebhookInput, session?: ClientSession): Promise<RegisterWebhookResult> {
    const hooks = this.col("meta_webhooks");
    const existing = await hooks.findOne(
      { plane_host: input.plane_host, workspace_slug: input.workspace_slug } as Document,
      { ...PROJECT_NO_ID, session },
    ) as WebhookRecord | null;
    const teamRow = await hooks.findOne({ team_id: input.team_id } as Document, { ...PROJECT_NO_ID, session }) as WebhookRecord | null;
    if (teamRow && teamRow.webhook_id !== existing?.webhook_id) return { conflict: "team" };
    const now = nowIso();
    if (!existing) {
      const webhook: WebhookRecord = {
        webhook_id: generateId(ID_PREFIX.webhook),
        team_id: input.team_id,
        plane_host: input.plane_host,
        workspace_slug: input.workspace_slug,
        url: input.url,
        secret: input.secret,
        created_by_user_id: input.created_by_user_id,
        created_at: now,
        updated_at: now,
      };
      await hooks.insertOne({ ...webhook }, { session });
      return { webhook, secret_changed: true };
    }
    const sameTeam = existing.team_id === input.team_id;
    const secretChanged = !sameTeam || input.rotate_secret === true;
    const secret = secretChanged ? input.secret : existing.secret;
    // The pending rows hold snapshots of the old team; they must not go out under the new team.
    if (!sameTeam) await this.col("meta_webhook_outbox").deleteMany({ webhook_id: existing.webhook_id } as Document, { session });
    await hooks.updateOne(
      { webhook_id: existing.webhook_id } as Document,
      { $set: { team_id: input.team_id, url: input.url, secret, updated_at: now } },
      { session },
    );
    return { webhook: { ...existing, team_id: input.team_id, url: input.url, secret, updated_at: now }, secret_changed: secretChanged };
  }

  async deleteWebhook(webhookId: string): Promise<boolean> {
    return this.withTx(async (session) => {
      await this.col("meta_webhook_outbox").deleteMany({ webhook_id: webhookId } as Document, { session });
      const res = await this.col("meta_webhooks").deleteOne({ webhook_id: webhookId } as Document, { session });
      return (res.deletedCount ?? 0) > 0;
    });
  }

  async listOutbox(webhookId?: string): Promise<WebhookOutboxRow[]> {
    const filter: Document = webhookId === undefined ? {} : { webhook_id: webhookId };
    return this.col("meta_webhook_outbox").find(filter, PROJECT_NO_ID).sort({ created_at: 1, id: 1 }).toArray() as unknown as Promise<WebhookOutboxRow[]>;
  }

  async claimNextOutbox(now: string, leaseMs: number): Promise<ClaimedOutboxRow | null> {
    const leaseUntil = new Date(Date.parse(now) + leaseMs).toISOString();
    const token = randomUUID();
    return this.col("meta_webhook_outbox").findOneAndUpdate(
      {
        status: "pending",
        next_attempt_at: { $lte: now },
        $or: [{ lease_until: null }, { lease_until: { $lte: now } }],
      } as Document,
      { $set: { lease_until: leaseUntil, lease_token: token } },
      { sort: { next_attempt_at: 1, created_at: 1 }, returnDocument: "after", projection: { _id: 0 } },
    ) as unknown as Promise<ClaimedOutboxRow | null>;
  }

  async completeOutbox(id: string, leaseToken: string, eventId: string): Promise<void> {
    const outbox = this.col("meta_webhook_outbox");
    const deleted = await outbox.deleteOne({ id, lease_token: leaseToken, event_id: eventId } as Document);
    if (deleted.deletedCount && deleted.deletedCount > 0) return;
    // A newer snapshot replaced the row: release the lease so that it goes out next.
    await outbox.updateOne({ id, lease_token: leaseToken } as Document, { $set: { lease_until: null, lease_token: null } });
  }

  async failOutbox(id: string, leaseToken: string, eventId: string, error: string, nextAttemptAt: string, dead: boolean): Promise<void> {
    const outbox = this.col("meta_webhook_outbox");
    const failed = await outbox.updateOne(
      { id, lease_token: leaseToken, event_id: eventId } as Document,
      {
        $inc: { attempts: 1 },
        $set: { last_error: error.slice(0, 500), next_attempt_at: nextAttemptAt, status: dead ? "dead" : "pending", lease_until: null, lease_token: null, updated_at: nowIso() },
      },
    );
    if (failed.matchedCount > 0) return;
    await outbox.updateOne({ id, lease_token: leaseToken } as Document, { $set: { lease_until: null, lease_token: null } });
  }

  async getWebhook(webhookId: string): Promise<WebhookRecord | null> {
    return this.col("meta_webhooks").findOne({ webhook_id: webhookId } as Document, PROJECT_NO_ID) as Promise<WebhookRecord | null>;
  }

  async findWebhookByWorkspace(planeHost: string, workspaceSlug: string): Promise<WebhookRecord | null> {
    return this.col("meta_webhooks").findOne(
      { plane_host: planeHost, workspace_slug: workspaceSlug } as Document,
      PROJECT_NO_ID,
    ) as Promise<WebhookRecord | null>;
  }

  async listWebhooksByTeam(teamId: string): Promise<WebhookRecord[]> {
    return this.col("meta_webhooks").find({ team_id: teamId } as Document, PROJECT_NO_ID).sort({ created_at: 1 }).toArray() as unknown as Promise<WebhookRecord[]>;
  }

  async deleteTasks(taskIds: string[]): Promise<BatchDeleteResult> {
    return this.withTx(async (session) => {
      const result = await this.batchDelete("meta_tasks", "task_id", taskIds, session);
      if (result.deleted_ids.length > 0) {
        await this.col("meta_task_agents").deleteMany({ task_id: { $in: result.deleted_ids } } as Document, { session });
        await this.deleteSessionsOfTasks(result.deleted_ids, session);
      }
      return result;
    }).then(async (result) => {
      // A bind that ran at the same time may have committed its session after this transaction took
      // its snapshot. Transactions only conflict on the same document, so neither side sees the
      // other. This second pass removes such a session; the bind checks the task after its own commit.
      if (result.deleted_ids.length > 0) await this.deleteSessionsOfTasks(result.deleted_ids);
      return result;
    });
  }

  /** Delete the sessions of the tasks and the outbox rows that carry them. */
  private async deleteSessionsOfTasks(taskIds: string[], session?: ClientSession): Promise<void> {
    const filter = { task_id: { $in: taskIds } } as Document;
    const sessionIds = (await this.col("meta_task_sessions")
      .find(filter, { projection: { _id: 0, session_id: 1 }, session })
      .toArray()).map((d) => String((d as Document).session_id));
    if (sessionIds.length === 0) return;
    await this.col("meta_webhook_outbox").deleteMany({ session_id: { $in: sessionIds } } as Document, { session });
    await this.col("meta_task_sessions").deleteMany({ session_id: { $in: sessionIds }, task_id: { $in: taskIds } } as Document, { session });
    await this.col("meta_task_session_binds").deleteMany({ session_id: { $in: sessionIds } } as Document, { session });
  }

  async listTasksByTeam(teamId: string, pagination?: PaginationParams | null, filter?: TaskFilter): Promise<ListPage<TaskEntity>> {
    const q: Document = { team_id: teamId };
    if (filter?.status) q.status = filter.status;
    if (filter?.creator_user_id) q.creator_user_id = filter.creator_user_id;
    if (filter?.title) q.title = filter.title;
    return this.paginatedFind("meta_tasks", q, pagination, { created_at: -1 }, mapTaskDoc);
  }

  async listTasks(filter: TaskFilter, pagination?: PaginationParams | null): Promise<ListPage<TaskEntity>> {
    const q: Document = {};
    if (filter.status) q.status = filter.status;
    if (filter.creator_user_id) q.creator_user_id = filter.creator_user_id;
    if (filter.title) q.title = filter.title;
    return this.paginatedFind("meta_tasks", q, pagination, { created_at: -1 }, mapTaskDoc);
  }

  // ============================================================
  // TaskAgent
  // ============================================================
  async linkTaskAgent(taskId: string, agentId: string, roleInTask?: string): Promise<TaskAgentEntity> {
    const now = nowIso();
    await runWithGeneratedRelationId(undefined, isMongoRelationIdCollision, async (id) => {
      await this.col("meta_task_agents").updateOne(
        { task_id: taskId, agent_id: agentId },
        {
          $set: { role_in_task: roleInTask ?? null, status: "active" },
          $setOnInsert: { id, task_id: taskId, agent_id: agentId, created_at: now },
        },
        { upsert: true },
      );
    });
    return (await this.col<TaskAgentEntity>("meta_task_agents").findOne(
      { task_id: taskId, agent_id: agentId } as Document,
      PROJECT_NO_ID,
    )) as TaskAgentEntity;
  }

  async unlinkTaskAgent(taskId: string, agentId: string): Promise<void> {
    await this.col("meta_task_agents").deleteOne({ task_id: taskId, agent_id: agentId });
  }

  async listTaskAgents(taskId: string, pagination?: PaginationParams | null): Promise<ListPage<TaskAgentEntity>> {
    return this.paginatedFind(
      "meta_task_agents",
      { task_id: taskId, status: "active" },
      pagination,
      { created_at: -1 },
      (d) => d as TaskAgentEntity,
    );
  }

  // ============================================================
  // ParticipationLog
  // ============================================================
  async appendParticipationLog(input: AppendParticipationLogInput): Promise<ParticipationLogEntity> {
    const now = nowIso();
    const createdAt = input.created_at ?? now;
    const entity: ParticipationLogEntity = {
      id: generateRelationId(),
      team_id: input.team_id,
      task_id: input.task_id,
      agent_id: input.agent_id,
      user_id: input.user_id,
      source: input.source ?? "unknown",
      metadata_json: input.metadata_json ?? "{}",
      created_at: createdAt,
      updated_at: createdAt,
    };
    await this.col("meta_participation_logs").insertOne(entity);
    return entity;
  }

  async listParticipationLogs(
    filter: ParticipationLogFilter,
    pagination?: PaginationParams | null,
  ): Promise<ListPage<ParticipationLogEntity>> {
    const match = this.buildParticipationLogMatch(filter);
    const p = pagination ?? DEFAULT_PAGINATION;
    if (filter.dedupe) {
      const pipeline: Document[] = [
        { $match: match },
        { $sort: { created_at: -1, id: -1 } },
        { $group: { _id: "$user_id", doc: { $first: "$$ROOT" } } },
        { $replaceRoot: { newRoot: "$doc" } },
        { $sort: { created_at: -1, id: -1 } },
        {
          $facet: {
            items: [{ $skip: p.offset }, { $limit: p.limit }],
            total: [{ $count: "total" }],
          },
        },
      ];
      const [result] = await this.col("meta_participation_logs").aggregate(pipeline).toArray();
      const facet = result as { items?: Document[]; total?: Array<{ total: number }> };
      return {
        items: (facet.items ?? []).map((d) => d as ParticipationLogEntity),
        total: facet.total?.[0]?.total ?? 0,
      };
    }
    return this.paginatedFind(
      "meta_participation_logs",
      match,
      pagination,
      { created_at: -1, id: -1 },
      (d) => d as ParticipationLogEntity,
    );
  }

  private buildParticipationLogMatch(filter: ParticipationLogFilter): Document {
    const q: Document = { team_id: filter.team_id };
    if (filter.task_id) q.task_id = filter.task_id;
    if (filter.agent_id) q.agent_id = filter.agent_id;
    if (filter.user_id) q.user_id = filter.user_id;
    if (filter.created_after) q.created_at = { ...(q.created_at as Document), $gte: filter.created_after };
    if (filter.created_before) {
      q.created_at = { ...(q.created_at as Document), $lte: filter.created_before };
    }
    return q;
  }

  // ============================================================
  // Asset
  // ============================================================
  async createAsset(input: CreateAssetInput): Promise<AssetEntity> {
    const now = nowIso();
    const asset: AssetEntity = {
      asset_id: input.asset_id,
      team_id: input.team_id,
      asset_type: input.asset_type,
      name: input.name,
      description: input.description ?? null,
      owner_user_id: input.owner_user_id,
      source_type: input.source_type,
      source_ref: input.source_ref ?? null,
      version: 1,
      visibility: input.visibility ?? "team",
      status: input.status ?? "draft",
      confidence: input.confidence ?? null,
      expires_at: input.expires_at ?? null,
      last_used_at: null,
      usage_count: 0,
      content_ref: input.content_ref ?? null,
      created_at: now,
      updated_at: now,
      metadata_json: input.metadata_json ?? "{}",
    };
    await this.col("meta_assets").insertOne({ ...asset });
    return asset;
  }

  async getAssetById(assetId: string): Promise<AssetEntity | null> {
    return this.col<AssetEntity>("meta_assets").findOne({ asset_id: assetId } as Document, PROJECT_NO_ID) as Promise<AssetEntity | null>;
  }

  async updateAsset(assetId: string, patch: Partial<AssetEntity>): Promise<AssetEntity | null> {
    await this.patchOne("meta_assets", { asset_id: assetId }, patch, ["name", "description", "visibility", "status", "confidence", "expires_at", "content_ref", "version", "source_ref", "metadata_json"], true);
    return this.getAssetById(assetId);
  }

  async deleteAssets(assetIds: string[]): Promise<BatchDeleteResult> {
    // 物理删除 meta_assets，并级联清理绑定与 ACL。
    // 已不存在视为幂等成功（Skill 钩子/handler 双通道会二次调用）。
    const result: BatchDeleteResult = { deleted_ids: [], failed: [] };
    for (const id of assetIds) {
      const existing = await this.getAssetById(id);
      if (!existing) {
        result.deleted_ids.push(id);
        continue;
      }
      await this.withTx(async (session) => {
        await this.col("meta_agent_fixed_assets").deleteMany({ asset_id: id }, { session });
        await this.col("meta_asset_acl").deleteMany({ asset_id: id }, { session });
        await this.col("meta_assets").deleteOne({ asset_id: id }, { session });
      });
      result.deleted_ids.push(id);
    }
    return result;
  }

  async listAssetsByTeam(teamId: string, pagination?: PaginationParams | null, filter?: AssetFilter): Promise<ListPage<AssetEntity>> {
    const q: Document = { team_id: teamId };
    if (filter?.asset_type) q.asset_type = filter.asset_type;
    if (filter?.status) q.status = filter.status;
    if (filter?.owner_user_id) q.owner_user_id = filter.owner_user_id;
    if (filter?.visibility) q.visibility = filter.visibility;
    return this.paginatedFind("meta_assets", q, pagination, { created_at: -1 }, (d) => d as AssetEntity);
  }

  async touchAssetUsage(assetId: string): Promise<void> {
    await this.col("meta_assets").updateOne(
      { asset_id: assetId },
      { $inc: { usage_count: 1 }, $set: { last_used_at: nowIso() } },
    );
  }

  // ============================================================
  // AgentFixedAsset（全量替换）
  // ============================================================
  async setAgentFixedAssets(agentId: string, bindings: FixedAssetBindingInput[]): Promise<void> {
    const now = nowIso();
    for (let attempt = 0; attempt < RELATION_ID_RETRY_LIMIT; attempt++) {
      try {
        await this.withTx(async (session) => {
          await this.col("meta_agent_fixed_assets").deleteMany({ agent_id: agentId }, { session });
          if (bindings.length > 0) {
            await this.col("meta_agent_fixed_assets").insertMany(
              bindings.map((b) => ({
                id: generateRelationId(),
                agent_id: agentId,
                asset_id: b.asset_id,
                asset_type: b.asset_type,
                injection_mode: b.injection_mode ?? "summary",
                priority: b.priority ?? 50,
                created_by: b.created_by,
                created_at: now,
              })),
              { session },
            );
          }
        });
        return;
      } catch (err) {
        if (isMongoRelationIdCollision(err)) continue;
        throw err;
      }
    }
    throw new Error("relation id collision after max retries");
  }

  async addAgentFixedAsset(agentId: string, b: FixedAssetBindingInput): Promise<void> {
    // (agent_id, asset_id) 上有 unique index（见 initIndexes）。冲突 = 已存在
    // → 视作 no-op，天然幂等。
    try {
      await this.col("meta_agent_fixed_assets").insertOne({
        id: generateRelationId(),
        agent_id: agentId,
        asset_id: b.asset_id,
        asset_type: b.asset_type,
        injection_mode: b.injection_mode ?? "summary",
        priority: b.priority ?? 50,
        created_by: b.created_by,
        created_at: nowIso(),
      });
    } catch (err) {
      // E11000 on (agent_id, asset_id) → already bound, ignore
      if (typeof err === "object" && err !== null && (err as { code?: number }).code === 11000) {
        return;
      }
      throw err;
    }
  }

  async listAgentFixedAssets(
    agentId: string,
    pagination?: PaginationParams | null,
    filter?: { assetTypes?: readonly string[] },
  ): Promise<ListPage<FixedAssetBindingEntity>> {
    const types = filter?.assetTypes ?? [];
    if (types.length === 0) {
      return this.paginatedFind(
        "meta_agent_fixed_assets",
        { agent_id: agentId },
        pagination,
        { priority: -1, created_at: -1 },
        (d) => d as FixedAssetBindingEntity,
      );
    }
    // 类型过滤：先按 asset_type 拿 asset_id 集合，再用它过滤 binding。
    const assetIds = await this.col("meta_assets")
      .find({ asset_type: { $in: [...types] } } as Document, { projection: { asset_id: 1 } })
      .map((d) => (d as { asset_id: string }).asset_id)
      .toArray();
    if (assetIds.length === 0) {
      return { items: [], total: 0 };
    }
    return this.paginatedFind(
      "meta_agent_fixed_assets",
      { agent_id: agentId, asset_id: { $in: assetIds } },
      pagination,
      { priority: -1, created_at: -1 },
      (d) => d as FixedAssetBindingEntity,
    );
  }

  async getAgentFixedAsset(agentId: string, assetId: string): Promise<FixedAssetBindingEntity | null> {
    return this.col<FixedAssetBindingEntity>("meta_agent_fixed_assets").findOne(
      { agent_id: agentId, asset_id: assetId } as Document,
      PROJECT_NO_ID,
    ) as Promise<FixedAssetBindingEntity | null>;
  }

  async summarizeAgentFixedAssetsByAgents(
    agentIds: string[],
    options?: { assetId?: string },
  ): Promise<AgentFixedAssetCountRow[]> {
    if (agentIds.length === 0) return [];
    const match: Document = { agent_id: { $in: agentIds } };
    if (options?.assetId) match.asset_id = options.assetId;
    const rows = await this.col("meta_agent_fixed_assets")
      .aggregate<{ _id: { agent_id: string; asset_type: string }; cnt: number }>([
        { $match: match },
        {
          $group: {
            _id: { agent_id: "$agent_id", asset_type: "$asset_type" },
            assets: { $addToSet: "$asset_id" },
          },
        },
        {
          $project: {
            _id: 1,
            cnt: { $size: "$assets" },
          },
        },
      ])
      .toArray();
    return rows.map((r) => ({
      agent_id: r._id.agent_id,
      asset_type: r._id.asset_type as AssetType,
      cnt: r.cnt,
    }));
  }

  // ============================================================
  // ACL
  // ============================================================
  async grantAcl(input: GrantAclInput): Promise<AclEntity> {
    const now = nowIso();
    await runWithGeneratedRelationId(input.id, isMongoRelationIdCollision, async (id) => {
      await this.col("meta_asset_acl").updateOne(
        { asset_id: input.asset_id, subject_type: input.subject_type, subject_id: input.subject_id, permission: input.permission },
        {
          $set: { effect: input.effect ?? "allow", granted_by: input.granted_by, updated_at: now },
          $setOnInsert: {
            id,
            asset_id: input.asset_id,
            subject_type: input.subject_type,
            subject_id: input.subject_id,
            permission: input.permission,
            created_at: now,
          },
        },
        { upsert: true },
      );
    });
    return (await this.col<AclEntity>("meta_asset_acl").findOne(
      { asset_id: input.asset_id, subject_type: input.subject_type, subject_id: input.subject_id, permission: input.permission } as Document,
      PROJECT_NO_ID,
    )) as AclEntity;
  }

  async getAclById(id: string): Promise<AclEntity | null> {
    return (await this.col<AclEntity>("meta_asset_acl").findOne({ id } as Document, PROJECT_NO_ID)) as AclEntity | null;
  }

  async revokeAcl(id: string): Promise<void> {
    await this.col("meta_asset_acl").deleteOne({ id });
  }

  async listAclByAsset(assetId: string, pagination?: PaginationParams | null): Promise<ListPage<AclEntity>> {
    return this.paginatedFind("meta_asset_acl", { asset_id: assetId }, pagination, { created_at: -1 }, (d) => d as AclEntity);
  }

  async listAclBySubject(subjectType: string, subjectId: string, pagination?: PaginationParams | null): Promise<ListPage<AclEntity>> {
    return this.paginatedFind(
      "meta_asset_acl",
      { subject_type: subjectType, subject_id: subjectId },
      pagination,
      { created_at: -1 },
      (d) => d as AclEntity,
    );
  }

  // ============================================================
  // Helpers
  // ============================================================
  private async patchOne(
    collection: string,
    filter: Document,
    patch: Record<string, unknown>,
    allowed: string[],
    touchUpdatedAt: boolean,
  ): Promise<void> {
    const set: Record<string, unknown> = {};
    for (const k of allowed) {
      if (k in patch && patch[k] !== undefined) set[k] = patch[k];
    }
    if (touchUpdatedAt) set.updated_at = nowIso();
    if (Object.keys(set).length === 0) return;
    await this.col(collection).updateOne(filter, { $set: set });
  }

  private async batchDelete(collection: string, pkCol: string, ids: string[], session?: ClientSession): Promise<BatchDeleteResult> {
    const result: BatchDeleteResult = { deleted_ids: [], failed: [] };
    for (const id of ids) {
      const res = await this.col(collection).deleteOne({ [pkCol]: id }, { session });
      if (res.deletedCount && res.deletedCount > 0) result.deleted_ids.push(id);
      else result.failed.push({ id, reason: "not_found" });
    }
    return result;
  }

  // ============================================================
  // ConfigParam
  // ============================================================

  private async nextConfigParamId(): Promise<number> {
    const result = await this.col("meta_counters").findOneAndUpdate(
      { _id: "meta_config_params" } as any,
      { $inc: { seq: 1 } },
      { upsert: true, returnDocument: "after" },
    );
    return (result as any).seq as number;
  }

  async getConfigParam(
    scope: "global" | "user",
    userId: string | null,
    module: string,
    paramName: string,
  ): Promise<ConfigParamEntity | null> {
    const filter: Document =
      scope === "global"
        ? { scope: "global", user_id: null, module, param_name: paramName }
        : { scope: "user", user_id: userId, module, param_name: paramName };
    const doc = await this.col("meta_config_params").findOne(filter, PROJECT_NO_ID);
    return doc ? (doc as unknown as ConfigParamEntity) : null;
  }

  async upsertConfigParam(input: UpsertConfigParamInput): Promise<ConfigParamEntity> {
    const now = nowIso();
    const filter: Document =
      input.scope === "global"
        ? { scope: "global", user_id: null, module: input.module, param_name: input.param_name }
        : { scope: "user", user_id: input.user_id, module: input.module, param_name: input.param_name };

    const id = await this.nextConfigParamId();
    await this.col("meta_config_params").findOneAndUpdate(
      filter,
      {
        $set: {
          param_value: input.param_value,
          description: input.description,
          updated_at: now,
        },
        $setOnInsert: {
          id,
          scope: input.scope,
          user_id: input.scope === "user" ? input.user_id : null,
          module: input.module,
          param_name: input.param_name,
          created_at: now,
        },
      },
      { upsert: true, returnDocument: "after" },
    );

    const result = await this.getConfigParam(
      input.scope,
      input.scope === "user" ? input.user_id! : null,
      input.module,
      input.param_name,
    );
    return result!;
  }

  async listConfigParams(filter: ListConfigParamsFilter): Promise<ConfigParamEntity[]> {
    const query: Document = { module: filter.module };

    if (filter.scope) {
      query.scope = filter.scope;
    }
    if (filter.userId) {
      query.$or = [
        { scope: "global" },
        { scope: "user", user_id: filter.userId },
      ];
    }
    if (filter.paramNames && filter.paramNames.length > 0) {
      query.param_name = { $in: filter.paramNames };
    }

    const docs = await this.col("meta_config_params")
      .find(query, PROJECT_NO_ID)
      .sort({ scope: 1, param_name: 1 })
      .toArray();
    return docs as unknown as ConfigParamEntity[];
  }

  // ============================================================
  // UserSessionDefault (v3.3) — 用户级 (team, agent, task) 默认三元组
  // ============================================================

  async getUserSessionDefault(userId: string): Promise<UserSessionDefaultEntity | null> {
    const doc = await this.col("meta_user_session_defaults").findOne(
      { user_id: userId },
      PROJECT_NO_ID,
    );
    return doc ? (doc as unknown as UserSessionDefaultEntity) : null;
  }

  async upsertUserSessionDefault(
    input: UpsertUserSessionDefaultInput,
  ): Promise<UserSessionDefaultEntity> {
    const now = nowIso();
    // upsert: 存在则更新 team/agent/task + updated_at, 不存在则插入含 created_at。
    // 不用 _id = user_id 的习惯 —— 保持与 SQLite 的字段结构字节一致(避免序列化处漂移)。
    await this.col("meta_user_session_defaults").findOneAndUpdate(
      { user_id: input.user_id },
      {
        $set: {
          team_id: input.team_id,
          agent_id: input.agent_id,
          task_id: input.task_id,
          updated_at: now,
        },
        $setOnInsert: {
          user_id: input.user_id,
          created_at: now,
        },
      },
      { upsert: true, returnDocument: "after" },
    );
    const row = await this.getUserSessionDefault(input.user_id);
    if (!row) {
      throw new Error("upsertUserSessionDefault: row disappeared after write");
    }
    return row;
  }

  async deleteUserSessionDefault(userId: string): Promise<number> {
    const res = await this.col("meta_user_session_defaults").deleteOne({ user_id: userId });
    return res.deletedCount ?? 0;
  }

  // ============================================================
  // DeviceSetup — devices on which a user installed the client hook
  // ============================================================

  async upsertDeviceSetup(input: UpsertDeviceSetupInput): Promise<DeviceSetupEntity> {
    const now = nowIso();
    const key = { user_id: input.user_id, device_id: input.device_id, client: input.client };
    const update = {
      // installed_at is only in $setOnInsert, so an update keeps the first report time.
      $set: {
        os: input.os,
        arch: input.arch,
        hostname: input.hostname,
        hook_version: input.hook_version,
        last_seen_at: now,
      },
      $setOnInsert: { ...key, status: "installed" as const, installed_at: now },
    };
    // Two concurrent first reports can both try to insert. The loser gets a duplicate
    // key error (11000). One retry then takes the update path.
    for (let attempt = 0; ; attempt++) {
      try {
        const doc = await this.col("meta_device_setups").findOneAndUpdate(
          key,
          update,
          { upsert: true, returnDocument: "after", ...PROJECT_NO_ID },
        );
        if (!doc) {
          throw new Error("upsertDeviceSetup: row disappeared after write");
        }
        return doc as unknown as DeviceSetupEntity;
      } catch (err) {
        if (attempt === 0 && (err as { code?: number }).code === 11000) continue;
        throw err;
      }
    }
  }

  async listDeviceSetups(userId: string): Promise<DeviceSetupEntity[]> {
    const docs = await this.col("meta_device_setups")
      .find({ user_id: userId }, PROJECT_NO_ID)
      .sort({ last_seen_at: -1, device_id: 1, client: 1 })
      .toArray();
    return docs as unknown as DeviceSetupEntity[];
  }

  async insertDecisionRecord(record: DecisionRecord): Promise<void> {
    await this.col("meta_decision_records").insertOne({ ...record });
  }

  async listDecisionRecords(query: ListDecisionRecordsQuery): Promise<DecisionRecord[]> {
    const filter = query.feature === undefined ? {} : { feature: query.feature };
    const docs = await this.col("meta_decision_records")
      .find(filter, PROJECT_NO_ID)
      .sort({ created_at: -1, record_id: 1 })
      .skip(query.offset)
      .limit(query.limit)
      .toArray();
    return docs as unknown as DecisionRecord[];
  }

  // ── InstanceUpstreamConfig (v2 模型组) ─────────────────────────────────
  //
  // 与 SQLite 实现语义等价,并发写入靠 `version` 乐观锁 + 单例 UNIQUE 索引兜底。
  // agents 全域唯一校验用 SELECT-all → 内存计算,写入用 findOneAndUpdate({version})
  // 匹配失败(乐观锁冲突)最多重试 3 次,再失败抛 version_mismatch。

  private async nextInstanceUpstreamConfigId(): Promise<number> {
    const result = await this.col("meta_counters").findOneAndUpdate(
      { _id: "meta_instance_upstream_config" } as any,
      { $inc: { seq: 1 } },
      { upsert: true, returnDocument: "after" },
    );
    return (result as any).seq as number;
  }

  async getInstanceUpstreamGroup(groupId: string): Promise<InstanceUpstreamConfigEntity | null> {
    const doc = await this.col("meta_instance_upstream_config").findOne(
      { group_id: groupId } as Document,
      PROJECT_NO_ID,
    );
    return doc ? this.mapMongoGroup(doc as Document) : null;
  }

  async listInstanceUpstreamGroups(
    filter?: InstanceUpstreamConfigFilter,
    seedIfEmpty?: SupportedAgent[],
  ): Promise<InstanceUpstreamConfigEntity[]> {
    // v1 legacy 清理:v1 时期字段名 (agent_source/type) 与 v2 (group_id/group_type) 完全不同。
    // 存量数据升级到 v2 时不做迁移(设计文档 §10.3 明确"回滚代价可接受"),这里做兜底:
    // 一次性删掉库里没有 group_id 的旧文档,避免 seed 判断与 groups_list 结果错乱。
    // 幂等操作,新库 deletedCount=0 无副作用。
    await this._sweepLegacyV1Docs();

    if (seedIfEmpty && seedIfEmpty.length > 0) {
      await this.ensureDefaultSeeded(seedIfEmpty);
      // 已存在 default → 走 diff-append 同步(方案 E,与 SQLite 语义等价)
      await this._syncDefaultAgentsWithSnapshotMongo(seedIfEmpty);
    }

    const query: Document = {};
    if (filter?.group_type) query.group_type = filter.group_type;
    if (filter?.team_id !== undefined) query.team_id = filter.team_id;
    if (filter?.mode) query.mode = filter.mode;
    const docs = await this.col("meta_instance_upstream_config")
      .find(query, PROJECT_NO_ID)
      .toArray();
    // 排序:default → custom → extraction, 同类 updated_at DESC
    const rank: Record<string, number> = { default: 0, custom: 1, extraction: 2 };
    docs.sort((a, b) => {
      const ra = rank[String((a as Document).group_type)] ?? 9;
      const rb = rank[String((b as Document).group_type)] ?? 9;
      if (ra !== rb) return ra - rb;
      return String((b as Document).updated_at).localeCompare(String((a as Document).updated_at));
    });
    return docs.map((d) => this.mapMongoGroup(d as Document));
  }

  /**
   * 幂等 seed:若 default 行不存在,写入一行 (agents=supported, mode=official)。
   * 供 list 及所有写入路径(create/update/toggle/delete + extraction/*)共用。
   * 与 SQLite ensureDefaultSeeded 语义等价。
   */
  async ensureDefaultSeeded(supported: SupportedAgent[]): Promise<void> {
    if (!supported || supported.length === 0) return;
    const hasDefault = await this.col("meta_instance_upstream_config").findOne(
      { group_type: "default" } as Document,
      { projection: { _id: 1 } },
    );
    if (hasDefault) return;
    // 用 UNIQUE partial index (group_type='default') 兜并发:失败即别人刚 seed 完。
    try {
      const id = await this.nextInstanceUpstreamConfigId();
      const now = nowIso();
      const agentsList = Array.from(new Set(supported.map((a) => a.agent_source))).sort();
      await this.col("meta_instance_upstream_config").insertOne({
        id,
        group_id: this.newGroupId("default"),
        group_type: "default",
        team_id: "",
        name: DEFAULT_GROUP_NAME,
        agents: agentsList,
        enabled: true,
        mode: "official",
        base_url: "",
        api_key: "",
        model_id: "",
        description: "",
        version: 1,
        supported_agents_snapshot: agentsList,   // seed 时 snapshot = agents
        created_at: now,
        updated_at: now,
      } as Document);
    } catch (err) {
      const code = (err as { code?: number })?.code;
      if (code !== 11000) throw err;
      // else: 并发 seed → 忽略
    }
  }

  async createInstanceUpstreamGroup(
    input: CreateInstanceUpstreamGroupInput,
  ): Promise<InstanceUpstreamConfigEntity> {
    const agents = input.agents ?? [];
    const teamId = input.mode === "subscription_pool" ? (input.team_id ?? "").trim() : "";
    if (input.mode === "subscription_pool" && !teamId) {
      throw new InstanceUpstreamWriteConflictError("team_required", "a subscription pool group needs a team");
    }
    const scope = upstreamGroupScope({ mode: input.mode, team_id: teamId });

    // 1. 单例约束
    if (input.group_type === "default" || input.group_type === "extraction" || input.group_type === "embedding" || input.group_type === "decision") {
      const existing = await this.col("meta_instance_upstream_config").findOne(
        { group_type: input.group_type } as Document,
        { projection: { _id: 1 } },
      );
      if (existing) {
        throw new InstanceUpstreamWriteConflictError(
          SINGLETON_EXISTS_REASON[input.group_type as "default" | "extraction" | "embedding" | "decision"],
          `${input.group_type} group already exists in this instance`,
        );
      }
    }

    // 2. agents 全域唯一
    if (input.group_type !== "extraction" && input.group_type !== "embedding" && input.group_type !== "decision") {
      await this.assertAgentsNotOverlapMongo(agents, null, scope);
    }

    // 2b. 组名全域唯一(仅 custom;default/extraction 走 seed 固定名不触发)
    //     历史脏数据不清理,只拦新写入 —— 参考设计文档 §5.3(v2.8)。
    if (input.group_type === "custom") {
      await this.assertGroupNameUniqueMongo(input.name ?? "", null, scope);
    }

    const now = nowIso();
    const id = await this.nextInstanceUpstreamConfigId();
    const groupId = this.newGroupId(input.group_type);
    try {
      await this.col("meta_instance_upstream_config").insertOne({
        id,
        group_id: groupId,
        group_type: input.group_type,
        team_id: teamId,
        name: input.name ?? "",
        agents,
        enabled: input.enabled === false ? false : true,
        mode: input.mode,
        base_url: input.base_url ?? "",
        api_key: input.api_key ?? "",
        model_id: input.model_id ?? "",
        embedding_dimensions: input.embedding_dimensions ?? 0,
        description: input.description ?? "",
        version: 1,
        supported_agents_snapshot: [],   // custom/extraction 恒 [];default 由 seed 路径写入
        source_name: input.source_name ?? "",
        source_provider: input.source_provider ?? "",
        source_formats: input.source_formats ?? [],
        source_agents: input.source_agents ?? [],
        source_enabled: input.source_enabled === true,
        source_models: input.source_models ?? [],
        source_models_fetched_at: input.source_models_fetched_at ?? null,
        source_models_error: input.source_models_error ?? null,
        created_at: now,
        updated_at: now,
      } as Document);
    } catch (err) {
      const code = (err as { code?: number })?.code;
      const keyPattern = (err as { keyPattern?: Record<string, unknown> })?.keyPattern;
      if (code === 11000 && keyPattern && "source_name" in keyPattern) {
        throw new InstanceUpstreamWriteConflictError(
          "source_name_duplicate",
          "source name is already used by another group of this team",
        );
      }
      if (code === 11000 && keyPattern && "group_type" in keyPattern) {
        // 并发 create default/extraction
        throw new InstanceUpstreamWriteConflictError(
          SINGLETON_EXISTS_REASON[input.group_type as "default" | "extraction" | "embedding" | "decision"],
          `${input.group_type} group already exists (concurrent write)`,
        );
      }
      throw err;
    }
    return (await this.getInstanceUpstreamGroup(groupId))!;
  }

  async updateInstanceUpstreamGroup(
    input: UpdateInstanceUpstreamGroupInput,
  ): Promise<InstanceUpstreamConfigEntity> {
    // 3 次乐观锁重试
    for (let attempt = 0; attempt < 3; attempt++) {
      const current = await this.getInstanceUpstreamGroup(input.group_id);
      if (!current) {
        throw new InstanceUpstreamWriteConflictError(
          "group_not_found",
          `group not found: ${input.group_id}`,
        );
      }
      if (current.group_type !== input.expected_group_type) {
        throw new InstanceUpstreamWriteConflictError(
          "group_type_mismatch",
          `expected ${input.expected_group_type}, actual ${current.group_type}`,
          { expected: input.expected_group_type, actual: current.group_type },
        );
      }
      const effectiveExpectedVersion = input.expected_version ?? current.version;
      if (input.expected_version !== undefined && input.expected_version !== current.version) {
        throw new InstanceUpstreamWriteConflictError(
          "version_mismatch",
          `version mismatch: expected ${input.expected_version}, actual ${current.version}`,
          { expected: input.expected_version, actual: current.version },
        );
      }
      // A group never gets a team through an update, so it cannot become a pool group here.
      // A group that leaves the pool mode loses its team and joins the instance scope.
      const nextMode = input.mode ?? current.mode;
      if (nextMode === "subscription_pool" && current.mode !== "subscription_pool") {
        throw new InstanceUpstreamWriteConflictError("team_required", "a group without a team cannot become a subscription pool group");
      }
      const nextTeamId = nextMode === "subscription_pool" ? current.team_id : "";
      const scope = upstreamGroupScope({ mode: nextMode, team_id: nextTeamId });

      const nextAgents = input.agents ?? current.agents;
      // A group that changes scope must also fit the agent rule of its new scope.
      const scopeChanged = !sameUpstreamScope(upstreamGroupScope(current), scope);
      if ((input.agents !== undefined || scopeChanged) && current.group_type !== "extraction") {
        await this.assertAgentsNotOverlapMongo(nextAgents, current.group_id, scope);
      }

      // name 变更 → 校验全域唯一(仅 custom;default/extraction 由 service 层拦掉,这里兜底)
      //
      // 历史脏数据豁免:trim 后 name 与 current.name 相同(前端回传原值)不触发查重,
      // 避免"以前重名的就算了不管"约定被 update 路径打破。参考 §5.3(v2.8)。
      if (
        input.name !== undefined
        && current.group_type === "custom"
        && (input.name ?? "").trim() !== (current.name ?? "").trim()
      ) {
        await this.assertGroupNameUniqueMongo(input.name, current.group_id, scope);
      }

      const now = nowIso();
      const setDoc: Document = { updated_at: now };
      if (nextTeamId !== current.team_id) setDoc.team_id = nextTeamId;
      if (input.name !== undefined) setDoc.name = input.name;
      if (input.agents !== undefined) setDoc.agents = input.agents;
      if (input.enabled !== undefined) setDoc.enabled = input.enabled;
      if (input.mode !== undefined) setDoc.mode = input.mode;
      if (input.base_url !== undefined) setDoc.base_url = input.base_url;
      if (input.api_key !== undefined) setDoc.api_key = input.api_key;
      if (input.model_id !== undefined) setDoc.model_id = input.model_id;
      if (input.embedding_dimensions !== undefined) setDoc.embedding_dimensions = input.embedding_dimensions;
      if (input.description !== undefined) setDoc.description = input.description;
      if (input.source_name !== undefined) setDoc.source_name = input.source_name;
      if (input.source_provider !== undefined) setDoc.source_provider = input.source_provider;
      if (input.source_formats !== undefined) setDoc.source_formats = input.source_formats;
      if (input.source_agents !== undefined) setDoc.source_agents = input.source_agents;
      if (input.source_enabled !== undefined) setDoc.source_enabled = input.source_enabled;
      if (input.source_models !== undefined) setDoc.source_models = input.source_models;
      if (input.source_models_fetched_at !== undefined) setDoc.source_models_fetched_at = input.source_models_fetched_at;
      if (input.source_models_error !== undefined) setDoc.source_models_error = input.source_models_error;

      let result;
      try {
        result = await this.col("meta_instance_upstream_config").updateOne(
          { group_id: input.group_id, version: effectiveExpectedVersion } as Document,
          { $set: setDoc, $inc: { version: 1 } },
        );
      } catch (err) {
        const keyPattern = (err as { keyPattern?: Record<string, unknown> })?.keyPattern;
        if ((err as { code?: number })?.code === 11000 && keyPattern && "source_name" in keyPattern) {
          throw new InstanceUpstreamWriteConflictError(
            "source_name_duplicate",
            "source name is already used by another group of this team",
          );
        }
        throw err;
      }
      if ((result.matchedCount ?? 0) === 1) {
        return (await this.getInstanceUpstreamGroup(input.group_id))!;
      }
      // 匹配失败:并发写入抢先了。expected_version 显式传入 → 立即冲突,否则重试。
      if (input.expected_version !== undefined) {
        throw new InstanceUpstreamWriteConflictError(
          "version_mismatch",
          `concurrent write during update`,
          { attempt },
        );
      }
    }
    throw new InstanceUpstreamWriteConflictError(
      "version_mismatch",
      "concurrent write exceeded retry limit",
    );
  }

  async updateGroupSourceModels(
    groupId: string,
    merge: (current: InstanceUpstreamConfigEntity) => SourceModelsPatch,
  ): Promise<InstanceUpstreamConfigEntity> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const current = await this.getInstanceUpstreamGroup(groupId);
      if (!current) {
        throw new InstanceUpstreamWriteConflictError("group_not_found", `group not found: ${groupId}`);
      }
      const patch = merge(current);
      const setDoc: Document = { updated_at: nowIso() };
      if (patch.source_models !== undefined) setDoc.source_models = patch.source_models;
      if (patch.source_models_fetched_at !== undefined) setDoc.source_models_fetched_at = patch.source_models_fetched_at;
      if (patch.source_models_error !== undefined) setDoc.source_models_error = patch.source_models_error;
      const result = await this.col("meta_instance_upstream_config").updateOne(
        { group_id: groupId, version: current.version } as Document,
        { $set: setDoc, $inc: { version: 1 } },
      );
      if ((result.matchedCount ?? 0) === 1) return (await this.getInstanceUpstreamGroup(groupId))!;
    }
    throw new InstanceUpstreamWriteConflictError("version_mismatch", "concurrent write exceeded retry limit");
  }

  async toggleInstanceUpstreamGroup(
    input: ToggleInstanceUpstreamGroupInput,
  ): Promise<InstanceUpstreamConfigEntity> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const current = await this.getInstanceUpstreamGroup(input.group_id);
      if (!current) {
        throw new InstanceUpstreamWriteConflictError(
          "group_not_found",
          `group not found: ${input.group_id}`,
        );
      }
      const effectiveExpectedVersion = input.expected_version ?? current.version;
      if (input.expected_version !== undefined && input.expected_version !== current.version) {
        throw new InstanceUpstreamWriteConflictError(
          "version_mismatch",
          `version mismatch: expected ${input.expected_version}, actual ${current.version}`,
          { expected: input.expected_version, actual: current.version },
        );
      }
      const now = nowIso();
      const result = await this.col("meta_instance_upstream_config").updateOne(
        { group_id: input.group_id, version: effectiveExpectedVersion } as Document,
        { $set: { enabled: input.enabled, updated_at: now }, $inc: { version: 1 } },
      );
      if ((result.matchedCount ?? 0) === 1) {
        return (await this.getInstanceUpstreamGroup(input.group_id))!;
      }
      if (input.expected_version !== undefined) {
        throw new InstanceUpstreamWriteConflictError(
          "version_mismatch",
          `concurrent write during toggle`,
        );
      }
    }
    throw new InstanceUpstreamWriteConflictError(
      "version_mismatch",
      "concurrent write exceeded retry limit",
    );
  }

  async moveAgentBetweenUpstreamGroups(
    input: MoveAgentBetweenUpstreamGroupsInput,
  ): Promise<MoveAgentBetweenUpstreamGroupsResult> {
    const cfg = this.col("meta_instance_upstream_config");
    return this.withTx(async (session) => {
      const docs = await cfg
        .find({ group_type: { $in: ["default", "custom"] } } as Document, { ...PROJECT_NO_ID, session })
        .toArray();
      const groups = docs.map((d) => this.mapMongoGroup(d as Document));
      const byId = new Map(groups.map((g) => [g.group_id, g]));
      const toId = "group_id" in input.to ? input.to.group_id : null;
      const fromIds = new Set(input.from.map((f) => f.group_id));

      for (const id of [...fromIds, ...(toId ? [toId] : [])]) {
        if (!byId.has(id)) {
          throw new InstanceUpstreamWriteConflictError("group_not_found", `group not found: ${id}`);
        }
      }
      const scope = this.assertMoveInOneScope(input, [...fromIds, ...(toId ? [toId] : [])].map((id) => byId.get(id)!));

      // The agent may stay only in the groups of this move.
      const conflicts = groups
        .filter((g) => sameUpstreamScope(upstreamGroupScope(g), scope))
        .filter((g) => g.agents.includes(input.agent) && !fromIds.has(g.group_id) && g.group_id !== toId)
        .map((g) => ({
          group_id: g.group_id,
          group_type: g.group_type,
          name: g.name,
          overlapping_agents: [input.agent],
        }));
      if (conflicts.length > 0) {
        throw new InstanceUpstreamWriteConflictError(
          "agents_overlap",
          `agents overlap with ${conflicts.length} existing group(s)`,
          { conflict_groups: conflicts },
        );
      }

      const now = nowIso();
      const rewrite = async (
        group: InstanceUpstreamConfigEntity,
        agents: string[],
        enabled?: boolean,
      ): Promise<void> => {
        const result = await cfg.updateOne(
          { group_id: group.group_id, version: group.version } as Document,
          { $set: { agents, enabled: enabled ?? group.enabled, updated_at: now }, $inc: { version: 1 } },
          { session },
        );
        if ((result.matchedCount ?? 0) !== 1) {
          throw new InstanceUpstreamWriteConflictError(
            "version_mismatch",
            "concurrent write during agent move",
            { group_id: group.group_id },
          );
        }
      };

      for (const f of input.from) {
        const group = byId.get(f.group_id)!;
        await rewrite(group, group.agents.filter((a) => a !== input.agent), f.enabled);
      }

      let targetId: string;
      if ("group_id" in input.to) {
        const group = byId.get(input.to.group_id)!;
        await rewrite(
          group,
          group.agents.includes(input.agent) ? group.agents : [...group.agents, input.agent],
          input.to.enabled,
        );
        targetId = group.group_id;
      } else {
        const create = input.to.create;
        const candidate = (create.name ?? "").trim();
        if (candidate) {
          // A created target is in the instance scope, so only instance groups count.
          const names = await cfg
            .find(this.scopeFilter(INSTANCE_UPSTREAM_SCOPE), { projection: { _id: 0, group_id: 1, group_type: 1, name: 1 }, session })
            .toArray();
          const clash = names.find((d) => String((d as Document).name ?? "").trim() === candidate);
          if (clash) {
            throw new InstanceUpstreamWriteConflictError(
              "name_duplicate",
              `group name "${candidate}" is already used by another group in this instance`,
              {
                conflict_group: {
                  group_id: String((clash as Document).group_id),
                  group_type: String((clash as Document).group_type),
                  name: String((clash as Document).name ?? ""),
                },
              },
            );
          }
        }
        targetId = this.newGroupId("custom");
        await cfg.insertOne({
          id: await this.nextInstanceUpstreamConfigId(),
          group_id: targetId,
          group_type: "custom",
          team_id: "",
          name: create.name ?? "",
          agents: [input.agent],
          enabled: create.enabled !== false,
          mode: create.mode,
          base_url: create.base_url ?? "",
          api_key: create.api_key ?? "",
          model_id: create.model_id ?? "",
          description: create.description ?? "",
          version: 1,
          supported_agents_snapshot: [],
          created_at: now,
          updated_at: now,
        } as Document, { session });
      }

      const read = async (groupId: string): Promise<InstanceUpstreamConfigEntity> =>
        this.mapMongoGroup((await cfg.findOne({ group_id: groupId } as Document, { ...PROJECT_NO_ID, session }))!);
      const from: InstanceUpstreamConfigEntity[] = [];
      for (const f of input.from) from.push(await read(f.group_id));
      return { from, to: await read(targetId) };
    });
  }

  async deleteInstanceUpstreamGroup(input: DeleteInstanceUpstreamGroupInput): Promise<boolean> {
    // The accounts of the group go with it. MongoDB has no foreign keys, so delete them here.
    return this.withTx(async (session) => {
      const result = await this.col("meta_instance_upstream_config").deleteOne(
        { group_id: input.group_id } as Document,
        { session },
      );
      if ((result.deletedCount ?? 0) === 0) return false;
      await this.col(SUBSCRIPTION_ACCOUNT_COLLECTION).deleteMany(
        { group_id: input.group_id } as Document,
        { session },
      );
      return true;
    });
  }

  private async assertAgentsNotOverlapMongo(
    candidate: string[],
    selfGroupId: string | null,
    scope: UpstreamGroupScope,
  ): Promise<void> {
    if (candidate.length === 0) return;
    const candidateSet = new Set(candidate);
    const rows = await this.col("meta_instance_upstream_config")
      .find({ group_type: { $in: ["default", "custom"] }, ...this.scopeFilter(scope) } as Document, {
        projection: { _id: 0, group_id: 1, group_type: 1, name: 1, agents: 1 },
      })
      .toArray();
    const conflicts: Array<{ group_id: string; group_type: string; name: string; overlapping_agents: string[] }> = [];
    for (const r of rows) {
      const doc = r as Document;
      const gid = String(doc.group_id);
      if (gid === selfGroupId) continue;
      const existing = Array.isArray(doc.agents) ? (doc.agents as string[]) : [];
      const overlap = existing.filter((a) => candidateSet.has(a));
      if (overlap.length > 0) {
        conflicts.push({
          group_id: gid,
          group_type: String(doc.group_type),
          name: String(doc.name ?? ""),
          overlapping_agents: overlap,
        });
      }
    }
    if (conflicts.length > 0) {
      throw new InstanceUpstreamWriteConflictError(
        "agents_overlap",
        `agents overlap with ${conflicts.length} existing group(s)`,
        { conflict_groups: conflicts },
      );
    }
  }

  /**
   * 校验组名(trim 后)与其他任意组(含 default / extraction 保留名)不冲突。
   * SQLite 对称版:大小写敏感、空白 trim 后精确匹配。history 脏数据不清理,只拦新写入。
   * 参考设计文档 §5.3(v2.8)。
   */
  private async assertGroupNameUniqueMongo(
    candidateName: string,
    selfGroupId: string | null,
    scope: UpstreamGroupScope,
  ): Promise<void> {
    const candidate = (candidateName ?? "").trim();
    if (!candidate) return;
    const rows = await this.col("meta_instance_upstream_config")
      .find(this.scopeFilter(scope), {
        projection: { _id: 0, group_id: 1, group_type: 1, name: 1 },
      })
      .toArray();
    for (const r of rows) {
      const doc = r as Document;
      const gid = String(doc.group_id);
      if (gid === selfGroupId) continue;
      if (String(doc.name ?? "").trim() === candidate) {
        throw new InstanceUpstreamWriteConflictError(
          "name_duplicate",
          `group name "${candidate}" is already used by another group in this instance`,
          {
            conflict_group: {
              group_id: gid,
              group_type: String(doc.group_type),
              name: String(doc.name ?? ""),
            },
          },
        );
      }
    }
  }

  /**
   * 清理 v1 遗留:文档 + v1 UNIQUE(agent_source,type) 索引。
   *
   * v1 时期建的 `agent_source_1_type_1` 索引不删掉的话,v2 写入(缺 agent_source/type)会被
   * MongoDB 当作 `{agent_source: null, type: null}` → 第二次 v2 insert 撞 E11000。
   *
   * 三步幂等,进程内只跑一次(用 legacyV1Swept 记账):
   *   1. dropIndex('agent_source_1_type_1') —— 不存在时 IndexNotFound(code 27) 静默吞
   *   2. deleteMany({group_id: {\$exists: false}}) —— v1 文档没 group_id
   *   3. 后续调 ensureIndex 会补回 v2 需要的 (group_id / group_type) 索引
   *
   * v1→v2 是历史迁移动作,数据面切到 v2 之后就不会再有 v1 写入,进程启动扫一次
   * 足够。原来每次 list 都跑要花 2 次 Mongo 网络往返 (~150ms),稳态 list 延迟
   * ~400ms 里这块是主贡献者。进程重启会再跑一次兜底,不留窗口。
   */
  private async _sweepLegacyV1Docs(): Promise<void> {
    if (this.legacyV1Swept) return; // 本进程已扫过,直接返回

    // 1. 删 v1 UNIQUE 索引(如果还在)
    try {
      await this.col("meta_instance_upstream_config").dropIndex("agent_source_1_type_1");
      console.warn("[metadata-mongo] dropped v1-legacy index agent_source_1_type_1");
    } catch (err) {
      const code = (err as { code?: number })?.code;
      if (code !== 27 && code !== 26) {
        // 27 = IndexNotFound, 26 = NamespaceNotFound(collection 都还没建)
        console.warn(
          `[metadata-mongo] dropIndex agent_source_1_type_1 unexpected code=${code}: ${errorLogText(err)}`,
        );
      }
    }

    // 2. 删 v1 遗留文档
    try {
      const result = await this.col("meta_instance_upstream_config").deleteMany(
        { group_id: { $exists: false } } as Document,
      );
      const deleted = result.deletedCount ?? 0;
      if (deleted > 0) {
        console.warn(
          `[metadata-mongo] swept ${deleted} v1-legacy instance-upstream docs (no group_id field)`,
        );
      }
    } catch (err) {
      console.warn(
        `[metadata-mongo] _sweepLegacyV1Docs deleteMany failed: ${errorLogText(err)}`,
      );
    }

    // 走完这一次(dropIndex 成功 or IndexNotFound 都算完成) → 记账,本进程后续 list 直接跳过。
    // deleteMany 失败也 mark:反复重试对 500 类错误无意义,重启进程更合适。
    this.legacyV1Swept = true;
  }

  /**
   * 方案 E:default.agents 与 supported-agents 全集 diff-append 同步(Mongo 版)。
   * 语义与 SqliteMetadataStore._syncDefaultAgentsWithSnapshot 完全一致。
   * 并发:updateOne WHERE version=<读到的>,失败静默(下次 list 会重试)。
   */
  private async _syncDefaultAgentsWithSnapshotMongo(supported: SupportedAgent[]): Promise<void> {
    const supportedNames = Array.from(new Set(supported.map((a) => a.agent_source))).sort();
    const supportedSet = new Set(supportedNames);

    const doc = await this.col("meta_instance_upstream_config").findOne(
      { group_type: "default" } as Document,
      { projection: { _id: 0, id: 1, group_id: 1, agents: 1, supported_agents_snapshot: 1, version: 1 } },
    );
    if (!doc) return;
    const d = doc as Document;
    const currentAgents = Array.isArray(d.agents) ? (d.agents as string[]) : [];
    const currentSnapshot = Array.isArray(d.supported_agents_snapshot)
      ? (d.supported_agents_snapshot as string[]) : [];
    const version = Number(d.version ?? 1);
    const now = nowIso();

    // 场景 B: snapshot 空(存量实例迁移)→ 只补 snapshot,不改 agents
    if (currentSnapshot.length === 0) {
      await this.col("meta_instance_upstream_config").updateOne(
        { group_type: "default", version } as Document,
        { $set: { supported_agents_snapshot: supportedNames, updated_at: now } },
      );
      return;
    }

    // 场景 C/D/E: diff 计算
    const newAgents = supportedNames.filter((a) => !currentSnapshot.includes(a));
    const snapshotShrunk = currentSnapshot.some((a) => !supportedSet.has(a));
    if (newAgents.length === 0 && !snapshotShrunk) return;

    // 计算新 agents,排除已被 custom 组占用的
    const nextAgents = [...currentAgents];
    if (newAgents.length > 0) {
      // Pool groups are a team layer over the instance groups: an agent in a pool still needs
      // its instance home, so pool agents do not count as used.
      const customDocs = await this.col("meta_instance_upstream_config")
        .find({ group_type: "custom", mode: { $ne: "subscription_pool" } } as Document, { projection: { _id: 0, agents: 1 } })
        .toArray();
      const customUsed = new Set<string>();
      for (const c of customDocs) {
        const arr = Array.isArray((c as Document).agents) ? ((c as Document).agents as string[]) : [];
        for (const a of arr) customUsed.add(a);
      }
      for (const a of newAgents) {
        if (!customUsed.has(a) && !nextAgents.includes(a)) nextAgents.push(a);
      }
    }

    await this.col("meta_instance_upstream_config").updateOne(
      { group_type: "default", version } as Document,
      {
        $set: {
          agents: nextAgents,
          supported_agents_snapshot: supportedNames,
          updated_at: now,
        },
        $inc: { version: 1 },
      },
    );
  }

  private newGroupId(gt: GroupType): string {
    const prefix = gt === "default" ? "dflt" : gt === "extraction" ? "ext" : gt === "embedding" ? "emb" : gt === "decision" ? "dec" : "grp";
    return generateId(prefix);
  }

  /** Query filter that selects the groups of one scope (see upstreamGroupScope). */
  private scopeFilter(scope: UpstreamGroupScope): Document {
    return scope.pool
      ? { mode: "subscription_pool", team_id: scope.team_id }
      : { mode: { $ne: "subscription_pool" } };
  }

  /**
   * The groups of one move must be in one scope, so an agent never moves between the instance
   * groups and the pools of a team, or between the pools of two teams. A created target is in the
   * instance scope. Returns the scope of the move.
   */
  private assertMoveInOneScope(
    input: MoveAgentBetweenUpstreamGroupsInput,
    groups: InstanceUpstreamConfigEntity[],
  ): UpstreamGroupScope {
    const creates = "create" in input.to;
    if ("create" in input.to && input.to.create.mode === "subscription_pool") {
      throw new InstanceUpstreamWriteConflictError("team_required", "an agent move cannot create a subscription pool group");
    }
    const scope = creates || groups.length === 0 ? INSTANCE_UPSTREAM_SCOPE : upstreamGroupScope(groups[0]!);
    for (const g of groups) {
      if (!sameUpstreamScope(upstreamGroupScope(g), scope)) {
        throw new InstanceUpstreamWriteConflictError(
          "group_not_found",
          `group ${g.group_id} is not in the scope of this move`,
        );
      }
    }
    return scope;
  }

  private mapMongoGroup(doc: Document): InstanceUpstreamConfigEntity {
    return {
      id: Number(doc.id),
      group_id: String(doc.group_id),
      group_type: String(doc.group_type) as GroupType,
      team_id: String(doc.team_id ?? ""),
      name: String(doc.name ?? ""),
      agents: Array.isArray(doc.agents) ? (doc.agents as string[]) : [],
      enabled: Boolean(doc.enabled),
      mode: String(doc.mode) as UpstreamMode,
      base_url: String(doc.base_url ?? ""),
      api_key: String(doc.api_key ?? ""),
      model_id: String(doc.model_id ?? ""),
      embedding_dimensions: Number(doc.embedding_dimensions ?? 0),
      description: String(doc.description ?? ""),
      version: Number(doc.version ?? 1),
      supported_agents_snapshot: Array.isArray(doc.supported_agents_snapshot)
        ? (doc.supported_agents_snapshot as string[]) : [],
      // Documents written before the source fields existed read as "not a source".
      source_name: String(doc.source_name ?? ""),
      source_provider: String(doc.source_provider ?? ""),
      source_formats: Array.isArray(doc.source_formats) ? (doc.source_formats as string[]) : [],
      source_agents: Array.isArray(doc.source_agents) ? (doc.source_agents as string[]) : [],
      source_enabled: doc.source_enabled === true,
      source_models: Array.isArray(doc.source_models) ? (doc.source_models as SourceModelEntry[]) : [],
      source_models_fetched_at: doc.source_models_fetched_at == null ? null : String(doc.source_models_fetched_at),
      source_models_error: doc.source_models_error == null ? null : String(doc.source_models_error),
      created_at: String(doc.created_at),
      updated_at: String(doc.updated_at),
    };
  }

  // ── Subscription accounts ──────────────────────────────────────────────
  //
  // Same behavior as the SQLite store. Writes use the `version` field as an optimistic lock,
  // and unique indexes guard the group-scoped names.

  async listSubscriptionAccounts(groupId?: string): Promise<SubscriptionAccountEntity[]> {
    const docs = await this.col(SUBSCRIPTION_ACCOUNT_COLLECTION)
      .find((groupId === undefined ? {} : { group_id: groupId }) as Document, PROJECT_NO_ID)
      .sort({ created_at: 1, account_id: 1 })
      .toArray();
    return docs.map((d) => this.mapSubscriptionAccount(d));
  }

  async getSubscriptionAccount(accountId: string): Promise<SubscriptionAccountEntity | null> {
    const doc = await this.col(SUBSCRIPTION_ACCOUNT_COLLECTION).findOne(
      { account_id: accountId } as Document,
      PROJECT_NO_ID,
    );
    return doc ? this.mapSubscriptionAccount(doc) : null;
  }

  async upsertSubscriptionAccountByProviderId(
    input: UpsertSubscriptionAccountInput,
  ): Promise<UpsertSubscriptionAccountResult> {
    const group = await this.col("meta_instance_upstream_config").findOne(
      { group_id: input.group_id } as Document,
      PROJECT_NO_ID,
    );
    if (!group) {
      throw new SubscriptionAccountWriteConflictError(
        "group_not_found",
        `group not found: ${input.group_id}`,
      );
    }
    const col = this.col(SUBSCRIPTION_ACCOUNT_COLLECTION);

    // Each round either replaces the tokens of the existing row or inserts a new row.
    // A concurrent insert of the same provider identity makes the next round take the replace path.
    for (let attempt = 0; attempt < PK_RETRY_LIMIT + 2; attempt++) {
      const existing = await col.findOne(
        { group_id: input.group_id, provider_account_id: input.provider_account_id } as Document,
        PROJECT_NO_ID,
      );
      const now = nowIso();

      if (existing) {
        // New tokens fix an auth error; a known plan result sets or clears plan_error.
        const enabled = existing.enabled !== false;
        const currentStatus = String(existing.status);
        const nextStatus = input.plan_error
          ? "plan_error"
          : currentStatus === "auth_error" || (input.plan_error === null && currentStatus === "plan_error")
            ? (enabled ? "active" : "disabled")
            : currentStatus;
        const nextError = input.plan_error ?? (currentStatus === "plan_error" && input.plan_error === undefined ? existing.last_error ?? null : null);
        const result = await col.updateOne(
          { account_id: existing.account_id, version: existing.version } as Document,
          {
            $set: {
              access_token: input.access_token,
              refresh_token: input.refresh_token,
              token_expires_at: input.token_expires_at,
              account_label: input.account_label ?? String(existing.account_label ?? ""),
              // A re-login that found no project keeps the stored one.
              project_id: input.project_id ?? (existing.project_id == null ? null : String(existing.project_id)),
              status: nextStatus,
              refresh_fail_count: 0,
              last_error: nextError,
              updated_at: now,
            },
            $inc: { version: 1 },
          },
        );
        if ((result.matchedCount ?? 0) === 1) {
          return {
            account: (await this.getSubscriptionAccount(String(existing.account_id)))!,
            created: false,
          };
        }
        continue; // lost a race with another writer, read the row again
      }

      const accountId = generateId("sacc");
      const doc: Document = {
        account_id: accountId,
        group_id: input.group_id,
        provider: input.provider,
        display_name: input.display_name,
        account_label: input.account_label ?? "",
        enabled: true,
        status: input.plan_error ? "plan_error" : "active",
        access_token: input.access_token,
        refresh_token: input.refresh_token,
        token_expires_at: input.token_expires_at,
        provider_account_id: input.provider_account_id,
        project_id: input.project_id ?? null,
        usage: { windows: [] },
        reset_credits: null,
        plan: null,
        usage_updated_at: null,
        exhausted_until: null,
        usage_fail_count: 0,
        refresh_fail_count: 0,
        last_error: input.plan_error ?? null,
        active_sessions: 0,
        // Always written, so the start-up copy of the global value never touches a new account.
        threshold_pct: input.threshold_pct ?? DEFAULT_ACCOUNT_THRESHOLD_PCT,
        user_limit_pct: DEFAULT_ACCOUNT_USER_LIMIT_PCT,
        owner_user_id: input.owner_user_id ?? null,
        version: 1,
        created_at: now,
        updated_at: now,
      };
      try {
        await col.insertOne(doc);
        return { account: (await this.getSubscriptionAccount(accountId))!, created: true };
      } catch (err) {
        if (isDuplicateOnFields(err, ["group_id", "display_name"])) {
          throw new SubscriptionAccountWriteConflictError(
            "name_duplicate",
            `account name "${input.display_name}" is already used in this group`,
          );
        }
        if (
          isDuplicateOnFields(err, ["group_id", "provider_account_id"])
          || isDuplicateOnFields(err, ["account_id"])
        ) {
          continue; // same identity added at the same time, or an id clash: try again
        }
        throw err;
      }
    }
    throw new SubscriptionAccountWriteConflictError(
      "version_mismatch",
      "concurrent write exceeded retry limit",
    );
  }

  async updateSubscriptionAccount(
    accountId: string,
    patch: UpdateSubscriptionAccountPatch,
    expectedVersion?: number,
  ): Promise<SubscriptionAccountEntity> {
    const col = this.col(SUBSCRIPTION_ACCOUNT_COLLECTION);
    for (let attempt = 0; attempt < 3; attempt++) {
      const current = await this.getSubscriptionAccount(accountId);
      if (!current) {
        throw new SubscriptionAccountWriteConflictError(
          "account_not_found",
          `subscription account not found: ${accountId}`,
        );
      }
      if (expectedVersion !== undefined && expectedVersion !== current.version) {
        throw new SubscriptionAccountWriteConflictError(
          "version_mismatch",
          `version mismatch: expected ${expectedVersion}, actual ${current.version}`,
          { expected: expectedVersion, actual: current.version },
        );
      }

      const setDoc: Document = { updated_at: nowIso() };
      const fields: Array<keyof UpdateSubscriptionAccountPatch> = [
        "display_name", "account_label", "enabled", "status", "access_token", "refresh_token",
        "token_expires_at", "usage", "reset_credits", "plan", "usage_updated_at", "exhausted_until", "usage_fail_count",
        "refresh_fail_count", "last_error", "active_sessions", "threshold_pct", "user_limit_pct", "owner_user_id",
      ];
      for (const field of fields) {
        if (patch[field] !== undefined) setDoc[field] = patch[field];
      }

      try {
        const result = await col.updateOne(
          { account_id: accountId, version: current.version } as Document,
          { $set: setDoc, $inc: { version: 1 } },
        );
        if ((result.matchedCount ?? 0) === 1) {
          return (await this.getSubscriptionAccount(accountId))!;
        }
      } catch (err) {
        if (isDuplicateOnFields(err, ["group_id", "display_name"])) {
          throw new SubscriptionAccountWriteConflictError(
            "name_duplicate",
            `account name "${patch.display_name}" is already used in this group`,
          );
        }
        throw err;
      }
      // Another writer changed the row first. A caller that gave a version must handle it.
      if (expectedVersion !== undefined) {
        throw new SubscriptionAccountWriteConflictError(
          "version_mismatch",
          "concurrent write during update",
          { attempt },
        );
      }
    }
    throw new SubscriptionAccountWriteConflictError(
      "version_mismatch",
      "concurrent write exceeded retry limit",
    );
  }

  async deleteSubscriptionAccount(accountId: string): Promise<boolean> {
    const result = await this.col(SUBSCRIPTION_ACCOUNT_COLLECTION).deleteOne(
      { account_id: accountId } as Document,
    );
    return (result.deletedCount ?? 0) > 0;
  }

  private mapSubscriptionAccount(doc: Document): SubscriptionAccountEntity {
    const windows = (doc.usage as { windows?: unknown } | undefined)?.windows;
    const usage: SubscriptionAccountUsage = {
      windows: Array.isArray(windows) ? (windows as SubscriptionAccountUsage["windows"]) : [],
    };
    const nullableNumber = (v: unknown): number | null => (v == null ? null : Number(v));
    return {
      account_id: String(doc.account_id),
      group_id: String(doc.group_id),
      provider: String(doc.provider) as SubscriptionProvider,
      display_name: String(doc.display_name),
      account_label: String(doc.account_label ?? ""),
      enabled: Boolean(doc.enabled),
      status: String(doc.status) as SubscriptionAccountStatus,
      access_token: String(doc.access_token ?? ""),
      refresh_token: String(doc.refresh_token ?? ""),
      token_expires_at: nullableNumber(doc.token_expires_at),
      provider_account_id: String(doc.provider_account_id),
      project_id: doc.project_id == null ? null : String(doc.project_id),
      usage,
      reset_credits: parseStoredResetCredits(doc.reset_credits),
      plan: parseStoredPlan(doc.plan),
      usage_updated_at: nullableNumber(doc.usage_updated_at),
      exhausted_until: nullableNumber(doc.exhausted_until),
      usage_fail_count: Number(doc.usage_fail_count ?? 0),
      refresh_fail_count: Number(doc.refresh_fail_count ?? 0),
      last_error: doc.last_error == null ? null : String(doc.last_error),
      active_sessions: Number(doc.active_sessions ?? 0),
      threshold_pct: doc.threshold_pct == null ? DEFAULT_ACCOUNT_THRESHOLD_PCT : Number(doc.threshold_pct),
      // A document from an earlier build has no user limit field: users may use the whole weekly quota.
      user_limit_pct: doc.user_limit_pct == null ? DEFAULT_ACCOUNT_USER_LIMIT_PCT : Number(doc.user_limit_pct),
      // A document from an earlier build has no owner field: it is a shared account.
      owner_user_id: doc.owner_user_id == null ? null : String(doc.owner_user_id),
      version: Number(doc.version ?? 1),
      created_at: String(doc.created_at),
      updated_at: String(doc.updated_at),
    };
  }
}

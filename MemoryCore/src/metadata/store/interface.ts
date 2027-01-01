/**
 * IMetadataStore — 元数据存储抽象接口。
 *
 * 对应设计文档 §6.1。所有后端实现（SQLite / MongoDB / MySQL 预留）必须满足此契约，
 * 由 metadata-store.contract.ts 中的共用测试套件统一验证，保证后端行为一致。
 *
 * 约定：
 *   - 所有方法可同步或异步，调用方一律 await。
 *   - 复合写入（createTeam + 自动 admin、createTask + linkAgents、setAgentFixedAssets 全量替换）
 *     必须在实现内部保证原子性（SQLite 串行事务 / MongoDB withTransaction）。
 *   - get* 找不到返回 null；delete* 返回 BatchDeleteResult。
 */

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
  AgentFixedAssetCountRow,
  AclEntity,
  CreateUserInput,
  CreateUserKeyInput,
  CreateTeamInput,
  AddTeamMemberInput,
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
  TeamFilter,
  AssetFilter,
  BatchDeleteResult,
  DeleteTeamsResult,
  ListPage,
  PaginationParams,
  InstanceUserListFilter,
  TeamRole,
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
  InstanceUpstreamConfigFilter,
  CreateInstanceUpstreamGroupInput,
  UpdateInstanceUpstreamGroupInput,
  SourceModelsPatch,
  ToggleInstanceUpstreamGroupInput,
  DeleteInstanceUpstreamGroupInput,
  SupportedAgent,
  MoveAgentBetweenUpstreamGroupsInput,
  MoveAgentBetweenUpstreamGroupsResult,
  SubscriptionAccountEntity,
  UpsertSubscriptionAccountInput,
  UpsertSubscriptionAccountResult,
  UpdateSubscriptionAccountPatch,
} from "../types.js";

export type MaybePromise<T> = T | Promise<T>;

/**
 * 调用方指定 default_key_value / key_value 时，命中 meta_user_keys.key_value UNIQUE 约束。
 * Service 层 catch 后翻译为 MetadataError("duplicate_user_key")；HTTP 层映射为 409。
 * Store 层直接抛此错，独立于业务层 MetadataError（避免存储层反向依赖 service）。
 */
export class DuplicateUserKeyError extends Error {
  constructor() {
    super("user_key already exists");
    this.name = "DuplicateUserKeyError";
  }
}

export interface IMetadataStore {
  /** 初始化存储（建表/建索引/建连接）。幂等。 */
  init(): MaybePromise<void>;
  /** 关闭存储连接。 */
  close(): MaybePromise<void>;

  // ── User ──
  createUser(input: CreateUserInput): MaybePromise<UserEntity>;
  getUserById(userId: string): MaybePromise<UserEntity | null>;
  getUserByKey(userKey: string): MaybePromise<UserEntity | null>;
  getUserByEmail(email: string): MaybePromise<UserEntity | null>;
  getUserByExternalId(authProvider: string, externalId: string): MaybePromise<UserEntity | null>;
  getUserByUsername(authProvider: string, username: string): MaybePromise<UserEntity | null>;
  updateUser(userId: string, patch: Partial<UserEntity>): MaybePromise<UserEntity | null>;
  deleteUsers(userIds: string[]): MaybePromise<BatchDeleteResult>;
  listUsersByTeam(
    teamId: string,
    pagination?: PaginationParams | null,
    filter?: InstanceUserListFilter,
  ): MaybePromise<ListPage<UserEntity>>;
  listUsers(
    pagination?: PaginationParams | null,
    filter?: InstanceUserListFilter,
  ): MaybePromise<ListPage<UserEntity>>;
  countUsers(): MaybePromise<number>;
  countSystemAdmins(): MaybePromise<number>;
  countTeams(): MaybePromise<number>;

  // ── UserKey（多 API 密钥）──
  createUserKey(input: CreateUserKeyInput): MaybePromise<UserKeyEntity>;
  getUserKeyById(keyId: string): MaybePromise<UserKeyEntity | null>;
  listUserKeys(userId: string, pagination?: PaginationParams | null): MaybePromise<ListPage<UserKeyEntity>>;
  countActiveUserKeys(userId: string): MaybePromise<number>;
  revokeUserKey(keyId: string, options?: { promoteNextDefault?: boolean }): MaybePromise<UserKeyEntity | null>;
  updateUserKey(keyId: string, patch: Partial<Pick<UserKeyEntity, "name" | "expires_at" | "is_default" | "metadata_json">>): MaybePromise<UserKeyEntity | null>;
  /**
   * Compare-and-set in one statement: applies `patch` only if the key still has this owner, is active
   * and its expires_at still equals `expect.expires_at` (null means none). Returns null when it did not apply.
   */
  updateUserKeyIf(
    keyId: string,
    expect: { user_id: string; expires_at: string | null },
    patch: Partial<Pick<UserKeyEntity, "name" | "expires_at" | "metadata_json">>,
  ): MaybePromise<UserKeyEntity | null>;
  touchUserKeyUsage(keyId: string): MaybePromise<void>;
  revokeAllUserKeysForUser(userId: string): MaybePromise<void>;
  getDefaultUserKey(userId: string): MaybePromise<UserKeyEntity | null>;

  // ── Team ──（createTeam 自动把 owner 加为 admin 成员）
  createTeam(input: CreateTeamInput): MaybePromise<TeamEntity>;
  getTeamById(teamId: string): MaybePromise<TeamEntity | null>;
  updateTeam(teamId: string, patch: Partial<TeamEntity>): MaybePromise<TeamEntity | null>;
  /**
   * Delete teams with their members, agents, tasks and assets. The `subscription_pool` groups of
   * the deleted teams and their accounts are deleted too; the result lists those account ids.
   */
  deleteTeams(teamIds: string[]): MaybePromise<DeleteTeamsResult>;
  listTeamsByUser(userId: string, pagination?: PaginationParams | null, filter?: TeamFilter): MaybePromise<ListPage<TeamEntity>>;

  // ── TeamMember ──
  addTeamMember(input: AddTeamMemberInput): MaybePromise<TeamMemberEntity>;
  removeTeamMember(teamId: string, userId: string): MaybePromise<void>;
  /** Sets the role of an active member. Returns null when the user is not an active member of the team. */
  updateTeamMemberRole(teamId: string, userId: string, role: TeamRole): MaybePromise<TeamMemberEntity | null>;
  listTeamMembers(teamId: string, pagination?: PaginationParams | null): MaybePromise<ListPage<TeamMemberEntity>>;
  getTeamMember(teamId: string, userId: string): MaybePromise<TeamMemberEntity | null>;
  listTeamMembersWithProfile(
    teamId: string,
    pagination?: PaginationParams | null,
  ): MaybePromise<ListPage<TeamMemberView>>;
  getTeamMemberWithProfile(teamId: string, userId: string): MaybePromise<TeamMemberView | null>;

  // ── Agent ──
  createAgent(input: CreateAgentInput): MaybePromise<AgentEntity>;
  getAgentById(agentId: string): MaybePromise<AgentEntity | null>;
  updateAgent(agentId: string, patch: Partial<AgentEntity>): MaybePromise<AgentEntity | null>;
  deleteAgents(agentIds: string[]): MaybePromise<BatchDeleteResult>;
  listAgentsByTeam(teamId: string, pagination?: PaginationParams | null, filter?: AgentFilter): MaybePromise<ListPage<AgentEntity>>;
  listAgentsByOwner(userId: string, pagination?: PaginationParams | null, filter?: AgentFilter): MaybePromise<ListPage<AgentEntity>>;

  // ── Task ──（createTask 可同时 linkAgents）
  createTask(input: CreateTaskInput): MaybePromise<TaskEntity>;
  getTaskById(taskId: string): MaybePromise<TaskEntity | null>;
  /**
   * Apply a patch. With `expectedTeamId`, the write lands only while the task still belongs to
   * that team; otherwise nothing is written and the result is null.
   */
  updateTask(taskId: string, patch: Partial<TaskEntity>, expectedTeamId?: string): MaybePromise<TaskEntity | null>;
  /**
   * Create a Plane task with the given id, or refresh `source_key`, `title`, `source_url` of the
   * existing one. One atomic write: it also re-checks that the workspace still maps to
   * `input.team_id` and that the caller is still an active member of that team.
   */
  upsertTask(input: UpsertTaskInput): MaybePromise<UpsertTaskResult>;
  deleteTasks(taskIds: string[]): MaybePromise<BatchDeleteResult>;
  listTasksByTeam(teamId: string, pagination?: PaginationParams | null, filter?: TaskFilter): MaybePromise<ListPage<TaskEntity>>;
  listTasks(filter: TaskFilter, pagination?: PaginationParams | null): MaybePromise<ListPage<TaskEntity>>;

  // ── Langfuse connection of a team ──
  getTeamLangfuse(teamId: string): MaybePromise<TeamLangfuseEntity | null>;
  /** Throws InstanceUpstreamWriteConflictError("version_mismatch") when `expected_version` differs from the stored one. */
  upsertTeamLangfuse(input: UpsertTeamLangfuseInput): MaybePromise<TeamLangfuseEntity>;
  /** The connections that are on, by team id. */
  listEnabledTeamLangfuse(): MaybePromise<TeamLangfuseEntity[]>;

  // ── Task analysis switch of a team ──
  getTeamSkillAnalysis(teamId: string): MaybePromise<TeamSkillAnalysisEntity | null>;
  /** Throws InstanceUpstreamWriteConflictError("version_mismatch") when `expected_version` differs from the stored one. */
  upsertTeamSkillAnalysis(input: UpsertTeamSkillAnalysisInput): MaybePromise<TeamSkillAnalysisEntity>;

  // ── Memory extraction switch of a team ──
  getTeamMemoryExtraction(teamId: string): MaybePromise<TeamMemoryExtractionEntity | null>;
  upsertTeamMemoryExtraction(input: UpsertTeamMemoryExtractionInput): MaybePromise<TeamMemoryExtractionEntity>;
  /** True when a stored switch of any team has an on period. */
  anyMemoryExtractionPeriod(): MaybePromise<boolean>;

  // ── Webhook（Plane workspace ↔ team 映射 + 会话推送目标）──
  /**
   * True when a session write and its outbox row commit together. SQLite always does; MongoDB only
   * with transactions on. A webhook is registered only on a store that does.
   */
  supportsAtomicOutbox(): boolean;
  /**
   * Insert the webhook of a workspace, or update it when the workspace is already mapped. The secret
   * stays when the same team registers again, unless `rotate_secret` is set. Another team replaces it.
   */
  upsertWebhook(input: RegisterWebhookInput): MaybePromise<RegisterWebhookResult>;
  /** Delete the webhook, which also ends the workspace mapping. Returns false when it does not exist. */
  deleteWebhook(webhookId: string): MaybePromise<boolean>;
  getWebhook(webhookId: string): MaybePromise<WebhookRecord | null>;
  /** The outbox rows, oldest first; all webhooks, or one. For tests and diagnosis. */
  listOutbox(webhookId?: string): MaybePromise<WebhookOutboxRow[]>;
  /**
   * Take the oldest due row (`pending`, `next_attempt_at <= now`, no live lease) and lease it for
   * `leaseMs`. Two workers never get the same row at once. Returns null when nothing is due.
   */
  claimNextOutbox(now: string, leaseMs: number): MaybePromise<ClaimedOutboxRow | null>;
  /**
   * The send worked. With the matching lease token: delete the row if it still holds `eventId`; if a
   * newer snapshot replaced it meanwhile, only release the lease so the newer one goes out next.
   * Without the matching token nothing changes.
   */
  completeOutbox(id: string, leaseToken: string, eventId: string): MaybePromise<void>;
  /**
   * The send failed. With the matching token and the same `eventId`: count the attempt, keep the
   * error, set the next attempt time, release the lease, and set `dead` when `dead`. A replaced
   * snapshot only releases the lease. Without the matching token nothing changes.
   */
  failOutbox(id: string, leaseToken: string, eventId: string, error: string, nextAttemptAt: string, dead: boolean): MaybePromise<void>;
  findWebhookByWorkspace(planeHost: string, workspaceSlug: string): MaybePromise<WebhookRecord | null>;
  listWebhooksByTeam(teamId: string): MaybePromise<WebhookRecord[]>;

  // ── Task session（一个 Paseo pane = 一个 session = 一个 task）──
  /**
   * Bind a session to a task, or move the caller's own session to another task. One transaction;
   * it re-checks the task, its team and the caller's membership. Another user's session is denied.
   */
  bindSession(input: BindSessionInput): MaybePromise<BindSessionResult>;
  /** Change the given fields of a session. `updated_at` always moves forward, even within one millisecond. */
  updateSession(input: UpdateSessionInput): MaybePromise<UpdateSessionResult>;
  getSession(sessionId: string): MaybePromise<TaskSessionEntity | null>;
  /** The task and team that this user's session was bound to at `atMs` (epoch ms), or null when none was. */
  sessionBindingAt(sessionId: string, userId: string, atMs: number): MaybePromise<{ task_id: string; team_id: string } | null>;

  // ── TaskAgent ──
  linkTaskAgent(taskId: string, agentId: string, roleInTask?: string): MaybePromise<TaskAgentEntity>;
  unlinkTaskAgent(taskId: string, agentId: string): MaybePromise<void>;
  listTaskAgents(taskId: string, pagination?: PaginationParams | null): MaybePromise<ListPage<TaskAgentEntity>>;

  // ── ParticipationLog ──
  appendParticipationLog(input: AppendParticipationLogInput): MaybePromise<ParticipationLogEntity>;
  listParticipationLogs(
    filter: ParticipationLogFilter,
    pagination?: PaginationParams | null,
  ): MaybePromise<ListPage<ParticipationLogEntity>>;

  // ── Asset ──（仅主表；详情表留在 control 面板）
  createAsset(input: CreateAssetInput): MaybePromise<AssetEntity>;
  getAssetById(assetId: string): MaybePromise<AssetEntity | null>;
  updateAsset(assetId: string, patch: Partial<AssetEntity>): MaybePromise<AssetEntity | null>;
  deleteAssets(assetIds: string[]): MaybePromise<BatchDeleteResult>;
  listAssetsByTeam(teamId: string, pagination?: PaginationParams | null, filter?: AssetFilter): MaybePromise<ListPage<AssetEntity>>;
  touchAssetUsage(assetId: string): MaybePromise<void>;

  // ── AgentFixedAsset ──（setAgentFixedAssets 全量替换）
  setAgentFixedAssets(agentId: string, bindings: FixedAssetBindingInput[]): MaybePromise<void>;
  /**
   * 追加一条 agent 绑定，**保留**该 agent 已有的其他绑定；(agent_id, asset_id)
   * 已存在时视作 no-op（幂等）。
   *
   * 场景：写入 memory 时自动登记 chat_memory 资产并绑定到 agent，且必须与
   * skill / wiki / code_graph 等其他资产的现有绑定共存 —— setAgentFixedAssets
   * 是全量替换会覆盖那些绑定，因此需要一个 append 语义的操作。
   */
  addAgentFixedAsset(agentId: string, binding: FixedAssetBindingInput): MaybePromise<void>;
  listAgentFixedAssets(
    agentId: string,
    pagination?: PaginationParams | null,
    /**
     * 可选过滤：仅返回 asset 类型在列表中的绑定。空/省略 = 不过滤。
     * store 内部 JOIN meta_assets 做 SQL 层过滤，避免"分页在前、类型过滤在后"截断。
     */
    filter?: { assetTypes?: readonly string[] },
  ): MaybePromise<ListPage<FixedAssetBindingEntity>>;
  getAgentFixedAsset(agentId: string, assetId: string): MaybePromise<FixedAssetBindingEntity | null>;
  /**
   * 按 agent_id + asset_type 聚合 COUNT(DISTINCT asset_id)。
   * 不补全缺失 agent / 缺失 type（由 Service 层补零）。
   */
  summarizeAgentFixedAssetsByAgents(
    agentIds: string[],
    options?: { assetId?: string },
  ): MaybePromise<AgentFixedAssetCountRow[]>;

  // ── ACL ──
  grantAcl(input: GrantAclInput): MaybePromise<AclEntity>;
  getAclById(id: string): MaybePromise<AclEntity | null>;
  revokeAcl(id: string): MaybePromise<void>;
  listAclByAsset(assetId: string, pagination?: PaginationParams | null): MaybePromise<ListPage<AclEntity>>;
  listAclBySubject(subjectType: string, subjectId: string, pagination?: PaginationParams | null): MaybePromise<ListPage<AclEntity>>;

  // ── ConfigParam ──
  getConfigParam(
    scope: "global" | "user",
    userId: string | null,
    module: string,
    paramName: string,
  ): MaybePromise<ConfigParamEntity | null>;
  upsertConfigParam(input: UpsertConfigParamInput): MaybePromise<ConfigParamEntity>;
  listConfigParams(filter: ListConfigParamsFilter): MaybePromise<ConfigParamEntity[]>;

  // ── UserSessionDefault（v3.3）──
  //
  // 用户级 session 默认配置: 一个 user_id 至多一行(表 / collection 的主键 =
  // user_id)。详见 types.ts::UserSessionDefaultEntity 与
  // MemoryProxy/docs/design/2026-10-10-user-session-default-design.md。
  getUserSessionDefault(userId: string): MaybePromise<UserSessionDefaultEntity | null>;
  upsertUserSessionDefault(input: UpsertUserSessionDefaultInput): MaybePromise<UserSessionDefaultEntity>;
  /** 返回被删除的行数:1 表示存在被删,0 表示本来就不存在。幂等。 */
  deleteUserSessionDefault(userId: string): MaybePromise<number>;

  // ── DeviceSetup ──
  //
  // Per-user record of the devices that have the client hook installed.
  // The identity key is (user_id, device_id, client).
  /**
   * Insert the row when the key is absent (installed_at = last_seen_at = now).
   * When the key is present, keep installed_at and refresh os, arch, hostname,
   * hook_version and last_seen_at. Returns the stored row.
   */
  upsertDeviceSetup(input: UpsertDeviceSetupInput): MaybePromise<DeviceSetupEntity>;
  /** Rows of one user, newest last_seen_at first. Empty array when none. */
  listDeviceSetups(userId: string): MaybePromise<DeviceSetupEntity[]>;

  // ── Decision audit records ──
  //
  // One row per judged question. Rows are never updated or deleted by the store.
  insertDecisionRecord(record: DecisionRecord): MaybePromise<void>;
  /** Newest `created_at` first. `feature` narrows the list. */
  listDecisionRecords(query: ListDecisionRecordsQuery): MaybePromise<DecisionRecord[]>;

  // ── InstanceUpstreamConfig (v2 模型组) ──
  //
  // 语义详见 docs/design/2026-08-25-instance-upstream-config.md §5 / §6。
  // 关键约束(store 层必须保证):
  //   1. group_id 由 store 生成 (dflt-<r> / grp-<r> / ext-<r>)。
  //   2. default / extraction 每实例最多 1 行(UNIQUE partial index)。
  //   3. Agent and name rules apply inside one scope. Instance scope = default and custom
  //      groups that are not `subscription_pool`: each agent is in at most one of them.
  //      Team scope = `subscription_pool` groups of one team: each agent is in at most one of
  //      them. Group names are unique per scope, and source names are unique per team_id.
  //      A write checks the rows of its scope in a transaction; a clash throws
  //      InstanceUpstreamWriteConflictError("agents_overlap" / "name_duplicate" /
  //      "source_name_duplicate"). A pool group without a team is in no team scope.
  //   4. version 字段乐观锁:update / toggle 传入 expected_version,不匹配抛
  //      InstanceUpstreamWriteConflictError("version_mismatch")。SQLite 侧
  //      同时用 BEGIN IMMEDIATE 加事务锁,双重保护。
  //   5. seed 幂等:listGroups 见空表触发 ensureDefaultSeeded;两个并发写入
  //      靠 default 单例 UNIQUE 约束兜底。

  /** 按 group_id 精确获取一行(不存在返 null)。 */
  getInstanceUpstreamGroup(groupId: string): MaybePromise<InstanceUpstreamConfigEntity | null>;

  /**
   * 列出该实例的所有行(default + custom + extraction),按 group_type 排序
   * (default 首、custom 次、extraction 末),同类按 updated_at DESC。
   * The filter can select by `group_type`, exact `team_id` and `mode`.
   * 触发 ensureDefaultSeeded:如果表内 0 default 行且传入 supported-agents
   * 非空,自动 seed 一条 default 行(agents=supportedAgents, enabled=true)。
   * 传 undefined 时不触发 seed。
   */
  listInstanceUpstreamGroups(
    filter?: InstanceUpstreamConfigFilter,
    seedIfEmpty?: SupportedAgent[],
  ): MaybePromise<InstanceUpstreamConfigEntity[]>;

  /**
   * 创建新组:custom / default(仅 seed 内部用) / extraction。
   * 冲突场景:
   *   - default_already_exists / extraction_already_exists → 抛 InstanceUpstreamWriteConflictError
   *   - agents 与其他行重叠 → agents_overlap (only rows of the same scope count)
   *   - team_required: a `subscription_pool` group must have a non-empty `team_id`
   * The store keeps `team_id` only on a pool group. A pool group is checked against the pool
   * groups of its team; every other group against the instance scope.
   */
  createInstanceUpstreamGroup(
    input: CreateInstanceUpstreamGroupInput,
  ): MaybePromise<InstanceUpstreamConfigEntity>;

  /**
   * PATCH 更新已存在的组;冲突场景:
   *   - group_not_found / group_type_mismatch / version_mismatch / agents_overlap
   *   - team_required: the update changes a group without a team into a `subscription_pool` group
   * A group that leaves the `subscription_pool` mode loses its team and joins the instance scope.
   */
  updateInstanceUpstreamGroup(
    input: UpdateInstanceUpstreamGroupInput,
  ): MaybePromise<InstanceUpstreamConfigEntity>;

  /**
   * Replace the fetched model list of a group. `merge` gets the stored group and returns the patch;
   * the store runs it against the latest row, so a model tick made while a fetch ran is kept.
   * Touches no other column. Raises group_not_found when the group is gone.
   */
  updateGroupSourceModels(
    groupId: string,
    merge: (current: InstanceUpstreamConfigEntity) => SourceModelsPatch,
  ): MaybePromise<InstanceUpstreamConfigEntity>;

  /** toggle enabled 快捷接口(是 update 的语法糖,同样支持 expected_version)。 */
  toggleInstanceUpstreamGroup(
    input: ToggleInstanceUpstreamGroupInput,
  ): MaybePromise<InstanceUpstreamConfigEntity>;

  /**
   * Move one agent from some groups into another group in one transaction, so the agent is never
   * left in no group or in two groups. The target can be created in the same transaction.
   * All groups of one move must be in the same scope: the instance scope, or the pool groups of
   * one team. A created target is in the instance scope.
   * Throws InstanceUpstreamWriteConflictError:
   *   - group_not_found: a source or the target group does not exist (or is an extraction row),
   *     or the groups of the move are not in one scope
   *   - agents_overlap: a group of the same scope, other than the source and target, holds the agent
   *   - name_duplicate: the group to create has a name that is already used in the instance scope
   *   - team_required: the group to create is a `subscription_pool` group
   */
  moveAgentBetweenUpstreamGroups(
    input: MoveAgentBetweenUpstreamGroupsInput,
  ): MaybePromise<MoveAgentBetweenUpstreamGroupsResult>;

  /** 物理删除,不存在返 false。 */
  deleteInstanceUpstreamGroup(
    input: DeleteInstanceUpstreamGroupInput,
  ): MaybePromise<boolean>;

  /**
   * 幂等确保 default 行存在。给存量实例首次直接调 create/update/toggle/delete
   * 等写入接口时兜底 seed —— 只走过 list 的实例会自动 seed,但 Panel 也可能不经
   * list 直接进入 "新建 custom" 或 extraction 流程,那种情况下若不 seed,后续
   * 请求会撞 AGENT_NOT_CONFIGURED。
   *
   * 语义:
   *   - supported 为空 → no-op(尊重 list 侧 "undefined 不 seed" 的约定)
   *   - 表内已存在 default → no-op
   *   - 无 default → INSERT 一行(agents=supported、mode=official、enabled=true、
   *     snapshot=supported),与 list 侧 seed 分支完全一致
   *   - 并发 seed → 依赖 default 行的 UNIQUE partial index 兜底
   *
   * 不做 diff-append(方案 E 的收敛只在 list 时跑,避免所有写入路径都刷 snapshot)。
   */
  ensureDefaultSeeded(supported: SupportedAgent[]): MaybePromise<void>;

  // ── Subscription accounts (accounts of groups in `subscription_pool` mode) ──
  //
  // Deleting an upstream group deletes its accounts. Writes use the `version` field as an
  // optimistic lock. A failed check throws SubscriptionAccountWriteConflictError.

  /** List accounts of one group, or of all groups when `groupId` is not given. Oldest first. */
  listSubscriptionAccounts(groupId?: string): MaybePromise<SubscriptionAccountEntity[]>;

  /** Get one account by `account_id`. Returns null when it does not exist. */
  getSubscriptionAccount(accountId: string): MaybePromise<SubscriptionAccountEntity | null>;

  /**
   * Create an account, or replace the tokens of the account that has the same
   * `provider_account_id` in the group. On replace, the name, enabled switch and usage stay.
   * A status of `auth_error` becomes `active` because the new tokens fix it.
   * Throws `group_not_found` and `name_duplicate`.
   */
  upsertSubscriptionAccountByProviderId(
    input: UpsertSubscriptionAccountInput,
  ): MaybePromise<UpsertSubscriptionAccountResult>;

  /**
   * Apply a patch. When `expectedVersion` is given and does not match, throws
   * `version_mismatch`. Throws `account_not_found` and `name_duplicate`.
   */
  updateSubscriptionAccount(
    accountId: string,
    patch: UpdateSubscriptionAccountPatch,
    expectedVersion?: number,
  ): MaybePromise<SubscriptionAccountEntity>;

  /** Delete one account. Returns false when it does not exist. */
  deleteSubscriptionAccount(accountId: string): MaybePromise<boolean>;
}

/** 后端类型。 */
export type MetadataBackend = "sqlite" | "mongodb" | "mysql";

export type { TeamRole };

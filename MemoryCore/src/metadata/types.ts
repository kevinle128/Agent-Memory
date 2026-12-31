/**
 * Metadata module — Entity types & shared contracts.
 *
 * 对应设计文档 08-metadata-migration-and-permission-design.md §2 / §6。
 *
 * 这是从 team-memory-control 搬迁到记忆内核的元数据实体类型定义。
 * 与 core/store 中已有的简化 entity_* 类型不同，这里是完整的业务模型
 * （含 user_key / password / visibility / acl 等）。
 */

// ============================
// 枚举与字面量类型
// ============================

export type UserStatus = "active" | "inactive" | "invited";
export type UserType = "normal" | "system_admin";
export type TeamStatus = "active" | "archived";
export type TeamRole = "admin" | "member" | "reviewer" | "service";
export type MemberStatus = "active" | "removed";
export type AgentStatus = "active" | "inactive";
export type TaskStatus = "running" | "completed";
/**
 * Task 来源的**大类**，不编码具体来源系统。
 *
 * - `manual`：用户在看板手工新建。
 * - `external`：从第三方需求/任务系统导入。具体是哪个系统
 *   （tapd / jira / …）一律读 `metadata_json.external.provider`。
 * - `other`：其它。
 * - `plane`：Plane 工作项。`task_id` 即 Plane 工作项 UUID，任务编码（如 NT-42）放在 `source_key`。
 *
 * 刻意**不**把每个来源做成枚举项：那会让新增来源变成「改类型定义 + 改所有
 * 引用处」的散弹式改动。来源标识是开放集合，放在 metadata 里才可扩展。
 */
export type TaskSourceType = "manual" | "external" | "other" | "plane";

export type AssetType = "skill" | "llm_wiki" | "code_graph" | "chat_memory";
export type AssetVisibility = "private" | "team" | "restricted" | "agent" | "task";
export type AssetStatus =
  | "draft"
  | "candidate"
  | "approved"
  | "deprecated"
  | "archived"
  | "failed";

export type InjectionMode = "direct" | "summary" | "tool" | "reference";

/** 权限动作（6 类）。 */
export type Permission =
  | "read"
  | "write"
  | "delete"
  | "assign"
  | "share"
  | "use";

/** ACL 授权主体类型。 */
export type AclSubjectType = "user" | "team_role" | "agent";

/** ACL 效果（一期仅 allow，deny 预留）。 */
export type AclEffect = "allow" | "deny";

// ============================
// 实体类型
// ============================

export type UserKeyStatus = "active" | "revoked";

export interface UserEntity {
  user_id: string;
  /** scrypt+pepper 哈希后的密码（`$scrypt$...`），可空。 */
  password?: string | null;
  auth_provider: string;
  external_id: string;
  username: string;
  display_name?: string | null;
  email?: string | null;
  raw_profile_json: string;
  status: UserStatus;
  user_type: UserType;
  created_at: string;
  updated_at: string;
  metadata_json: string;
}

export interface TeamEntity {
  team_id: string;
  name: string;
  description?: string | null;
  owner_user_id: string;
  status: TeamStatus;
  created_at: string;
  updated_at: string;
  metadata_json: string;
}

export interface TeamMemberEntity {
  id: string;
  team_id: string;
  user_id: string;
  role: TeamRole;
  joined_at: string;
  status: MemberStatus;
}

/** team-member/list · get 响应：成员关系 + 读时 JOIN 的 username（不落库）。 */
export interface TeamMemberView extends TeamMemberEntity {
  username: string;
}

export interface AgentEntity {
  agent_id: string;
  team_id: string;
  owner_user_id: string;
  name: string;
  description?: string | null;
  prompt?: string | null;
  visibility: AssetVisibility;
  status: AgentStatus;
  created_at: string;
  updated_at: string;
  metadata_json: string;
}

export interface TaskEntity {
  task_id: string;
  team_id: string;
  creator_user_id: string;
  title: string;
  description?: string | null;
  source_type: TaskSourceType;
  source_url?: string | null;
  /** Code of the task in its source system (for a Plane task, `NT-42`). Null when the source has none. */
  source_key?: string | null;
  status: TaskStatus;
  auto_assign_floating_assets: boolean;
  risk_level?: string | null;
  created_at: string;
  updated_at: string;
  metadata_json: string;
}

export interface TaskAgentEntity {
  id: string;
  task_id: string;
  agent_id: string;
  role_in_task?: string | null;
  status: MemberStatus;
  created_at: string;
}

/** Task/Agent 参与事件日志（append-only）。 */
export interface ParticipationLogEntity {
  id: string;
  team_id: string;
  task_id: string;
  agent_id: string;
  user_id: string;
  source: string;
  metadata_json: string;
  created_at: string;
  updated_at: string;
}

export interface AppendParticipationLogInput {
  team_id: string;
  task_id: string;
  agent_id: string;
  user_id: string;
  created_at?: string;
  source?: string;
  metadata_json?: string;
}

export interface ParticipationLogFilter {
  team_id: string;
  task_id?: string;
  agent_id?: string;
  user_id?: string;
  created_after?: string;
  created_before?: string;
  /** 是否按 user_id 去重；默认 false。 */
  dedupe?: boolean;
}

export interface AssetEntity {
  asset_id: string;
  team_id: string;
  asset_type: AssetType;
  name: string;
  description?: string | null;
  owner_user_id: string;
  source_type: string;
  source_ref?: string | null;
  version: number;
  visibility: AssetVisibility;
  status: AssetStatus;
  confidence?: number | null;
  expires_at?: string | null;
  last_used_at?: string | null;
  usage_count: number;
  content_ref?: string | null;
  created_at: string;
  updated_at: string;
  metadata_json: string;
}

export interface FixedAssetBindingEntity {
  id: string;
  agent_id: string;
  asset_id: string;
  asset_type: AssetType;
  injection_mode: InjectionMode;
  priority: number;
  created_by: string;
  created_at: string;
}

/** 按 asset_type 聚合的固定资产绑定计数（distinct asset_id）。 */
export interface FixedAssetTypeCounts {
  skill: number;
  code_graph: number;
  llm_wiki: number;
  chat_memory: number;
}

/** 单个 agent 的固定资产分配汇总。 */
export interface AgentFixedAssetSummary {
  agent_id: string;
  counts: FixedAssetTypeCounts;
  /** 该 agent 匹配到的 binding 总行数（非去重）。 */
  total: number;
}

/** summary-by-agents 响应。 */
export interface AgentFixedAssetSummaryResult {
  items: AgentFixedAssetSummary[];
  total: number;
}

/** Store/Service：按多 agent 分组统计固定资产绑定。 */
export interface SummarizeAgentFixedAssetsParams {
  agent_ids: string[];
  /** 可选：只统计绑定了该 asset 的行；用于 bound_agent_count。 */
  asset_id?: string;
}

/** Store 层原始聚合行（未补零）。 */
export interface AgentFixedAssetCountRow {
  agent_id: string;
  asset_type: AssetType;
  cnt: number;
}

/** 用户 API 密钥行（存储层，含完整 key_value）。 */
export interface UserKeyEntity {
  key_id: string;
  user_id: string;
  key_value: string;
  name?: string | null;
  status: UserKeyStatus;
  is_default: boolean;
  last_used_at?: string | null;
  expires_at?: string | null;
  created_at: string;
  revoked_at?: string | null;
  metadata_json: string;
}

/** API 脱敏结构（list / get）。 */
export interface UserKeyPublic {
  key_id: string;
  user_id: string;
  /** "device" for a key the device-key issuing path marked; null otherwise. */
  kind?: "device" | null;
  key_prefix: string;
  name?: string | null;
  status: UserKeyStatus;
  is_default: boolean;
  last_used_at?: string | null;
  expires_at?: string | null;
  created_at: string;
  revoked_at?: string | null;
}

/** create 响应：仅此一次返回完整 key_value。 */
export interface UserKeyCreated extends UserKeyPublic {
  key_value: string;
}

export interface AclEntity {
  id: string;
  asset_id: string;
  subject_type: AclSubjectType;
  subject_id: string;
  permission: Permission;
  effect: AclEffect;
  granted_by: string;
  created_at: string;
  updated_at: string;
}

// ============================
// 输入类型（创建/更新）
// ============================

export interface UserPublic {
  user_id: string;
  user_type: UserType;
  username: string;
  created_at: string;
}

/** 公开 user/list 可选过滤（internal list-by-instance 另含 status / user_type）。 */
export interface UserListFilter {
  user_ids?: string[];
  /** 精确匹配用户名（用于查重等场景）。 */
  username?: string;
}

/** user/create 响应：不含 username（见 08 §CreateUserResult）。 */
export interface CreateUserApiResult {
  user_id: string;
  user_type: UserType;
  created_at: string;
  default_user_key: string;
}

export interface InitAdminInput {
  username: string;
  user_key?: string;
}

export interface InitAdminResult {
  user_id: string;
  user_key: string;
}

export interface CreateUserInput {
  user_id?: string;
  /** 内部：init-admin 可指定默认 user_key。 */
  default_key_value?: string;
  /** 存储层默认 `local`（API 不暴露）。 */
  auth_provider?: string;
  /** 存储层默认 `user_id`（API 不暴露）。 */
  external_id?: string;
  username: string;
  display_name?: string | null;
  email?: string | null;
  raw_profile_json?: string;
  status?: UserStatus;
  metadata_json?: string;
  /** 仅存储层内部使用；API create 固定 normal，init-admin 固定 system_admin。 */
  user_type?: UserType;
  /** v3.1：新用户恒 NULL；仅 store 层写入。 */
  password?: string | null;
}

export interface CreateUserKeyInput {
  user_id: string;
  key_value?: string;
  name?: string | null;
  expires_at?: string | null;
  is_default?: boolean;
  metadata_json?: string;
}

export interface CreateTeamInput {
  team_id?: string;
  name: string;
  description?: string | null;
  owner_user_id: string;
  status?: TeamStatus;
  metadata_json?: string;
}

export interface AddTeamMemberInput {
  id?: string;
  team_id: string;
  user_id: string;
  role?: TeamRole;
  status?: MemberStatus;
}

export interface CreateAgentInput {
  agent_id?: string;
  team_id: string;
  owner_user_id: string;
  name: string;
  description?: string | null;
  prompt?: string | null;
  visibility?: AssetVisibility;
  status?: AgentStatus;
  metadata_json?: string;
}

export interface CreateTaskInput {
  task_id?: string;
  team_id: string;
  creator_user_id: string;
  title: string;
  description?: string | null;
  source_type?: TaskSourceType;
  source_url?: string | null;
  source_key?: string | null;
  status?: TaskStatus;
  auto_assign_floating_assets?: boolean;
  risk_level?: string | null;
  metadata_json?: string;
  /** 创建 task 时可同时关联的 agent。 */
  linked_agents?: Array<{ agent_id: string; role_in_task?: string }>;
}

export interface CreateAssetInput {
  /** 由调用方（外部资产系统）提供，元数据模块仅记录与鉴权，不生成 asset_id。 */
  asset_id: string;
  team_id: string;
  asset_type: AssetType;
  name: string;
  description?: string | null;
  owner_user_id: string;
  source_type: string;
  source_ref?: string | null;
  visibility?: AssetVisibility;
  status?: AssetStatus;
  confidence?: number | null;
  expires_at?: string | null;
  content_ref?: string | null;
  metadata_json?: string;
}

export interface FixedAssetBindingInput {
  asset_id: string;
  asset_type: AssetType;
  injection_mode?: InjectionMode;
  priority?: number;
  created_by: string;
}

export interface GrantAclInput {
  id?: string;
  asset_id: string;
  subject_type: AclSubjectType;
  subject_id: string;
  permission: Permission;
  effect?: AclEffect;
  granted_by: string;
}

// ============================
// 过滤器类型
// ============================

export interface AgentFilter {
  status?: AgentStatus;
  /**
   * 组合过滤：与 team_id 一起使用时表示"团队内某用户 owner 的 agent"。
   * 单独使用 owner_user_id 时走 listAgentsByOwner，无需该字段。
   */
  owner_user_id?: string;
  /** 精确匹配 agent 名称（用于查重等场景）。 */
  name?: string;
}

/**
 * Create or refresh a Plane task. The store gets the team the service resolved from the workspace
 * mapping and re-checks that mapping and the caller's membership inside the write.
 */
export interface UpsertTaskInput {
  task_id: string;
  team_id: string;
  plane_host: string;
  workspace_slug: string;
  creator_user_id: string;
  source_type: "plane";
  source_key: string;
  source_url?: string | null;
  title: string;
}

export type UpsertTaskResult =
  | { task: TaskEntity }
  /** The task id belongs to a task of another team. */
  | { conflict: "team" }
  /** The task id belongs to a task that is not a Plane task. */
  | { conflict: "source" }
  /** The workspace no longer maps to the resolved team. */
  | { conflict: "not_mapped" }
  /** The caller is no longer an active member of the resolved team. */
  | { conflict: "not_member" };

/** Link between a Plane workspace and an Agent-Memory team, with the webhook that reports its sessions. */
export interface WebhookEntity {
  webhook_id: string;
  team_id: string;
  plane_host: string;
  workspace_slug: string;
  url: string;
  created_by_user_id: string;
  created_at: string;
  updated_at: string;
}

/** The stored webhook row. Only the delivery worker and the registration check read `secret`. */
export interface WebhookRecord extends WebhookEntity {
  secret: string;
}

export interface RegisterWebhookInput {
  team_id: string;
  plane_host: string;
  workspace_slug: string;
  url: string;
  secret: string;
  rotate_secret?: boolean;
  created_by_user_id: string;
}

export type RegisterWebhookResult =
  | { webhook: WebhookRecord; secret_changed: boolean }
  /** The team is already mapped to another workspace. */
  | { conflict: "team" };

/** State of a session of a Paseo pane. Any state may follow any other: unarchiving a pane goes from completed back to active. */
export type SessionState = "active" | "idle" | "completed";

/** One Paseo pane (one agent id) that works on one task. */
export interface TaskSessionEntity {
  /** The Paseo agent id. */
  session_id: string;
  team_id: string;
  task_id: string;
  user_id: string;
  state: SessionState;
  harness: string | null;
  repo: string | null;
  turns: number;
  started_at: string;
  ended_at: string | null;
  created_at: string;
  /** Strictly increases per session, so a receiver can drop an event older than the row it holds. */
  updated_at: string;
}

/**
 * Bind the caller's session to a task. `team_id` is the team of the task the service authorized;
 * the store checks again that the task is still in it and that the caller is still an active member.
 */
export interface BindSessionInput {
  session_id: string;
  task_id: string;
  team_id: string;
  user_id: string;
}

export type BindSessionResult =
  | { session: TaskSessionEntity }
  | { missing: "task" }
  | { denied: true };

/** The fields a session update may carry; a field that is absent stays as it is. */
export interface SessionPatch {
  state?: SessionState;
  /** `null` clears the value: a pane without a Git remote has no repo. */
  harness?: string | null;
  repo?: string | null;
  turns?: number;
  started_at?: string;
  ended_at?: string | null;
}

/**
 * Update the session of `user_id` in `team_id`, the values the service authorized. The store
 * re-checks both, and the caller's membership, in the write.
 */
export interface UpdateSessionInput {
  session_id: string;
  team_id: string;
  user_id: string;
  patch: SessionPatch;
}

export type UpdateSessionResult =
  | { session: TaskSessionEntity }
  | { missing: "session" }
  | { denied: true };

/** One pending or dead delivery to a webhook: the newest snapshot of one session. At most one row per webhook and session. */
export interface WebhookOutboxRow {
  id: string;
  webhook_id: string;
  session_id: string;
  /** Changes with every new snapshot; the receiver ignores a duplicate. */
  event_id: string;
  /** The JSON body to send, exactly as it is signed. */
  payload: string;
  /** `dead`: not retried until the next change of the session makes it pending again. */
  status: "pending" | "dead";
  attempts: number;
  next_attempt_at: string;
  /** Set while a worker sends the row. */
  lease_until: string | null;
  lease_token: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

/** A row a worker took with a lease. Every finish call needs the token. */
export type ClaimedOutboxRow = WebhookOutboxRow & { lease_token: string };

export interface TaskFilter {
  status?: TaskStatus;
  creator_user_id?: string;
  /** 精确匹配 task 标题（用于查重等场景）。 */
  title?: string;
}

/** team/list 可选过滤（用于查重等场景）。 */
export interface TeamFilter {
  /** 精确匹配 team 名称。 */
  name?: string;
}

export interface AssetFilter {
  asset_type?: AssetType;
  status?: AssetStatus;
  owner_user_id?: string;
  visibility?: AssetVisibility;
}

// ============================
// 通用结果类型
// ============================

/** list 接口分页入参（可选；未传时服务端默认 limit=20、offset=0）。 */
export interface PaginationInput {
  limit?: number;
  offset?: number;
}

/** 解析后的分页参数（limit/offset 均有确定值）。 */
export interface PaginationParams {
  limit: number;
  offset: number;
}

/** list 接口分页响应信封。 */
export interface PaginatedResult<T> {
  items: T[];
  total: number;
  limit: number;
  offset: number;
}

/** Store 层 list 查询结果（内部分页切片 + 总数）。 */
export interface ListPage<T> {
  items: T[];
  total: number;
}

/** internal list-by-instance 可选过滤（扩展 UserListFilter）。 */
export interface InstanceUserListFilter extends UserListFilter {
  status?: UserStatus;
  user_type?: UserType;
}

export interface BatchDeleteResult {
  deleted_ids: string[];
  failed: Array<{ id: string; reason: string }>;
}

// ============================
// ConfigParam 类型
// ============================

export type ConfigParamScope = "global" | "user";

export interface ConfigParamEntity {
  id: number;
  scope: ConfigParamScope;
  user_id: string | null;
  module: string;
  param_name: string;
  param_value: string;
  description: string;
  created_at: string;
  updated_at: string;
}

export interface UpsertConfigParamInput {
  scope: ConfigParamScope;
  user_id?: string | null;
  module: string;
  param_name: string;
  param_value: string;
  description: string;
}

export interface ListConfigParamsFilter {
  scope?: ConfigParamScope;
  module: string;
  userId?: string;
  paramNames?: string[];
}

// ============================
// User Session Default（v3.3 新增）
// ============================
//
// 对应设计文档: MemoryProxy/docs/design/2026-10-10-user-session-default-design.md
//
// "用户级 session 默认配置" —— 每个 user_id 至多一行,保存 (team_id, agent_id,
// task_id) 三元组。task_id === DEFAULT_TASK_SENTINEL ("default") 表示"不绑定
// 任何 Task"(与 Proxy 侧 sessionInit.defaultTaskId 字面量契约一致)。
//
// Service 层对 "default" 字面量走短路, 不去 Core 里 requireEntity(Task) —— 内核中
// 不存在 id="default" 的 task, 强校验会报 entity_not_found。详见
// user-session-default-service.ts。

/**
 * 用户选"不绑定任何 Task"时存入 task_id 的字面量。
 *
 * ⚠️ 必须和 Proxy 侧 `sessionInit.defaultTaskId` 的默认值 (MemoryProxy/src/config.ts:97)
 * 保持一致 —— 整条 session-init 链路已经围绕这个字面量建立识别机制 (Proxy
 * `session/codebuddy/init.ts` 10+ 处 `task_id !== config.defaultTaskId` 短路)。
 */
export const DEFAULT_TASK_SENTINEL = "default";

export interface UserSessionDefaultEntity {
  user_id: string;
  team_id: string;
  agent_id: string;
  /** 真实 task_id 或字面量 DEFAULT_TASK_SENTINEL。 */
  task_id: string;
  created_at: string;
  updated_at: string;
}

export interface UpsertUserSessionDefaultInput {
  user_id: string;
  team_id: string;
  agent_id: string;
  task_id: string;
}

// ============================
// Device Setup
// ============================
//
// Per-user record of the machines on which the client hook is installed.
// The proxy writes one row for each hook report. The identity key is
// (user_id, device_id, client). Time fields use ISO 8601 strings, the same
// format as UserSessionDefaultEntity.

export interface DeviceSetupEntity {
  user_id: string;
  device_id: string;
  /** Client name, for example "claude-code". Lower case letters, digits and "-". */
  client: string;
  os: string;
  arch: string;
  hostname: string;
  hook_version: string;
  status: "installed";
  /** Time of the first report for this key. An update does not change it. */
  installed_at: string;
  /** Time of the latest report for this key. */
  last_seen_at: string;
}

export interface UpsertDeviceSetupInput {
  user_id: string;
  device_id: string;
  client: string;
  os: string;
  arch: string;
  hostname: string;
  hook_version: string;
}

// ============================
// InstanceUpstreamConfig 类型（v2 模型组结构）
// ============================
//
// 对应设计文档 docs/design/2026-08-25-instance-upstream-config.md §5.1。
// v2 从"一行=一 agent"重构为"一行=一模型组"：
//   - default 组:每实例最多 1 行,mode=official,name 固定"官方内置"
//   - custom 组:0~N 行,mode ∈ {custom_unified, custom_passthrough},name 用户自定义
//   - extraction 行:0 或 1 行,mode=custom_unified,agents 恒 [],name 固定"抽取模型"
//
// 与 v1 的核心差异:
//   - agents 从"每行一个 agent_source"升级为"每行一个 agents 数组"
//   - 引入 group_id (前缀 ULID) + group_type + name + enabled 字段
//   - agents 全域唯一(default + custom 不重叠)
//   - MongoDB 版本乐观锁(version 字段)保护并发写

export type GroupType = "default" | "custom" | "extraction" | "embedding" | "decision";

/** One model of a model source, as stored on the group. `id` is the provider id and may contain `/`. */
export interface SourceModelEntry {
  id: string;
  display_name: string;
  enabled: boolean;
  available: boolean;
  first_seen_at: string;
  last_seen_at: string;
}

/**
 * Fields that turn a group into a named model source. A group with an empty `source_name`
 * is not a source and keeps the defaults below.
 */
export interface InstanceUpstreamSourceFields {
  /** Name used as the model id prefix. Empty = the group is not a source. Unique when not empty. */
  source_name: string;
  source_provider: string;
  source_formats: string[];
  source_agents: string[];
  source_enabled: boolean;
  source_models: SourceModelEntry[];
  source_models_fetched_at: string | null;
  source_models_error: string | null;
}
export type UpstreamMode =
  | "official"
  | "custom_unified"
  | "custom_passthrough"
  /** Requests use a pool of subscription accounts that belong to this group. */
  | "subscription_pool";

/** default 组 name 固定值（用户不可改）。 */
export const DEFAULT_GROUP_NAME = "官方内置";
/** extraction 行 name 固定值（用户不可改）。 */
export const EXTRACTION_GROUP_NAME = "抽取模型";
export const EMBEDDING_GROUP_NAME = "Embedding provider";

/**
 * 实例上游配置行（存储层实体）。
 *
 * 一行 = 一个模型组(default / custom / extraction)。
 * agents 字段以 JSON 数组形式存储(SQLite 用 TEXT 存 JSON, MongoDB 用原生数组)。
 * MongoDB 侧额外多一个 `version` 字段(乐观锁,§5.3);SQLite 不需要。
 */
export interface InstanceUpstreamConfigEntity extends InstanceUpstreamSourceFields {
  id: number;
  /** 后端生成的组 ID:`dflt-<random>` / `grp-<random>` / `ext-<random>`。 */
  group_id: string;
  group_type: GroupType;
  /**
   * Team that owns the group. Only a `subscription_pool` group has a team; every other group has
   * `''` (instance scope). A pool group with `''` comes from a database made before pools had a
   * team, and no team uses it. A group never changes its team.
   */
  team_id: string;
  /** custom: 用户自定义;default 固定 DEFAULT_GROUP_NAME;extraction 固定 EXTRACTION_GROUP_NAME。 */
  name: string;
  /**
   * default / custom 组:显式管理的 agent 列表(可 0~N);extraction 行:恒 []。
   * Instance scope: each agent is in at most one default or custom group that is not a pool.
   * Team scope: each agent is in at most one pool group of the same team.
   */
  agents: string[];
  /**
   * 三种 group_type 的 enabled 语义不同:
   *   - default:  false = 命中该组的 agent 请求报 UPSTREAM_DISABLED
   *   - custom:   false = 命中该组的 agent 请求报 UPSTREAM_DISABLED
   *   - extraction: false = 优雅回退到全局 upstream(不报错)
   */
  enabled: boolean;
  mode: UpstreamMode;
  base_url: string;
  api_key: string;
  model_id: string;
  embedding_dimensions: number;
  description: string;
  created_at: string;
  updated_at: string;
  /** 乐观锁版本号。MongoDB 每次写入 $inc:1；SQLite 忽略此字段（依赖 BEGIN IMMEDIATE 事务）。 */
  version: number;
  /**
   * 仅 default 组有值:上次 listGroups 时看到的 supported-agents 全集快照(去重 + 排序)。
   *
   * 用于"Proxy 新增 agent 后自动补齐 default.agents"逻辑(见 store 层
   * `_syncDefaultAgentsWithSnapshot`):
   *   - Proxy 加了 cursor,supported-agents 从 [old8] 变 [old8+cursor]
   *   - listGroups 触发 diff:supported - snapshot = [cursor]
   *   - 自动 append 到 default.agents,同时更新 snapshot = [old8+cursor]
   *   - 用户主动 remove 的 agent(agents 里没,但 snapshot 里有)保留决策不变
   *
   * 存量实例首次 listGroups 时 snapshot=空 → 视为"用户已认可当前 agents",
   * 直接把 snapshot 填成 agents(不改 agents),后续新增才走 diff-append。
   *
   * custom / extraction 组恒为 [];不参与 diff。
   */
  supported_agents_snapshot: string[];
}

/**
 * create 输入:新建 default (seed 内部用) / custom / extraction 行。
 * group_id 由 store 层生成,调用方不传。
 */
export interface CreateInstanceUpstreamGroupInput extends Partial<InstanceUpstreamSourceFields> {
  group_type: GroupType;
  /**
   * Team of a `subscription_pool` group. It is necessary for a pool group (else `team_required`).
   * The store writes `''` for every other mode.
   */
  team_id?: string;
  name?: string;
  agents?: string[];
  enabled?: boolean;
  mode: UpstreamMode;
  base_url?: string;
  api_key?: string;
  model_id?: string;
  embedding_dimensions?: number;
  description?: string;
}

/**
 * update 输入:PATCH 语义,未传字段保留原值。
 * `api_key`:undefined = 保留原值;空串 = 显式清空。
 */
export interface UpdateInstanceUpstreamGroupInput extends Partial<InstanceUpstreamSourceFields> {
  group_id: string;
  /** 期望的 group_type,用作 dispatch 守卫(与库中不符 → GROUP_TYPE_MISMATCH)。 */
  expected_group_type: GroupType;
  /** 乐观锁:调用方传当前读到的 version,写入时匹配失败 → WRITE_CONFLICT。 */
  expected_version?: number;
  name?: string;
  agents?: string[];
  enabled?: boolean;
  mode?: UpstreamMode;
  base_url?: string;
  api_key?: string;
  model_id?: string;
  embedding_dimensions?: number;
  description?: string;
}

/** What a model list fetch changes on a group. A field that is `undefined` keeps its value. */
export interface SourceModelsPatch {
  source_models?: SourceModelEntry[];
  source_models_fetched_at?: string | null;
  source_models_error?: string | null;
}

/**
 * Input of `moveAgentBetweenUpstreamGroups`: take one agent out of some groups and put it into
 * another group (existing or new) in one transaction.
 */
export interface MoveAgentBetweenUpstreamGroupsInput {
  agent: string;
  /**
   * Groups the agent leaves. A group that does not hold the agent is not changed, except for
   * its `enabled` flag when one is given.
   */
  from: Array<{ group_id: string; enabled?: boolean }>;
  /**
   * The group the agent joins: an existing one, or a custom group to create with the agent in it.
   * A created group is in the instance scope, so it cannot be a pool group.
   */
  to:
    | { group_id: string; enabled?: boolean }
    | { create: Omit<CreateInstanceUpstreamGroupInput, "agents" | "group_type" | "team_id" | keyof InstanceUpstreamSourceFields> };
}

export interface MoveAgentBetweenUpstreamGroupsResult {
  from: InstanceUpstreamConfigEntity[];
  to: InstanceUpstreamConfigEntity;
}

/** toggle 单字段快捷接口输入(是 update 的语法糖)。 */
export interface ToggleInstanceUpstreamGroupInput {
  group_id: string;
  enabled: boolean;
  expected_version?: number;
}

/** delete 输入:按 group_id 物理删除。 */
export interface DeleteInstanceUpstreamGroupInput {
  group_id: string;
}

/** 查询过滤(list 用)。 */
export interface InstanceUpstreamConfigFilter {
  group_type?: GroupType;
  /** Exact team id. `''` selects the groups without a team. */
  team_id?: string;
  mode?: UpstreamMode;
}

/**
 * Result of a team delete. `deleted_pool_account_ids` lists the subscription accounts that went
 * with the pool groups of the deleted teams, so the caller can stop their timers. It is internal
 * and is not part of the public `team/delete` response.
 */
export type DeleteTeamsResult = BatchDeleteResult & { deleted_pool_account_ids: string[] };

/** supported-agents 单元(Core yaml 里读出来,也是本模块 seed default agents 的来源)。 */
export interface SupportedAgent {
  agent_source: string;
  protocol: "anthropic" | "openai-chat" | "openai-responses" | "gemini";
  display_name: string;
  /** true = the agent picks one of many model sources by the `<source>/<model>` prefix. */
  multi_source?: boolean;
  /** Wire formats the client can send through the proxy. Defaults to the one of `protocol`. */
  formats?: string[];
}

/**
 * 写入冲突:并发写入时 agents 重叠、group_id 缺失、version 不匹配等。
 * Store 层直接抛此错(不依赖 service 层的 MetadataError,避免反向依赖)。
 */
// ── Langfuse connection of a team ──

/** `secret_key` is stored as the other upstream keys are and is never returned by a public API. */
export interface TeamLangfuseEntity {
  team_id: string;
  enabled: boolean;
  host: string;
  public_key: string;
  secret_key: string;
  project_name: string;
  version: number;
  updated_at: string;
}

/** With `expected_version`, the write happens only on that version of an existing row. */
export type UpsertTeamLangfuseInput = Omit<TeamLangfuseEntity, "version" | "updated_at"> & { expected_version?: number };

// ── Switches of a team that can choose members ──

export type TeamSwitchMode = "off" | "some" | "all";

/** A time span the switch was on, in epoch ms, for these members; `users` is null for the whole team. `to` is null while it is still on. */
export interface SwitchPeriod {
  from: number;
  to: number | null;
  users: string[] | null;
}

// ── Task analysis switch of a team ──

export interface TeamSkillAnalysisEntity {
  team_id: string;
  mode: TeamSwitchMode;
  user_ids: string[];
  periods: SwitchPeriod[];
  version: number;
  updated_at: string;
}

/** With `expected_version`, the write happens only on that version of an existing row. */
export type UpsertTeamSkillAnalysisInput = {
  team_id: string;
  mode: TeamSwitchMode;
  user_ids: string[];
  expected_version?: number;
};

/** The switch as both stores read it: the mode and the members are those of the open period. */
export function readTeamSkillAnalysis(
  row: Pick<TeamSkillAnalysisEntity, "team_id" | "periods" | "version" | "updated_at">,
): TeamSkillAnalysisEntity {
  // A period of an earlier version has no `users`: it was on for the whole team.
  const periods = row.periods.map((p) => ({ from: p.from, to: p.to, users: p.users ?? null }));
  const open = periods.at(-1)?.to === null ? periods.at(-1) : undefined;
  return {
    team_id: row.team_id, mode: !open ? "off" : open.users === null ? "all" : "some", user_ids: open?.users ?? [],
    periods, version: row.version, updated_at: row.updated_at,
  };
}

// ── Memory extraction switch of a team ──

export interface TeamMemoryExtractionEntity {
  team_id: string;
  mode: TeamSwitchMode;
  user_ids: string[];
  periods: SwitchPeriod[];
  version: number;
  updated_at: string;
}

export type UpsertTeamMemoryExtractionInput = {
  team_id: string;
  mode: TeamSwitchMode;
  user_ids: string[];
  expected_version?: number;
};

/** A changed mode or member list ends the open period and starts one; a save that changes nothing keeps the list. */
export function nextSwitchPeriods(
  periods: SwitchPeriod[],
  mode: TeamSwitchMode,
  userIds: string[],
  now: number,
): SwitchPeriod[] {
  const current = periods.at(-1);
  const currentMode = current?.to === null ? (current.users === null ? "all" : current.users.length ? "some" : "off") : "off";
  const same = currentMode === mode && (mode !== "some" ||
    [...(current?.users ?? [])].sort().join("\0") === [...userIds].sort().join("\0"));
  if (same) return periods;
  const closed = current?.to === null ? [...periods.slice(0, -1), { ...current, to: now }] : periods;
  return mode === "off" ? closed : [...closed, { from: now, to: null, users: mode === "all" ? null : [...userIds] }];
}

export class InstanceUpstreamWriteConflictError extends Error {
  constructor(
    public readonly reason: "agents_overlap" | "name_duplicate" | "group_not_found" | "group_type_mismatch" | "version_mismatch" | "default_already_exists" | "extraction_already_exists" | "embedding_already_exists" | "decision_already_exists" | "source_name_duplicate" | "team_required",
    message: string,
    public readonly detail?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "InstanceUpstreamWriteConflictError";
  }
}

export const SINGLETON_EXISTS_REASON = {
  default: "default_already_exists",
  extraction: "extraction_already_exists",
  embedding: "embedding_already_exists",
  decision: "decision_already_exists",
} as const;

// ============================
// Subscription account types
// ============================
//
// A Subscription Account is one paid Claude or ChatGPT login that a group in
// `subscription_pool` mode uses on behalf of its members. Tokens are stored in plain
// text, like `api_key` of an upstream group. They must never be returned by a public API.

export type SubscriptionProvider = "claude" | "codex" | "antigravity";
export type SubscriptionAccountStatus = "active" | "exhausted" | "auth_error" | "plan_error" | "disabled";

/**
 * One usage limit of an account (5 hour window, 7 day window, weekly per-model window).
 * Times are epoch milliseconds.
 */
export interface SubscriptionQuotaWindow {
  name: string;
  /** Model the window applies to. Null or absent means the window is shared by all models. */
  model_scope?: string | null;
  used_pct: number;
  /** Reset time of the window. Null when the provider did not tell it. */
  resets_at: number | null;
  observed_at: number;
  /** Where the observation came from, for example a response header, the usage API or a 429. */
  source: string;
  /** Display name of the quota group (AntiGravity). Absent for a window of one model or a shared window. */
  group_label?: string;
  /**
   * Model ids that this window stops when it is full (AntiGravity). When set, the window applies
   * to these models instead of the single model in `model_scope`.
   */
  shared_models?: string[];
}

export interface SubscriptionAccountUsage {
  windows: SubscriptionQuotaWindow[];
}

/** One usage-limit reset credit of a subscription account, as the provider reported it. */
export interface SubscriptionResetCredit {
  /** Claude grant id or Codex credit id. The redeem call sends it back. */
  id: string;
  /** Claude grant label or Codex title. */
  label: string | null;
  /** Claude `resets_left`. Codex: 1 per available credit. */
  remaining: number;
  /** Claude `resets_total`. Null for Codex. */
  total: number | null;
  /** Epoch milliseconds (Claude `ends_at`, Codex `expires_at`). */
  expires_at: number | null;
  /** Claude `usable_now`. Codex: derived from plan support and the applicable count. */
  usable_now: boolean | null;
  unavailable_reason: string | null;
}

export interface SubscriptionResetCredits {
  /** Sum of `remaining`. */
  available: number;
  /** Claude: grants that are usable now. Codex: the applicable available count. Null when unknown. */
  usable_now: number | null;
  /** Provider reason why there is no credit, such as Claude `no_grant`. Null otherwise. */
  note: string | null;
  /** Epoch milliseconds. */
  observed_at: number;
  /** Only credits with `remaining > 0`, soonest expiry first, no expiry last. */
  credits: SubscriptionResetCredit[];
}

/**
 * Plan values of the provider, kept as the provider sent them. The device login (see
 * `device-logins/login-blob.ts`) maps them into the store of each client, so a client shows the
 * plan of the account. `type` is the Claude `organization_type` or the Antigravity tier id;
 * `rate_limit_tier` is the Claude rate limit tier. Never invented: absent when the provider sent none.
 */
export interface SubscriptionAccountPlan {
  type: string | null;
  rate_limit_tier: string | null;
}

export interface SubscriptionAccountEntity {
  /** `sacc-<random>`. */
  account_id: string;
  group_id: string;
  provider: SubscriptionProvider;
  /** Unique inside the group. */
  display_name: string;
  /** E-mail and plan from the provider profile. For display only. */
  account_label: string;
  /** Admin switch. */
  enabled: boolean;
  status: SubscriptionAccountStatus;
  access_token: string;
  refresh_token: string;
  /** Epoch milliseconds. */
  token_expires_at: number | null;
  /** Identity on the provider side. Unique inside the group. */
  provider_account_id: string;
  /** Cloud project the provider bills requests to (AntiGravity). Null for providers without one. */
  project_id: string | null;
  usage: SubscriptionAccountUsage;
  /**
   * Reset credits from the last usage check. Kept apart from `usage` so a quota report from the
   * proxy, which rewrites `usage`, never drops them. Null when never read or the provider gave none.
   */
  reset_credits: SubscriptionResetCredits | null;
  /** Plan from the last usage check. Null when never read or the provider gave none. */
  plan: SubscriptionAccountPlan | null;
  /** Epoch milliseconds of the last usage change. */
  usage_updated_at: number | null;
  /** Epoch milliseconds. The account counts as Exhausted while `now < exhausted_until`. */
  exhausted_until: number | null;
  /** Consecutive failures of the usage API. */
  usage_fail_count: number;
  /** Consecutive transient failures of the token refresh. */
  refresh_fail_count: number;
  /** Short message without any token. */
  last_error: string | null;
  /** Client sessions bound to the account, as the proxy reported them last. 0 when never reported. */
  active_sessions: number;
  /**
   * Used percentage of a Quota Window at which this account stops getting new Session Bindings.
   * An integer from 50 to 100. Each account has its own value.
   */
  threshold_pct: number;
  /**
   * Weekly usage percentage at which only service members may still use the account. An integer from
   * 50 to 100; 100 means users may use all of it. Has no meaning on an "Only me" account.
   */
  user_limit_pct: number;
  /**
   * The user who added the account as "Only me". Null means a shared account of the team. An owned
   * account is read and changed by its owner and the System Admin only. Selection, login push and the proxy
   * serve it to its owner alone.
   */
  owner_user_id: string | null;
  /** Optimistic lock. Each write adds 1. */
  version: number;
  created_at: string;
  updated_at: string;
}

/**
 * What the proxy may see for one account. The refresh token stays in Core.
 * `provider_account_id` is the Codex `chatgpt-account-id` the proxy sends with the bearer token.
 */
export interface SubscriptionAccountProxyView {
  account_id: string;
  group_id: string;
  provider: SubscriptionProvider;
  provider_account_id: string;
  /** Cloud project of the account (AntiGravity). Null for providers without one. */
  project_id: string | null;
  /** Name that the admin gave the account. For display only. */
  display_name: string;
  /** E-mail and plan from the provider profile. The proxy finds an account by the e-mail in it. */
  account_label: string;
  status: SubscriptionAccountStatus;
  enabled: boolean;
  access_token: string;
  token_expires_at: number | null;
  usage: SubscriptionAccountUsage;
  exhausted_until: number | null;
  /** Threshold of this account (see `SubscriptionAccountEntity.threshold_pct`). */
  threshold_pct: number;
}

/**
 * Input of `upsertSubscriptionAccountByProviderId`. When the group has an account with the
 * same `provider_account_id`, its tokens and label change and refresh failures are cleared; an
 * `auth_error` account returns to `active` (or `disabled` when its switch is off). Its name,
 * enabled switch, usage and exhaustion stay.
 */
export interface UpsertSubscriptionAccountInput {
  group_id: string;
  provider: SubscriptionProvider;
  provider_account_id: string;
  /** Replaces the stored project when set; null or absent keeps it. */
  project_id?: string | null;
  /** Used when the account is created. Ignored when the account exists. */
  display_name: string;
  account_label?: string;
  access_token: string;
  refresh_token: string;
  token_expires_at: number | null;
  /** Non-null when login already proved the account plan cannot serve in this pool; null when proven valid. */
  plan_error?: string | null;
  /**
   * Threshold of a new account. Ignored when the account exists, so a new login keeps the stored
   * value. Absent gives 95. The caller checks the range.
   */
  threshold_pct?: number;
  /**
   * Owner of a new account ("Only me"). Ignored when the account exists, so a new login never
   * changes the owner. Absent or null gives a shared account.
   */
  owner_user_id?: string | null;
}

export interface UpsertSubscriptionAccountResult {
  account: SubscriptionAccountEntity;
  /** True when a new row was created. False when the tokens of an existing row were replaced. */
  created: boolean;
}

/**
 * Patch for `updateSubscriptionAccount`. A field that is `undefined` keeps its value.
 * `null` clears a nullable field.
 */
export interface UpdateSubscriptionAccountPatch {
  display_name?: string;
  account_label?: string;
  enabled?: boolean;
  status?: SubscriptionAccountStatus;
  access_token?: string;
  refresh_token?: string;
  token_expires_at?: number | null;
  usage?: SubscriptionAccountUsage;
  reset_credits?: SubscriptionResetCredits | null;
  /** Replaces the stored plan when set; absent keeps it. */
  plan?: SubscriptionAccountPlan;
  usage_updated_at?: number | null;
  exhausted_until?: number | null;
  usage_fail_count?: number;
  refresh_fail_count?: number;
  last_error?: string | null;
  active_sessions?: number;
  /** The caller checks the range (integer from 50 to 100). */
  threshold_pct?: number;
  /** The caller checks the range (integer from 50 to 100). */
  user_limit_pct?: number;
  /** A user id makes the account "Only me" for that user; null makes it shared. Absent keeps the owner. */
  owner_user_id?: string | null;
}

/** Write conflict of a subscription account. The store throws it so it does not depend on the service layer. */
export class SubscriptionAccountWriteConflictError extends Error {
  constructor(
    public readonly reason: "account_not_found" | "group_not_found" | "name_duplicate" | "version_mismatch",
    message: string,
    public readonly detail?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "SubscriptionAccountWriteConflictError";
  }
}

export interface DecisionRecord {
  record_id: string;
  feature: string;
  provider: string;
  model: string;
  model_version: string;
  question_version: string;
  status: "ok" | "error";
  error_reason: string;
  choice: string;
  probability: number | null;
  evidence: Record<string, string>;
  created_at: string;
}

export interface ListDecisionRecordsQuery {
  feature?: string;
  limit: number;
  offset: number;
}

// ── Models of the steps that call a model of a model source ──

/** The stored names of the settings. A further step is one more entry here, with its default in `metadata_config_params.json`. */
export const SKILL_MODEL_SETTINGS = ["skill_judge", "skill_split", "skill_pair", "skill_group", "skill_author"] as const;
export type SkillModelName = (typeof SKILL_MODEL_SETTINGS)[number];
/** The source id of `skill_pair` that stands for JEV: a fixed word, so the choice holds when its card is removed and added again. */
export const JEV_CHOICE = "jev";

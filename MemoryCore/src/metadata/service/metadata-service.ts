/**
 * MetadataService — 元数据业务编排层。
 *
 * 对应设计文档 §2 / §7 / §10。在 IMetadataStore 之上叠加业务约束：
 *   - createAgent/createTask/createAsset 校验 team 存在
 *   - createTask linkAgents 校验 agent 同 team
 *   - setAgentFixedAssets 用 canBindAsset 校验 visibility
 *   - listAgentFixedAssetsWithDetail 聚合 agent + 详情 +（可选）visibility 过滤 + touchUsage
 *   - checkAssetPermission 懒加载 ACL（角色默认覆盖时不查表）
 *   - user_key 生成/刷新
 *
 * 不感知具体后端（SQLite / MongoDB），保证存储可切换。
 */

import { langfuseAddress, langfuseProject, LangfuseError } from "../../device-capture/langfuse-client.js";
import { errorLogText } from "../../utils/redact-log-text.js";
import { SYNCED_ORIGIN } from "../../core/skill/types.js";
import { DuplicateUserKeyError, type IMetadataStore } from "../store/interface.js";
// UserSessionDefaultService (v3.3): 值 import, 用于 MetadataService.userSessionDefault
// 懒初始化。循环 import 风险: 该 service 回头 import MetadataError (值) + MetadataService
// (类型), MetadataError 是本模块的 class, 顶层 class 声明在 import 之前已完成 hoisting,
// 真实实例化只发生在 Router 调用时, 届时所有模块已完成初始化, 不会 ReferenceError。
import { UserSessionDefaultService as UserSessionDefaultServiceCtor } from "./user-session-default-service.js";
import { DeviceSetupService as DeviceSetupServiceCtor } from "./device-setup-service.js";
import {
  checkPermission,
  canBindAsset,
  roleDefaultCovers,
  type PermCheckResult,
  type PermCheckLogger,
} from "./permission-checker.js";
import {
  maskUserKey, maskKeyValue, isUserKeyExpired, DEFAULT_MAX_ACTIVE_USER_KEYS,
} from "../utils/user-key.js";
import {
  lookupMemorySystemUser,
  isMemorySystemUserKey,
  toMemorySystemVerifyUser,
  type MemorySystemUserConfig,
} from "../system-user.js";
import { resolveUserId } from "./resolve-user-id.js";
import {
  SourceRuleError,
  poolSourceFields,
  resolveSourceWrite,
  sentSourceKeys,
  suggestSourceName,
  type SourceInput,
} from "./model-source-rules.js";
import type { modelCallEraser } from "../../core/report/model-call-store.js";
import type { V3AuthContext } from "../router/auth.js";
import { DEFAULT_INSTANCE_ID, DEFAULT_AUTH_PROVIDER } from "../constants.js";
import {
  canManageUsers,
  canViewUser,
  filterVisibleUsers,
  isSystemAdminUser,
  toPublicUser,
} from "./user-visibility.js";
import type {
  UserEntity,
  UserPublic,
  UserKeyEntity,
  UserKeyPublic,
  UserKeyCreated,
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
  AgentFixedAssetSummary,
  AgentFixedAssetSummaryResult,
  FixedAssetTypeCounts,
  SummarizeAgentFixedAssetsParams,
  AclEntity,
  CreateUserInput,
  InitAdminInput,
  InitAdminResult,
  CreateUserApiResult,
  CreateTeamInput,
  AddTeamMemberInput,
  CreateAgentInput,
  CreateTaskInput,
  WebhookEntity,
  WebhookRecord,
  ClaimedOutboxRow,
  TaskSessionEntity,
  SessionPatch,
  CreateAssetInput,
  FixedAssetBindingInput,
  GrantAclInput,
  AgentFilter,
  TaskFilter,
  AssetFilter,
  BatchDeleteResult,
  AssetType,
  AssetVisibility,
  AssetStatus,
  InjectionMode,
  Permission,
  UserType,
  PaginatedResult,
  PaginationParams,
  InstanceUserListFilter,
  UserListFilter,
  InstanceUpstreamConfigEntity,
  TeamLangfuseEntity,
  UpsertTeamLangfuseInput,
  TeamSkillAnalysisEntity,
  UpsertTeamSkillAnalysisInput,
  TeamMemoryExtractionEntity,
  TeamSwitchMode,
  SwitchPeriod,
  UpsertTeamMemoryExtractionInput,
  SkillModelName,
  InstanceUpstreamConfigFilter,
  CreateInstanceUpstreamGroupInput,
  UpdateInstanceUpstreamGroupInput,
  ToggleInstanceUpstreamGroupInput,
  DeleteInstanceUpstreamGroupInput,
  SupportedAgent,
  GroupType,
  UpstreamMode,
  SubscriptionAccountEntity,
  SubscriptionAccountProxyView,
  SubscriptionAccountStatus,
  SubscriptionProvider,
  DecisionRecord,
} from "../types.js";
import {
  createPendingSubscriptionOAuth,
  parseSubscriptionOAuthCode,
  subscriptionOAuthRequiresPastedState,
  subscriptionAuthorizeUrl,
  type PendingSubscriptionOAuth,
} from "../subscription-pool/authorize-url.js";
import { applyQuotaReport, type SubscriptionQuotaReport } from "../subscription-pool/quota-report.js";
import { antigravityOAuthCredentials, AntigravityOAuthNotConfiguredError } from "../../subscription-pool/providers/antigravity.js";
import { subscriptionAdapterFor, SUPPORTED_SUBSCRIPTION_PROVIDERS } from "../../subscription-pool/providers/index.js";
import { SubscriptionProviderError, type SourceModelReading, type SubscriptionFetch, type SubscriptionProviderAdapter } from "../../subscription-pool/providers/types.js";
import { DEFAULT_CODEX_CLIENT_VERSION } from "../../subscription-pool/config.js";
import {
  ModelCatalogError,
  describeFetchError,
  fetchApiSourceModels,
  fetchPoolSourceModels,
  mergeSourceModels,
  parseFetchableBaseUrl,
} from "../../subscription-pool/model-catalog.js";
import {
  nextRetryDelayMs,
  REFRESH_FAILED,
  refreshAccountTokens,
  RELOGIN_NEEDED,
  withAccountLock,
  type RefreshOptions,
  type RefreshResult,
} from "../../subscription-pool/token-refresher.js";
import { tokenFingerprint } from "../../subscription-pool/token-fingerprint.js";
import { userLimitReached, weeklyUserUsagePct } from "../../subscription-pool/weekly-user-usage.js";
import { checkAccountUsage, refusedTokenKept, rejectedTag, tokenTag, type UsageCheckResult } from "../../subscription-pool/usage-check.js";
import {
  DEFAULT_GROUP_NAME,
  EXTRACTION_GROUP_NAME,
  InstanceUpstreamWriteConflictError,
  SubscriptionAccountWriteConflictError,
  JEV_CHOICE,
} from "../types.js";
import { formatListResult, paginateArray, resolvePagination, wrapPaginated, DEFAULT_PAGINATION } from "../pagination.js";
import { generateId, ID_PREFIX, isGeneratedId } from "../utils/id-generator.js";
import { buildChatMemoryAssetId, CHAT_MEMORY_ASSET_PREFIX, resolveChatMemoryAgentId } from "../utils/chat-memory-asset.js";
import { embeddingProbeReason, getEmbeddingProvider, probeEmbeddingProvider, type OpenAIEmbeddingConfig } from "../../core/store/embedding.js";
import {
  createDecisionProvider as buildDecisionProvider,
  hasDecisionProvider,
  listDecisionProviders,
  DECISION_PROVIDER_NAME_RE,
} from "../../core/decision/registry.js";
import { getParamDef, loadDefaultRegistry } from "../config/param-registry.js";
import { callSource, sourceLevels, type SourceCallError } from "../../skill-judge/source-call.js";
import { levelFor, searchProblem, SKILL_MODEL_STEPS } from "../../skill-judge/model-steps.js";
import { sawNoCall } from "../../skill-suggestions/model.js";
import type { TeamSessions } from "../../skill-suggestions/store.js";
import { decisionFailureReason, type DecisionRuntimeConfig } from "../../core/decision/decision-runner.js";

/** `team_id` of every group that is not a team pool. */
const INSTANCE_SCOPE = "";

/** What a team admin reads and changes for an owner who is no active member. */
const ADMIN_MANAGED_ASSETS: ReadonlySet<AssetType> = new Set(["llm_wiki", "code_graph"]);
/** The same for a delete: the record of a memory can go, its content stays. */
const ADMIN_DELETABLE_ASSETS: ReadonlySet<AssetType> = new Set([...ADMIN_MANAGED_ASSETS, "chat_memory"]);
/** What a list of the assets of absent owners holds of a memory: enough to name it and to delete its record. */
type MemoryName = Pick<AssetEntity, "asset_id" | "team_id" | "asset_type" | "name" | "owner_user_id">;
/** What each row of that list says about the old owner, when they have a display name. Never the login name. */
type OldOwner = { owner_display_name?: string };
type AbsentOwnerRow = (AssetEntity | MemoryName) & OldOwner;
/**
 * Asset ids that stand for an object which the service keeps: a memory of a team and an agent, or a skill (`skl-` is
 * the prefix of every skill id of SkillCore). The service makes these records itself.
 */
const SERVICE_ASSET_ID_PREFIXES = [CHAT_MEMORY_ASSET_PREFIX, "skl-"];

/**
 * The server writes the asset of a synced copy when it makes the copy and when it removes it. A caller does not
 * change, share or remove that record: it says who owns the copy and who may read it.
 */
function syncedCopyRefusal(): MetadataError {
  return new MetadataError("permission_denied", "the asset of a synced copy is written by the server only");
}

// ── 默认 Agent / Team 常量 ──

const DEFAULT_TEAM_NAME = "default-team";
const DEFAULT_TEAM_DESCRIPTION = "系统初始化时自动创建的默认团队，用于存放默认助手";

const DEFAULT_AGENT_NAME = "default-agent";
const DEFAULT_AGENT_DESCRIPTION = "默认助手，可处理通用开发任务与日常协作。";

// prompt 拼接格式与前端手动创建 Agent 完全一致：
// [card.rolePrompt, card.rulesPrompt].filter(Boolean).join('\n\n')
const DEFAULT_AGENT_ROLE_PROMPT = "";
const DEFAULT_AGENT_RULES_PROMPT = "";
const DEFAULT_AGENT_PROMPT = [DEFAULT_AGENT_ROLE_PROMPT, DEFAULT_AGENT_RULES_PROMPT]
  .filter(Boolean)
  .join("\n\n");

// metadata_json 存储拆分后的 role_prompt / rules_prompt，
// 与前端 writeAgentUiMeta / readAgentUiMeta 的 "ui" namespace 格式一致，
// 保证 Agent 详情页「角色定位 prompt」和「规则固定 prompt」分开显示。
const DEFAULT_AGENT_METADATA_JSON = JSON.stringify({
  ui: {
    role_prompt: DEFAULT_AGENT_ROLE_PROMPT,
    rules_prompt: DEFAULT_AGENT_RULES_PROMPT,
  },
});

/** The marker a device key carries in metadata_json, or null. */
function userKeyKind(metadataJson: string | null | undefined): "device" | null {
  try {
    return (JSON.parse(metadataJson || "{}") as { kind?: unknown }).kind === "device" ? "device" : null;
  } catch {
    return null;
  }
}

type TeamLangfuseInput = { team_id: string; host: string; public_key: string; secret_key?: string };

/** 业务校验错误，带可映射到 HTTP 状态的 code。 */
export class MetadataError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    /**
     * 可选:结构化 detail,会带进 envelope response 供前端渲染
     * (如 AGENTS_OVERLAP 的 conflict_groups 列表, DEFAULT_GROUP_IMMUTABLE_FIELDS 的 rejected_fields)。
     */
    public readonly detail?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "MetadataError";
  }
}

/**
 * 清空某个 (team, agent) 的 chat_memory 内容（L0/L1/L2/L3 + 向量 + 文件）。
 *
 * 由 gateway 装配处实现并注入（见 MetadataService.setChatMemoryContentCleaner），
 * 因为内容存放在 IMemoryStore / StorageAdapter，不在 metadata store 里。
 */
export type ChatMemoryContentCleaner = (params: {
  teamId: string;
  agentId: string;
}) => Promise<void>;

/** A subscription account changed. `account` is null after a delete. */
export interface SubscriptionAccountChange {
  accountId: string;
  account: SubscriptionAccountEntity | null;
  /** Set after a transient refresh failure. */
  retryRefreshAt?: number;
  /** Set after one of the first three usage check failures in a row. */
  retryUsageAt?: number;
}

/** Wiring of the subscription pool, set by the gateway. Tests replace the adapters. */
export interface SubscriptionPoolHooks {
  adapterFor: (provider: SubscriptionProvider) => SubscriptionProviderAdapter | null;
  onAccountChanged?: (instanceId: string, change: SubscriptionAccountChange) => void;
  /** Called after a group got its source name for the first time, so its models can be read. */
  onSourceAttached?: (groupId: string) => void;
  /** HTTP client of the model list call for API-key sources. */
  sourceFetch?: SubscriptionFetch;
  /** `client_version` of the ChatGPT model list call. */
  codexClientVersion?: string;
  /**
   * True while Devices refresh the pool tokens (device logins are on for this instance). Core then never calls
   * the provider's token endpoint itself: a second refresher would use a refresh token a Device already
   * rotated and log the account out.
   */
  devicesRefreshTokens?: boolean;
}

/** Time limit of the test call that saves the source of a step. */
const SKILL_MODEL_TEST_TIMEOUT_MS = 45_000;

interface SkillModelStored {
  source_group_id: string;
  model: string;
  thinking: string;
}

/** The models that the task analysis needs. */
export type AnalysisModel = "model" | "pair" | "embedding" | "judge" | "group" | "author";

/** The state of one of them. */
export interface AnalysisModelStatus {
  /** `missing`: no config, or an admin turned it off. `stopped`: a call to it failed. */
  state: "ready" | "stopped" | "missing";
  /** False while the config is off or absent: "on" is refused then, also for a `stopped` model. */
  configOn: boolean;
  /** `problem`: the word for the fault, null when the reason names none. `since`: the first fault of this stop. */
  stop: { step: string; model: string; reason: string; problem: string | null; since: string; next_at: string } | null;
}

/** Wiring of the task analysis, set by the gateway. */
export interface SkillAnalysisHooks {
  /** `memory.skillSuggestions.enabled`. */
  serverEnabled: boolean;
  stopOf: (model: AnalysisModel) => { step: string; reason: string; since: number; nextAt: number } | undefined;
  endStop: (model: AnalysisModel) => void;
  /** The sessions of a team by state, or null while the search does not run. */
  sessionsOf: (teamId: string, userIds?: string[]) => TeamSessions | null;
}

export interface MemoryExtractionHooks {
  serverEnabled: boolean;
}

/** Time limit of one decision provider call (probe and run-time). */
const DECISION_PROVIDER_TIMEOUT_MS = 45_000;

interface DecisionCandidate {
  provider: string;
  endpoint: string;
  model: string;
  apiKey: string;
}

/** One usage check per account for all reports of a refused token. */
const REPORTED_REFUSAL_CHECK_EVERY_MS = 60_000;

/** Usage check failures that get a fast retry (after 1, 5 and 15 minutes). */
const USAGE_FAST_RETRIES = 3;

/** Detect unique constraint violation (SQLite UNIQUE or MongoDB E11000) on a specific column. */
function isUniqueViolation(err: unknown, column?: string): boolean {
  if (!(err instanceof Error)) return false;
  const msg = err.message;
  if (/UNIQUE constraint failed/.test(msg)) {
    return column ? msg.includes(column) : true;
  }
  if ((err as any).code === 11000) {
    if (!column) return true;
    const kp = (err as any).keyPattern;
    return kp ? column in kp : msg.includes(column);
  }
  return false;
}

export interface AgentBasicData {
  agent_id: string;
  team_id: string;
  owner_user_id: string;
  prompt: string | null;
  visibility: AssetVisibility;
  status: string;
}

export interface AgentAssetView {
  asset_id: string;
  asset_type: AssetType;
  name: string;
  description: string | null;
  status: AssetStatus;
  visibility: AssetVisibility;
  injection_mode: InjectionMode;
  priority: number;
  created_at: string;
}

export interface ListWithDetailParams {
  agent_id: string;
  apply_visibility_filter?: boolean;
  touch_usage?: boolean;
  limit?: number;
  offset?: number;
  /** 可选类型过滤：只返回列表中匹配的 asset_type；省略 / 空数组 = 不过滤。 */
  asset_types?: Array<"skill" | "llm_wiki" | "code_graph" | "chat_memory">;
}

export interface AgentFixedAssetDetailResult {
  agent: AgentBasicData;
  items: AgentAssetView[];
  total: number;
  limit: number;
  offset: number;
}

export interface CheckPermissionParams {
  user_id?: string;
  user_key?: string;
  asset_id: string;
  action: Permission;
  agent_id?: string;
}

export interface ListAccessibleAssetsParams {
  user_id?: string;
  user_key?: string;
  team_id?: string;
  action?: Permission;
  asset_type?: AssetType;
  agent_id?: string;
  /**
   * 可选的 visibility 白名单，用于在权限判定后再做二次过滤。
   * 例：`["team"]` = 只返回团队可见的（管控页"团队资产"tab 用）；
   * 不传 = 返回所有可访问的（含自己的 private）。
   * 目的：让前端从 HTTP 响应上就拿不到不需要的数据（安全 + 减小载荷）。
   */
  visibility?: AssetEntity["visibility"] | AssetEntity["visibility"][];
  limit?: number;
  offset?: number;
}

const FILTERED_STATUSES: AssetStatus[] = ["archived", "deprecated", "failed"];

export interface MetadataQuotaLimits {
  maxUsersPerInstance: number;
  maxTeamsPerInstance: number;
}

export const DEFAULT_METADATA_QUOTA_LIMITS: MetadataQuotaLimits = {
  maxUsersPerInstance: 500,
  maxTeamsPerInstance: 100,
};

/** "On" for this person now: the whole team, or a chosen member. */
const switchedOn = (row: { mode: TeamSwitchMode; user_ids: string[] } | null, userId?: string): boolean =>
  row?.mode === "all" || (row?.mode === "some" && !!userId && row.user_ids.includes(userId));

/** A period holds its start and not its end, and only the persons it was on for. */
const periodHolds = (p: SwitchPeriod, time: number, userId?: string): boolean =>
  time >= p.from && (p.to === null || time < p.to) && (p.users === null || (!!userId && p.users.includes(userId)));

/** Lock key that serializes the lookup-or-create of the pool group of one team and provider. */
function poolGroupLockKey(teamId: string, provider: SubscriptionProvider): string {
  return `pool-group:${teamId}:${provider}`;
}

type ModelCallEraser = ReturnType<typeof modelCallEraser>;

export class MetadataService {
  private readonly quota: MetadataQuotaLimits;
  private readonly memorySystemUser?: MemorySystemUserConfig;
  private _configParams?: import("./config-param-service.js").IConfigParamService;
  private _userSessionDefault?: import("./user-session-default-service.js").IUserSessionDefaultService;
  private _deviceSetup?: import("./device-setup-service.js").IDeviceSetupService;

  /**
   * 进程内 LRU 缓存：已确认（在 store 里存在的） chat_memory 资产 id 集合。
   *
   * 命中即可跳过 getAssetById + createAsset + addAgentFixedAsset 三次 DB 往返。
   * 未命中就走完整 ensure 流程，成功后写入缓存。跨进程/多 pod 时各自维护自己
   * 的 LRU —— 一致性由 store 主键约束保证。
   *
   * 用 Map 的插入序 + 达到上限时淘汰最老项。达不到严格 LRU（不做 touch），
   * 但对于这个"只写一次、后续都命中"的场景足够：一旦确认存在，条目要么持续
   * 命中要么被更新的 team+agent 挤走再重新走一遍 DB —— 冷淘汰的代价只是一次
   * 数据库查询。maxSize 由 CHAT_MEMORY_ENSURE_CACHE_SIZE 控制。
   */
  private readonly ensuredChatMemoryAssets = new Map<string, true>();
  private static readonly CHAT_MEMORY_ENSURE_CACHE_SIZE = 4096;

  /**
   * skill 资产登记的进程内 LRU：key = skill_id（即 asset_id）。
   * 语义与 ensuredChatMemoryAssets 一致，短路 ensureSkillAsset 的重复 create+bind。
   */
  private readonly ensuredSkillAssets = new Map<string, true>();
  private static readonly SKILL_ENSURE_CACHE_SIZE = 4096;

  /** 由 gateway 注入的 chat_memory 内容清理器；未注入时归档只删资产不清内容。 */
  private _chatMemoryContentCleaner?: ChatMemoryContentCleaner;
  private _modelCallEraser?: ModelCallEraser;
  /** In-flight Panel logins. A Core restart drops them. The verifier never leaves this process. */
  private readonly subscriptionOAuthPending = new Map<string, PendingSubscriptionOAuth & { teamId: string; userId: string }>();
  private subscriptionPoolHooks: SubscriptionPoolHooks = { adapterFor: subscriptionAdapterFor };
  private decisionFetcher: typeof fetch | undefined;
  private skillAnalysisHooks: SkillAnalysisHooks = {
    serverEnabled: false,
    stopOf: () => undefined,
    endStop: () => {},
    sessionsOf: () => null,
  };
  private memoryExtractionHooks: MemoryExtractionHooks = { serverEnabled: false };

  constructor(
    private readonly store: IMetadataStore,
    private readonly instanceId: string = DEFAULT_INSTANCE_ID,
    private readonly logger: PermCheckLogger = { debug: () => {} },
    quotaLimits?: Partial<MetadataQuotaLimits>,
    memorySystemUser?: MemorySystemUserConfig,
  ) {
    this.quota = { ...DEFAULT_METADATA_QUOTA_LIMITS, ...quotaLimits };
    this.memorySystemUser = memorySystemUser;
  }

  get scopedInstanceId(): string {
    return this.instanceId;
  }

  get configParams(): import("./config-param-service.js").IConfigParamService {
    if (!this._configParams) {
      throw new Error("ConfigParamService not initialized. Call setConfigParamService() after store.init().");
    }
    return this._configParams;
  }

  setConfigParamService(svc: import("./config-param-service.js").IConfigParamService): void {
    this._configParams = svc;
  }

  setSubscriptionPoolHooks(hooks: Partial<SubscriptionPoolHooks>): void {
    this.subscriptionPoolHooks = { ...this.subscriptionPoolHooks, ...hooks };
  }

  setSkillAnalysisHooks(hooks: Partial<SkillAnalysisHooks>): void {
    this.skillAnalysisHooks = { ...this.skillAnalysisHooks, ...hooks };
  }

  setMemoryExtractionHooks(hooks: Partial<MemoryExtractionHooks>): void {
    this.memoryExtractionHooks = { ...this.memoryExtractionHooks, ...hooks };
  }

  // ── UserSessionDefault (v3.3) ──
  //
  // 用户级 session 默认 (team, agent, task) 三元组。
  //
  // 懒初始化: UserSessionDefaultService 自包含 (只依赖 store + 本 metaService),
  // 不需要外部装配。首次访问 .userSessionDefault 时才创建 —— 避免构造期触发
  // 循环 import 执行序问题 (该 service 内部 import { MetadataError } 回本模块)。
  get userSessionDefault(): import("./user-session-default-service.js").IUserSessionDefaultService {
    if (!this._userSessionDefault) {
      this._userSessionDefault = new (UserSessionDefaultServiceCtor as unknown as new (
        store: IMetadataStore, svc: MetadataService,
      ) => import("./user-session-default-service.js").IUserSessionDefaultService)(
        this.store, this,
      );
    }
    return this._userSessionDefault;
  }

  // ── DeviceSetup ──
  //
  // Lazy init, same as userSessionDefault: device-setup-service.ts imports
  // MetadataError from this module, so the instance is not made at construction.
  get deviceSetup(): import("./device-setup-service.js").IDeviceSetupService {
    if (!this._deviceSetup) {
      this._deviceSetup = new (DeviceSetupServiceCtor as unknown as new (
        store: IMetadataStore,
      ) => import("./device-setup-service.js").IDeviceSetupService)(this.store);
    }
    return this._deviceSetup;
  }

  /**
   * 注入「chat_memory 内容清理器」。
   *
   * 为什么用可选钩子而不是直接依赖 store：metadata 层只持有 IMetadataStore
   * （元数据），拿不到 IMemoryStore / StorageAdapter（L0–L3 内容）。归档
   * Agent 时要顺带删掉它的记忆内容，就需要由gateway 装配处把清理能力注入
   * 进来 —— 与 setConfigParamService 同一模式，保持依赖方向不反转。
   *
   * 未注入时 archiveAgent 退化为原行为（只删资产，不清内容），因此
   * 单测/ 迁移脚本等不装配该钩子的场景不受影响。
   */
  setChatMemoryContentCleaner(cleaner: ChatMemoryContentCleaner): void {
    this._chatMemoryContentCleaner = cleaner;
  }

  /** Removes the kept model calls of teams or users before the store removes them. */
  setModelCallEraser(eraser: ModelCallEraser): void {
    this._modelCallEraser = eraser;
  }

  /** Only ids that exist are marked. The returned function takes the ids that the store removed. */
  private async removingModelCalls(
    kind: "team" | "user", ids: string[], find: (id: string) => Promise<unknown>,
  ): Promise<(removed: string[]) => void> {
    if (!this._modelCallEraser) return () => {};
    const known: string[] = [];
    for (const id of ids) if (await find(id)) known.push(id);
    return known.length > 0 ? this._modelCallEraser(kind, known) : () => {};
  }

  /** memory 静态 key 仅用于 auth/verify body，不可作 Header 鉴权。 */
  isConfiguredMemorySystemUserKey(userKey: string): boolean {
    return isMemorySystemUserKey(userKey, this.memorySystemUser);
  }

  private pag(input: { limit?: number; offset?: number }): PaginationParams {
    return resolvePagination(input);
  }

  private async allAclRecords(assetId: string): Promise<AclEntity[]> {
    const out: AclEntity[] = [];
    let offset = 0;
    const limit = 100;
    while (true) {
      const page = await this.store.listAclByAsset(assetId, { limit, offset });
      out.push(...page.items);
      if (offset + page.items.length >= page.total) break;
      offset += limit;
    }
    return out;
  }

  /** internal：按实例分页列出用户（含 system_admin，不脱敏）。 */
  async listUsersByInstance(
    instanceId: string,
    pagination: PaginationParams,
    filter?: InstanceUserListFilter,
  ): Promise<PaginatedResult<UserEntity>> {
    void instanceId;
    const page = await this.store.listUsers(pagination, filter);
    return formatListResult(page, pagination);
  }

  /** 校验用户存在，否则抛 not_found。 */
  private async requireUser(userId: string): Promise<UserEntity> {
    const user = await this.getUserById(userId);
    if (!user) throw new MetadataError("user_not_found", `user not found: ${userId}`);
    return user;
  }

  get rawStore(): IMetadataStore {
    return this.store;
  }

  private async assertUserQuota(): Promise<void> {
    const count = await this.store.countUsers();
    const limit = this._configParams
      ? await this._configParams.getEffectiveInt("quota", "max_users_per_instance")
      : this.quota.maxUsersPerInstance;
    if (count >= limit) {
      throw new MetadataError(
        "user_limit_exceeded",
        `user limit ${limit} reached for instance ${this.instanceId} (current: ${count})`,
      );
    }
  }

  private async assertTeamQuota(): Promise<void> {
    const count = await this.store.countTeams();
    const limit = this._configParams
      ? await this._configParams.getEffectiveInt("quota", "max_teams_per_instance")
      : this.quota.maxTeamsPerInstance;
    if (count >= limit) {
      throw new MetadataError(
        "team_limit_exceeded",
        `team limit ${limit} reached for instance ${this.instanceId} (current: ${count})`,
      );
    }
  }

  // ============================================================
  // User（含 user_key 生成/刷新）
  // ============================================================
  async initAdminUser(input: InitAdminInput): Promise<InitAdminResult> {
    if ((await this.store.countUsers()) > 0) {
      throw new MetadataError("already_initialized", "system already has users; init-admin requires empty database");
    }
    if ((await this.store.countSystemAdmins()) > 0) {
      throw new MetadataError("already_initialized", "system_admin already exists");
    }

    // 核心操作：创建 admin 用户
    const created = await this.createUserWithType(
      { username: input.username, default_key_value: input.user_key },
      "system_admin",
    );

    // 辅助操作：自动创建默认 Team 和 Agent（失败不阻塞核心流程）
    try {
      const team = await this.createTeam({
        name: DEFAULT_TEAM_NAME,
        description: DEFAULT_TEAM_DESCRIPTION,
        owner_user_id: created.user_id,
      });

      try {
        const agentName = `${DEFAULT_AGENT_NAME}-${input.username}`;
        await this.createAgent({
          team_id: team.team_id,
          owner_user_id: created.user_id,
          name: agentName,
          description: DEFAULT_AGENT_DESCRIPTION,
          prompt: DEFAULT_AGENT_PROMPT,
          metadata_json: DEFAULT_AGENT_METADATA_JSON,
          visibility: "team",
          status: "active",
        });
      } catch (err) {
        console.warn(
          `[init-admin] 默认 Agent 创建失败，已跳过 (user=${created.user_id})`,
          errorLogText(err),
        );
      }
    } catch (err) {
      console.warn(
        `[init-admin] 默认 Team 创建失败，已跳过 (user=${created.user_id})`,
        errorLogText(err),
      );
    }

    return { user_id: created.user_id, user_key: created.default_user_key };
  }

  async createNormalUser(input: CreateUserInput): Promise<CreateUserApiResult> {
    return this.createUserWithType(input, "normal");
  }

  /**
   * 仅供 /v3/meta/user/create-with-key 使用：允许 system_admin 在建号时显式指定 user_key。
   *
   * 两层去重：
   *   1. 前置 getUserByKey：正常路径快速失败，不进事务
   *   2. store 层 UNIQUE 约束（DuplicateUserKeyError）：TOCTOU / 并发兜底
   *
   * router 层需先调 assertCanManageUsers 做鉴权。
   */
  async createNormalUserWithKey(input: {
    username: string;
    user_key: string;
    /** 外部认证建号时传（如 WOA 工号），用于下次登录判断是否初次。 */
    external_id?: string;
    /** 外部认证体系标识（如 woa）；与 external_id 同域，缺省回落 local。 */
    auth_provider?: string;
    display_name?: string;
    email?: string;
  }): Promise<CreateUserApiResult> {
    const existing = await this.store.getUserByKey(input.user_key);
    if (existing) {
      throw new MetadataError("duplicate_user_key", "user_key already exists");
    }
    try {
      return await this.createUserWithType(
        {
          username: input.username,
          default_key_value: input.user_key,
          external_id: input.external_id,
          auth_provider: input.auth_provider,
          display_name: input.display_name,
          email: input.email,
        },
        "normal",
      );
    } catch (err) {
      if (err instanceof DuplicateUserKeyError) {
        throw new MetadataError("duplicate_user_key", "user_key already exists");
      }
      throw err;
    }
  }

  /** 未传 auth_provider / external_id 时补默认值（local / user_id）。 */
  private resolveCreateUserInput(
    input: CreateUserInput,
  ): CreateUserInput & { auth_provider: string; external_id: string } {
    // 显式带 external_id = 外部认证建号：即使调用方省略 auth_provider，也要落
    // 到外部域，与 find-by-external 的读取同域。
    // 否则会"写进 local 域、按外部域查"，下次登录被误判为初次。
    const externalId = input.external_id?.trim();
    const authProvider = input.auth_provider?.trim() || DEFAULT_AUTH_PROVIDER;
    if (externalId) {
      return { ...input, auth_provider: authProvider, external_id: externalId };
    }
    const userId = input.user_id ?? generateId(ID_PREFIX.user);
    return { ...input, auth_provider: authProvider, user_id: userId, external_id: userId };
  }

  private async createUserWithType(input: CreateUserInput, userType: UserType): Promise<CreateUserApiResult> {
    const resolved = this.resolveCreateUserInput(input);
    await this.assertUserQuota();
    const user = await this.store.createUser({
      ...resolved,
      password: null,
      user_type: userType,
    });
    const defaultKey = await this.store.getDefaultUserKey(user.user_id);
    if (!defaultKey) {
      throw new MetadataError("internal_error", "default user key not created");
    }
    return {
      user_id: user.user_id,
      user_type: user.user_type,
      created_at: user.created_at,
      default_user_key: defaultKey.key_value,
    };
  }

  async getUserForCaller(userId: string, ctx: V3AuthContext): Promise<UserPublic> {
    const user = await this.getUserById(userId);
    if (!user || !canViewUser(user, ctx)) {
      throw new MetadataError("user_not_found", `user not found: ${userId}`);
    }
    return toPublicUser(user, ctx);
  }

  async getUserById(userId: string): Promise<UserEntity | null> {
    return this.store.getUserById(userId);
  }

  async getUserByKey(userKey: string): Promise<UserEntity | null> {
    return this.store.getUserByKey(userKey);
  }

  async getUserByExternalId(authProvider: string, externalId: string): Promise<UserEntity | null> {
    return this.store.getUserByExternalId(authProvider, externalId);
  }

  /**
   * 外部认证（如 WOA）登录后判断是否初次：按 (auth_provider, external_id) 反查 user。
   *
   * 复用 core 既有的 meta_users.external_id 字段（origin 引入，原为太湖 OAuth2 的
   * sub/工号而设，语义与本需求一致），不新建关联表。
   *
   * 注意：未绑定外部身份的账号，其 external_id 由 resolveCreateUserInput 兜底填
   * user_id（`usr-xxx`），与工号格式不同，因此不会误命中。
   */
  async findUserByExternalId(
    externalId: string,
    authProvider?: string,
  ): Promise<UserEntity | null> {
    const provider = authProvider?.trim() || DEFAULT_AUTH_PROVIDER;
    return this.store.getUserByExternalId(provider, externalId);
  }

  /**
   * 把外部认证唯一标识绑定到**已有**账号（存量账号接入外部认证）。
   *
   * 只写 external_id，**不改 auth_provider**——存量账号原本用 user_key 登录，
   * 绑定后仍可用原 user_key 登录，外部认证只是新增一种入口。
   *
   * 冲突：该 external_id 已绑到**另一个** user 时抛错，避免一个外部身份对应多个账号。
   * 幂等：重复绑定同一个 external_id 到同一 user 直接返回。
   */
  async bindExternalIdToUser(
    userId: string,
    externalId: string,
    authProvider?: string,
    displayName?: string,
  ): Promise<UserEntity> {
    const provider = authProvider?.trim() || DEFAULT_AUTH_PROVIDER;
    // 先确认目标账号存在，避免把外部身份绑到不存在的 user 上。
    const user = await this.requireUser(userId);

    const existing = await this.store.getUserByExternalId(provider, externalId);
    if (existing && existing.user_id !== userId) {
      throw new MetadataError(
        "external_id_already_bound",
        `external_id is already bound to another user: ${existing.user_id}`,
      );
    }

    // 绑定前先摘掉"未绑定占位 external_id"（= user_id）可能带来的误撞：
    // 目标账号若正持有占位值，而待绑的 external_id 恰好等于它（极端场景），
    // 上面的 existing 判定会被自己命中而提前返回，故统一走一次写入。
    const patch: Partial<UserEntity> = {
      external_id: externalId,
      auth_provider: provider,
    };
    // 展示名只在"有值且目标账号当前为空"时补写：
    // 不覆盖人工改过的名字，也不把 IdP 的空值写进去把已有名字抹掉。
    const incomingName = displayName?.trim();
    if (incomingName && !user.display_name) patch.display_name = incomingName;

    if (existing && existing.user_id === userId && !patch.display_name) return user;

    const updated = await this.store.updateUser(userId, patch);
    if (!updated) throw new MetadataError("user_not_found", `user not found: ${userId}`);
    return updated;
  }

  async deleteUsersForCaller(userIds: string[], ctx: V3AuthContext): Promise<BatchDeleteResult> {
    if (!canManageUsers(ctx)) {
      throw new MetadataError("permission_denied", "user management requires system admin");
    }
    let deletingSystemAdmins = 0;
    for (const id of userIds) {
      const u = await this.getUserById(id);
      if (u && isSystemAdminUser(u)) deletingSystemAdmins++;
    }
    const totalAdmins = await this.store.countSystemAdmins();
    if (totalAdmins > 0 && totalAdmins - deletingSystemAdmins < 1) {
      throw new MetadataError("last_system_admin", "cannot delete the last system_admin user");
    }
    return this.deleteUsers(userIds);
  }

  async deleteUsers(userIds: string[]): Promise<BatchDeleteResult> {
    const finish = await this.removingModelCalls("user", userIds, (id) => this.getUserById(id));
    let removed: string[] = [];
    try {
      const result = await this.store.deleteUsers(userIds);
      removed = result.deleted_ids;
      return result;
    } finally {
      finish(removed);
    }
  }

  async listUsersForCaller(
    input: { team_id?: string } & UserListFilter,
    ctx: V3AuthContext,
    pagination: PaginationParams,
  ): Promise<PaginatedResult<UserPublic>> {
    const filtersPresent = !!(input.user_ids?.length || input.username);
    const storeFilter = this.buildUserListStoreFilter(input);

    if (!input.team_id) {
      if (!ctx.isSystemAdmin) {
        throw new MetadataError("missing_team_id", "team_id is required for non-system-admin callers");
      }
      const page = await this.store.listUsers(pagination, storeFilter);
      const items = filterVisibleUsers(page.items, ctx);
      return formatListResult({ items, total: page.total }, pagination);
    }

    const teamId = input.team_id;

    if (ctx.isSystemAdmin) {
      const page = await this.store.listUsersByTeam(teamId, pagination, storeFilter);
      const items = filterVisibleUsers(page.items, ctx);
      return formatListResult({ items, total: page.total }, pagination);
    }

    if (!ctx.userId) {
      throw new MetadataError("permission_denied", "authentication required");
    }

    const member = await this.store.getTeamMember(teamId, ctx.userId);
    if (!member || member.status !== "active") {
      throw new MetadataError("permission_denied", "not a team member");
    }

    const isTeamAdmin = member.role === "admin";
    if (isTeamAdmin) {
      const page = await this.store.listUsersByTeam(teamId, pagination, storeFilter);
      const items = filterVisibleUsers(page.items, ctx, { allowTeamPeers: true });
      return formatListResult({ items, total: page.total }, pagination);
    }

    if (filtersPresent) {
      throw new MetadataError("filter_not_allowed", "filters are not allowed for normal team members");
    }

    const self = await this.store.getUserById(ctx.userId);
    if (!self) {
      throw new MetadataError("user_not_found", `user not found: ${ctx.userId}`);
    }
    const visible = filterVisibleUsers([self], ctx);
    if (pagination.offset > 0) {
      return wrapPaginated([], 1, pagination);
    }
    return wrapPaginated(visible, 1, pagination);
  }

  private buildUserListStoreFilter(input: UserListFilter): InstanceUserListFilter | undefined {
    const filter: InstanceUserListFilter = {};
    if (input.user_ids?.length) filter.user_ids = input.user_ids;
    if (input.username) filter.username = input.username;
    return Object.keys(filter).length ? filter : undefined;
  }

  /** @deprecated 使用 listUsersForCaller */
  async listUsersByTeamForCaller(
    teamId: string,
    ctx: V3AuthContext,
    pagination: PaginationParams,
  ): Promise<PaginatedResult<UserPublic>> {
    return this.listUsersForCaller({ team_id: teamId }, ctx, pagination);
  }

  async listUsersByTeam(teamId: string, pagination: PaginationParams = DEFAULT_PAGINATION): Promise<PaginatedResult<UserEntity>> {
    const page = await this.store.listUsersByTeam(teamId, pagination);
    return formatListResult(page, pagination);
  }

  assertCanManageUsers(ctx: V3AuthContext): void {
    if (!canManageUsers(ctx)) {
      throw new MetadataError("permission_denied", "user management requires system admin");
    }
  }

  async recordDecision(record: DecisionRecord): Promise<void> {
    await this.store.insertDecisionRecord(record);
  }

  async listDecisionRecords(query: { feature?: string; limit?: number; offset?: number }): Promise<{
    items: DecisionRecord[];
    limit: number;
    offset: number;
  }> {
    const { limit, offset } = resolvePagination({ limit: query.limit, offset: query.offset });
    const items = await this.store.listDecisionRecords({ feature: query.feature, limit, offset });
    return { items, limit, offset };
  }

  canManageUserScope(userId: string, ctx: V3AuthContext): boolean {
    return ctx.isAdmin || ctx.isSystemAdmin || ctx.userId === userId;
  }

  assertUserScope(userId: string, callerUserId?: string, isAdmin = false, isSystemAdmin = false): void {
    if (isAdmin || isSystemAdmin || userId === callerUserId) return;
    throw new MetadataError("permission_denied", "cannot access another user's keys");
  }

  assertCallerIsOwner(targetUserId: string, callerId: string): void {
    if (targetUserId !== callerId) {
      throw new MetadataError("permission_denied", "user_id does not match caller");
    }
  }

  async verifyAuthForCaller(userKey: string, ctx: V3AuthContext): Promise<{ valid: boolean; user: UserPublic | null }> {
    const user = await this.verifyAuth(userKey);
    if (!user) return { valid: false, user: null };
    const visibilityCtx: V3AuthContext = ctx.userId
      ? ctx
      : {
          token: userKey,
          userId: user.user_id,
          isAdmin: false,
          isSystemAdmin: user.user_type === "system_admin",
        };
    if (!canViewUser(user, visibilityCtx)) {
      return { valid: true, user: null };
    }
    if (this.memorySystemUser && user.user_id === this.memorySystemUser.userId) {
      return {
        valid: true,
        user: {
          user_id: user.user_id,
          user_type: user.user_type,
          username: user.username,
          created_at: user.created_at,
        },
      };
    }
    return { valid: true, user: toPublicUser(user, visibilityCtx) };
  }

  /** 校验 user_key 并返回对应用户（无效返回 null）。 */
  async verifyAuth(userKey: string): Promise<UserEntity | null> {
    if (!userKey) return null;
    const configured = lookupMemorySystemUser(userKey, this.instanceId, this.memorySystemUser);
    if (configured) return configured;
    return this.store.getUserByKey(userKey);
  }

  toPublicUserKey(entity: UserKeyEntity): UserKeyPublic {
    return {
      key_id: entity.key_id,
      user_id: entity.user_id,
      kind: userKeyKind(entity.metadata_json),
      key_prefix: maskUserKey(entity.key_value),
      name: entity.name ?? null,
      status: entity.status,
      is_default: entity.is_default,
      last_used_at: entity.last_used_at ?? null,
      expires_at: entity.expires_at ?? null,
      created_at: entity.created_at,
      revoked_at: entity.revoked_at ?? null,
    };
  }

  /**
   * `kind: "device"` marks a device key, the only kind that may open the device login channel.
   * The marker is server-side (in metadata_json) and only a system admin can set it, so a key's
   * name never grants anything.
   */
  async createUserKey(
    userId: string,
    input: { name?: string | null; expires_at?: string | null; kind?: "device" },
    callerIsSystemAdmin = false,
  ): Promise<UserKeyCreated> {
    if (input.kind && !callerIsSystemAdmin) {
      throw new MetadataError("permission_denied", "only a system admin can create a device key");
    }
    await this.requireUser(userId);

    const active = await this.store.countActiveUserKeys(userId);
    if (active >= this.maxActiveUserKeys) {
      throw new MetadataError("key_limit_exceeded", `active user key limit ${this.maxActiveUserKeys} reached`);
    }

    const entity = await this.store.createUserKey({
      user_id: userId,
      name: input.name,
      expires_at: input.expires_at,
      is_default: false,
      ...(input.kind ? { metadata_json: JSON.stringify({ kind: input.kind }) } : {}),
    });
    return { ...this.toPublicUserKey(entity), key_value: entity.key_value };
  }

  async listUserKeys(userId: string, pagination: PaginationParams = DEFAULT_PAGINATION): Promise<PaginatedResult<UserKeyPublic>> {
    await this.requireUser(userId);
    const page = await this.store.listUserKeys(userId, pagination);
    const items = page.items.map((k) => this.toPublicUserKey(k));
    return formatListResult({ items, total: page.total }, pagination);
  }

  async getUserKey(keyId: string): Promise<UserKeyPublic> {
    const entity = await this.store.getUserKeyById(keyId);
    if (!entity) throw new MetadataError("user_key_not_found", `user key not found: ${keyId}`);
    return this.toPublicUserKey(entity);
  }

  /** 校验调用方有权访问该 key（本人、system_admin 或 bootstrap），返回脱敏详情。 */
  async getUserKeyForCaller(
    keyId: string,
    callerUserId?: string,
    isAdmin = false,
    isSystemAdmin = false,
  ): Promise<UserKeyPublic> {
    const entity = await this.store.getUserKeyById(keyId);
    if (!entity) throw new MetadataError("user_key_not_found", `user key not found: ${keyId}`);
    const owner = await this.getUserById(entity.user_id);
    if (!owner) {
      throw new MetadataError("user_key_not_found", `user key not found: ${keyId}`);
    }
    if (!isAdmin && !isSystemAdmin && entity.user_id !== callerUserId) {
      throw new MetadataError("permission_denied", "cannot access another user's key");
    }
    if (isSystemAdminUser(owner) && !isAdmin && callerUserId !== owner.user_id) {
      throw new MetadataError("user_key_not_found", `user key not found: ${keyId}`);
    }
    return this.toPublicUserKey(entity);
  }

  /**
   * The rule of `user-key/reveal`. A System Admin gets what `revealUserKey` gives. Any other caller gets a key only
   * when all that the key opens is managed by the caller: the account has no outside sign-in, is not a System Admin
   * or an internal account, is only a `service` member of its teams (one of them active at least), and the caller is an active admin of each
   * of these teams. Every refusal reads the same, so it does not tell whether the account exists.
   */
  async revealUserKeyForCaller(userId: string, ctx: V3AuthContext): Promise<{ key_id: string; key_value: string }> {
    if (ctx.isSystemAdmin) return this.revealUserKey(userId, ctx.userId);
    if (!(await this.isServiceAccountManagedBy(userId, this.requireCallerId(ctx)))) {
      throw new MetadataError(
        "permission_denied",
        "the key of this account can be shown only when it is used as a service only, in teams that you manage",
      );
    }
    // A device key belongs to one computer of a person and opens the device login.
    return this.newestValidKey(userId, (key) => userKeyKind(key.metadata_json) !== "device");
  }

  private async isServiceAccountManagedBy(userId: string, callerId: string): Promise<boolean> {
    // Core generates the id of an ordinary account. An internal account has a fixed id and is in no team, so a
    // team admin could add it to their own team.
    if (!isGeneratedId(userId, ID_PREFIX.user)) return false;
    const user = await this.getUserById(userId);
    if (!user || isSystemAdminUser(user)) return false;
    // A sign-in that was bound or that made the account writes another provider or external id: that is a person.
    const noOutsideSignIn =
      user.auth_provider === "api_key" ||
      (user.auth_provider === DEFAULT_AUTH_PROVIDER && user.external_id === user.user_id);
    if (!noOutsideSignIn) return false;
    const teams = await this.store.listTeamsByUser(userId, { limit: 1000, offset: 0 });
    // A list that does not fit in one page is not judged on a part of it.
    if (teams.total > teams.items.length || !teams.items.some((team) => team.status === "active")) return false;
    for (const team of teams.items) {
      const target = await this.store.getTeamMember(team.team_id, userId);
      if (target?.role !== "service") return false;
      const caller = await this.store.getTeamMember(team.team_id, callerId);
      if (caller?.status !== "active" || caller.role !== "admin") return false;
    }
    return true;
  }

  /**
   * Returns the full value of the newest key of a user that is still valid (active and not expired), for a System
   * Admin. Only a user who is a `service` member of at least one team can be revealed. The key of another system
   * admin is not revealed.
   */
  async revealUserKey(userId: string, callerUserId?: string): Promise<{ key_id: string; key_value: string }> {
    const owner = await this.getUserById(userId);
    if (!owner || (isSystemAdminUser(owner) && owner.user_id !== callerUserId)) {
      throw new MetadataError("user_key_not_found", `user key not found for user: ${userId}`);
    }
    const teams = await this.store.listTeamsByUser(userId, { limit: 1000, offset: 0 });
    let isService = false;
    for (const team of teams.items) {
      const member = await this.store.getTeamMember(team.team_id, userId);
      if (member && member.status === "active" && member.role === "service") { isService = true; break; }
    }
    if (!isService) {
      throw new MetadataError("permission_denied", "only the key of a service member can be revealed");
    }
    return this.newestValidKey(userId);
  }

  private async newestValidKey(
    userId: string,
    permits: (key: UserKeyEntity) => boolean = () => true,
  ): Promise<{ key_id: string; key_value: string }> {
    const now = Date.now();
    // Keys come newest first; a user has at most `maxActiveUserKeys` active keys, so one wide page is enough.
    const page = await this.store.listUserKeys(userId, { limit: 1000, offset: 0 });
    const key = page.items.find(
      (k) => k.status === "active" && !(k.expires_at && Date.parse(k.expires_at) <= now) && permits(k),
    );
    if (!key) throw new MetadataError("user_key_not_found", `no active user key for user: ${userId}`);
    return { key_id: key.key_id, key_value: key.key_value };
  }

  async revokeUserKey(keyId: string): Promise<void> {
    const entity = await this.store.getUserKeyById(keyId);
    if (!entity) throw new MetadataError("user_key_not_found", `user key not found: ${keyId}`);
    if (!(await this.getUserById(entity.user_id))) {
      throw new MetadataError("user_key_not_found", `user key not found: ${keyId}`);
    }

    const active = await this.store.countActiveUserKeys(entity.user_id);
    if (active <= 1) {
      throw new MetadataError("last_key_cannot_revoke", "cannot revoke the last active user key");
    }

    console.info(
      `[META] revokeUserKey: user_id=${entity.user_id} key_id=${entity.key_id}`,
    );
    await this.store.revokeUserKey(keyId, { promoteNextDefault: true });
  }

  async updateUserKey(
    keyId: string,
    patchIn: { name?: string | null; expires_at?: string | null; kind?: "device" },
    callerIsSystemAdmin = false,
    /** Compare-and-set condition (system admin only): the update applies only if it still holds. */
    expect?: { user_id: string; expires_at: string | null },
  ): Promise<UserKeyPublic> {
    if (patchIn.kind && !callerIsSystemAdmin) {
      throw new MetadataError("permission_denied", "only a system admin can mark a device key");
    }
    if (expect && !callerIsSystemAdmin) {
      throw new MetadataError("permission_denied", "only a system admin can make a conditional key update");
    }
    const { kind, ...patchBase } = patchIn;
    const existing = await this.store.getUserKeyById(keyId);
    if (!existing) throw new MetadataError("user_key_not_found", `user key not found: ${keyId}`);
    // A device key keeps its channel rights until its expiry; only a system admin may move that expiry.
    if (userKeyKind(existing.metadata_json) === "device" && !callerIsSystemAdmin && patchBase.expires_at !== undefined) {
      throw new MetadataError("permission_denied", "only a system admin can change the expiry of a device key");
    }
    if (!(await this.getUserById(existing.user_id))) {
      throw new MetadataError("user_key_not_found", `user key not found: ${keyId}`);
    }

    const patch: Parameters<IMetadataStore["updateUserKey"]>[1] = { ...patchBase };
    if (kind) {
      let meta: Record<string, unknown> = {};
      try { meta = JSON.parse(existing.metadata_json || "{}") as Record<string, unknown>; } catch { /* a damaged value is replaced */ }
      patch.metadata_json = JSON.stringify({ ...meta, kind });
    }
    let updated;
    if (expect) {
      const { is_default: _ignored, ...conditional } = patch;
      updated = await this.store.updateUserKeyIf(keyId, expect, conditional);
      if (!updated) throw new MetadataError("user_key_conflict", `user key changed since it was read: ${keyId}`);
    } else {
      updated = await this.store.updateUserKey(keyId, patch);
    }
    if (!updated) throw new MetadataError("user_key_not_found", `user key not found: ${keyId}`);
    return this.toPublicUserKey(updated);
  }

  private get maxActiveUserKeys(): number {
    const fromEnv = Number(process.env.TDAI_USER_KEY_MAX_ACTIVE);
    return Number.isFinite(fromEnv) && fromEnv > 0 ? fromEnv : DEFAULT_MAX_ACTIVE_USER_KEYS;
  }

  // ============================================================
  // Team
  // ============================================================
  async createTeam(input: CreateTeamInput): Promise<TeamEntity> {
    await this.assertTeamQuota();
    return this.store.createTeam(input);
  }

  async getTeamById(teamId: string): Promise<TeamEntity | null> {
    return this.store.getTeamById(teamId);
  }

  async updateTeam(teamId: string, patch: Partial<TeamEntity>): Promise<TeamEntity> {
    if (!(await this.getTeamById(teamId))) throw new MetadataError("team_not_found", `team not found: ${teamId}`);
    const updated = await this.store.updateTeam(teamId, patch);
    if (!updated) throw new MetadataError("team_not_found", `team not found: ${teamId}`);
    return updated;
  }

  async deleteTeams(teamIds: string[]): Promise<BatchDeleteResult> {
    const finish = await this.removingModelCalls("team", teamIds, (id) => this.getTeamById(id));
    let removed: string[] = [];
    let outcome;
    try {
      outcome = await this.store.deleteTeams(teamIds);
      removed = outcome.deleted_ids;
    } finally {
      finish(removed);
    }
    const { deleted_pool_account_ids, ...result } = outcome;
    // The store removed the pool accounts of the teams. Their timers and their open logins must go too.
    for (const [state, pending] of this.subscriptionOAuthPending) {
      if (teamIds.includes(pending.teamId)) this.subscriptionOAuthPending.delete(state);
    }
    for (const accountId of deleted_pool_account_ids) {
      await this.notifySubscriptionAccount({ accountId, account: null });
    }
    return result;
  }

  async listTeamsByUser(userId: string, pagination: PaginationParams = DEFAULT_PAGINATION, filter?: { name?: string }): Promise<PaginatedResult<TeamEntity>> {
    const page = await this.store.listTeamsByUser(userId, pagination, filter);
    const items = page.items;
    return formatListResult({ items, total: page.total }, pagination);
  }

  // ============================================================
  // TeamMember
  // ============================================================
  async addTeamMember(input: AddTeamMemberInput): Promise<TeamMemberEntity> {
    const team = await this.getTeamById(input.team_id);
    if (!team) throw new MetadataError("team_not_found", `team not found: ${input.team_id}`);
    const reqRole = input.role ?? "member";
    // owner 由 createTeam 固定为 admin；禁止经 add upsert 降级，否则会出现
    // 「仍是 owner 但 role≠admin」——面板当 admin、team-member/add 却 403。
    if (input.user_id === team.owner_user_id && reqRole !== "admin") {
      throw new MetadataError("permission_denied", "cannot demote team owner");
    }
    const existing = await this.store.getTeamMember(input.team_id, input.user_id);
    if (existing?.status === "active" && existing.role === reqRole) {
      throw new MetadataError(
        "member_already_exists",
        `member already exists: ${input.team_id}/${input.user_id}`,
      );
    }

    // 核心操作：将用户加入 Team
    const result = await this.store.addTeamMember({ ...input, role: reqRole });

    return result;
  }

  async removeTeamMember(teamId: string, userId: string): Promise<void> {
    await this.store.removeTeamMember(teamId, userId);
    await this.deleteOwnedAccountsOf(teamId, userId);
  }

  /**
   * An "Only me" account serves its owner through the Team pool, so it goes with the owner's membership. Each
   * account is deleted through the normal path, which tells the scheduler and the device logins. Shared accounts
   * and the owner's accounts in other teams stay.
   */
  private async deleteOwnedAccountsOf(teamId: string, userId: string): Promise<void> {
    const groups = await this.store.listInstanceUpstreamGroups({ mode: "subscription_pool", team_id: teamId }, []);
    for (const group of groups) {
      for (const account of await this.store.listSubscriptionAccounts(group.group_id)) {
        if (account.owner_user_id === userId) await this.deleteSubscriptionAccount(account.account_id);
      }
    }
  }

  /**
   * Changes the role of an active member between admin and member. The caller is an active admin of the team or
   * the System Admin (who need not be a member). The team owner and the caller's own role cannot change.
   */
  async updateTeamMemberRoleForCaller(teamId: string, userId: string, role: "admin" | "member" | "service", ctx: V3AuthContext): Promise<TeamMemberEntity> {
    await this.assertCanManageTeamPool(ctx, teamId);
    const team = await this.getTeamById(teamId);
    if (!team) throw new MetadataError("team_not_found", `team not found: ${teamId}`);
    if (userId === team.owner_user_id) throw new MetadataError("permission_denied", "cannot change team owner role");
    if (userId === ctx.userId) throw new MetadataError("permission_denied", "cannot change your own role");
    const updated = await this.store.updateTeamMemberRole(teamId, userId, role);
    if (!updated) throw new MetadataError("member_not_found", `member not found: ${teamId}/${userId}`);
    return updated;
  }

  async listTeamMembers(teamId: string, pagination: PaginationParams = DEFAULT_PAGINATION): Promise<PaginatedResult<TeamMemberEntity>> {
    const page = await this.store.listTeamMembers(teamId, pagination);
    return formatListResult(page, pagination);
  }

  async getTeamMember(teamId: string, userId: string): Promise<TeamMemberEntity | null> {
    return this.store.getTeamMember(teamId, userId);
  }

  // ============================================================
  // Agent（校验 team 存在）
  // ============================================================
  async createAgent(input: CreateAgentInput): Promise<AgentEntity> {
    await this.assertTeamExists(input.team_id);
    const agent = await this.store.createAgent(input);
    // 建 agent 的同一事务边界外，立即 mint 该 agent 的 chat_memory 资产 +
    // 绑定到 fixed_assets。avoids Bug 2：首次对话触发时 asset 还不存在 →
    // profile-memory-injector 首个 session prewarm 走 fallback 到 tools-only、
    // 且 session_init 缓存策略下当 session 内永远读不到 L3。
    //
    // 幂等：ensureChatMemoryAsset 内部对已存在 asset / 已存在 binding 走 no-op。
    // 失败非致命：agent 已建成功，chat_memory 只是"更早准备好"，
    // 即便这里失败，/conversation/add 那条链路依然会重试 ensure，故此处仅 log warn。
    try {
      await this.ensureChatMemoryAsset({
        team_id: agent.team_id,
        agent_id: agent.agent_id,
      });
    } catch (err) {
      // 这里没有专用 warn logger（service 层只有 PermCheckLogger.debug），
      // 用 console.warn 与 v2-router.handleConversationAdd 里同类 catch 保持一致。
      console.warn(
        `[META] createAgent: ensureChatMemoryAsset failed (agent=${agent.agent_id} team=${agent.team_id}): ` +
        errorLogText(err),
      );
    }
    return agent;
  }

  async getAgentById(agentId: string): Promise<AgentEntity | null> {
    return this.store.getAgentById(agentId);
  }

  async updateAgent(agentId: string, patch: Partial<AgentEntity>): Promise<AgentEntity> {
    if (!(await this.getAgentById(agentId))) throw new MetadataError("agent_not_found", `agent not found: ${agentId}`);
    const updated = await this.store.updateAgent(agentId, patch);
    if (!updated) throw new MetadataError("agent_not_found", `agent not found: ${agentId}`);
    return updated;
  }

  async deleteAgents(agentIds: string[]): Promise<BatchDeleteResult> {
    return this.store.deleteAgents(agentIds);
  }

  async listAgentsByTeam(
    teamId: string,
    pagination: PaginationParams = DEFAULT_PAGINATION,
    filter?: AgentFilter,
  ): Promise<PaginatedResult<AgentEntity>> {
    const page = await this.store.listAgentsByTeam(teamId, pagination, filter);
    const items = page.items;
    return formatListResult({ items, total: page.total }, pagination);
  }

  async listAgentsByOwner(
    userId: string,
    pagination: PaginationParams = DEFAULT_PAGINATION,
    filter?: AgentFilter,
  ): Promise<PaginatedResult<AgentEntity>> {
    const page = await this.store.listAgentsByOwner(userId, pagination, filter);
    const items = page.items;
    return formatListResult({ items, total: page.total }, pagination);
  }

  /**
   * 归档（软关闭）agent。
   *
   * 顺序很关键 —— **先清内容，再删资产**：
   *   1. status → inactive
   *   2.清空该 agent 的 chat_memory 内容（L0/L1/L2/L3 + 向量 + 文件）
   *   3. 删除自身 chat_memory 资产记录（并级联清掉其它 agent 的借入绑定）
   *
   * 若把顺序颠倒（先删资产再清内容），资产记录一没，就再也无法从
   * asset_id 定位到 (team, agent)，内容会变成**永久不可达的孤儿数据**
   * 留在库里 —— 这正是本次修复的问题。
   *
   * 内容清理失败时**中止归档**并向上抛：宁可让调用方重试，也不要留下
   * "资产已删、内容还在"的不一致状态。未注入 cleaner 时（单测 / 迁移
   * 脚本）跳过第 2 步，退化为原行为。
   */
  async archiveAgent(agentId: string): Promise<AgentEntity> {
    const existing = await this.getAgentById(agentId);
    if (!existing) throw new MetadataError("agent_not_found", `agent not found: ${agentId}`);
    const archived = await this.updateAgent(agentId, { status: "inactive" });

    if (this._chatMemoryContentCleaner) {
      await this._chatMemoryContentCleaner({
        teamId: existing.team_id,
        agentId: existing.agent_id,
      });
    }

    const selfMemoryAssetId = buildChatMemoryAssetId(existing.team_id, existing.agent_id);
    await this.store.deleteAssets([selfMemoryAssetId]);
    return archived;
  }

  // ============================================================
  // Task（校验 team 存在 + linked agents 同 team）
  // ============================================================
  async createTask(input: CreateTaskInput): Promise<TaskEntity> {
    await this.assertTeamExists(input.team_id);
    for (const link of input.linked_agents ?? []) {
      const agent = await this.getAgentById(link.agent_id);
      if (!agent) {
        throw new MetadataError("agent_not_found", `agent not found: ${link.agent_id}`);
      }
      if (agent.team_id !== input.team_id) {
        throw new MetadataError(
          "agent_team_mismatch",
          `agent ${link.agent_id} not in team ${input.team_id}`,
        );
      }
    }
    return this.store.createTask(input);
  }

  async getTaskById(taskId: string): Promise<TaskEntity | null> {
    return this.store.getTaskById(taskId);
  }

  async updateTask(taskId: string, patch: Partial<TaskEntity>, expectedTeamId?: string): Promise<TaskEntity> {
    if (!(await this.getTaskById(taskId))) throw new MetadataError("task_not_found", `task not found: ${taskId}`);
    const updated = await this.store.updateTask(taskId, patch, expectedTeamId);
    if (!updated) throw new MetadataError("task_not_found", `task not found: ${taskId}`);
    return updated;
  }

  async deleteTasks(taskIds: string[]): Promise<BatchDeleteResult> {
    return this.store.deleteTasks(taskIds);
  }

  async listTasksByTeam(
    teamId: string,
    pagination: PaginationParams = DEFAULT_PAGINATION,
    filter?: TaskFilter,
  ): Promise<PaginatedResult<TaskEntity>> {
    const page = await this.store.listTasksByTeam(teamId, pagination, filter);
    const items = page.items;
    return formatListResult({ items, total: page.total }, pagination);
  }

  async listTasks(filter: TaskFilter, pagination: PaginationParams = DEFAULT_PAGINATION): Promise<PaginatedResult<TaskEntity>> {
    const page = await this.store.listTasks(filter, pagination);
    const items = page.items;
    return formatListResult({ items, total: page.total }, pagination);
  }

  /** 归档（软关闭）task：status → completed。 */
  async archiveTask(taskId: string): Promise<TaskEntity> {
    return this.updateTask(taskId, { status: "completed" });
  }

  // ============================================================
  // TaskAgent
  // ============================================================
  async linkTaskAgent(taskId: string, agentId: string, roleInTask?: string): Promise<TaskAgentEntity> {
    const task = await this.getTaskById(taskId);
    if (!task) throw new MetadataError("task_not_found", `task not found: ${taskId}`);
    const agent = await this.getAgentById(agentId);
    if (!agent) throw new MetadataError("agent_not_found", `agent not found: ${agentId}`);
    if (agent.team_id !== task.team_id) {
      throw new MetadataError("agent_team_mismatch", `agent ${agentId} not in team ${task.team_id}`);
    }
    return this.store.linkTaskAgent(taskId, agentId, roleInTask);
  }

  async unlinkTaskAgent(taskId: string, agentId: string): Promise<void> {
    if (!(await this.getTaskById(taskId))) throw new MetadataError("task_not_found", `task not found: ${taskId}`);
    await this.store.unlinkTaskAgent(taskId, agentId);
  }

  async listTaskAgents(taskId: string, pagination: PaginationParams = DEFAULT_PAGINATION): Promise<PaginatedResult<TaskAgentEntity>> {
    const page = await this.store.listTaskAgents(taskId, pagination);
    return formatListResult(page, pagination);
  }

  // ============================================================
  // ParticipationLog
  // ============================================================
  async appendParticipationLog(input: AppendParticipationLogInput): Promise<ParticipationLogEntity> {
    await this.assertParticipationContext(input.team_id, input.task_id, input.agent_id, input.user_id);
    return this.store.appendParticipationLog(input);
  }

  async listParticipationLogs(
    filter: ParticipationLogFilter,
    pagination: PaginationParams = DEFAULT_PAGINATION,
  ): Promise<PaginatedResult<ParticipationLogEntity>> {
    const page = await this.store.listParticipationLogs(filter, pagination);
    return formatListResult(page, pagination);
  }

  private async assertParticipationContext(
    teamId: string,
    taskId: string,
    agentId: string,
    userId: string,
  ): Promise<void> {
    await this.assertTeamExists(teamId);
    const task = await this.getTaskById(taskId);
    if (!task) throw new MetadataError("task_not_found", `task not found: ${taskId}`);
    if (task.team_id !== teamId) {
      throw new MetadataError("permission_denied", `task ${taskId} not in team ${teamId}`);
    }
    const agent = await this.getAgentById(agentId);
    if (!agent) throw new MetadataError("agent_not_found", `agent not found: ${agentId}`);
    // if (agent.team_id !== teamId) {
    //   throw new MetadataError("agent_team_mismatch", `agent ${agentId} not in team ${teamId}`);
    // }
    const member = await this.getTeamMember(teamId, userId);
    if (!member || member.status !== "active") {
      throw new MetadataError("member_not_found", `member not found: ${teamId}/${userId}`);
    }
    // const links = await this.store.listTaskAgents(taskId, { limit: 1000, offset: 0 });
    // if (!links.items.some((l) => l.agent_id === agentId)) {
    //   throw new MetadataError("task_agent_not_linked", `task ${taskId} not linked to agent ${agentId}`);
    // }
  }

  /**
   * Asset of a skill that was synced from a user's machine: owned by that user, bound to no agent,
   * private unless the caller says otherwise. The skill row has no owner agent, so `ensureSkillAsset`
   * cannot make it.
   */
  async createSyncedSkillAsset(params: {
    skill_id: string;
    team_id: string;
    owner_user_id: string;
    name: string;
    visibility?: "team";
  }): Promise<AssetEntity> {
    return this.createAsset({
      asset_id: params.skill_id,
      team_id: params.team_id,
      asset_type: "skill",
      name: params.name,
      owner_user_id: params.owner_user_id,
      source_type: SYNCED_ORIGIN,
      visibility: params.visibility ?? "private",
      status: "approved",
    });
  }

  // ============================================================
  // Asset（仅主表）
  // ============================================================
  async createAsset(input: CreateAssetInput): Promise<AssetEntity> {
    await this.assertTeamExists(input.team_id);
    return this.store.createAsset(input);
  }

  async getAssetById(assetId: string): Promise<AssetEntity | null> {
    return this.store.getAssetById(assetId);
  }

  async updateAsset(assetId: string, patch: Partial<AssetEntity>): Promise<AssetEntity> {
    if (!(await this.getAssetById(assetId))) throw new MetadataError("asset_not_found", `asset not found: ${assetId}`);
    const updated = await this.store.updateAsset(assetId, patch);
    if (!updated) throw new MetadataError("asset_not_found", `asset not found: ${assetId}`);
    return updated;
  }

  async deleteAssets(assetIds: string[]): Promise<BatchDeleteResult> {
    const result = await this.store.deleteAssets(assetIds);
    // 清 ensure 缓存，避免删后短路径误判「仍存在」
    for (const id of result.deleted_ids) {
      this.ensuredSkillAssets.delete(id);
      this.ensuredChatMemoryAssets.delete(id);
    }
    return result;
  }

  async listAssetsByTeam(
    teamId: string,
    pagination: PaginationParams = DEFAULT_PAGINATION,
    filter?: AssetFilter,
  ): Promise<PaginatedResult<AssetEntity>> {
    const page = await this.store.listAssetsByTeam(teamId, pagination, filter);
    const items = page.items;
    return formatListResult({ items, total: page.total }, pagination);
  }

  /**
   * asset/get 的调用者视角读（水平越权修复）：
   *   - system_admin 豁免（管理面排障通道，与 user/list 的 isSystemAdmin 特判同风格）；
   *   - 调用者须能读该资产的 team；
   *   - owner 恒可读（含 archived，保持原管理视角行为）；
   *   - 其余调用者走 assetCheckOf（visibility → ACL → 原 owner 不在团队时的 team admin）；
   *   - 无权返回 null（路由层映射 404，不泄露资产存在性）。
   */
  async getAssetForCaller(assetId: string, ctx: V3AuthContext): Promise<AssetEntity | null> {
    const asset = await this.getAssetById(assetId);
    if (!asset) return null;
    if (ctx.isSystemAdmin) return asset;
    if (!ctx.userId || !(await this.canReadTeam(ctx, asset.team_id))) return null;
    if (asset.owner_user_id === ctx.userId) return asset;
    const perm = await this.assetCheckOf(ctx.userId)(asset, { action: "read" });
    return perm.allowed ? asset : null;
  }

  /**
   * asset/list 的调用者视角读（水平越权修复）：
   *   - system_admin：管理面全量（原 listAssetsByTeam 语义保留）；
   *   - 团队成员：owner 资产恒可见，其余逐条 checkAssetPermission（与 list-accessible 同源判定）；
   *   - 非团队成员 / 未解析调用者：空页（不报错，避免泄露 team 信息）。
   * 权限过滤在分页前完成，保证 total 准确。
   *
   * With `owner_left` the list is another one: see `listAssetsOfAbsentOwners`.
   */
  async listAssetsForCaller(
    params: { team_id: string; owner_left?: boolean } & AssetFilter & PaginationParams,
    ctx: V3AuthContext,
  ): Promise<PaginatedResult<AssetEntity | AbsentOwnerRow>> {
    const pagination = this.pag(params);
    const { team_id, owner_left, limit: _limit, offset: _offset, ...filter } = params;
    if (owner_left) return this.listAssetsOfAbsentOwners(team_id, pagination, filter, ctx);
    if (ctx.isSystemAdmin) {
      return this.listAssetsByTeam(team_id, pagination, filter);
    }
    if (!ctx.userId) return paginateArray([], pagination);
    const member = await this.store.getTeamMember(team_id, ctx.userId);
    if (!member || member.status !== "active") return paginateArray([], pagination);

    const result: AssetEntity[] = [];
    let offset = 0;
    const limit = 100;
    const check = this.assetCheckOf(ctx.userId);
    while (true) {
      const page = await this.store.listAssetsByTeam(team_id, { limit, offset }, filter);
      for (const asset of page.items) {
        if (asset.owner_user_id === ctx.userId) {
          result.push(asset);
          continue;
        }
        const perm = await check(asset, { action: "read" });
        if (perm.allowed) result.push(asset);
      }
      if (offset + page.items.length >= page.total) break;
      offset += limit;
    }
    return paginateArray(result, pagination);
  }

  /**
   * The assets of a team whose owner is no active member of it, for an active admin of the team and the System Admin.
   * Everybody else gets an empty page. A row of a memory only names it: to be in this list gives no right to read it.
   */
  private async listAssetsOfAbsentOwners(
    teamId: string,
    pagination: PaginationParams,
    filter: AssetFilter,
    ctx: V3AuthContext,
  ): Promise<PaginatedResult<AbsentOwnerRow>> {
    const result: AbsentOwnerRow[] = [];
    if (!ctx.isSystemAdmin && !(ctx.userId && (await this.isActiveTeamAdmin(teamId, ctx.userId)))) {
      return paginateArray(result, pagination);
    }
    // Each owner is read one time in a request: null for an active member.
    const owners = new Map<string, OldOwner | null>();
    const limit = 100;
    for (let offset = 0; ; offset += limit) {
      const page = await this.store.listAssetsByTeam(teamId, { limit, offset }, filter);
      for (const asset of page.items) {
        const { asset_id, team_id, asset_type, name, owner_user_id } = asset;
        let owner = owners.get(owner_user_id);
        if (owner === undefined) owners.set(owner_user_id, (owner = await this.absentOwner(teamId, owner_user_id)));
        if (!owner) continue;
        const row = asset_type === "chat_memory" ? { asset_id, team_id, asset_type, name, owner_user_id } : asset;
        result.push({ ...row, ...owner });
      }
      if (offset + page.items.length >= page.total) break;
    }
    return paginateArray(result, pagination);
  }

  /** What a row of that list says about an owner who is no active member of the team; null for an active member. */
  private async absentOwner(teamId: string, userId: string): Promise<OldOwner | null> {
    if (!(await this.isNoActiveMember(teamId, userId))) return null;
    const displayName = (await this.store.getUserById(userId))?.display_name?.trim();
    return displayName ? { owner_display_name: displayName } : {};
  }

  async touchAssetUsage(assetId: string): Promise<void> {
    if (!(await this.getAssetById(assetId))) throw new MetadataError("asset_not_found", `asset not found: ${assetId}`);
    await this.store.touchAssetUsage(assetId);
  }

  async listAgentFixedAssets(
    agentId: string,
    pagination: PaginationParams = DEFAULT_PAGINATION,
  ): Promise<PaginatedResult<FixedAssetBindingEntity>> {
    const page = await this.store.listAgentFixedAssets(agentId, pagination);
    return formatListResult(page, pagination);
  }

  /**
   * 多 agent 固定资产分配汇总。缺失 agent / type 补 0；items 顺序与请求 agent_ids 一致。
   * 可选 asset_id：只统计绑定了该资产的行（用于 bound_agent_count）。
   */
  async summarizeAgentFixedAssetsByAgents(
    params: SummarizeAgentFixedAssetsParams,
  ): Promise<AgentFixedAssetSummaryResult> {
    const agentIds = [...new Set(params.agent_ids.filter((id) => id.length > 0))];
    if (agentIds.length === 0) {
      return { items: [], total: 0 };
    }

    const emptyCounts = (): FixedAssetTypeCounts => ({
      skill: 0,
      code_graph: 0,
      llm_wiki: 0,
      chat_memory: 0,
    });

    const rows = await this.store.summarizeAgentFixedAssetsByAgents(agentIds, {
      assetId: params.asset_id,
    });

    const byAgent = new Map<string, FixedAssetTypeCounts>();
    const totals = new Map<string, number>();
    for (const id of agentIds) {
      byAgent.set(id, emptyCounts());
      totals.set(id, 0);
    }
    for (const row of rows) {
      const counts = byAgent.get(row.agent_id);
      if (!counts) continue;
      if (row.asset_type in counts) {
        counts[row.asset_type] = row.cnt;
      }
      totals.set(row.agent_id, (totals.get(row.agent_id) ?? 0) + row.cnt);
    }

    const items: AgentFixedAssetSummary[] = agentIds.map((agent_id) => ({
      agent_id,
      counts: byAgent.get(agent_id) ?? emptyCounts(),
      total: totals.get(agent_id) ?? 0,
    }));

    return { items, total: items.length };
  }

  // ============================================================
  // AgentFixedAsset（canBindAsset 校验 + 详情聚合）
  // ============================================================
  async setAgentFixedAssets(agentId: string, bindings: FixedAssetBindingInput[]): Promise<void> {
    const agent = await this.getAgentById(agentId);
    if (!agent) throw new MetadataError("agent_not_found", `agent not found: ${agentId}`);

    for (const b of bindings) {
      const asset = await this.getAssetById(b.asset_id);
      if (!asset) {
        throw new MetadataError("asset_not_found", `asset not found: ${b.asset_id}`);
      }
      if (!canBindAsset(agent, asset)) {
        throw new MetadataError(
          "asset_not_bindable",
          `asset ${b.asset_id} (visibility=${asset.visibility}) cannot bind to agent ${agentId}`,
        );
      }
    }
    await this.store.setAgentFixedAssets(agentId, bindings);
  }

  /**
   * 追加一条 agent 绑定（保留已有绑定）。用于自动登记 chat_memory 资产等
   * 增量场景；不同于 setAgentFixedAssets 的全量替换。
   *
   * 校验：agent / asset 必须都在当前 instance；canBindAsset 必须通过。
   * 幂等：store 层靠 (agent_id, asset_id) unique 约束，重复调用无副作用。
   */
  async addAgentFixedAsset(agentId: string, b: FixedAssetBindingInput): Promise<void> {
    const agent = await this.getAgentById(agentId);
    if (!agent) throw new MetadataError("agent_not_found", `agent not found: ${agentId}`);
    const asset = await this.getAssetById(b.asset_id);
    if (!asset) throw new MetadataError("asset_not_found", `asset not found: ${b.asset_id}`);
    if (!canBindAsset(agent, asset)) {
      throw new MetadataError(
        "asset_not_bindable",
        `asset ${b.asset_id} (visibility=${asset.visibility}) cannot bind to agent ${agentId}`,
      );
    }
    await this.store.addAgentFixedAsset(agentId, b);
  }

  /**
   * 幂等确保 (team, agent) 对应的 chat_memory 资产存在并已绑定到 agent。
   *
   * 首次调用时会同步完成三件事（严格顺序）：
   *   1. createAsset({asset_type:'chat_memory', visibility:'private',
   *      owner_user_id: agent.owner_user_id})
   *   2. store.addAgentFixedAsset(agent, {asset_id, injection_mode:'summary'})
   *   3. 写入进程内 LRU 缓存，后续同 (team, agent) 请求直接短路
   *
   * 幂等保证：
   *   - asset_id = chat_memory-{team}-{agent} 是稳定确定的
   *   - meta_assets.asset_id 是主键 → 并发 create 撞冲突后回读
   *   - meta_agent_fixed_assets (agent_id, asset_id) 是 unique → 重复
   *     addAgentFixedAsset 由 store 层吸收为 no-op
   *
   * 失败策略：本方法**会抛错**（agent_not_found / team_mismatch / DB 故障）。
   * 调用方（v2-router 里 handleConversationAdd）负责 catch + 只打 warn，
   * 不阻塞主流程 conversation 写入。
   */
  async ensureChatMemoryAsset(params: {
    team_id: string;
    agent_id: string;
  }): Promise<AssetEntity> {
    const assetId = buildChatMemoryAssetId(params.team_id, params.agent_id);

    // 1. 缓存短路：已确认存在直接返回轻量占位（如果调用方需要实体，才回 store）
    //    实践中调用方并不消费返回值（fire-and-forget），命中缓存时不再查 store。
    if (this.ensuredChatMemoryAssets.has(assetId)) {
      const cached = await this.getAssetById(assetId);
      if (cached) return cached;
      // 缓存脏了（被外部删除）—— 清掉重来
      this.ensuredChatMemoryAssets.delete(assetId);
    }

    // 2. 拿 agent，取 owner + team 用于 create + canBindAsset
    //    先拉 agent 是为了在任何路径下都能校验 team_mismatch，同时后续 bind
    //    要用到 owner_user_id 作 created_by。
    const agent = await this.getAgentById(params.agent_id);
    if (!agent) {
      throw new MetadataError(
        "agent_not_found",
        `cannot ensure chat_memory asset: agent ${params.agent_id} not found`,
      );
    }
    if (agent.team_id !== params.team_id) {
      throw new MetadataError(
        "team_mismatch",
        `cannot ensure chat_memory asset: agent ${params.agent_id} belongs to team ` +
        `${agent.team_id}, not ${params.team_id}`,
      );
    }

    // 3. 拿或建 asset：先看是否已在 store（冷启动 / 其他 pod 已建），否则新建。
    //    createAsset 遇主键冲突 = 并发 race，回读兜底。
    let asset = await this.getAssetById(assetId);
    if (!asset) {
      try {
        asset = await this.createAsset({
          asset_id: assetId,
          team_id: params.team_id,
          asset_type: "chat_memory",
          name: `Memory of ${agent.name}`,
          owner_user_id: agent.owner_user_id,
          source_type: "auto",
          visibility: "private",
          status: "active",
        });
      } catch (err) {
        const raced = await this.getAssetById(assetId);
        if (raced) {
          asset = raced;
        } else {
          throw err;
        }
      }
    }

    // 4. 无论 asset 是新建还是已存在，都要**幂等**补一次绑定。
    //    上一次可能只完成 create、bind 阶段失败；bind 有 UNIQUE 约束，重复
    //    调用无副作用。这里直接调 store 跳过 addAgentFixedAsset 的重复校验
    //    —— 我们上面已经查过 agent / asset。
    await this.store.addAgentFixedAsset(params.agent_id, {
      asset_id: assetId,
      asset_type: "chat_memory",
      injection_mode: "summary",
      priority: 50,
      created_by: agent.owner_user_id,
    });

    this.rememberEnsuredChatMemoryAsset(assetId);
    return asset;
  }

  /** LRU-ish 记录：达到上限时淘汰最早写入的条目。 */
  private rememberEnsuredChatMemoryAsset(assetId: string): void {
    if (this.ensuredChatMemoryAssets.has(assetId)) return;
    if (this.ensuredChatMemoryAssets.size >= MetadataService.CHAT_MEMORY_ENSURE_CACHE_SIZE) {
      const oldest = this.ensuredChatMemoryAssets.keys().next().value;
      if (oldest !== undefined) this.ensuredChatMemoryAssets.delete(oldest);
    }
    this.ensuredChatMemoryAssets.set(assetId, true);
  }

  //  ============================================================
  //  Skill Asset — 同款 ensure 模式
  //  ============================================================

  /**
   * 登记 skill 资产并绑定到 agent。与 ensureChatMemoryAsset 同款 5 步结构：
   *
   *   1. LRU 短路（key = skill_id，即 asset_id）
   *   2. 查 agent 取 owner + 校验 team
   *   3. 幂等 createAsset（asset_id = skill_id）
   *   4. 幂等 addAgentFixedAsset（injection_mode = reference）
   *   5. 记入 LRU
   *
   * 幂等保证：
   *   - asset_id 即为外部 skill_id（core 层生成 skl-xxxx），稳定唯一
   *   - meta_assets.asset_id 主键 → 并发 create 冲突时回读
   *   - meta_agent_fixed_assets (agent_id, asset_id) UNIQUE → bind 幂等
   *
   * 失败策略：
   *   - v1 创建路径（onSkillCreated context）：抛出异常以中断 create，
   *     避免 "skill 落库但前端看不到" 的不可自愈状态
   *   - 读时自愈路径（onSkillAccessed context）：由调用方 try/catch，
   *     不影响 skill 返回
   */
  async ensureSkillAsset(params: {
    skill_id: string;
    team_id: string;
    agent_id: string;
    name: string;
    /**
     * How the skill came to exist ("extracted", "manual" or "template"), stored
     * as the asset `source_type`. Callers pass `skill.origin`. Defaults to
     * "manual" when the caller does not know.
     */
    source_type?: string;
  }): Promise<AssetEntity> {
    const assetId = params.skill_id; // skill_id === asset_id（约定）

    // 1. LRU 短路
    if (this.ensuredSkillAssets.has(assetId)) {
      const cached = await this.getAssetById(assetId);
      if (cached) return cached;
      this.ensuredSkillAssets.delete(assetId);
    }

    // 2. 拿 agent 取 owner + 校验 team
    const agent = await this.getAgentById(params.agent_id);
    if (!agent) {
      throw new MetadataError(
        "agent_not_found",
        `cannot ensure skill asset: agent ${params.agent_id} not found`,
      );
    }
    if (agent.team_id !== params.team_id) {
      throw new MetadataError(
        "team_mismatch",
        `cannot ensure skill asset: agent ${params.agent_id} belongs to team ` +
        `${agent.team_id}, not ${params.team_id}`,
      );
    }

    // 3. 幂等 createAsset
    //
    // 默认 visibility = "private"（2026-07 变更）：
    //   - 新建的 skill 默认只有 owner 和 team admin 能看到（严格私密）。
    //   - 想让 team 内所有人可读 → 用户显式在管控页切成"共享"（asset/update visibility=team）。
    //   - 想让特定 user/agent 可读 → 用 acl/grant + visibility=restricted。
    //
    // 为什么不是 "team"：Skill 内容常包含内部知识、脚本、凭证注释等，
    // "默认对整个 team 可见"对隐私敏感场景（例如个人调试用的 skill）不够安全。
    // 私密 → 主动共享的心智更符合直觉。
    let asset = await this.getAssetById(assetId);
    if (!asset) {
      try {
        asset = await this.createAsset({
          asset_id: assetId,
          team_id: params.team_id,
          asset_type: "skill",
          name: params.name,
          owner_user_id: agent.owner_user_id,
          source_type: params.source_type ?? "manual",
          visibility: "private",
          status: "active",
        });
      } catch (err) {
        const raced = await this.getAssetById(assetId);
        if (raced) {
          asset = raced;
        } else {
          throw err;
        }
      }
    }

    // 4. 幂等 addAgentFixedAsset
    // A bound skill is selected for the agent, and a synced copy is left out of selection.
    if (asset.source_type === SYNCED_ORIGIN) {
      throw new MetadataError("asset_not_bindable", `asset ${assetId} is a synced copy, which no agent holds`);
    }
    await this.store.addAgentFixedAsset(params.agent_id, {
      asset_id: assetId,
      asset_type: "skill",
      injection_mode: "reference",
      priority: 50,
      created_by: agent.owner_user_id,
    });

    this.rememberEnsuredSkillAsset(assetId);
    return asset;
  }

  /** LRU-ish 记录：达到上限时淘汰最早写入的条目。 */
  private rememberEnsuredSkillAsset(assetId: string): void {
    if (this.ensuredSkillAssets.has(assetId)) return;
    if (this.ensuredSkillAssets.size >= MetadataService.SKILL_ENSURE_CACHE_SIZE) {
      const oldest = this.ensuredSkillAssets.keys().next().value;
      if (oldest !== undefined) this.ensuredSkillAssets.delete(oldest);
    }
    this.ensuredSkillAssets.set(assetId, true);
  }

  async listAgentFixedAssetsWithDetail(
    params: ListWithDetailParams,
  ): Promise<AgentFixedAssetDetailResult> {
    const agent = await this.getAgentById(params.agent_id);
    if (!agent) throw new MetadataError("agent_not_found", `agent not found: ${params.agent_id}`);

    const pagination = this.pag(params);
    const assetTypes = params.asset_types && params.asset_types.length > 0
      ? params.asset_types
      : undefined;
    const bindingPage = await this.store.listAgentFixedAssets(params.agent_id, pagination, { assetTypes });
    const items: AgentAssetView[] = [];

    for (const b of bindingPage.items) {
      const asset = await this.getAssetById(b.asset_id);
      if (!asset) continue;

      if (FILTERED_STATUSES.includes(asset.status)) continue;

      if (params.apply_visibility_filter && !canBindAsset(agent, asset)) continue;

      if (params.touch_usage) {
        await this.store.touchAssetUsage(asset.asset_id);
      }

      items.push({
        asset_id: asset.asset_id,
        asset_type: asset.asset_type,
        name: asset.name,
        description: asset.description ?? null,
        status: asset.status,
        visibility: asset.visibility,
        injection_mode: b.injection_mode,
        priority: b.priority,
        created_at: asset.created_at,
      });
    }

    return {
      agent: {
        agent_id: agent.agent_id,
        team_id: agent.team_id,
        owner_user_id: agent.owner_user_id,
        prompt: agent.prompt ?? null,
        visibility: agent.visibility,
        status: agent.status,
      },
      items,
      total: bindingPage.total,
      limit: pagination.limit,
      offset: pagination.offset,
    };
  }

  // ============================================================
  // ACL
  // ============================================================
  async grantAcl(input: GrantAclInput): Promise<AclEntity> {
    const asset = await this.getAssetById(input.asset_id);
    if (!asset) throw new MetadataError("asset_not_found", `asset not found: ${input.asset_id}`);
    return this.store.grantAcl(input);
  }

  async revokeAcl(id: string): Promise<void> {
    await this.store.revokeAcl(id);
  }

  async listAclByAsset(assetId: string, pagination: PaginationParams = DEFAULT_PAGINATION): Promise<PaginatedResult<AclEntity>> {
    const page = await this.store.listAclByAsset(assetId, pagination);
    return formatListResult(page, pagination);
  }

  // ============================================================
  // 权限判定（懒加载 ACL）
  // ============================================================
  async checkAssetPermission(params: CheckPermissionParams): Promise<PermCheckResult> {
    const userId = await resolveUserId(this, params);
    const asset = await this.getAssetById(params.asset_id);
    if (!asset || asset.status === "archived") {
      return { allowed: false, reason: "asset_not_available" };
    }

    // owner 短路，无需查成员/ACL
    if (asset.owner_user_id === userId) {
      return { allowed: true, reason: "owner" };
    }

    const membership = await this.store.getTeamMember(asset.team_id, userId);

    // 先用空 ACL 跑一遍：命中角色默认即放行，无需查表
    const action = params.action;
    const fast = checkPermission({
      user: { user_id: userId },
      asset,
      membership,
      action,
      aclRecords: [],
      agentId: params.agent_id,
      logger: this.logger,
    });
    if (fast.allowed) return fast;

    // 空 ACL 快路径只放行角色默认覆盖的情况；
    // 未覆盖时（no_permission）或 restricted 资产缺少显式授权时
    // 都需懒加载 ACL 重判，否则 acl/grant 的显式授权在 acl/check 路径上会失效。
    if (fast.reason !== "no_permission" &&
        !(fast.reason === "visibility_restricted" && asset.visibility === "restricted")) return fast;

    const aclRecords = await this.allAclRecords(params.asset_id);
    return checkPermission({
      user: { user_id: userId },
      asset,
      membership,
      action,
      aclRecords,
      agentId: params.agent_id,
      logger: this.logger,
    });
  }

  /** 按用户过滤其有权限访问的资产列表（权限聚合后 offset 分页）。 */
  async listAccessibleAssets(params: ListAccessibleAssetsParams): Promise<PaginatedResult<AssetEntity>> {
    const userId = await resolveUserId(this, params);
    const action = params.action ?? "read";
    const pagination = this.pag(params);

    // visibility 白名单（服务端过滤，避免前端拿到不该看到的数据）
    const visFilter: Set<AssetEntity["visibility"]> | null = params.visibility
      ? new Set(Array.isArray(params.visibility) ? params.visibility : [params.visibility])
      : null;

    let teamIds: string[];
    if (params.team_id) {
      const member = await this.store.getTeamMember(params.team_id, userId);
      if (!member || member.status !== "active") {
        return paginateArray([], pagination);
      }
      teamIds = [params.team_id];
    } else {
      const allTeams: TeamEntity[] = [];
      let offset = 0;
      const limit = 100;
      while (true) {
        const page = await this.store.listTeamsByUser(userId, { limit, offset });
        allTeams.push(...page.items);
        if (offset + page.items.length >= page.total) break;
        offset += limit;
      }
      teamIds = allTeams.map((t) => t.team_id);
    }

    const result: AssetEntity[] = [];
    const seen = new Set<string>();
    const check = this.assetCheckOf(userId);

    for (const teamId of teamIds) {
      let offset = 0;
      const limit = 100;
      while (true) {
        const page = await this.store.listAssetsByTeam(
          teamId,
          { limit, offset },
          { asset_type: params.asset_type },
        );
        for (const asset of page.items) {
          if (seen.has(asset.asset_id)) continue;
          if (FILTERED_STATUSES.includes(asset.status)) continue;
          // visibility 白名单过滤（在权限判定前先剔除，节省 checkAssetPermission 开销）
          if (visFilter && !visFilter.has(asset.visibility)) continue;
          const perm = await check(asset, { action, agent_id: params.agent_id });
          if (perm.allowed) {
            seen.add(asset.asset_id);
            result.push(asset);
          }
        }
        if (offset + page.items.length >= page.total) break;
        offset += limit;
      }
    }

    result.sort((a, b) => b.created_at.localeCompare(a.created_at));
    return paginateArray(result, pagination);
  }

  // ============================================================
  // Helpers
  // ============================================================
  private async assertTeamExists(teamId: string): Promise<void> {
    const team = await this.store.getTeamById(teamId);
    if (!team) throw new MetadataError("team_not_found", `team not found: ${teamId}`);
  }

  private requireCallerId(ctx: Pick<V3AuthContext, "userId">): string {
    if (!ctx.userId) {
      throw new MetadataError("permission_denied", "authentication required");
    }
    return ctx.userId;
  }

  private assertCallerIsResourceOwner(ctx: V3AuthContext, ownerUserId: string): void {
    const callerId = this.requireCallerId(ctx);
    if (callerId !== ownerUserId) {
      throw new MetadataError("permission_denied", "caller is not resource owner");
    }
  }

  private async requireActiveTeamMember(ctx: V3AuthContext, teamId: string): Promise<TeamMemberEntity> {
    const callerId = this.requireCallerId(ctx);
    const member = await this.store.getTeamMember(teamId, callerId);
    if (!member || member.status !== "active") {
      throw new MetadataError("permission_denied", "not a team member");
    }
    return member;
  }

  /**
   * The caller may read the members of the team: an active member, or the System Admin.
   * The System Admin is not a member of every team, but the hub reads team members with its key.
   */
  private async assertCanReadTeamMembers(ctx: V3AuthContext, teamId: string): Promise<void> {
    if (ctx.isSystemAdmin) {
      await this.requireTeamExists(teamId);
      return;
    }
    await this.requireActiveTeamMember(ctx, teamId);
  }

  private async assertCallerIsTeamAdmin(ctx: V3AuthContext, teamId: string): Promise<void> {
    const member = await this.requireActiveTeamMember(ctx, teamId);
    if (member.role !== "admin") {
      throw new MetadataError("permission_denied", "caller is not team admin");
    }
  }

  private async assertCallerIsTeamOwnerOrAdmin(ctx: V3AuthContext, teamId: string): Promise<TeamEntity> {
    const callerId = this.requireCallerId(ctx);
    const team = await this.getTeamById(teamId);
    if (!team) throw new MetadataError("team_not_found", `team not found: ${teamId}`);
    if (team.owner_user_id === callerId) return team;
    await this.assertCallerIsTeamAdmin(ctx, teamId);
    return team;
  }

  /** The agent, when the caller may read its team. A refused caller gets the answer of an unknown id. */
  private async requireReadableAgent(ctx: V3AuthContext, agentId: string): Promise<AgentEntity> {
    const agent = await this.getAgentForCaller(agentId, ctx);
    if (!agent) throw new MetadataError("agent_not_found", `agent not found: ${agentId}`);
    return agent;
  }

  /** The task, when the caller may read its team. A refused caller gets the answer of an unknown id. */
  private async requireReadableTask(ctx: V3AuthContext, taskId: string): Promise<TaskEntity> {
    const task = await this.getTaskForCaller(taskId, ctx);
    if (!task) throw new MetadataError("task_not_found", `task not found: ${taskId}`);
    return task;
  }

  /**
   * Allows the owner of a resource of a team. It also allows an active admin of that team when the owner is no
   * active member, so that what a person leaves behind can still be managed.
   */
  private async assertOwnerOrAdminForAbsentOwner(ctx: V3AuthContext, teamId: string, ownerUserId: string): Promise<void> {
    const callerId = this.requireCallerId(ctx);
    if (callerId === ownerUserId || (await this.isAdminForAbsentOwner(teamId, callerId, ownerUserId))) return;
    throw new MetadataError("permission_denied", "caller is not resource owner");
  }

  /** An active admin of the team, when the owner is no active member of it. */
  private async isAdminForAbsentOwner(teamId: string, userId: string, ownerUserId: string): Promise<boolean> {
    return (await this.isActiveTeamAdmin(teamId, userId)) && this.isNoActiveMember(teamId, ownerUserId);
  }

  private async isActiveTeamAdmin(teamId: string, userId: string): Promise<boolean> {
    const member = await this.store.getTeamMember(teamId, userId);
    return member?.status === "active" && member.role === "admin";
  }

  private async isNoActiveMember(teamId: string, userId: string): Promise<boolean> {
    return (await this.store.getTeamMember(teamId, userId))?.status !== "active";
  }

  /**
   * `checkAssetPermission` for one person, plus the admin rights on a private wiki or code graph of an owner who is no
   * active member. A private memory stays closed, so that no reader that trusts this answer opens its content.
   * `isAdminForAbsentOwner` is asked once for each team and owner of one request.
   */
  private assetCheckOf(
    userId: string,
  ): (asset: AssetEntity, ask: Pick<CheckPermissionParams, "action" | "agent_id">) => Promise<PermCheckResult> {
    const asked = new Map<string, Promise<boolean>>();
    return async (asset, ask) => {
      const result = await this.checkAssetPermission({ ...ask, user_id: userId, asset_id: asset.asset_id });
      if (result.reason !== "visibility_restricted" || !ADMIN_MANAGED_ASSETS.has(asset.asset_type) || !roleDefaultCovers("admin", ask.action)) {
        return result;
      }
      const key = JSON.stringify([asset.team_id, asset.owner_user_id]);
      let answer = asked.get(key);
      if (!answer) asked.set(key, (answer = this.isAdminForAbsentOwner(asset.team_id, userId, asset.owner_user_id)));
      return (await answer) ? { allowed: true, reason: "role_default:admin" } : result;
    };
  }

  private async assertCallerMayChangeAgent(ctx: V3AuthContext, agentId: string): Promise<AgentEntity> {
    const agent = await this.requireReadableAgent(ctx, agentId);
    await this.assertOwnerOrAdminForAbsentOwner(ctx, agent.team_id, agent.owner_user_id);
    return agent;
  }

  /**
   * agent 固定资产写操作的权限：owner 本人，或该 agent 所属团队的 team admin。
   * 用于冷启动「admin 代新用户挂载默认 Agent 资产」等场景（参照 asset 的
   * assertCallerIsAssetOwnerOrTeamAdmin 先例，放通 team admin）。
   */
  private async assertCallerIsAgentOwnerOrTeamAdmin(ctx: V3AuthContext, agentId: string): Promise<AgentEntity> {
    const agent = await this.requireReadableAgent(ctx, agentId);
    const callerId = this.requireCallerId(ctx);
    if (agent.owner_user_id === callerId) return agent;
    await this.assertCallerIsTeamAdmin(ctx, agent.team_id);
    return agent;
  }

  private async assertCallerMayChangeTask(ctx: V3AuthContext, taskId: string): Promise<TaskEntity> {
    const task = await this.requireReadableTask(ctx, taskId);
    await this.assertOwnerOrAdminForAbsentOwner(ctx, task.team_id, task.creator_user_id);
    return task;
  }

  /** The caller is an active member of the task's team. Used where any member may change the task. */
  private async assertCallerIsActiveTaskMember(ctx: V3AuthContext, taskId: string): Promise<TaskEntity> {
    const task = await this.requireReadableTask(ctx, taskId);
    await this.requireActiveTeamMember(ctx, task.team_id);
    return task;
  }

  /**
   * The asset, when the caller may change it: its owner, or a team admin when the owner is no active member and
   * `adminKinds` has the type. A caller who may not read the team gets the answer of an unknown id.
   */
  private async assertCallerMayChangeAsset(
    ctx: V3AuthContext,
    assetId: string,
    adminKinds: ReadonlySet<AssetType> = ADMIN_MANAGED_ASSETS,
  ): Promise<AssetEntity> {
    const asset = await this.onlyReadable(await this.getAssetById(assetId), ctx);
    if (!asset) throw new MetadataError("asset_not_found", `asset not found: ${assetId}`);
    if (adminKinds.has(asset.asset_type)) await this.assertOwnerOrAdminForAbsentOwner(ctx, asset.team_id, asset.owner_user_id);
    else this.assertCallerIsResourceOwner(ctx, asset.owner_user_id);
    if (asset.source_type === SYNCED_ORIGIN) throw syncedCopyRefusal();
    return asset;
  }

  private async assertCallerIsAssetOwnerOrTeamAdmin(ctx: V3AuthContext, assetId: string): Promise<AssetEntity> {
    const asset = await this.onlyReadable(await this.getAssetById(assetId), ctx);
    if (!asset) throw new MetadataError("asset_not_found", `asset not found: ${assetId}`);
    const callerId = this.requireCallerId(ctx);
    if (asset.owner_user_id === callerId) return asset;
    await this.assertCallerIsTeamAdmin(ctx, asset.team_id);
    return asset;
  }

  // ============================================================
  // Caller-scoped reads of teams, agents, tasks and what belongs to them
  // ============================================================

  /** A team may be read by the System Admin, an active member, or the owner in the team record. */
  private async canReadTeam(ctx: Pick<V3AuthContext, "userId" | "isSystemAdmin">, teamId: string): Promise<boolean> {
    if (ctx.isSystemAdmin) return true;
    const callerId = this.requireCallerId(ctx);
    const member = await this.store.getTeamMember(teamId, callerId);
    if (member?.status === "active") return true;
    return (await this.store.getTeamById(teamId))?.owner_user_id === callerId;
  }

  /** `canReadTeam`, asked once for each team of one request. */
  private teamReadCheck(ctx: V3AuthContext): (teamId: string) => Promise<boolean> {
    const asked = new Map<string, Promise<boolean>>();
    return (teamId) => {
      let answer = asked.get(teamId);
      if (!answer) asked.set(teamId, (answer = this.canReadTeam(ctx, teamId)));
      return answer;
    };
  }

  /** The row when the caller may read its team, else null, so that a refused read answers as an unknown id. */
  private async onlyReadable<T extends { team_id: string }>(row: T | null, ctx: V3AuthContext): Promise<T | null> {
    return row && (await this.canReadTeam(ctx, row.team_id)) ? row : null;
  }

  /** Keeps the rows of teams that the caller may read, and cuts the page after that, so that `total` is right. */
  private async pageOfReadable<T extends { team_id: string }>(
    ctx: V3AuthContext,
    pagination: PaginationParams,
    fetchPage: (page: PaginationParams) => Promise<PaginatedResult<T>>,
  ): Promise<PaginatedResult<T>> {
    const canRead = this.teamReadCheck(ctx);
    const rows: T[] = [];
    const limit = 100;
    for (let offset = 0; ; offset += limit) {
      const page = await fetchPage({ limit, offset });
      for (const row of page.items) if (await canRead(row.team_id)) rows.push(row);
      if (offset + page.items.length >= page.total) break;
    }
    return paginateArray(rows, pagination);
  }

  /** A read about one person is for that person; the System Admin may name any user. */
  private assertCallerMayName(ctx: V3AuthContext, userId: string): void {
    if (!ctx.isSystemAdmin) this.assertCallerIsOwner(userId, this.requireCallerId(ctx));
  }

  async getTeamForCaller(teamId: string, ctx: V3AuthContext): Promise<TeamEntity | null> {
    return this.onlyReadable(await this.getTeamById(teamId), ctx);
  }

  async listTeamsForCaller(
    userId: string,
    ctx: V3AuthContext,
    pagination: PaginationParams,
    filter?: { name?: string },
  ): Promise<PaginatedResult<TeamEntity>> {
    this.assertCallerMayName(ctx, userId);
    return this.listTeamsByUser(userId, pagination, filter);
  }

  async getAgentForCaller(agentId: string, ctx: V3AuthContext): Promise<AgentEntity | null> {
    return this.onlyReadable(await this.getAgentById(agentId), ctx);
  }

  async listAgentsByTeamForCaller(
    teamId: string,
    ctx: V3AuthContext,
    pagination: PaginationParams,
    filter?: AgentFilter,
  ): Promise<PaginatedResult<AgentEntity>> {
    if (!(await this.canReadTeam(ctx, teamId))) return paginateArray([], pagination);
    return this.listAgentsByTeam(teamId, pagination, filter);
  }

  async listAgentsByOwnerForCaller(
    ownerId: string,
    ctx: V3AuthContext,
    pagination: PaginationParams,
    filter?: AgentFilter,
  ): Promise<PaginatedResult<AgentEntity>> {
    this.assertCallerMayName(ctx, ownerId);
    if (ctx.isSystemAdmin) return this.listAgentsByOwner(ownerId, pagination, filter);
    return this.pageOfReadable(ctx, pagination, (page) => this.listAgentsByOwner(ownerId, page, filter));
  }

  async getTaskForCaller(taskId: string, ctx: V3AuthContext): Promise<TaskEntity | null> {
    return this.onlyReadable(await this.getTaskById(taskId), ctx);
  }

  async listTasksByTeamForCaller(
    teamId: string,
    ctx: V3AuthContext,
    pagination: PaginationParams,
    filter?: TaskFilter,
  ): Promise<PaginatedResult<TaskEntity>> {
    if (!(await this.canReadTeam(ctx, teamId))) return paginateArray([], pagination);
    return this.listTasksByTeam(teamId, pagination, filter);
  }

  /** Tasks of one creator across teams. Without a creator only the System Admin gets an answer. */
  async listTasksForCaller(
    filter: TaskFilter,
    ctx: V3AuthContext,
    pagination: PaginationParams,
  ): Promise<PaginatedResult<TaskEntity>> {
    this.assertCallerMayName(ctx, filter.creator_user_id ?? "");
    if (ctx.isSystemAdmin) return this.listTasks(filter, pagination);
    return this.pageOfReadable(ctx, pagination, (page) => this.listTasks(filter, page));
  }

  async listTaskAgentsForCaller(
    taskId: string,
    ctx: V3AuthContext,
    pagination: PaginationParams,
  ): Promise<PaginatedResult<TaskAgentEntity>> {
    if (!(await this.getTaskForCaller(taskId, ctx))) return paginateArray([], pagination);
    return this.listTaskAgents(taskId, pagination);
  }

  /**
   * An unknown agent and an agent that the caller may not read are both "not found", never an empty list:
   * a caller of this list replaces the whole set of bindings with what it read.
   */
  async listAgentFixedAssetsForCaller(
    agentId: string,
    ctx: V3AuthContext,
    pagination: PaginationParams,
  ): Promise<PaginatedResult<FixedAssetBindingEntity>> {
    await this.requireReadableAgent(ctx, agentId);
    return this.listAgentFixedAssets(agentId, pagination);
  }

  async listAgentFixedAssetsWithDetailForCaller(
    params: ListWithDetailParams,
    ctx: V3AuthContext,
  ): Promise<AgentFixedAssetDetailResult> {
    await this.requireReadableAgent(ctx, params.agent_id);
    return this.listAgentFixedAssetsWithDetail(params);
  }

  /** An agent that the caller may not read keeps its place with zero counts, as an unknown id does. */
  async summarizeAgentFixedAssetsForCaller(
    params: SummarizeAgentFixedAssetsParams,
    ctx: V3AuthContext,
  ): Promise<AgentFixedAssetSummaryResult> {
    const result = await this.summarizeAgentFixedAssetsByAgents(params);
    if (ctx.isSystemAdmin) return result;
    const canRead = this.teamReadCheck(ctx);
    for (const item of result.items) {
      const agent = await this.getAgentById(item.agent_id);
      if (agent && (await canRead(agent.team_id))) continue;
      item.counts = { skill: 0, code_graph: 0, llm_wiki: 0, chat_memory: 0 };
      item.total = 0;
    }
    return result;
  }

  async listAccessibleAssetsForCaller(
    params: ListAccessibleAssetsParams,
    ctx: V3AuthContext,
  ): Promise<PaginatedResult<AssetEntity>> {
    const userId = await resolveUserId(this, params);
    this.assertCallerMayName(ctx, userId);
    return this.listAccessibleAssets({ ...params, user_id: userId });
  }

  async checkAssetPermissionForCaller(params: CheckPermissionParams, ctx: V3AuthContext): Promise<PermCheckResult> {
    const userId = await resolveUserId(this, params);
    this.assertCallerMayName(ctx, userId);
    // An agent the caller may not read gets the answer of an unknown id.
    if (params.agent_id) await this.requireReadableAgent(ctx, params.agent_id);
    const asset = await this.getAssetById(params.asset_id);
    if (!asset) return { allowed: false, reason: "asset_not_available" };
    // The asset of a team that the named person may not read is answered as an unknown id, also when they own it.
    // `userId` can be another person than the caller, so the System Admin test is on that person.
    const reads =
      (await this.canReadTeam({ userId, isSystemAdmin: false }, asset.team_id)) ||
      (await this.getUserById(userId))?.user_type === "system_admin";
    if (!reads) return { allowed: false, reason: "asset_not_available" };
    return this.assetCheckOf(userId)(asset, params);
  }

  // ============================================================
  // Caller-scoped mutations（L-12 / L-14）
  // ============================================================
  async createTeamForCaller(input: CreateTeamInput, ctx: V3AuthContext): Promise<TeamEntity> {
    // Only the System Admin creates teams. A team created by a team admin or a
    // normal user sits outside admin control and can break flows that resolve a
    // user's team, such as device login.
    if (!ctx.isSystemAdmin) {
      throw new MetadataError("permission_denied", "only the System Admin may create a team");
    }
    this.assertCallerIsResourceOwner(ctx, input.owner_user_id);
    return this.createTeam(input);
  }

  async updateTeamForCaller(
    teamId: string,
    patch: Partial<TeamEntity>,
    ctx: V3AuthContext,
  ): Promise<TeamEntity> {
    await this.assertCallerIsTeamOwnerOrAdmin(ctx, teamId);
    return this.updateTeam(teamId, patch);
  }

  async deleteTeamsForCaller(teamIds: string[], ctx: V3AuthContext): Promise<BatchDeleteResult> {
    for (const teamId of teamIds) {
      await this.assertCallerIsTeamOwnerOrAdmin(ctx, teamId);
    }
    return this.deleteTeams(teamIds);
  }

  async addTeamMemberForCaller(input: AddTeamMemberInput, ctx: V3AuthContext): Promise<TeamMemberEntity> {
    await this.assertCallerIsTeamAdmin(ctx, input.team_id);
    const callerId = this.requireCallerId(ctx);
    // 「添加成员」不应用来改自己的角色；选自己 + role=member 会把 admin 降级。
    if (input.user_id === callerId) {
      throw new MetadataError("permission_denied", "cannot add yourself as a team member");
    }
    return this.addTeamMember(input);
  }

  async removeTeamMemberForCaller(teamId: string, userId: string, ctx: V3AuthContext): Promise<void> {
    await this.assertCallerIsTeamAdmin(ctx, teamId);
    const team = await this.getTeamById(teamId);
    if (!team) throw new MetadataError("team_not_found", `team not found: ${teamId}`);
    if (userId === team.owner_user_id) {
      throw new MetadataError("permission_denied", "cannot remove team owner");
    }
    return this.removeTeamMember(teamId, userId);
  }

  async listTeamMembersForCaller(
    teamId: string,
    ctx: V3AuthContext,
    pagination: PaginationParams = DEFAULT_PAGINATION,
  ): Promise<PaginatedResult<TeamMemberView>> {
    await this.assertCanReadTeamMembers(ctx, teamId);
    const page = await this.store.listTeamMembersWithProfile(teamId, pagination);
    return formatListResult(page, pagination);
  }

  async getTeamMemberForCaller(
    teamId: string,
    userId: string,
    ctx: V3AuthContext,
  ): Promise<TeamMemberView> {
    await this.assertCanReadTeamMembers(ctx, teamId);
    const member = await this.store.getTeamMemberWithProfile(teamId, userId);
    if (!member) {
      throw new MetadataError("member_not_found", `member not found: ${teamId}/${userId}`);
    }
    return member;
  }

  async createAgentForCaller(input: CreateAgentInput, ctx: V3AuthContext): Promise<AgentEntity> {
    await this.assertTeamExists(input.team_id);
    await this.requireActiveTeamMember(ctx, input.team_id);
    // owner 本人，或该 team 的 team admin（admin 代新用户创建默认 Agent）
    const callerId = this.requireCallerId(ctx);
    if (input.owner_user_id !== callerId) {
      await this.assertCallerIsTeamAdmin(ctx, input.team_id);
    }
    return this.createAgent(input);
  }

  async updateAgentForCaller(
    agentId: string,
    patch: Partial<AgentEntity>,
    ctx: V3AuthContext,
  ): Promise<AgentEntity> {
    await this.assertCallerMayChangeAgent(ctx, agentId);
    return this.updateAgent(agentId, patch);
  }

  async deleteAgentsForCaller(agentIds: string[], ctx: V3AuthContext): Promise<BatchDeleteResult> {
    for (const agentId of agentIds) {
      await this.assertCallerMayChangeAgent(ctx, agentId);
    }
    return this.deleteAgents(agentIds);
  }

  async archiveAgentForCaller(agentId: string, ctx: V3AuthContext): Promise<AgentEntity> {
    await this.assertCallerMayChangeAgent(ctx, agentId);
    return this.archiveAgent(agentId);
  }

  async createTaskForCaller(input: CreateTaskInput, ctx: V3AuthContext): Promise<TaskEntity> {
    await this.assertTeamExists(input.team_id);
    await this.requireActiveTeamMember(ctx, input.team_id);
    this.assertCallerIsResourceOwner(ctx, input.creator_user_id);
    return this.createTask(input);
  }

  async updateTaskForCaller(
    taskId: string,
    patch: Partial<TaskEntity>,
    ctx: V3AuthContext,
  ): Promise<TaskEntity> {
    // Any active member of the task's team may update it; delete and archive follow assertCallerMayChangeTask.
    const task = await this.assertCallerIsActiveTaskMember(ctx, taskId);
    // Completing a task is what archive does: the same rule holds here.
    if (patch.status === "completed" && task.status !== "completed") {
      await this.assertOwnerOrAdminForAbsentOwner(ctx, task.team_id, task.creator_user_id);
    }
    // A Plane task keeps the id, source type and code that Plane gave it; only Plane's upsert changes them.
    const changesSourceType = patch.source_type !== undefined && patch.source_type !== task.source_type;
    const changesPlaneKey = task.source_type === "plane" && patch.source_key !== undefined && patch.source_key !== task.source_key;
    if ((changesSourceType && (task.source_type === "plane" || patch.source_type === "plane")) || changesPlaneKey) {
      throw new MetadataError("plane_task_identity_readonly", "source_type and source_key of a Plane task cannot be changed");
    }
    // The write is conditional on the team, so it does not land if the task moved meanwhile.
    return this.updateTask(taskId, patch, task.team_id);
  }

  /**
   * Create a Plane task with the id Plane gave it, or refresh its code, title and URL. The team comes
   * from the workspace mapping saved at webhook registration; any active member of it may call.
   */
  async upsertTaskForCaller(
    input: { task_id: string; plane_host: string; workspace_slug: string; source_type: "plane"; source_key: string; source_url?: string; title: string },
    ctx: V3AuthContext,
  ): Promise<TaskEntity> {
    const callerId = this.requireCallerId(ctx);
    const mapping = await this.store.findWebhookByWorkspace(input.plane_host, input.workspace_slug);
    if (!mapping) throw this.planeWorkspaceNotMapped(input.plane_host, input.workspace_slug);
    await this.requireActiveTeamMember(ctx, mapping.team_id);
    const result = await this.store.upsertTask({
      task_id: input.task_id,
      team_id: mapping.team_id,
      plane_host: input.plane_host,
      workspace_slug: input.workspace_slug,
      creator_user_id: callerId,
      source_type: "plane",
      source_key: input.source_key,
      source_url: input.source_url ?? null,
      title: input.title,
    });
    if ("task" in result) return result.task;
    switch (result.conflict) {
      case "team":
        throw new MetadataError("task_team_mismatch", "task id belongs to a task of another team");
      case "source":
        throw new MetadataError("task_source_mismatch", "task id belongs to a task that is not a Plane task");
      case "not_mapped":
        throw this.planeWorkspaceNotMapped(input.plane_host, input.workspace_slug);
      case "not_member":
        throw new MetadataError("permission_denied", "not a team member");
    }
  }

  private planeWorkspaceNotMapped(planeHost: string, workspaceSlug: string): MetadataError {
    return new MetadataError(
      "plane_workspace_not_mapped",
      `Plane workspace ${planeHost}/${workspaceSlug} is not connected to an Agent-Memory team; ask a System Admin to enable the Agent-Memory extension in Plane`,
    );
  }

  // ============================================================
  // Task session（一个 Paseo pane = 一个 session = 一个 task）
  // ============================================================
  /** Bind the caller's own session to a task of a team the caller is an active member of. */
  async bindSessionForCaller(input: { session_id: string; task_id: string }, ctx: V3AuthContext): Promise<TaskSessionEntity> {
    const callerId = this.requireCallerId(ctx);
    const task = await this.getTaskById(input.task_id);
    if (!task) throw new MetadataError("task_not_found", `task not found: ${input.task_id}`);
    await this.requireActiveTeamMember(ctx, task.team_id);
    const result = await this.store.bindSession({
      session_id: input.session_id,
      task_id: task.task_id,
      team_id: task.team_id,
      user_id: callerId,
    });
    if ("session" in result) return result.session;
    if ("missing" in result) throw new MetadataError("task_not_found", `task not found: ${input.task_id}`);
    throw new MetadataError("permission_denied", "session belongs to another user or the caller is not a team member");
  }

  /** Change the state, counters or times of the caller's own session. */
  async updateSessionForCaller(
    input: { session_id: string } & SessionPatch,
    ctx: V3AuthContext,
  ): Promise<TaskSessionEntity> {
    const callerId = this.requireCallerId(ctx);
    const { session_id, ...patch } = input;
    const current = await this.store.getSession(session_id);
    if (!current) throw new MetadataError("session_not_found", `session not found: ${session_id}`);
    if (current.user_id !== callerId) throw new MetadataError("permission_denied", "session belongs to another user");
    await this.requireActiveTeamMember(ctx, current.team_id);
    const result = await this.store.updateSession({
      session_id,
      team_id: current.team_id,
      user_id: callerId,
      patch,
    });
    if ("session" in result) return result.session;
    if ("missing" in result) throw new MetadataError("session_not_found", `session not found: ${session_id}`);
    throw new MetadataError("permission_denied", "session belongs to another user or the caller is not a team member");
  }

  // ============================================================
  // Webhook（System Admin 注册；一个 Plane workspace 对应一个 team）
  // ============================================================
  async registerWebhookForCaller(
    input: { team_id: string; url: string; secret: string; plane_host: string; workspace_slug: string; rotate_secret?: boolean },
    ctx: V3AuthContext,
  ): Promise<Omit<WebhookEntity, "created_by_user_id"> & { secret_changed: boolean }> {
    const callerId = this.requireCallerId(ctx);
    this.assertCallerIsSystemAdmin(ctx);
    if (!this.store.supportsAtomicOutbox()) {
      throw new MetadataError(
        "webhook_needs_transactions",
        "session webhooks need a store whose writes are atomic; enable MongoDB transactions",
      );
    }
    await this.assertTeamExists(input.team_id);
    const result = await this.store.upsertWebhook({ ...input, created_by_user_id: callerId });
    if ("conflict" in result) {
      throw new MetadataError("team_mapped_to_other_workspace", "the team is already connected to another Plane workspace");
    }
    // The reply has exactly the documented fields: no secret and no internal ids.
    const { webhook_id, team_id, plane_host, workspace_slug, url, created_at, updated_at } = result.webhook;
    return { webhook_id, team_id, plane_host, workspace_slug, url, secret_changed: result.secret_changed, created_at, updated_at };
  }

  async deleteWebhookForCaller(webhookId: string, ctx: V3AuthContext): Promise<void> {
    this.assertCallerIsSystemAdmin(ctx);
    if (!(await this.store.deleteWebhook(webhookId))) {
      throw new MetadataError("webhook_not_found", `webhook not found: ${webhookId}`);
    }
  }

  // ── Outbox pass-through for the delivery worker. No route reaches these. ──
  /** The webhook with its secret, for the delivery worker only. */
  async getWebhookForDelivery(webhookId: string): Promise<WebhookRecord | null> {
    return this.store.getWebhook(webhookId);
  }

  async getSessionForDelivery(sessionId: string): Promise<TaskSessionEntity | null> {
    return this.store.getSession(sessionId);
  }

  /** For device capture only: the task a session had at a time. No route reaches it. */
  async sessionBindingAt(sessionId: string, userId: string, atMs: number): Promise<{ task_id: string; team_id: string } | null> {
    return this.store.sessionBindingAt(sessionId, userId, atMs);
  }

  claimNextOutbox(now: string, leaseMs: number): Promise<ClaimedOutboxRow | null> {
    return Promise.resolve(this.store.claimNextOutbox(now, leaseMs));
  }

  completeOutbox(id: string, leaseToken: string, eventId: string): Promise<void> {
    return Promise.resolve(this.store.completeOutbox(id, leaseToken, eventId));
  }

  failOutbox(id: string, leaseToken: string, eventId: string, error: string, nextAttemptAt: string, dead: boolean): Promise<void> {
    return Promise.resolve(this.store.failOutbox(id, leaseToken, eventId, error, nextAttemptAt, dead));
  }

  private assertCallerIsSystemAdmin(ctx: V3AuthContext): void {
    if (!ctx.isSystemAdmin) {
      throw new MetadataError("permission_denied", "webhook management requires system admin");
    }
  }

  async deleteTasksForCaller(taskIds: string[], ctx: V3AuthContext): Promise<BatchDeleteResult> {
    for (const taskId of taskIds) {
      await this.assertCallerMayChangeTask(ctx, taskId);
    }
    return this.deleteTasks(taskIds);
  }

  async archiveTaskForCaller(taskId: string, ctx: V3AuthContext): Promise<TaskEntity> {
    await this.assertCallerMayChangeTask(ctx, taskId);
    return this.archiveTask(taskId);
  }

  /**
   * 外部来源导入门控：team 存在 + caller 是该 team 的 active member。
   *
   * 供 task-source 模块调用（import-service 无法访问本类的 private 门控）。
   * 与 createTaskForCaller 的前两步同语义，只是把「resource owner」那步留给
   * createTaskForCaller 自己（creator 恒为 caller）。
   */
  async assertExternalTaskImportAllowed(teamId: string, ctx: V3AuthContext): Promise<void> {
    await this.assertTeamExists(teamId);
    await this.requireActiveTeamMember(ctx, teamId);
  }

  async linkTaskAgentForCaller(
    taskId: string,
    agentId: string,
    roleInTask: string | undefined,
    ctx: V3AuthContext,
  ): Promise<TaskAgentEntity> {
    await this.assertCallerMayChangeTask(ctx, taskId);
    return this.linkTaskAgent(taskId, agentId, roleInTask);
  }

  async unlinkTaskAgentForCaller(taskId: string, agentId: string, ctx: V3AuthContext): Promise<void> {
    await this.assertCallerMayChangeTask(ctx, taskId);
    await this.requireReadableAgent(ctx, agentId);
    return this.unlinkTaskAgent(taskId, agentId);
  }

  async appendParticipationLogForCaller(
    input: AppendParticipationLogInput,
    ctx: V3AuthContext,
  ): Promise<ParticipationLogEntity> {
    await this.requireActiveTeamMember(ctx, input.team_id);
    const callerId = this.requireCallerId(ctx);
    if (input.user_id !== callerId) {
      await this.assertCallerIsTeamAdmin(ctx, input.team_id);
    }
    return this.appendParticipationLog(input);
  }

  async listParticipationLogsForCaller(
    filter: ParticipationLogFilter,
    ctx: V3AuthContext,
    pagination: PaginationParams = DEFAULT_PAGINATION,
  ): Promise<PaginatedResult<ParticipationLogEntity>> {
    await this.requireActiveTeamMember(ctx, filter.team_id);
    return this.listParticipationLogs(filter, pagination);
  }

  async createAssetForCaller(input: CreateAssetInput, ctx: V3AuthContext): Promise<AssetEntity> {
    await this.assertTeamExists(input.team_id);
    await this.requireActiveTeamMember(ctx, input.team_id);
    this.assertCallerIsResourceOwner(ctx, input.owner_user_id);
    if (input.source_type === SYNCED_ORIGIN) throw syncedCopyRefusal();
    // The service makes the records of its own objects (`ensureChatMemoryAsset`, `ensureSkillAsset`), and a person
    // does not choose such an id.
    const prefix = SERVICE_ASSET_ID_PREFIXES.find((p) => input.asset_id?.startsWith(p));
    if (!ctx.isSystemAdmin && prefix) {
      throw new MetadataError("permission_denied", `asset ids that start with ${prefix} are made by the service`);
    }
    return this.createAsset(input);
  }

  async updateAssetForCaller(
    assetId: string,
    patch: Partial<AssetEntity>,
    ctx: V3AuthContext,
  ): Promise<AssetEntity> {
    await this.assertCallerMayChangeAsset(ctx, assetId);
    return this.updateAsset(assetId, patch);
  }

  async deleteAssetsForCaller(assetIds: string[], ctx: V3AuthContext): Promise<BatchDeleteResult> {
    // 已不存在的 id 跳过权限校验（与 store 层幂等成功对齐）。所有 id 校验通过后才开始删除。
    // An id of a team that the caller may not read is answered as an unknown id, and is not given to the store.
    const hidden = new Set<string>();
    for (const assetId of assetIds) {
      const existing = await this.getAssetById(assetId);
      if (!existing) continue;
      if (!(await this.canReadTeam(ctx, existing.team_id))) hidden.add(assetId);
      else await this.assertCallerMayChangeAsset(ctx, assetId, ADMIN_DELETABLE_ASSETS);
    }
    const result = await this.deleteAssets(assetIds.filter((id) => !hidden.has(id)));
    return { ...result, deleted_ids: assetIds.filter((id) => hidden.has(id) || result.deleted_ids.includes(id)) };
  }

  async touchAssetUsageForCaller(assetId: string, ctx: V3AuthContext): Promise<void> {
    await this.assertCallerMayChangeAsset(ctx, assetId);
    return this.touchAssetUsage(assetId);
  }

  /**
   * 为 `/v3/chat-memory/clear` 做整批前置解析：把 asset_id 映射到 (team, agent)。
   *
   * 语义（与需求「任一 memory_id 不合法时，整批拒绝」对齐）：
   *   - 每个 id 必须存在且 asset_type === "chat_memory"；
   *   - 必须能在该资产的 team 下定位到对应 agent；
   *   - 任一条不满足直接抛 MetadataError，整批不执行。
   *
   * **不做用户级 Owner 校验**：内核数据面的信任模型是 Bearer +
   * x-tdai-service-id 即管理员级凭据（与 L0–L3 删除接口一致）。
   * "仅资产 Owner 可操作"由面板后端在转发前完成。
   *
   * 只做校验与读取，**不修改任何资产字段** —— 清空只删内容不动资产。
   */
  async resolveChatMemoryTargets(
    assetIds: string[],
  ): Promise<Array<{ asset_id: string; team_id: string; agent_id: string }>> {
    const targets: Array<{ asset_id: string; team_id: string; agent_id: string }> = [];
    // 同一 team 的 agent 列表在批量场景里会被反复用到，按 team 缓存一次。
    const agentIdsByTeam = new Map<string, string[]>();

    for (const assetId of assetIds) {
      const asset = await this.getAssetById(assetId);
      if (!asset) {
        throw new MetadataError("asset_not_found", `asset not found: ${assetId}`);
      }
      if (asset.asset_type !== "chat_memory") {
        throw new MetadataError(
          "asset_type_mismatch",
          `asset ${assetId} is not a chat_memory asset (got ${asset.asset_type})`,
        );
      }

      let agentIds = agentIdsByTeam.get(asset.team_id);
      if (!agentIds) {
        agentIds = await this.listAllAgentIdsByTeam(asset.team_id);
        agentIdsByTeam.set(asset.team_id, agentIds);
      }

      const agentId = resolveChatMemoryAgentId(assetId, asset.team_id, agentIds);
      if (!agentId) {
        throw new MetadataError(
          "agent_not_found",
          `cannot resolve owning agent for chat_memory asset ${assetId} in team ${asset.team_id}`,
        );
      }
      targets.push({ asset_id: assetId, team_id: asset.team_id, agent_id: agentId });
    }
    return targets;
  }

  /**
   * 拉取一个 team 下全部 agent_id（分页遍历，单页上限 100）。
   * 加硬上限防御异常大team 把内存打满。
   */
  private async listAllAgentIdsByTeam(teamId: string): Promise<string[]> {
    const PAGE = 100;
    const MAX_AGENTS = 10_000;
    const ids: string[] = [];
    for (let offset = 0; offset < MAX_AGENTS; offset += PAGE) {
      const page = await this.store.listAgentsByTeam(teamId, { limit: PAGE, offset });
      for (const agent of page.items) ids.push(agent.agent_id);
      if (page.items.length < PAGE) break;
    }
    return ids;
  }

  async setAgentFixedAssetsForCaller(
    agentId: string,
    bindings: FixedAssetBindingInput[],
    ctx: V3AuthContext,
  ): Promise<void> {
    const agent = await this.assertCallerIsAgentOwnerOrTeamAdmin(ctx, agentId);
    if (agent.owner_user_id !== this.requireCallerId(ctx)) await this.assertNoNewMemoryOfAbsentOwner(agentId, bindings);
    return this.setAgentFixedAssets(agentId, bindings);
  }

  /**
   * A person who is not the owner of the agent keeps the private memories of persons who are no active member that the
   * agent has, and binds no new one to it.
   */
  private async assertNoNewMemoryOfAbsentOwner(agentId: string, bindings: FixedAssetBindingInput[]): Promise<void> {
    let bound: Set<string> | undefined;
    for (const { asset_id } of bindings) {
      const asset = await this.getAssetById(asset_id);
      if (asset?.asset_type !== "chat_memory" || asset.visibility !== "private") continue;
      if ((await this.store.getTeamMember(asset.team_id, asset.owner_user_id))?.status === "active") continue;
      bound ??= await this.allBoundAssetIds(agentId);
      if (!bound.has(asset_id)) {
        throw new MetadataError("asset_not_bindable", `asset ${asset_id} (visibility=private) cannot bind to agent ${agentId}`);
      }
    }
  }

  private async allBoundAssetIds(agentId: string): Promise<Set<string>> {
    const ids = new Set<string>();
    const limit = 100;
    for (let offset = 0; ; offset += limit) {
      const page = await this.store.listAgentFixedAssets(agentId, { limit, offset });
      for (const binding of page.items) ids.add(binding.asset_id);
      if (offset + page.items.length >= page.total) return ids;
    }
  }

  async grantAclForCaller(input: GrantAclInput, ctx: V3AuthContext): Promise<AclEntity> {
    await this.assertCallerMayChangeAsset(ctx, input.asset_id);
    const callerId = this.requireCallerId(ctx);
    if (input.granted_by !== callerId) {
      throw new MetadataError("permission_denied", "granted_by must match caller");
    }
    // The subject is looked up after the right on the asset, so a refused caller learns nothing about it.
    if (input.subject_type === "agent") await this.requireReadableAgent(ctx, input.subject_id);
    else if (input.subject_type === "user" && !(await this.getUserById(input.subject_id))) {
      throw new MetadataError("user_not_found", `not found: ${input.subject_id}`);
    }
    return this.grantAcl(input);
  }

  async revokeAclForCaller(id: string, ctx: V3AuthContext): Promise<void> {
    const acl = await this.store.getAclById(id);
    const asset = acl && (await this.getAssetById(acl.asset_id));
    // The record of an asset that the caller may not read is answered as an unknown record.
    if (!acl || (asset && !(await this.canReadTeam(ctx, asset.team_id)))) {
      throw new MetadataError("acl_not_found", `acl not found: ${id}`);
    }
    await this.assertCallerMayChangeAsset(ctx, acl.asset_id);
    return this.revokeAcl(id);
  }

  async listAclByAssetForCaller(
    assetId: string,
    ctx: V3AuthContext,
    pagination: PaginationParams = DEFAULT_PAGINATION,
  ): Promise<PaginatedResult<AclEntity>> {
    await this.assertCallerIsAssetOwnerOrTeamAdmin(ctx, assetId);
    return this.listAclByAsset(assetId, pagination);
  }

  // ── InstanceUpstreamConfig (v2 模型组) ─────────────────────────────────
  //
  // 对应设计文档 §6.B(groups/*) + §6.C(extraction/*) + §6.D(internal/list)。
  // Service 层职责:
  //   1. 应用层字段级校验(name 长度 / mode 合法性 / default 组不可改字段等)
  //   2. store 抛的 InstanceUpstreamWriteConflictError 翻译为 MetadataError
  //   3. Public/Internal 两条 list 路径:public 只给 api_key_configured(不含 key 的任何部分),
  //      Internal 明文(供 Proxy 转发)
  //   4. 依赖调用方 (router 层) 提供 supported-agents 数组用于 seed 和 agents 校验;
  //      service 本身不知道 yaml/config 存在
  //
  // 校验矩阵(§5.3):
  //   default: name 固定 / mode='official' / base_url/api_key/model_id/description 必空;
  //            agents 可 0~N,允许 update
  //   custom:  name 非空 ≤64;agents ≥1;mode ∈ {custom_unified,custom_passthrough};
  //            base_url 非空;custom_unified 时 api_key 非空
  //   extraction: agents=[];mode='custom_unified';base_url + api_key 都必填

  private static readonly NAME_MAX_LEN = 64;
  // 与 §5.3 "允许中英文数字空格及 _-.()" 对齐;禁 换行/引号/尖括号/斜杠
  private static readonly NAME_INVALID_RE = /[\n\r"'<>\/\\]/;

  /**
   * 幂等确保 default 已 seed。Router 层给纯只读接口(supported-agents / extraction/get)
   * 用,不想让它们绕过 store 直接暴露 store 引用,就在 service 加一层薄转发。
   */
  async ensureDefaultSeeded(supportedAgents: SupportedAgent[]): Promise<void> {
    await this.store.ensureDefaultSeeded(supportedAgents);
  }

  /**
   * 列出所有组(default + custom),供 Panel B1 用。
   * seed 语义: supportedAgents 非空时,若表内无 default 自动 seed 一行。
   */
  async listInstanceUpstreamGroups(
    supportedAgents: SupportedAgent[],
  ): Promise<{ items: Record<string, unknown>[] }> {
    const rows = await this.store.listInstanceUpstreamGroups(undefined, supportedAgents);
    // 只返 default + custom(extraction 走 C 类接口)
    const filtered = rows.filter((r) => r.group_type !== "extraction" && r.group_type !== "decision");
    return { items: filtered.map((r) => this.toPublicGroup(r)) };
  }

  /**
   * 内部 D 接口:Proxy 拉数据,api_key 明文,全部行(含 extraction)。
   * 与 Panel 侧共用 seed 逻辑(店店层保证)。
   */
  async listInstanceUpstreamGroupsInternal(
    supportedAgents: SupportedAgent[],
  ): Promise<{ items: InstanceUpstreamConfigEntity[] }> {
    const rows = await this.store.listInstanceUpstreamGroups(undefined, supportedAgents);
    return { items: rows.filter((r) => r.group_type !== "decision") };
  }

  // ── Subscription pool ────────────────────────────────────────────────

  /**
   * `viewer` is the caller. `owner_user_id` is the viewer's own id for the viewer's own account. The System Admin
   * also gets the owner of an account of another user, with its display name. No other
   * caller learns who owns an account: it is not in their view at all.
   */
  private toPublicSubscriptionAccount(
    account: SubscriptionAccountEntity,
    viewer: { userId: string | null; isSystemAdmin?: boolean; ownerNames?: Map<string, string> } = { userId: null },
  ): Record<string, unknown> {
    const owner = account.owner_user_id;
    const showOwner = owner !== null && (owner === viewer.userId || viewer.isSystemAdmin === true);
    // The User limit is about shared accounts: an "Only me" account has none.
    const userUsagePct = weeklyUserUsagePct(account, Date.now());
    const userLimitPct = owner === null ? account.user_limit_pct : 100;
    return {
      owner_user_id: showOwner ? owner : null,
      owner_name: showOwner && viewer.isSystemAdmin === true ? viewer.ownerNames?.get(owner) ?? null : null,
      account_id: account.account_id,
      group_id: account.group_id,
      provider: account.provider,
      display_name: account.display_name,
      account_label: account.account_label,
      plan: account.plan,
      enabled: account.enabled,
      status: account.status,
      token_expires_at: account.token_expires_at,
      provider_account_id: account.provider_account_id,
      project_id: account.project_id,
      usage: account.usage,
      reset_credits: account.reset_credits,
      usage_updated_at: account.usage_updated_at,
      exhausted_until: account.exhausted_until,
      usage_fail_count: account.usage_fail_count,
      refresh_fail_count: account.refresh_fail_count,
      last_error: account.last_error,
      active_sessions: account.active_sessions,
      threshold_pct: account.threshold_pct,
      user_limit_pct: userLimitPct,
      user_usage_pct: userUsagePct,
      user_limit_reached: owner === null && userLimitReached(userUsagePct, userLimitPct),
      version: account.version,
      created_at: account.created_at,
      updated_at: account.updated_at,
    };
  }

  /** Source part of a pool group for the status view. `source_active` follows the pool switch. */
  private toPoolSourceView(group: InstanceUpstreamConfigEntity): Record<string, unknown> {
    return {
      source_name: group.source_name,
      source_provider: group.source_provider,
      source_formats: group.source_formats,
      source_agents: group.source_agents,
      source_models: group.source_models,
      source_models_fetched_at: group.source_models_fetched_at,
      source_models_error: group.source_models_error,
      source_active: Boolean(group.source_name) && group.enabled,
    };
  }

  private subscriptionPoolName(provider: SubscriptionProvider): string {
    return `${provider} subscription pool`;
  }

  private subscriptionAgent(provider: SubscriptionProvider): string {
    return provider === "claude" ? "claude-code" : "codex";
  }

  private toProxySubscriptionAccount(account: SubscriptionAccountEntity): SubscriptionAccountProxyView {
    return {
      account_id: account.account_id,
      group_id: account.group_id,
      provider: account.provider,
      provider_account_id: account.provider_account_id,
      project_id: account.project_id,
      display_name: account.display_name,
      account_label: account.account_label,
      status: account.status,
      enabled: account.enabled,
      access_token: account.access_token,
      token_expires_at: account.token_expires_at,
      usage: account.usage,
      exhausted_until: account.exhausted_until,
      threshold_pct: account.threshold_pct,
    };
  }

  /** Start value of the threshold of a new account. The System Admin sets it; no existing account follows it. */
  async defaultSubscriptionThreshold(): Promise<number> {
    // The settings route writes the store directly, and the config parameter service keeps a read
    // for up to a minute. A new account must get the value that the admin just saved, so the stored
    // row is read first. The service only gives the registry default when no row exists.
    const row = await this.store.getConfigParam("global", null, "subscription_pool", "threshold_pct");
    const stored = row ? Number(row.param_value) : Number.NaN;
    if (Number.isInteger(stored) && stored >= 50 && stored <= 100) return stored;
    if (!this._configParams) return 95;
    return this._configParams.getEffectiveInt("subscription_pool", "threshold_pct");
  }

  /** The User limit is an integer from 50 to 100. */
  private assertUserLimitPct(value: unknown): number {
    if (typeof value !== "number" || !Number.isInteger(value) || value < 50 || value > 100) {
      throw new MetadataError("invalid_user_limit", "user_limit_pct must be an integer from 50 to 100");
    }
    return value;
  }

  /**
   * Loads an account for a User limit change. A caller who cannot see the account gets `account_not_found`; a caller
   * who sees it but may not manage it gets `permission_denied`.
   */
  async requireTeamPoolAccountForUserLimit(ctx: V3AuthContext, accountId: string): Promise<SubscriptionAccountEntity> {
    await this.requireTeamPoolAccount(ctx, accountId, "view");
    try {
      return await this.requireTeamPoolAccount(ctx, accountId, "manage");
    } catch (e) {
      if (e instanceof MetadataError && e.code === "account_not_found") {
        throw new MetadataError("permission_denied", "only an admin of the team can set the user limit");
      }
      throw e;
    }
  }

  /** The caller may set the User limit of this account: it must be a shared account (the caller already passed `manage`). */
  assertCanSetUserLimit(account: SubscriptionAccountEntity, value: unknown): void {
    this.assertUserLimitPct(value);
    if (account.owner_user_id !== null) {
      throw new MetadataError("permission_denied", "an Only me account has no user limit");
    }
  }

  /** A service member cannot add accounts to the pool: its Devices never refresh a login. */
  async assertNotServiceMember(ctx: V3AuthContext, teamId: string): Promise<void> {
    const member = ctx.userId ? await this.store.getTeamMember(this.requirePoolTeamId(teamId), ctx.userId) : null;
    if (member?.status === "active" && member.role === "service") {
      throw new MetadataError("permission_denied", "a service member cannot add accounts");
    }
  }

  private assertThresholdPct(value: unknown): number {
    if (typeof value !== "number" || !Number.isInteger(value) || value < 50 || value > 100) {
      throw new MetadataError("INVALID_THRESHOLD", "threshold_pct must be an integer from 50 to 100");
    }
    return value;
  }

  // ── Team scope of the pools ──────────────────────────────────────────
  // A pool belongs to one team. Every pool read and write names its team, so a blank id must never
  // reach the store: `''` is the marker of a pool row that no team owns.

  private requirePoolTeamId(teamId: unknown): string {
    const id = typeof teamId === "string" ? teamId.trim() : "";
    if (!id) throw new MetadataError("team_required", "team_id is required");
    return id;
  }

  /** The caller may see the pools of the team: an active member, or the System Admin. */
  async assertCanViewTeamPool(ctx: V3AuthContext, teamId: string): Promise<void> {
    const id = this.requirePoolTeamId(teamId);
    if (ctx.isSystemAdmin) {
      await this.requireTeamExists(id);
      return;
    }
    await this.requireActiveTeamMember(ctx, id);
  }

  /** The caller may change the pools of the team: an admin of the team, or the System Admin. */
  async assertCanManageTeamPool(ctx: V3AuthContext, teamId: string): Promise<void> {
    const id = this.requirePoolTeamId(teamId);
    if (ctx.isSystemAdmin) {
      await this.requireTeamExists(id);
      return;
    }
    await this.assertCallerIsTeamAdmin(ctx, id);
  }

  /** A pool row without a team is not owned by any team, so only the System Admin reaches it. */
  private async teamPoolRole(ctx: V3AuthContext, teamId: string): Promise<"manage" | "view" | null> {
    if (ctx.isSystemAdmin) return "manage";
    if (!ctx.userId || !teamId) return null;
    const member = await this.store.getTeamMember(teamId, ctx.userId);
    if (!member || member.status !== "active") return null;
    return member.role === "admin" ? "manage" : "view";
  }

  private static roleAllows(role: "manage" | "view" | null, need: "view" | "manage"): boolean {
    return role === "manage" || (role === "view" && need === "view");
  }

  /**
   * Loads a pool row for the caller. A missing id, an id that is no pool row and a pool row of a
   * team the caller cannot use all give the same answer, so an id of another team tells nothing.
   */
  async requireTeamPoolGroup(ctx: V3AuthContext, groupId: string, need: "view" | "manage"): Promise<InstanceUpstreamConfigEntity> {
    const group = await this.store.getInstanceUpstreamGroup(groupId);
    if (group && group.mode === "subscription_pool" && MetadataService.roleAllows(await this.teamPoolRole(ctx, group.team_id), need)) {
      return group;
    }
    throw new MetadataError("POOL_NOT_FOUND", `subscription pool not found: ${groupId}`);
  }

  /** Loads an account through its pool row, with the same answer for "missing" and "not yours". */
  async requireTeamPoolAccount(ctx: V3AuthContext, accountId: string, need: "view" | "manage"): Promise<SubscriptionAccountEntity> {
    const account = await this.store.getSubscriptionAccount(accountId);
    const group = account ? await this.store.getInstanceUpstreamGroup(account.group_id) : null;
    if (account && group && group.mode === "subscription_pool") {
      const role = await this.teamPoolRole(ctx, group.team_id);
      // An "Only me" account belongs to its owner alone, whatever the role in the team. Only the System Admin
      // also reaches it. A team admin gets the same answer as for a missing id.
      const reachesOwned = account.owner_user_id === null
        || ctx.isSystemAdmin === true
        || (role !== null && account.owner_user_id === ctx.userId);
      if (reachesOwned && (account.owner_user_id === null ? MetadataService.roleAllows(role, need) : role !== null)) return account;
    }
    throw new MetadataError("account_not_found", `subscription account not found: ${accountId}`);
  }

  /** The caller is the admin of the team or the System Admin: only they may hold shared accounts. */
  async canManageTeamPool(ctx: V3AuthContext, teamId: string): Promise<boolean> {
    return (await this.teamPoolRole(ctx, this.requirePoolTeamId(teamId))) === "manage";
  }

  /** What `only_me` the server applies: a caller who may not add a shared account always adds "Only me". */
  async resolveOnlyMe(ctx: V3AuthContext, teamId: string, requested: boolean | undefined): Promise<{ onlyMe: boolean; canShare: boolean }> {
    const canShare = await this.canManageTeamPool(ctx, teamId);
    const onlyMe = requested === true || !canShare;
    if (onlyMe) {
      // An owned account serves its owner's Devices through the Team pool, so a non-member could never use it.
      const member = ctx.userId ? await this.store.getTeamMember(this.requirePoolTeamId(teamId), ctx.userId) : null;
      if (!member || member.status !== "active") {
        throw new MetadataError("permission_denied", "only a member of the team can own an account");
      }
    }
    return { onlyMe, canShare };
  }

  /**
   * Model list calls of a group: the System Admin for any group, an admin of the team for a pool
   * row of the team. A missing id, an instance group and the pool of another team all get the
   * same answer, so the caller learns nothing from the id.
   */
  async assertCanManageSourceGroup(ctx: V3AuthContext, groupId: string): Promise<void> {
    if (ctx.isSystemAdmin) return;
    const group = await this.store.getInstanceUpstreamGroup(groupId);
    if (group && group.mode === "subscription_pool" && (await this.teamPoolRole(ctx, group.team_id)) === "manage") return;
    throw new MetadataError("permission_denied", "managing this source requires system admin or the admin of its team");
  }

  private async requireTeamExists(teamId: string): Promise<void> {
    if (!(await this.store.getTeamById(teamId))) throw new MetadataError("team_not_found", `team not found: ${teamId}`);
  }

  /** The pool row of one provider in one team, or undefined. */
  private async teamPoolGroup(teamId: string, provider: SubscriptionProvider, supportedAgents: SupportedAgent[] = []): Promise<InstanceUpstreamConfigEntity | undefined> {
    const rows = await this.store.listInstanceUpstreamGroups(
      { mode: "subscription_pool", team_id: this.requirePoolTeamId(teamId) },
      supportedAgents,
    );
    return rows.find((g) => g.group_type === "custom" && g.name === this.subscriptionPoolName(provider));
  }

  private static poolClients(group: InstanceUpstreamConfigEntity): string[] {
    return Array.from(new Set([...group.agents, ...group.source_agents]));
  }

  /** Display names of the given users, for the System Admin view of owned accounts. */
  private async ownerNamesOf(accounts: SubscriptionAccountEntity[]): Promise<Map<string, string>> {
    const names = new Map<string, string>();
    for (const userId of new Set(accounts.map((a) => a.owner_user_id).filter((v): v is string => v !== null))) {
      const user = await this.store.getUserById(userId);
      if (user) names.set(userId, user.username);
    }
    return names;
  }

  /** Shared accounts, and the accounts the viewer owns. The System Admin sees every account. */
  private visibleSubscriptionAccounts(accounts: SubscriptionAccountEntity[], viewer: V3AuthContext | null): SubscriptionAccountEntity[] {
    if (viewer?.isSystemAdmin === true) return accounts;
    return accounts.filter((a) => a.owner_user_id === null || a.owner_user_id === (viewer?.userId ?? null));
  }

  async getSubscriptionPoolStatus(teamId: string, provider?: SubscriptionProvider, viewer: V3AuthContext | null = null): Promise<Record<string, unknown>> {
    const id = this.requirePoolTeamId(teamId);
    const groups = await this.store.listInstanceUpstreamGroups({ mode: "subscription_pool", team_id: id }, []);
    const default_threshold_pct = await this.defaultSubscriptionThreshold();
    const providers = provider ? [provider] : ["claude", "codex", "antigravity"] as const;
    const result = [];
    for (const p of providers) {
      const group = groups.find((g) => g.group_type === "custom" && g.name === this.subscriptionPoolName(p));
      // No pool row of this team means no account: an account of another team must never show here.
      const rows = group
        ? this.visibleSubscriptionAccounts((await this.store.listSubscriptionAccounts(group.group_id)).filter((a) => a.provider === p), viewer)
        : [];
      const viewerView = { userId: viewer?.userId ?? null, isSystemAdmin: viewer?.isSystemAdmin === true, ownerNames: viewer?.isSystemAdmin === true ? await this.ownerNamesOf(rows) : undefined };
      const earliest_reset = rows.map((a) => a.exhausted_until).filter((v): v is number => v !== null).sort((a, b) => a - b)[0] ?? null;
      result.push({
        provider: p,
        enabled: Boolean(group?.enabled),
        group_id: group?.group_id ?? null,
        clients: group ? MetadataService.poolClients(group) : [],
        accounts: rows.map((a) => this.toPublicSubscriptionAccount(a, viewerView)),
        summary: {
          total: rows.length,
          available: rows.filter((a) => a.enabled && a.status === "active" && (a.exhausted_until === null || a.exhausted_until <= Date.now())).length,
          active_sessions: rows.reduce((n, a) => n + a.active_sessions, 0),
          earliest_reset,
        },
        source: group ? this.toPoolSourceView(group) : null,
      });
    }
    return { team_id: id, default_threshold_pct, providers: result };
  }

  /**
   * Turn the pool of a team on as a model source: create the group when missing, give it its fixed
   * source name and set it on. Which clients use the pool is set with `updateSubscriptionPoolClients`.
   */
  async enableSubscriptionPool(teamId: string, provider: SubscriptionProvider, supportedAgents: SupportedAgent[]): Promise<Record<string, unknown>> {
    const id = this.requirePoolTeamId(teamId);
    this.subscriptionAdapter(provider);
    await this.store.ensureDefaultSeeded(supportedAgents);
    // Same lock as the pool group creation of `completeSubscriptionOAuth`: the MongoDB store has no
    // unique index on the group name, so the lookup and the insert must not interleave.
    return withAccountLock(poolGroupLockKey(id, provider), async () => {
      const pool = await this.teamPoolGroup(id, provider, supportedAgents);
      const fixed = poolSourceFields(provider);
      if (!pool?.source_name && (await this.takenSourceNames(id, pool?.group_id)).has(fixed.source_name)) {
        throw new MetadataError("SOURCE_NAME_TAKEN", `source name is already used by another group: ${fixed.source_name}`);
      }
      try {
        if (!pool) {
          const row = await this.store.createInstanceUpstreamGroup({
            group_type: "custom",
            team_id: id,
            name: this.subscriptionPoolName(provider),
            agents: [],
            enabled: true,
            mode: "subscription_pool",
            base_url: "",
            api_key: "",
            model_id: "",
            description: `${provider} subscription accounts`,
            ...fixed,
          });
          this.notifySourceAttached(null, row);
          return this.toPublicGroup(row);
        }
        if (pool.enabled && pool.source_name) return this.toPublicGroup(pool);
        const row = await this.store.updateInstanceUpstreamGroup({
          group_id: pool.group_id,
          expected_group_type: "custom",
          enabled: true,
          ...(pool.source_name ? {} : fixed),
        });
        this.notifySourceAttached(pool, row);
        return this.toPublicGroup(row);
      } catch (e) {
        throw this.translateUpstreamConflict(e);
      }
    });
  }

  async disableSubscriptionPool(teamId: string, provider: SubscriptionProvider, supportedAgents: SupportedAgent[]): Promise<Record<string, unknown>> {
    const id = this.requirePoolTeamId(teamId);
    await this.store.ensureDefaultSeeded(supportedAgents);
    const pool = await this.teamPoolGroup(id, provider, supportedAgents);
    const target = (await this.store.listInstanceUpstreamGroups({ group_type: "default" }, supportedAgents))[0];
    if (!pool?.enabled || !target) throw new MetadataError("POOL_NOT_ENABLED", `subscription pool is not enabled for ${provider}`);
    // A client that still uses the pool must be taken off it first.
    this.assertSourceNotInUse(pool);
    try {
      await this.store.toggleInstanceUpstreamGroup({ group_id: pool.group_id, enabled: false });
      return { group_id: pool.group_id, disabled: true, default_group_id: target.group_id };
    } catch (e) {
      throw this.translateUpstreamConflict(e);
    }
  }

  /**
   * Sets which clients use the pool of the team. The choice is stored on the pool row: a
   * single-source client goes to `agents`, a multi-source client to `source_agents`. A client
   * keeps its place in its instance group, so a team without a pool is not affected.
   */
  async updateSubscriptionPoolClients(
    teamId: string,
    provider: SubscriptionProvider,
    agents: string[],
    supportedAgents: SupportedAgent[],
  ): Promise<Record<string, unknown>> {
    const id = this.requirePoolTeamId(teamId);
    const wanted = Array.from(new Set(agents));
    const unknown = wanted.filter((name) => !supportedAgents.some((a) => a.agent_source === name));
    if (unknown.length > 0) {
      throw new MetadataError("INVALID_AGENTS", `unknown agents: ${unknown.join(",")}`, { unknown_agents: unknown });
    }
    await this.store.ensureDefaultSeeded(supportedAgents);
    const pool = await this.teamPoolGroup(id, provider, supportedAgents);
    // A pool that is off may still be cleared of clients, never given new ones.
    if (wanted.length > 0 && !pool?.enabled) {
      throw new MetadataError("SOURCE_DISABLED", `the ${provider} subscription pool is off`, { disabled_sources: [poolSourceFields(provider).source_name] });
    }
    if (!pool) return { provider, team_id: id, group_id: null, clients: [] };
    const format = poolSourceFields(provider).source_formats[0]!;
    const single: string[] = [];
    const multi: string[] = [];
    for (const name of wanted) {
      const agent = supportedAgents.find((a) => a.agent_source === name)!;
      const formats = agent.multi_source === true ? MetadataService.clientFormats(agent) : [MetadataService.PROTOCOL_FORMAT[agent.protocol]];
      if (!formats.includes(format)) {
        throw new MetadataError(
          "SOURCE_FORMAT_MISMATCH",
          `source ${pool.source_name} does not serve ${name}`,
          { source_name: pool.source_name, required_format: format, client_formats: formats },
        );
      }
      (agent.multi_source === true ? multi : single).push(name);
    }
    try {
      const row = await this.store.updateInstanceUpstreamGroup({
        group_id: pool.group_id,
        expected_group_type: "custom",
        agents: single,
        source_agents: multi,
      });
      return { provider, team_id: id, group_id: row.group_id, clients: MetadataService.poolClients(row) };
    } catch (e) {
      throw this.translateUpstreamConflict(e);
    }
  }

  async updateSubscriptionPoolSettings(threshold_pct: number): Promise<Record<string, unknown>> {
    this.assertThresholdPct(threshold_pct);
    const row = await this.store.upsertConfigParam({ scope: "global", user_id: null, module: "subscription_pool", param_name: "threshold_pct", param_value: String(threshold_pct), description: "Start value of the usage threshold of a new subscription account" });
    return { threshold_pct: Number(row.param_value) };
  }

  private subscriptionAdapter(provider: SubscriptionProvider): SubscriptionProviderAdapter {
    const adapter = SUPPORTED_SUBSCRIPTION_PROVIDERS.includes(provider) ? this.subscriptionPoolHooks.adapterFor(provider) : null;
    if (!adapter) throw new MetadataError("PROVIDER_NOT_SUPPORTED", `subscription provider ${provider} is not supported`);
    return adapter;
  }

  private async notifySubscriptionAccount(change: SubscriptionAccountChange): Promise<void> {
    const listener = this.subscriptionPoolHooks.onAccountChanged;
    if (!listener) return;
    // The write is committed already; a failing hook must not fail the caller.
    try {
      listener(this.instanceId, change);
    } catch (e) {
      this.logger.debug?.(`[subscription-pool] timer update failed account=${change.accountId}: ${e instanceof Error ? e.name : "error"}`);
    }
  }

  private translateSubscriptionConflict(e: unknown): unknown {
    return e instanceof SubscriptionAccountWriteConflictError ? new MetadataError(e.reason, e.message, e.detail) : e;
  }

  private async requireSubscriptionAccount(accountId: string): Promise<SubscriptionAccountEntity> {
    const account = await this.store.getSubscriptionAccount(accountId);
    if (!account) throw new MetadataError("account_not_found", `subscription account not found: ${accountId}`);
    return account;
  }

  async updateSubscriptionAccount(
    accountId: string,
    patch: { display_name?: string; enabled?: boolean; status?: SubscriptionAccountStatus; threshold_pct?: number; user_limit_pct?: number },
    expectedVersion?: number,
    viewer: V3AuthContext | null = null,
  ): Promise<Record<string, unknown>> {
    if (patch.threshold_pct !== undefined) this.assertThresholdPct(patch.threshold_pct);
    try {
      const account = await withAccountLock(accountId, async () => this.store.updateSubscriptionAccount(accountId, patch, expectedVersion));
      await this.notifySubscriptionAccount({ accountId, account });
      return this.toPublicSubscriptionAccount(account, await this.viewerOf(viewer, [account]));
    } catch (e) {
      throw this.translateSubscriptionConflict(e);
    }
  }

  private async viewerOf(viewer: { userId?: string; isSystemAdmin?: boolean } | null, accounts: SubscriptionAccountEntity[]) {
    const isSystemAdmin = viewer?.isSystemAdmin === true;
    return { userId: viewer?.userId ?? null, isSystemAdmin, ownerNames: isSystemAdmin ? await this.ownerNamesOf(accounts) : undefined };
  }

  async deleteSubscriptionAccount(accountId: string): Promise<{ deleted: boolean }> {
    const deleted = await this.store.deleteSubscriptionAccount(accountId);
    if (deleted) await this.notifySubscriptionAccount({ accountId, account: null });
    return { deleted };
  }

  /** Every account of this instance, with tokens. For the Core scheduler only. */
  async listSubscriptionAccountEntities(): Promise<SubscriptionAccountEntity[]> {
    return this.store.listSubscriptionAccounts();
  }

  async listSubscriptionAccountsInternal(): Promise<{ threshold_pct: number; accounts: SubscriptionAccountProxyView[] }> {
    const groups = await this.store.listInstanceUpstreamGroups(undefined, []);
    const openGroupIds = new Set(
      groups
        .filter((group) => group.group_type === "custom" && group.mode === "subscription_pool" && group.enabled)
        .map((group) => group.group_id),
    );
    // An "Only me" account never reaches the proxy: the proxy has no owner rule, so it must not see these rows.
    const accounts = (await this.store.listSubscriptionAccounts())
      .filter((account) => openGroupIds.has(account.group_id) && account.owner_user_id === null);
    return {
      // The start value of a new account. Each account carries its own threshold; an older Proxy reads this one.
      threshold_pct: await this.defaultSubscriptionThreshold(),
      accounts: accounts.map((account) => this.toProxySubscriptionAccount(account)),
    };
  }

  async reportSubscriptionAccount(accountId: string, report: SubscriptionQuotaReport): Promise<Record<string, unknown>> {
    // Same lock as the usage check, so a report and a usage reading never overwrite each other.
    const updated = await withAccountLock(accountId, async () => {
      const current = await this.requireSubscriptionAccount(accountId);
      return this.store.updateSubscriptionAccount(accountId, applyQuotaReport(current, report, Date.now()));
    });
    await this.notifySubscriptionAccount({ accountId, account: updated });
    return { account_id: updated.account_id, exhausted_until: updated.exhausted_until, status: updated.status };
  }

  /**
   * A Device refreshed the login of a pool account and Core stores the result. `heldFingerprint` is the
   * fingerprint of the token pair the refresh started from: when another login replaced it meanwhile (an
   * admin logged the account in again) nothing is written, so a newer login is never overwritten by an
   * older lineage. Other writes (usage, quota) move the row version but not the tokens, so a version
   * mismatch is retried while the fingerprint still holds. Like a refresh in Core, a stored pair ends an
   * `auth_error`, and a refresh token the provider did not return keeps the stored one.
   */
  async storeDeviceRefreshedTokens(
    accountId: string,
    next: { access_token: string; refresh_token: string; token_expires_at: number },
    heldFingerprint: string,
  ): Promise<{ ok: true } | { ok: false; reason: "account_not_found" | "login_changed" }> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const outcome = await withAccountLock(accountId, async (): Promise<{ ok: true; account: SubscriptionAccountEntity } | { ok: false; reason: "account_not_found" | "login_changed" | "retry" }> => {
        const current = await this.store.getSubscriptionAccount(accountId);
        if (!current) return { ok: false, reason: "account_not_found" };
        if (tokenFingerprint(current.access_token, current.refresh_token) !== heldFingerprint) return { ok: false, reason: "login_changed" };
        // A pair that keeps the refused access token, or a repeat of that result once it set `auth_error`.
        const kept = refusedTokenKept(current.last_error, next.access_token)
          || (current.status === "auth_error" && current.last_error === RELOGIN_NEEDED && next.access_token === current.access_token);
        try {
          const account = await this.store.updateSubscriptionAccount(accountId, {
            access_token: next.access_token,
            refresh_token: next.refresh_token || undefined,
            token_expires_at: next.token_expires_at,
            // A pair that keeps the refused access token cannot repair the account: it needs a new login.
            status: kept ? "auth_error" : current.status === "auth_error" ? "active" : undefined,
            refresh_fail_count: 0,
            last_error: kept ? RELOGIN_NEEDED : current.last_error === REFRESH_FAILED || current.last_error === RELOGIN_NEEDED ? null : undefined,
          }, current.version);
          return { ok: true, account };
        } catch (e) {
          if (e instanceof SubscriptionAccountWriteConflictError && e.reason === "version_mismatch") return { ok: false, reason: "retry" };
          throw this.translateSubscriptionConflict(e);
        }
      });
      if (outcome.ok) {
        await this.notifySubscriptionAccount({ accountId, account: outcome.account });
        this.checkTokenAfterRefusal(outcome.account);
        return { ok: true };
      }
      if (outcome.reason !== "retry") return { ok: false, reason: outcome.reason };
    }
    throw new MetadataError("version_mismatch", `subscription account ${accountId} kept changing while its tokens were stored`);
  }

  /** The provider refused the refresh token a Device used: the account needs a new login. Tokens stay as they are. */
  async markSubscriptionAccountNeedsLogin(accountId: string): Promise<void> {
    const updated = await withAccountLock(accountId, async () => {
      await this.requireSubscriptionAccount(accountId);
      return this.store.updateSubscriptionAccount(accountId, { status: "auth_error", last_error: RELOGIN_NEEDED });
    });
    await this.notifySubscriptionAccount({ accountId, account: updated });
  }

  /** A Device saw the provider answer normally before the reset time: the account is not Exhausted. */
  async clearSubscriptionAccountExhaustion(accountId: string): Promise<void> {
    const updated = await withAccountLock(accountId, async () => {
      const current = await this.requireSubscriptionAccount(accountId);
      if (current.exhausted_until === null && current.status !== "exhausted") return null;
      // The provider served, so a full shared reading is stale: kept, it would lock the account again at the next report.
      const windows = current.usage.windows.filter((w) => w.model_scope || w.used_pct < 100);
      return this.store.updateSubscriptionAccount(accountId, {
        status: current.status === "exhausted" ? "active" : undefined,
        exhausted_until: null,
        usage: windows.length === current.usage.windows.length ? undefined : { windows },
      });
    });
    if (updated) await this.notifySubscriptionAccount({ accountId, account: updated });
  }

  /** A provider whose login client comes from the environment fails with a clear message when it is missing. */
  private assertSubscriptionLoginConfigured(provider: SubscriptionProvider): void {
    if (provider !== "antigravity") return;
    try {
      antigravityOAuthCredentials();
    } catch (e) {
      if (e instanceof AntigravityOAuthNotConfiguredError) throw new MetadataError("PROVIDER_NOT_CONFIGURED", e.message);
      throw e;
    }
  }

  /** The login belongs to one team and one caller; only that caller can finish it in that team. */
  startSubscriptionOAuth(teamId: string, provider: SubscriptionProvider, userId: string): { provider: SubscriptionProvider; state: string; authorize_url: string; expires_at: number } {
    const id = this.requirePoolTeamId(teamId);
    this.subscriptionAdapter(provider);
    this.assertSubscriptionLoginConfigured(provider);
    const now = Date.now();
    for (const [state, pending] of this.subscriptionOAuthPending) {
      if (pending.expiresAt <= now) this.subscriptionOAuthPending.delete(state);
    }
    const pending = { ...createPendingSubscriptionOAuth(provider, now), teamId: id, userId };
    this.subscriptionOAuthPending.set(pending.state, pending);
    return {
      provider,
      state: pending.state,
      authorize_url: subscriptionAuthorizeUrl(pending),
      expires_at: pending.expiresAt,
    };
  }

  /**
   * Exchanges a pasted login code and adds the account to the provider's pool group. The same
   * provider account logged in again keeps its row, name and state; only its tokens change.
   * A usage check runs before the response, so the new row already has the current windows.
   * A failed usage check does not undo the saved account.
   */
  async completeSubscriptionOAuth(
    input: { team_id: string; provider: SubscriptionProvider; state: string; code?: string; redirect_url?: string; display_name?: string; threshold_pct?: number },
    userId: string,
    /** `onlyMe`: the new account belongs to the caller alone. `canShare`: the caller may touch a shared account. */
    mode: { onlyMe: boolean; canShare: boolean } = { onlyMe: false, canShare: true },
    viewer: V3AuthContext | null = null,
  ): Promise<Record<string, unknown>> {
    const teamId = this.requirePoolTeamId(input.team_id);
    const adapter = this.subscriptionAdapter(input.provider);
    this.assertSubscriptionLoginConfigured(input.provider);
    // A code works once, so a wrong threshold must fail before the login is used up.
    if (input.threshold_pct !== undefined) this.assertThresholdPct(input.threshold_pct);
    const pending = this.subscriptionOAuthPending.get(input.state);
    if (!pending || pending.expiresAt <= Date.now() || pending.provider !== input.provider) {
      throw new MetadataError("INVALID_OAUTH_STATE", "subscription login state is missing or expired");
    }
    // A login started for one team or by one caller cannot finish for another. The login stays open for its owner.
    if (pending.teamId !== teamId || pending.userId !== userId) {
      throw new MetadataError("INVALID_OAUTH_STATE", "subscription login state is missing or expired");
    }
    const parsed = parseSubscriptionOAuthCode(input.code, input.redirect_url);
    if (!parsed.code) throw new MetadataError("INVALID_OAUTH_CODE", "paste the provider code or the redirect URL");
    if (!parsed.pastedState && subscriptionOAuthRequiresPastedState(input.provider)) {
      throw new MetadataError("INVALID_OAUTH_STATE", "paste the full redirect URL; it carries the login state");
    }
    if (parsed.pastedState && parsed.pastedState !== pending.state) {
      throw new MetadataError("INVALID_OAUTH_STATE", "pasted state does not match the login that was started");
    }
    // Accounts can be added before the pool is turned on: the pool group then starts switched off
    // and without clients, so the proxy does not see its accounts until `enable` switches it on.
    // The lookup and the insert run under one lock per team and provider (shared with `enable`),
    // because the MongoDB store does not reject a second group of the same name on its own.
    const group = await withAccountLock(poolGroupLockKey(teamId, input.provider), async () => {
      let found = await this.teamPoolGroup(teamId, input.provider);
      if (!found) {
        try {
          found = await this.store.createInstanceUpstreamGroup({
            group_type: "custom",
            team_id: teamId,
            name: this.subscriptionPoolName(input.provider),
            agents: [],
            enabled: false,
            mode: "subscription_pool",
            base_url: "",
            api_key: "",
            model_id: "",
            description: `${input.provider} subscription accounts`,
          });
        } catch (e) {
          // Another login or `enable` of the same team created the pool group first: use that group.
          const raced = e instanceof InstanceUpstreamWriteConflictError && e.reason === "name_duplicate"
            ? await this.teamPoolGroup(teamId, input.provider)
            : undefined;
          if (!raced) throw this.translateUpstreamConflict(e);
          found = raced;
        }
      }
      return found;
    });

    // A code works once, so the login is used up whatever the exchange result is.
    this.subscriptionOAuthPending.delete(pending.state);
    let exchanged;
    try {
      exchanged = await adapter.exchangeCode({ code: parsed.code, codeVerifier: pending.codeVerifier, redirectUri: pending.redirectUri, state: pending.state });
    } catch (e) {
      this.logger.debug?.(`[subscription-pool] code exchange failed: ${e instanceof Error ? e.name : "error"}`);
      throw new MetadataError("OAUTH_EXCHANGE_FAILED", "the provider did not accept the login code; start the login again");
    }
    try {
      const upsert = async () => this.store.upsertSubscriptionAccountByProviderId({
        group_id: group.group_id,
        provider: input.provider,
        provider_account_id: exchanged.providerAccountId,
        display_name: input.display_name || exchanged.accountLabel || exchanged.providerAccountId,
        account_label: exchanged.accountLabel,
        access_token: exchanged.accessToken,
        refresh_token: exchanged.refreshToken,
        token_expires_at: exchanged.expiresAt,
        project_id: exchanged.projectId ?? null,
        plan_error: exchanged.planError,
        // A new account starts with the requested threshold, else the start value. A re-login keeps the stored one.
        threshold_pct: input.threshold_pct ?? await this.defaultSubscriptionThreshold(),
        // Used for a new row only: a re-login never changes the owner.
        owner_user_id: mode.onlyMe ? userId : null,
      });
      // A re-login replaces tokens, so it waits for a running refresh of the same account.
      const existing = (await this.store.listSubscriptionAccounts(group.group_id))
        .find((a) => a.provider_account_id === exchanged.providerAccountId);
      // The same provider account may already be in the pool. A row of another user is not visible to the caller
      // (the System Admin excepted), and a shared row is not for a caller who may not share.
      if (existing && existing.owner_user_id !== null && existing.owner_user_id !== userId && viewer?.isSystemAdmin !== true) {
        throw new MetadataError("account_not_found", "subscription account not found");
      }
      if (existing && existing.owner_user_id === null && !mode.canShare) {
        throw new MetadataError("permission_denied", "a shared account needs an admin of the team");
      }
      const { account, created } = existing ? await withAccountLock(existing.account_id, upsert) : await upsert();
      await this.notifySubscriptionAccount({ accountId: account.account_id, account });
      let published = account;
      try {
        published = (await this.runSubscriptionUsageCheck(account.account_id)).account;
      } catch (e) {
        this.logger.debug?.(`[subscription-pool] usage check after login failed: ${e instanceof Error ? e.name : "error"}`);
      }
      return { ...this.toPublicSubscriptionAccount(published, await this.viewerOf(viewer ?? { userId }, [published])), created };
    } catch (e) {
      throw this.translateSubscriptionConflict(e);
    }
  }

  /** Usage check used by the route and the scheduler. Tells the scheduler the result. */
  async runSubscriptionUsageCheck(
    accountId: string,
    options: { refreshModels?: boolean; refreshToken?: boolean } = {},
  ): Promise<UsageCheckResult> {
    let current = await this.requireSubscriptionAccount(accountId);
    if (current.status === "auth_error") {
      return { account: current, failed: true };
    }
    const adapter = this.subscriptionAdapter(current.provider);
    // Refresh an expired or expiring token first so manual Check now can recover accounts
    // (such as plan_error rows) whose scheduled refreshes were paused.
    if (
      options.refreshToken !== false
      && current.refresh_token
      && current.token_expires_at !== null
      && current.token_expires_at - Date.now() <= 60_000
    ) {
      const refreshed = await this.runSubscriptionTokenRefresh(accountId, { ifExpiresWithinMs: 60_000 });
      current = refreshed.account;
      if (refreshed.failed && current.status === "auth_error") {
        return { account: current, failed: true };
      }
    }
    const now = Date.now();
    const expired = current.token_expires_at !== null && current.token_expires_at <= now;
    const needsExhaustedRelease = (current.status === "exhausted" || current.exhausted_until !== null)
      && (current.exhausted_until === null || current.exhausted_until <= now);
    if (expired && !needsExhaustedRelease) {
      return { account: current, failed: true };
    }
    const result = await checkAccountUsage(this.store, accountId, adapter, current.threshold_pct);
    const failCount = result.account.usage_fail_count;
    await this.notifySubscriptionAccount({
      accountId,
      account: result.account,
      retryUsageAt: result.failed && failCount <= USAGE_FAST_RETRIES ? Date.now() + nextRetryDelayMs(failCount) : undefined,
    });
    if (result.verifyStored) this.checkTokenAfterRefusal(result.account);
    // Every check of an account also reads the model list of its pool, so new models of the
    // provider reach the catalog without an admin step. A caller that checks many accounts passes
    // `refreshModels: false` and refreshes each pool once afterwards.
    if (options.refreshModels !== false) await this.refreshPoolModelsOfGroups([result.account.group_id]);
    return result;
  }

  /**
   * Reads the model list of each given pool group once and merges it into the catalog. A failed
   * read keeps the old catalog and never fails the caller. A group that is off or has no source
   * yet is skipped; it reads its models when it is turned on.
   */
  async refreshPoolModelsOfGroups(groupIds: Iterable<string>): Promise<void> {
    for (const groupId of new Set(groupIds)) {
      try {
        const group = await this.store.getInstanceUpstreamGroup(groupId);
        if (!group || group.mode !== "subscription_pool" || !group.enabled || !group.source_name) continue;
        await this.fetchGroupSourceModels(group);
      } catch (e) {
        this.logger.debug?.(`[model-source] refresh after check failed group=${groupId}: ${e instanceof Error ? e.name : "error"}`);
      }
    }
  }

  /** Token refresh used by the route and the scheduler. Tells the scheduler the result. */
  async runSubscriptionTokenRefresh(accountId: string, options: RefreshOptions = {}): Promise<RefreshResult> {
    const current = await this.requireSubscriptionAccount(accountId);
    // The one gate of every Core path that would rotate pool tokens (scheduler, usage check, proxy 401,
    // reset-credit redeem, model list reads). Callers then use the stored access token as it is.
    if (this.subscriptionPoolHooks.devicesRefreshTokens) {
      return { account: current, refreshed: false, failed: false, retryAt: null };
    }
    const adapter = this.subscriptionAdapter(current.provider);
    let result: RefreshResult;
    try {
      result = await refreshAccountTokens(this.store, accountId, adapter, options);
    } catch (e) {
      throw this.translateSubscriptionConflict(e);
    }
    await this.notifySubscriptionAccount({ accountId, account: result.account, retryRefreshAt: result.retryAt ?? undefined });
    if (result.refreshed) this.checkTokenAfterRefusal(result.account);
    return result;
  }

  /**
   * After a refresh stored a new token for an account marked as refused, check that token at once: a 200
   * clears the marker and a 401 sets `auth_error`. It calls the check directly, never the shared check,
   * so it cannot join a check of the older token.
   */
  private checkTokenAfterRefusal(account: SubscriptionAccountEntity): void {
    const tag = rejectedTag(account.last_error);
    if (tag === null || tag === tokenTag(account.access_token)) return;
    if (account.status !== "active" && account.status !== "exhausted") return;
    this.runSubscriptionUsageCheck(account.account_id, { refreshModels: false, refreshToken: false }).catch((e) => {
      this.logger.debug?.(`[subscription-pool] check after refusal failed account=${account.account_id}: ${e instanceof Error ? e.name : "error"}`);
    });
  }

  private readonly subscriptionRetryChecks = new Map<string, { expiresAt: number; failed: boolean; promise: Promise<UsageCheckResult> }>();

  /**
   * One usage check per account for all callers: a concurrent call joins the running check and a finished
   * one is reused for 10 s. With `reuseFinished: false` the caller joins only a running check: a finished
   * result (a full window the provider may have released since, or a failure) is never reused.
   */
  async sharedSubscriptionUsageCheck(accountId: string, options: { reuseFinished?: boolean } = {}): Promise<UsageCheckResult> {
    const reuseFinished = options.reuseFinished ?? true;
    const now = Date.now();
    for (const [id, check] of this.subscriptionRetryChecks) {
      if (check.expiresAt <= now) this.subscriptionRetryChecks.delete(id);
    }
    let check = this.subscriptionRetryChecks.get(accountId);
    if (check && !reuseFinished && check.expiresAt !== Infinity) {
      this.subscriptionRetryChecks.delete(accountId);
      check = undefined;
    }
    if (!check) {
      const entry = { expiresAt: Infinity, failed: false, promise: this.runSubscriptionUsageCheck(accountId, { refreshModels: false }) };
      check = entry;
      this.subscriptionRetryChecks.set(accountId, entry);
      void entry.promise.then((result) => {
        entry.failed = result.failed;
        entry.expiresAt = Date.now() + 10_000;
      }, () => {
        if (this.subscriptionRetryChecks.get(accountId) === entry) this.subscriptionRetryChecks.delete(accountId);
      });
    }
    return check.promise;
  }

  private readonly reportedRefusalChecks = new Map<string, number>();

  /**
   * A caller reports that the provider refused the token of an account (a device, a failed turn or the proxy's
   * 401). The report decides nothing: Core checks the stored token itself, at most once per
   * `REPORTED_REFUSAL_CHECK_EVERY_MS` per account, and the 401 rule of the usage check acts on the answer. It calls
   * the check directly, never the shared check, so it cannot join a check of an older token.
   */
  async checkAfterReportedRefusal(accountId: string): Promise<void> {
    const now = Date.now();
    for (const [id, startedAt] of this.reportedRefusalChecks) {
      if (now - startedAt >= REPORTED_REFUSAL_CHECK_EVERY_MS) this.reportedRefusalChecks.delete(id);
    }
    if (this.reportedRefusalChecks.has(accountId)) return;
    this.reportedRefusalChecks.set(accountId, now);
    try {
      await this.runSubscriptionUsageCheck(accountId, { refreshModels: false, refreshToken: false });
    } catch (e) {
      this.logger.debug?.(`[subscription-pool] check after reported refusal failed account=${accountId}: ${e instanceof Error ? e.name : "error"}`);
    }
  }

  /** Trusted Proxy Check now. Share concurrent checks and a short completed result per account. */
  async checkSubscriptionAccountUsageInternal(accountId: string): Promise<Record<string, unknown>> {
    const result = await this.sharedSubscriptionUsageCheck(accountId);
    return { failed: result.failed, account: this.toPublicSubscriptionAccount(result.account) };
  }

  async checkSubscriptionAccountUsage(accountId: string, viewer: V3AuthContext | null = null): Promise<Record<string, unknown>> {
    try {
      const account = (await this.runSubscriptionUsageCheck(accountId)).account;
      return this.toPublicSubscriptionAccount(account, await this.viewerOf(viewer, [account]));
    } catch (e) {
      throw this.translateSubscriptionConflict(e);
    }
  }

  /**
   * Redeems one reset credit of an account, then reads usage again so the account row shows the
   * new credit count and windows. The token refresh and the usage check take the account lock
   * themselves, and the lock is not reentrant, so the provider call runs with no lock held.
   * It writes no account state. `requestId` comes from the caller once per click, so a retry of
   * the same click cannot spend a second credit.
   */
  async redeemSubscriptionResetCredit(accountId: string, creditId: string, requestId: string, viewer: V3AuthContext | null = null): Promise<{
    outcome: string;
    reset_applied: boolean;
    message: string | null;
    account: Record<string, unknown>;
  }> {
    const current = await this.requireSubscriptionAccount(accountId);
    const adapter = this.subscriptionAdapter(current.provider);
    let refreshed: RefreshResult;
    try {
      refreshed = await this.runSubscriptionTokenRefresh(accountId, { ifExpiresWithinMs: 60_000 });
    } catch (e) {
      throw this.translateSubscriptionConflict(e);
    }
    if (refreshed.failed) {
      throw new MetadataError("RESET_CREDIT_REDEEM_FAILED", refreshed.account.status === "auth_error"
        ? "the account needs a new login"
        : "token refresh failed; try again later");
    }

    const account = await this.requireSubscriptionAccount(accountId);
    let result: Awaited<ReturnType<SubscriptionProviderAdapter["redeemResetCredit"]>>;
    try {
      result = await adapter.redeemResetCredit(account.access_token, account.provider_account_id, { creditId, requestId });
    } catch (e) {
      // Provider messages never hold the token; any other error text may, so it is not passed on.
      throw new MetadataError(
        "RESET_CREDIT_REDEEM_FAILED",
        e instanceof SubscriptionProviderError ? `provider rejected the redeem: ${e.message}` : "the redeem call failed",
      );
    }

    let checked: UsageCheckResult;
    try {
      checked = await this.runSubscriptionUsageCheck(accountId, { refreshModels: false });
    } catch (e) {
      throw this.translateSubscriptionConflict(e);
    }
    return {
      outcome: result.outcome,
      reset_applied: result.resetApplied,
      message: result.message,
      account: this.toPublicSubscriptionAccount(checked.account, await this.viewerOf(viewer, [checked.account])),
    };
  }

  /** Checks the accounts of one team, or every account of the instance when no team is given (System Admin only). */
  async checkAllSubscriptionAccountUsage(teamId?: string, viewer: V3AuthContext | null = null): Promise<{ checked: number; failed: number }> {
    let checked = 0;
    let failed = 0;
    const groups = new Set<string>();
    let accounts: SubscriptionAccountEntity[];
    if (teamId === undefined) {
      accounts = await this.store.listSubscriptionAccounts();
    } else {
      const pools = await this.store.listInstanceUpstreamGroups({ mode: "subscription_pool", team_id: this.requirePoolTeamId(teamId) }, []);
      accounts = (await Promise.all(pools.map((pool) => this.store.listSubscriptionAccounts(pool.group_id)))).flat();
    }
    for (const account of accounts) {
      if (!account.enabled || account.status === "disabled" || account.status === "auth_error"
        || !SUPPORTED_SUBSCRIPTION_PROVIDERS.includes(account.provider)) continue;
      const result = await this.runSubscriptionUsageCheck(account.account_id, { refreshModels: false });
      groups.add(account.group_id);
      // The check runs for every account of the pool; the counts leave out an "Only me" account the caller may not see.
      if (this.visibleSubscriptionAccounts([account], viewer).length === 0) continue;
      checked += 1;
      if (result.failed) failed += 1;
    }
    await this.refreshPoolModelsOfGroups(groups);
    return { checked, failed };
  }

  /**
   * Proxy call after a 401. `heldExpiresAt` is the expiry of the token the proxy used: when the
   * stored token is newer, it is returned without a provider call; otherwise Core refreshes now.
   */
  async refreshSubscriptionAccount(accountId: string, heldExpiresAt?: number | null): Promise<{ account_id: string; access_token: string; provider_account_id: string; token_expires_at: number | null }> {
    const current = await this.requireSubscriptionAccount(accountId);
    // The proxy got a 401, so the provider may have revoked the token. The check is not awaited: the proxy gives this call a few seconds.
    void this.checkAfterReportedRefusal(accountId);
    const result = await this.runSubscriptionTokenRefresh(accountId, { heldExpiresAt: heldExpiresAt === undefined ? current.token_expires_at : heldExpiresAt });
    if (result.failed) {
      throw new MetadataError("token_refresh_failed", result.account.status === "auth_error"
        ? "the account needs a new login"
        : "token refresh failed; try another account");
    }
    return {
      account_id: result.account.account_id,
      access_token: result.account.access_token,
      provider_account_id: result.account.provider_account_id,
      token_expires_at: result.account.token_expires_at,
    };
  }

  /** Panel B2: 新建 custom 组。 */
  async createInstanceUpstreamCustomGroup(
    input: {
      name: string;
      agents: string[];
      enabled?: boolean;
      mode: UpstreamMode;
      base_url: string;
      api_key?: string;
      model_id?: string;
      description?: string;
    } & SourceInput,
    supportedAgents: SupportedAgent[],
  ): Promise<Record<string, unknown>> {
    this.assertGroupName(input.name);
    this.assertModeForGroupType("custom", input.mode);
    this.assertNotPoolGroup(input.mode);
    const source = await this.resolveGroupSource({
      groupType: "custom",
      mode: input.mode,
      name: input.name.trim(),
      agents: input.agents,
      modelId: input.model_id ?? "",
      input,
      supportedAgents,
    });
    this.assertAgents(input.agents, supportedAgents, "custom", source.isSource);
    if (!input.base_url?.trim()) {
      throw new MetadataError("MISSING_BASE_URL", "base_url is required for custom group");
    } else if (input.mode === "custom_unified" && !input.api_key?.trim()) {
      throw new MetadataError("MISSING_API_KEY", "api_key is required for custom_unified mode");
    }
    // 存量实例首个请求可能不是 list 而是直接 create,兜底 seed default
    // 防止 assertAgentsNotOverlap 见空表 → INSERT custom → 只有 1 行 custom
    // 无 default → 后续 hermes 请求 AGENT_NOT_CONFIGURED (design §5.5 存量兜底)
    await this.store.ensureDefaultSeeded(supportedAgents);
    try {
      const row = await this.store.createInstanceUpstreamGroup({
        group_type: "custom",
        name: input.name.trim(),
        agents: input.agents,
        enabled: input.enabled !== false,
        mode: input.mode,
        base_url: input.base_url.trim(),
        api_key: input.api_key ?? "",
        model_id: input.model_id ?? "",
        description: input.description ?? "",
        ...source.patch,
      });
      this.notifySourceAttached(null, row);
      return this.toPublicGroup(row);
    } catch (e) {
      throw this.translateUpstreamConflict(e);
    }
  }

  /** A saved key belongs to the origin of its address: for another origin the person must type a key. */
  private assertKeyForAddress(saved: string, next: string, savedKey: string, givenKey: string | undefined): void {
    const originOf = (address: string): string => {
      try {
        const { origin } = new URL(address.trim());
        if (origin !== "null") return origin;
      } catch {
        // An address that does not parse is its own origin.
      }
      return address.trim();
    };
    if (savedKey && !givenKey?.trim() && originOf(saved) !== originOf(next)) {
      throw new MetadataError("MISSING_API_KEY", "type the api_key of the new address; the saved key belongs to the old address");
    }
  }

  /** Panel B3: PATCH 更新组(default 或 custom)。 */
  async updateInstanceUpstreamGroup(
    input: {
      group_id: string;
      group_type: GroupType;
      name?: string;
      agents?: string[];
      enabled?: boolean;
      mode?: UpstreamMode;
      base_url?: string;
      api_key?: string;
      model_id?: string;
      description?: string;
      expected_version?: number;
    } & SourceInput,
    supportedAgents: SupportedAgent[],
  ): Promise<Record<string, unknown>> {
    if (input.group_type === "extraction") {
      throw new MetadataError("USE_EXTRACTION_ENDPOINT", "use /extraction/update for extraction row");
    }
    let sourcePatch: SourceInput = {};
    let expectedVersion = input.expected_version;
    const before = await this.store.getInstanceUpstreamGroup(input.group_id);
    if (before?.group_type === "decision") {
      throw new MetadataError("GROUP_TYPE_MISMATCH", "use the /decision routes for the decision provider");
    }

    // default 组的 immutable 字段守卫
    if (input.group_type === "default") {
      await this.resolveGroupSource({
        groupType: "default",
        mode: "official",
        name: "",
        agents: input.agents ?? [],
        modelId: "",
        input,
        supportedAgents,
      });
      const rejected: string[] = [];
      if (input.name !== undefined) rejected.push("name");
      if (input.mode !== undefined) rejected.push("mode");
      if (input.base_url !== undefined) rejected.push("base_url");
      if (input.api_key !== undefined) rejected.push("api_key");
      if (input.model_id !== undefined) rejected.push("model_id");
      if (input.description !== undefined) rejected.push("description");
      if (rejected.length > 0) {
        throw new MetadataError(
          "DEFAULT_GROUP_IMMUTABLE_FIELDS",
          `default group only allows updating agents / enabled; rejected: ${rejected.join(",")}`,
          { rejected_fields: rejected },
        );
      }
    }

    // custom 组字段校验(仅在传入时才校验)
    if (input.group_type === "custom") {
      if (input.name !== undefined) this.assertGroupName(input.name);
      if (input.mode !== undefined) {
        this.assertModeForGroupType("custom", input.mode);
        this.assertNotPoolGroup(input.mode);
      }
      const existing = before;
      if (existing) this.assertNotPoolGroup(existing.mode);
      if (existing && ((input.enabled === false && existing.enabled) || (input.source_enabled === false && existing.source_enabled))) {
        this.assertSourceNotInUse(existing);
      }
      const mode = input.mode ?? existing?.mode;
      if (existing && mode) {
        const agents = input.agents ?? existing.agents;
        const source = await this.resolveGroupSource({
          groupType: "custom",
          mode,
          existing,
          name: (input.name?.trim() ?? existing.name),
          agents,
          modelId: input.model_id ?? existing.model_id,
          input,
          supportedAgents,
        });
        sourcePatch = source.patch;
        if (input.agents !== undefined || sentSourceKeys(input).length > 0) {
          this.assertAgents(agents, supportedAgents, "custom", source.isSource);
        }
      } else if (input.agents !== undefined) {
        this.assertAgents(input.agents, supportedAgents, "custom");
      }
      if (input.base_url !== undefined && !input.base_url.trim()) {
        throw new MetadataError("MISSING_BASE_URL", "base_url must be non-empty");
      }
      if (existing && input.base_url !== undefined) {
        this.assertKeyForAddress(existing.base_url, input.base_url, existing.api_key, input.api_key);
        // The write keeps the saved key, so it must meet the row that was just checked.
        if (!input.api_key?.trim()) expectedVersion ??= existing.version;
      }
    }

    // 存量兜底 seed (同 create 分支说明)
    await this.store.ensureDefaultSeeded(supportedAgents);
    try {
      const row = await this.store.updateInstanceUpstreamGroup({
        group_id: input.group_id,
        expected_group_type: input.group_type,
        expected_version: expectedVersion,
        name: input.name?.trim(),
        agents: input.agents,
        enabled: input.enabled,
        mode: input.mode,
        base_url: input.base_url?.trim(),
        api_key: input.api_key,
        model_id: input.model_id,
        description: input.description,
        ...sourcePatch,
      });
      this.notifySourceAttached(before, row);
      return this.toPublicGroup(row);
    } catch (e) {
      throw this.translateUpstreamConflict(e);
    }
  }

  /** Panel B4: 切换 enabled 字段。 */
  async toggleInstanceUpstreamGroup(
    input: {
      group_id: string;
      enabled: boolean;
      expected_version?: number;
    },
    supportedAgents: SupportedAgent[],
  ): Promise<Record<string, unknown>> {
    // 存量兜底 seed (同 create 分支说明)
    await this.store.ensureDefaultSeeded(supportedAgents);
    const current = await this.store.getInstanceUpstreamGroup(input.group_id);
    if (current?.group_type === "decision") {
      throw new MetadataError("GROUP_TYPE_MISMATCH", "use the /decision routes for the decision provider");
    }
    if (current) this.assertNotPoolGroup(current.mode);
    if (!input.enabled && current?.enabled) this.assertSourceNotInUse(current);
    try {
      const row = await this.store.toggleInstanceUpstreamGroup(input);
      return { group_id: row.group_id, enabled: row.enabled, updated_at: row.updated_at };
    } catch (e) {
      const err = this.translateUpstreamConflict(e);
      // extraction 用 C4 toggle,B4 拿到 extraction 的 group_id 是走错通道
      if (err.code === "group_not_found") throw err;
      throw err;
    }
  }

  /** Panel B5: 物理删除 custom 组。 */
  async deleteInstanceUpstreamGroup(
    input: { group_id: string },
    supportedAgents: SupportedAgent[],
  ): Promise<{ deleted: boolean; released_agents: string[] }> {
    // 存量兜底 seed (同 create 分支说明)
    await this.store.ensureDefaultSeeded(supportedAgents);
    const existing = await this.store.getInstanceUpstreamGroup(input.group_id);
    if (!existing) {
      throw new MetadataError("GROUP_NOT_FOUND", `group not found: ${input.group_id}`);
    }
    if (existing.group_type === "default") {
      throw new MetadataError(
        "CANNOT_DELETE_DEFAULT",
        "default group cannot be deleted; set agents:[] + enabled:false instead",
      );
    }
    if (existing.group_type === "extraction") {
      throw new MetadataError(
        "USE_EXTRACTION_ENDPOINT",
        "use /extraction/delete for extraction row",
      );
    }
    if (existing.group_type === "decision") {
      throw new MetadataError("GROUP_TYPE_MISMATCH", "use the /decision routes for the decision provider");
    }
    this.assertNotPoolGroup(existing.mode);
    this.assertSourceNotInUse(existing);
    const ok = await this.store.deleteInstanceUpstreamGroup(input);
    return { deleted: ok, released_agents: existing.agents };
  }

  // ── C 类:extraction 行 ─────────────────────────────────────────────

  async getInstanceUpstreamExtraction(
    supportedAgents: SupportedAgent[],
  ): Promise<Record<string, unknown>> {
    // 只读也 seed:用户如果直接调 extraction/get 看到 default 未配置会误以为
    // 实例真的没 default,去手动"配 default"就绕了 official 默认模型的语义。
    // 每个实例都是自带 default 的,只是懒配置。查 = 保证有 default 存在。
    await this.store.ensureDefaultSeeded(supportedAgents);
    const rows = await this.store.listInstanceUpstreamGroups({ group_type: "extraction" });
    const ext = rows[0];
    if (!ext) return { configured: false, enabled: false };
    return {
      configured: true,
      enabled: ext.enabled,
      base_url: ext.base_url,
      api_key_masked: ext.api_key ? maskKeyValue(ext.api_key) : "",
      model_id: ext.model_id,
      description: ext.description,
      updated_at: ext.updated_at,
    };
  }

  async createInstanceUpstreamExtraction(
    input: {
      base_url: string;
      api_key: string;
      model_id?: string;
      enabled?: boolean;
      description?: string;
    },
    supportedAgents: SupportedAgent[],
  ): Promise<Record<string, unknown>> {
    if (!input.base_url?.trim()) {
      throw new MetadataError("MISSING_BASE_URL", "base_url is required for extraction");
    }
    if (!input.api_key?.trim()) {
      throw new MetadataError("MISSING_API_KEY", "api_key is required for extraction");
    }
    // 存量兜底 seed:Panel 首个请求可能直接 extraction/create,不走 list/groups
    await this.store.ensureDefaultSeeded(supportedAgents);
    try {
      const row = await this.store.createInstanceUpstreamGroup({
        group_type: "extraction",
        name: EXTRACTION_GROUP_NAME,
        agents: [],
        enabled: input.enabled !== false,
        mode: "custom_unified",
        base_url: input.base_url.trim(),
        api_key: input.api_key.trim(),
        model_id: input.model_id ?? "",
        description: input.description ?? "",
      });
      return this.toPublicExtraction(row);
    } catch (e) {
      const err = this.translateUpstreamConflict(e);
      if (err.code === "extraction_already_exists") {
        throw new MetadataError(
          "EXTRACTION_ALREADY_CONFIGURED",
          "extraction row already exists; use /extraction/update to modify",
        );
      }
      throw err;
    }
  }

  async updateInstanceUpstreamExtraction(
    input: {
      base_url?: string;
      api_key?: string;
      model_id?: string;
      enabled?: boolean;
      description?: string;
      expected_version?: number;
    },
    supportedAgents: SupportedAgent[],
  ): Promise<Record<string, unknown>> {
    if (input.api_key !== undefined && input.api_key.trim() === "") {
      // extraction 必须有 key,清空要走 delete
      throw new MetadataError(
        "MISSING_API_KEY",
        "api_key cannot be cleared via update; use /extraction/delete instead",
      );
    }
    if (input.base_url !== undefined && !input.base_url.trim()) {
      throw new MetadataError("MISSING_BASE_URL", "base_url must be non-empty");
    }

    // 存量兜底 seed
    await this.store.ensureDefaultSeeded(supportedAgents);
    const rows = await this.store.listInstanceUpstreamGroups({ group_type: "extraction" });
    const ext = rows[0];
    if (!ext) {
      throw new MetadataError(
        "EXTRACTION_NOT_CONFIGURED",
        "extraction row does not exist; use /extraction/create first",
      );
    }
    let expectedVersion = input.expected_version;
    if (input.base_url !== undefined) {
      this.assertKeyForAddress(ext.base_url, input.base_url, ext.api_key, input.api_key);
      // The write keeps the saved key, so it must meet the row that was just checked.
      if (input.api_key === undefined) expectedVersion ??= ext.version;
    }
    try {
      const row = await this.store.updateInstanceUpstreamGroup({
        group_id: ext.group_id,
        expected_group_type: "extraction",
        expected_version: expectedVersion,
        base_url: input.base_url?.trim(),
        api_key: input.api_key?.trim(),
        model_id: input.model_id,
        enabled: input.enabled,
        description: input.description,
      });
      return this.toPublicExtraction(row);
    } catch (e) {
      throw this.translateUpstreamConflict(e);
    }
  }

  async toggleInstanceUpstreamExtraction(
    input: {
      enabled: boolean;
      expected_version?: number;
    },
    supportedAgents: SupportedAgent[],
  ): Promise<Record<string, unknown>> {
    // 存量兜底 seed
    await this.store.ensureDefaultSeeded(supportedAgents);
    const rows = await this.store.listInstanceUpstreamGroups({ group_type: "extraction" });
    const ext = rows[0];
    if (!ext) {
      throw new MetadataError(
        "EXTRACTION_NOT_CONFIGURED",
        "extraction row does not exist",
      );
    }
    try {
      const row = await this.store.toggleInstanceUpstreamGroup({
        group_id: ext.group_id,
        enabled: input.enabled,
        expected_version: input.expected_version,
      });
      return { enabled: row.enabled, updated_at: row.updated_at };
    } catch (e) {
      throw this.translateUpstreamConflict(e);
    }
  }

  async deleteInstanceUpstreamExtraction(
    supportedAgents: SupportedAgent[],
  ): Promise<{ deleted: boolean }> {
    // 存量兜底 seed
    await this.store.ensureDefaultSeeded(supportedAgents);
    const rows = await this.store.listInstanceUpstreamGroups({ group_type: "extraction" });
    const ext = rows[0];
    if (!ext) return { deleted: true }; // 幂等:不存在也返 true
    const ok = await this.store.deleteInstanceUpstreamGroup({ group_id: ext.group_id });
    return { deleted: ok };
  }

  // ── Langfuse connection of a team ──────────────────────────────────

  private async assertTeamSettingsAdmin(ctx: V3AuthContext, teamId: string): Promise<void> {
    if ((await this.teamPoolRole(ctx, teamId)) !== "manage") {
      throw new MetadataError("permission_denied", "only an admin of the team can manage this setting");
    }
    await this.assertTeamExists(teamId);
  }

  async getTeamLangfuse(ctx: V3AuthContext, teamId: string): Promise<Record<string, unknown>> {
    await this.assertTeamSettingsAdmin(ctx, teamId);
    return this.toPublicTeamLangfuse(await this.store.getTeamLangfuse(teamId));
  }

  async testTeamLangfuse(ctx: V3AuthContext, input: TeamLangfuseInput): Promise<{ project_name: string }> {
    await this.assertTeamSettingsAdmin(ctx, input.team_id);
    return { project_name: (await this.probeTeamLangfuse(input)).project_name };
  }

  /** A save that turns the connection on runs the test itself. One that turns it off changes the switch alone and asks Langfuse nothing. */
  async saveTeamLangfuse(
    ctx: V3AuthContext,
    input: (TeamLangfuseInput & { enabled: true; expected_version?: number }) | { team_id: string; enabled: false; expected_version?: number },
  ): Promise<Record<string, unknown>> {
    await this.assertTeamSettingsAdmin(ctx, input.team_id);
    let row: UpsertTeamLangfuseInput;
    if (input.enabled) {
      row = { team_id: input.team_id, enabled: true, ...(await this.probeTeamLangfuse(input)) };
    } else {
      const current = await this.store.getTeamLangfuse(input.team_id);
      if (!current) throw new MetadataError("LANGFUSE_NOT_ENABLED", "the team has no Langfuse connection");
      const { version, updated_at: _updatedAt, ...stored } = current;
      row = { ...stored, enabled: false, expected_version: version };
    }
    try {
      return this.toPublicTeamLangfuse(await this.store.upsertTeamLangfuse({ ...row, ...(input.expected_version !== undefined ? { expected_version: input.expected_version } : {}) }));
    } catch (e) {
      throw this.translateUpstreamConflict(e);
    }
  }

  /** The stored connection, secret key included: for the export and the raw reads, never for an answer. */
  async teamLangfuseConnection(teamId: string): Promise<TeamLangfuseEntity | null> {
    return this.store.getTeamLangfuse(teamId);
  }

  async listEnabledTeamLangfuse(): Promise<TeamLangfuseEntity[]> {
    return this.store.listEnabledTeamLangfuse();
  }

  /**
   * The connection to store, after Langfuse accepted it. The stored secret key is used only for the address and public key
   * it was saved with, so that it never goes to another server.
   */
  private async probeTeamLangfuse(input: TeamLangfuseInput) {
    try {
      const host = langfuseAddress(input.host);
      let secretKey = input.secret_key;
      if (!secretKey) {
        const stored = await this.store.getTeamLangfuse(input.team_id);
        if (stored && stored.host === host && stored.public_key === input.public_key) secretKey = stored.secret_key;
      }
      if (!secretKey) throw new MetadataError("LANGFUSE_SECRET_REQUIRED", "enter the secret key");
      const { name } = await langfuseProject({ host, publicKey: input.public_key, secretKey });
      return { host, public_key: input.public_key, secret_key: secretKey, project_name: name };
    } catch (e) {
      if (e instanceof LangfuseError) throw new MetadataError(e.code, e.message);
      throw e;
    }
  }

  private toPublicTeamLangfuse(row: TeamLangfuseEntity | null): Record<string, unknown> {
    if (!row) return { configured: false, enabled: false, host: "", public_key: "", project_name: "", version: null, updated_at: null };
    return { configured: true, enabled: row.enabled, host: row.host, public_key: row.public_key, project_name: row.project_name, version: row.version, updated_at: row.updated_at };
  }

  // ── Task analysis switch of a team ─────────────────────────────────

  /** The switch of a team for one person, for the search and the judge: `on` now, and whether it was on at a time (epoch ms). */
  async teamAnalysis(teamId: string, userId: string): Promise<{ on: boolean; wasOn: (time: number) => boolean }> {
    const row = await this.store.getTeamSkillAnalysis(teamId);
    return {
      on: switchedOn(row, userId),
      wasOn: (time) => !!row?.periods.some((p) => periodHolds(p, time, userId)),
    };
  }

  async teamMemoryExtraction(teamId: string, userId?: string): Promise<{ on: boolean; teamOn: boolean; wasOn: (time: number, user?: string) => boolean }> {
    const row = await this.store.getTeamMemoryExtraction(teamId);
    return {
      on: switchedOn(row, userId),
      teamOn: row?.mode === "all" || row?.mode === "some",
      wasOn: (time, user = userId) => !!row?.periods.some((p) => periodHolds(p, time, user)),
    };
  }

  async anyMemoryExtractionPeriod(): Promise<boolean> {
    return await this.store.anyMemoryExtractionPeriod();
  }

  /** The members of a save of a team switch, each once. */
  private async switchMembers({ team_id, mode, user_ids }: { team_id: string; mode: TeamSwitchMode; user_ids: string[] }): Promise<string[]> {
    const ids = [...new Set(user_ids)];
    if (mode === "some" && ids.length === 0) throw new MetadataError("invalid_input", "some mode needs at least one member");
    if (mode !== "some" && ids.length > 0) throw new MetadataError("invalid_input", "user_ids are only valid in some mode");
    for (const id of ids) {
      const member = await this.store.getTeamMember(team_id, id);
      if (!member || member.status !== "active") throw new MetadataError("member_not_found", `member not found: ${team_id}/${id}`);
    }
    return ids;
  }

  async getTeamMemoryExtraction(ctx: V3AuthContext, teamId: string): Promise<Record<string, unknown>> {
    await this.assertTeamSettingsAdmin(ctx, teamId);
    return this.toPublicTeamMemoryExtraction(await this.store.getTeamMemoryExtraction(teamId));
  }

  async saveTeamMemoryExtraction(
    ctx: V3AuthContext,
    input: UpsertTeamMemoryExtractionInput,
  ): Promise<Record<string, unknown>> {
    await this.assertTeamSettingsAdmin(ctx, input.team_id);
    const ids = await this.switchMembers(input);
    let row: TeamMemoryExtractionEntity;
    try {
      row = await this.store.upsertTeamMemoryExtraction({ ...input, user_ids: ids });
    } catch (e) {
      throw this.translateUpstreamConflict(e);
    }
    return this.toPublicTeamMemoryExtraction(row);
  }

  private toPublicTeamMemoryExtraction(row: TeamMemoryExtractionEntity | null): Record<string, unknown> {
    return {
      mode: row?.mode ?? "off",
      user_ids: row?.user_ids ?? [],
      on_since: !row || row.mode === "off" ? null : new Date(row.periods.at(-1)!.from).toISOString(),
      version: row?.version ?? null,
      server_enabled: this.memoryExtractionHooks.serverEnabled,
    };
  }

  async skillAnalysisModels(): Promise<Record<AnalysisModel, AnalysisModelStatus>> {
    const { stopOf } = this.skillAnalysisHooks;
    // `model` is undefined when there is no config at all.
    const status = (name: AnalysisModel, model: string | undefined, configOn: boolean): AnalysisModelStatus => {
      const stop = stopOf(name);
      // A config that turned itself off after a refused key still exists, and its stop keeps the status.
      if (model === undefined || (!configOn && !(stop && /\bstatus=40[13]\b/.test(stop.reason)))) return { state: "missing", configOn, stop: null };
      // A stop that says only that nothing was configured saw no call: with a config that is on, nothing has failed.
      if (!stop || (configOn && sawNoCall(stop.reason))) return { state: "ready", configOn, stop: null };
      // A stored reason is a fixed code, then the status, the provider and the step. Only the code is shown.
      const problem = Object.values(SKILL_MODEL_STEPS).find((s) => s.stop === name)?.problem ?? searchProblem;
      const shown = {
        step: stop.step, model, reason: stop.reason.split(" ")[0]!, problem: problem(stop.reason),
        since: new Date(stop.since).toISOString(), next_at: new Date(stop.nextAt).toISOString(),
      };
      return { state: "stopped", configOn, stop: shown };
    };
    const split = await this.skillModelReadiness("skill_split");
    // JEV is needed only while it is the chosen model of the pair question.
    const pair = await this.usableSkillModel("skill_pair");
    const jev = pair.stored.source_group_id === JEV_CHOICE;
    const decision = jev ? await this.findDecisionRow() : undefined;
    const pairOn = jev ? !!(decision?.enabled && decision.api_key) : !!pair.source;
    const pairModel = jev ? decision?.model_id : pair.source ? pair.stored.model : undefined;
    const embedding = (await this.store.listInstanceUpstreamGroups({ group_type: "embedding" }))[0];
    const judge = await this.skillModelReadiness("skill_judge");
    const group = await this.skillModelReadiness("skill_group");
    const author = await this.skillModelReadiness("skill_author");
    return {
      model: status("model", split.state === "ready" ? split.model : undefined, split.state === "ready"),
      pair: status("pair", pairModel, pairOn),
      embedding: status("embedding", embedding?.model_id, !!(embedding?.enabled && embedding.api_key)),
      judge: status("judge", judge.state === "ready" ? judge.model : undefined, judge.state === "ready"),
      group: status("group", group.state === "ready" ? group.model : undefined, group.state === "ready"),
      author: status("author", author.state === "ready" ? author.model : undefined, author.state === "ready"),
    };
  }

  async getTeamSkillAnalysis(ctx: V3AuthContext, teamId: string): Promise<Record<string, unknown>> {
    await this.assertTeamSettingsAdmin(ctx, teamId);
    return this.toPublicTeamSkillAnalysis(teamId, await this.store.getTeamSkillAnalysis(teamId));
  }

  /** A save that switches a person on needs the config of each needed model to be on; any other save is always allowed. */
  async saveTeamSkillAnalysis(
    ctx: V3AuthContext,
    input: UpsertTeamSkillAnalysisInput,
  ): Promise<Record<string, unknown>> {
    await this.assertTeamSettingsAdmin(ctx, input.team_id);
    const ids = await this.switchMembers(input);
    const stored = await this.store.getTeamSkillAnalysis(input.team_id);
    const switchesOn = input.mode === "all" ? stored?.mode !== "all" : ids.some((id) => !switchedOn(stored, id));
    if (switchesOn) {
      const off = Object.entries(await this.skillAnalysisModels()).filter(([, m]) => !m.configOn).map(([name]) => name);
      if (off.length) {
        throw new MetadataError("SKILL_ANALYSIS_MODEL_MISSING", `these models are not configured or are off: ${off.join(", ")}`, { models: off });
      }
    }
    let row: TeamSkillAnalysisEntity;
    try {
      row = await this.store.upsertTeamSkillAnalysis({ ...input, user_ids: ids });
    } catch (e) {
      throw this.translateUpstreamConflict(e);
    }
    return this.toPublicTeamSkillAnalysis(input.team_id, row);
  }

  private async toPublicTeamSkillAnalysis(teamId: string, row: TeamSkillAnalysisEntity | null): Promise<Record<string, unknown>> {
    const models = Object.entries(await this.skillAnalysisModels()).map(([name, { state, stop }]) => [name, { state, stop }]);
    return {
      mode: row?.mode ?? "off",
      user_ids: row?.user_ids ?? [],
      on_since: !row || row.mode === "off" ? null : new Date(row.periods.at(-1)!.from).toISOString(),
      version: row?.version ?? null,
      server_enabled: this.skillAnalysisHooks.serverEnabled,
      sessions: this.skillAnalysisHooks.sessionsOf(teamId, row?.mode === "some" ? row.user_ids : undefined),
      models: Object.fromEntries(models),
    };
  }

  // ── Embedding provider ───────────────────────────────────────────────

  async getInstanceUpstreamEmbedding(): Promise<Record<string, unknown>> {
    const row = (await this.store.listInstanceUpstreamGroups({ group_type: "embedding" }))[0];
    if (!row) {
      return {
        configured: false,
        enabled: false,
        provider: "",
        endpoint: "",
        model: "",
        dimensions: 0,
        api_key_configured: false,
        available_providers: ["openai"],
        version: null,
        updated_at: null,
      };
    }
    return this.toPublicEmbedding(row);
  }

  async createInstanceUpstreamEmbedding(input: {
    provider: string;
    endpoint: string;
    model: string;
    api_key: string;
    dimensions: number;
  }): Promise<Record<string, unknown>> {
    const config = this.validateEmbeddingInput(input);
    await this.probeEmbedding(config);
    try {
      const row = await this.store.createInstanceUpstreamGroup({
        group_type: "embedding",
        name: "Embedding provider",
        agents: [],
        enabled: true,
        mode: "custom_unified",
        base_url: config.baseUrl,
        api_key: config.apiKey,
        model_id: config.model,
        embedding_dimensions: config.dimensions,
        source_provider: config.provider,
      });
      return this.toPublicEmbedding(row);
    } catch (e) {
      throw this.translateUpstreamConflict(e);
    }
  }

  async updateInstanceUpstreamEmbedding(input: {
    provider?: string;
    endpoint?: string;
    model?: string;
    api_key?: string;
    dimensions?: number;
    expected_version?: number;
  }): Promise<Record<string, unknown>> {
    const current = (await this.store.listInstanceUpstreamGroups({ group_type: "embedding" }))[0];
    if (!current) throw new MetadataError("EMBEDDING_NOT_CONFIGURED", "embedding provider is not configured");
    if (input.api_key !== undefined && !input.api_key.trim()) {
      throw new MetadataError("EMBEDDING_API_KEY_EMPTY", "api_key cannot be empty");
    }
    const merged = this.validateEmbeddingInput({
      provider: input.provider ?? (current.source_provider || "openai"),
      endpoint: input.endpoint ?? current.base_url,
      model: input.model ?? current.model_id,
      api_key: input.api_key ?? current.api_key,
      dimensions: input.dimensions ?? current.embedding_dimensions,
    });
    this.assertKeyForAddress(current.base_url, merged.baseUrl, current.api_key, input.api_key);
    const changed = merged.provider !== (current.source_provider || "openai")
      || merged.baseUrl !== current.base_url
      || merged.model !== current.model_id
      || merged.apiKey !== current.api_key
      || merged.dimensions !== current.embedding_dimensions;
    if (changed) await this.probeEmbedding(merged);
    try {
      const row = await this.store.updateInstanceUpstreamGroup({
        group_id: current.group_id,
        expected_group_type: "embedding",
        expected_version: input.expected_version,
        enabled: true,
        base_url: merged.baseUrl,
        api_key: merged.apiKey,
        model_id: merged.model,
        embedding_dimensions: merged.dimensions,
        source_provider: merged.provider,
      });
      return this.toPublicEmbedding(row);
    } catch (e) {
      throw this.translateUpstreamConflict(e);
    }
  }

  async toggleInstanceUpstreamEmbedding(input: {
    enabled: boolean;
    expected_version?: number;
  }): Promise<Record<string, unknown>> {
    const current = (await this.store.listInstanceUpstreamGroups({ group_type: "embedding" }))[0];
    if (!current) throw new MetadataError("EMBEDDING_NOT_CONFIGURED", "embedding provider is not configured");
    if (input.enabled) {
      await this.probeEmbedding(this.embeddingConfigFromRow(current));
    }
    try {
      const row = await this.store.toggleInstanceUpstreamGroup({
        group_id: current.group_id,
        enabled: input.enabled,
        expected_version: input.expected_version,
      });
      return this.toPublicEmbedding(row);
    } catch (e) {
      throw this.translateUpstreamConflict(e);
    }
  }

  async deleteInstanceUpstreamEmbedding(): Promise<{ deleted: boolean }> {
    const current = (await this.store.listInstanceUpstreamGroups({ group_type: "embedding" }))[0];
    if (!current) return { deleted: true };
    try {
      return { deleted: await this.store.deleteInstanceUpstreamGroup({ group_id: current.group_id }) };
    } catch (e) {
      throw this.translateUpstreamConflict(e);
    }
  }

  async getEmbeddingRuntimeConfig(): Promise<(OpenAIEmbeddingConfig & { version: number }) | null> {
    const row = (await this.store.listInstanceUpstreamGroups({ group_type: "embedding" }))[0];
    if (!row || !row.enabled || !row.api_key) return null;
    return { ...this.embeddingConfigFromRow(row), version: row.version };
  }

  async disableEmbeddingIfVersion(version: number): Promise<void> {
    const current = (await this.store.listInstanceUpstreamGroups({ group_type: "embedding" }))[0];
    if (!current || current.version !== version || !current.enabled) return;
    await this.store.toggleInstanceUpstreamGroup({ group_id: current.group_id, enabled: false, expected_version: version });
  }

  private validateEmbeddingInput(input: {
    provider: string;
    endpoint: string;
    model: string;
    api_key: string;
    dimensions: number;
  }): OpenAIEmbeddingConfig {
    if (input.provider !== "openai" || !getEmbeddingProvider(input.provider)) {
      throw new MetadataError("EMBEDDING_PROVIDER_UNSUPPORTED", "only the openai embedding provider is available");
    }
    let url: URL;
    try {
      url = parseFetchableBaseUrl(input.endpoint);
    } catch (e) {
      // The shared rule names its field base_url; here the field is the endpoint.
      throw new MetadataError("EMBEDDING_ENDPOINT_INVALID", (e as ModelCatalogError).message.replace(/^base_url/, "endpoint"));
    }
    if (url.username || url.password || url.search || url.hash) {
      throw new MetadataError("EMBEDDING_ENDPOINT_INVALID", "endpoint must not have credentials, a query or a fragment");
    }
    if (!input.model.trim()) throw new MetadataError("EMBEDDING_MODEL_EMPTY", "model is required");
    if (!input.api_key.trim()) throw new MetadataError("EMBEDDING_API_KEY_EMPTY", "api_key is required");
    if (!Number.isInteger(input.dimensions) || input.dimensions <= 0) {
      throw new MetadataError("EMBEDDING_DIMENSIONS_INVALID", "dimensions must be a positive integer");
    }
    return {
      provider: input.provider,
      baseUrl: input.endpoint.replace(/\/+$/, ""),
      apiKey: input.api_key,
      model: input.model.trim(),
      dimensions: input.dimensions,
    };
  }

  private embeddingConfigFromRow(row: InstanceUpstreamConfigEntity): OpenAIEmbeddingConfig & { version?: number } {
    return {
      provider: row.source_provider || "openai",
      baseUrl: row.base_url,
      apiKey: row.api_key,
      model: row.model_id,
      dimensions: row.embedding_dimensions,
      onAuthRejected: () => this.disableEmbeddingIfVersion(row.version),
    };
  }

  private async probeEmbedding(config: OpenAIEmbeddingConfig): Promise<void> {
    try {
      await probeEmbeddingProvider(config, this.logger);
    } catch (e) {
      throw new MetadataError("EMBEDDING_PROVIDER_REJECTED", `embedding provider probe failed: ${embeddingProbeReason(e)}`);
    }
  }

  // ── Models of the steps that call a model source (one global config parameter for each) ──

  /** While nothing was saved, the start values of the code: a row of an earlier version holds other ones. */
  private async readSkillModel(name: SkillModelName): Promise<SkillModelStored> {
    // The store, not the config parameter service: that one keeps a read for a minute.
    const row = await this.store.getConfigParam("global", null, name, "setting");
    try {
      const v = JSON.parse(row?.param_value ?? "") as SkillModelStored;
      if ([v.source_group_id, v.model, v.thinking].every((f) => typeof f === "string") && v.source_group_id) {
        return { source_group_id: v.source_group_id, model: v.model, thinking: v.thinking };
      }
    } catch {
      // A value that cannot be read is no setting.
    }
    const { source_group_id, model, thinking } = JSON.parse(getParamDef(loadDefaultRegistry(), name, "setting")!.param_value) as SkillModelStored;
    return { source_group_id, model, thinking };
  }

  private async writeSkillModel(name: SkillModelName, value: SkillModelStored): Promise<void> {
    await this.store.upsertConfigParam({
      scope: "global",
      user_id: null,
      module: name,
      param_name: "setting",
      // An earlier version reads the row as off without this field.
      param_value: JSON.stringify({ enabled: true, ...value }),
      description: getParamDef(loadDefaultRegistry(), name, "setting")!.description,
    });
  }

  /** The API sources, on or off, by group id. Pool rows and passthrough groups are not among them. */
  private async skillModelSources(): Promise<Map<string, InstanceUpstreamConfigEntity>> {
    const groups = await this.store.listInstanceUpstreamGroups(undefined, []);
    return new Map(this.clientSourceGroups(groups).map((g) => [g.group_id, g]));
  }

  private static skillModelProblem(
    source: InstanceUpstreamConfigEntity | undefined,
    model: string,
  ): "source_missing" | "source_off" | "model_missing" | null {
    if (!source) return "source_missing";
    if (!MetadataService.sourceIsOn(source)) return "source_off";
    return source.source_models.some((m) => m.id === model && m.enabled && m.available) ? null : "model_missing";
  }

  async getSkillModelSetting(name: SkillModelName): Promise<Record<string, unknown>> {
    const stored = await this.readSkillModel(name);
    const sources = await this.skillModelSources();
    const configured = stored.source_group_id !== "";
    const jev = name === "skill_pair" && stored.source_group_id === JEV_CHOICE;
    const source = sources.get(stored.source_group_id);
    return {
      configured,
      source_group_id: stored.source_group_id,
      source_name: jev ? "JEV" : (source?.source_name ?? null),
      model: stored.model,
      thinking: stored.thinking,
      problem: jev ? await this.jevProblem() : configured ? MetadataService.skillModelProblem(source, stored.model) ?? this.skillModelStop(name) : null,
      levels: Object.fromEntries(
        [...sources.values()].filter((g) => MetadataService.sourceIsOn(g)).map((g) => [g.group_id, sourceLevels(g.source_formats)]),
      ),
    };
  }

  /** What a step says of a source that it stopped: the word for the fault that stopped it. */
  private skillModelStop(name: SkillModelName): string | null {
    const { stop, problem } = SKILL_MODEL_STEPS[name];
    const reason = this.skillAnalysisHooks.stopOf(stop)?.reason;
    return reason ? problem(reason) : null;
  }

  /** The word on the card while JEV is the choice: its address and key are those of its own card. */
  private async jevProblem(): Promise<string | null> {
    const row = await this.findDecisionRow();
    if (!row) return "source_missing";
    if (row.enabled && row.api_key) return this.skillModelStop("skill_pair");
    // The card turns itself off after a refused key.
    const reason = this.skillAnalysisHooks.stopOf(SKILL_MODEL_STEPS.skill_pair.stop)?.reason ?? "";
    return /\bstatus=40[13]\b/.test(reason) ? "auth" : "source_off";
  }

  /** The stored setting and, when a call can be made with it, its source. */
  private async usableSkillModel(name: SkillModelName): Promise<{ stored: SkillModelStored; source: InstanceUpstreamConfigEntity | null }> {
    const stored = await this.readSkillModel(name);
    const source = (await this.skillModelSources()).get(stored.source_group_id);
    const usable = MetadataService.skillModelProblem(source, stored.model) === null;
    return { stored, source: usable ? source! : null };
  }

  /** Whether calls can be made with the setting, as far as it goes. Makes no call. */
  async skillModelReadiness(name: SkillModelName): Promise<{ state: "ready" | "missing"; model: string }> {
    const { stored, source } = await this.usableSkillModel(name);
    return { state: source ? "ready" : "missing", model: stored.model };
  }

  /** What a call with the setting needs, or null when it cannot be made. The source holds the key: it goes to the call only. */
  async skillModelRuntime(name: SkillModelName): Promise<{ source: InstanceUpstreamConfigEntity; model: string; level: string } | null> {
    const { stored, source } = await this.usableSkillModel(name);
    return source && MetadataService.sourceCall(stored, source);
  }

  /** The choice of the pair question, read once: JEV, what a call of a source needs, or null when no call can be made. */
  async skillPairRuntime(): Promise<"jev" | { source: InstanceUpstreamConfigEntity; model: string; level: string } | null> {
    const { stored, source } = await this.usableSkillModel("skill_pair");
    if (stored.source_group_id === JEV_CHOICE) return "jev";
    return source && MetadataService.sourceCall(stored, source);
  }

  private static sourceCall(stored: SkillModelStored, source: InstanceUpstreamConfigEntity) {
    // A level that the source lost is not sent.
    return { source, model: stored.model, level: levelFor(sourceLevels(source.source_formats), stored.thinking) };
  }

  private async requireSkillModelSource(chosen: { source_group_id: string; model: string }): Promise<InstanceUpstreamConfigEntity> {
    const source = (await this.skillModelSources()).get(chosen.source_group_id);
    const problem = MetadataService.skillModelProblem(source, chosen.model);
    if (problem === "source_missing") throw new MetadataError("SOURCE_NOT_FOUND", "no such API source");
    if (problem === "source_off") throw new MetadataError("SOURCE_DISABLED", "the source is off");
    if (problem === "model_missing") throw new MetadataError("SOURCE_MODEL_NOT_FOUND", `the source does not offer the model ${chosen.model}`);
    return source!;
  }

  /** Stores the choice only when one test call in the form of the step has an answer of this form. */
  async updateSkillModelSetting(name: SkillModelName, input: { source_group_id: string; model: string }): Promise<Record<string, unknown>> {
    const { source_group_id, model } = input;
    if (name === "skill_pair" && source_group_id === JEV_CHOICE) return this.chooseJev();
    const source = await this.requireSkillModelSource(input);
    const step = SKILL_MODEL_STEPS[name];
    const { system, user, isRight } = step.test();
    const ask = (level: string) =>
      callSource({ source, model, level, system, user, timeoutMs: SKILL_MODEL_TEST_TIMEOUT_MS }, this.subscriptionPoolHooks.sourceFetch);
    let thinking = levelFor(sourceLevels(source.source_formats), step.level);
    let text: string;
    try {
      try {
        ({ text } = await ask(thinking));
      } catch (e) {
        // A call without a level cannot be refused for its level, so this is at most one call more.
        if ((e as SourceCallError).kind !== "level_refused") throw e;
        thinking = "default";
        ({ text } = await ask(thinking));
      }
    } catch (e) {
      // `callSource` keeps the kind only, so no key, address or answer can follow.
      throw new MetadataError("SKILL_JUDGE_REJECTED", (e as SourceCallError).kind);
    }
    if (!isRight(text)) throw new MetadataError("SKILL_JUDGE_REJECTED", "bad_form");
    // The call takes time: the source can have changed meanwhile.
    await this.requireSkillModelSource(input);
    await this.writeSkillModel(name, { source_group_id, model, thinking });
    this.endSkillStop(name);
    return this.getSkillModelSetting(name);
  }

  /** Stores JEV as the choice only when its card is on with a key and one probe of it has an answer. */
  private async chooseJev(): Promise<Record<string, unknown>> {
    const usable = async () => {
      const row = await this.findDecisionRow();
      if (!row || !row.enabled || !row.api_key) {
        throw new MetadataError("DECISION_PROVIDER_NOT_CONFIGURED", "the decision provider is not set up or is off");
      }
      return row;
    };
    const row = await usable();
    try {
      await this.probeDecisionProvider({ provider: row.name, endpoint: row.base_url, model: row.model_id, apiKey: row.api_key });
    } catch (e) {
      const reason = (e as Error).message;
      const kind = /^http_40[13]$/.test(reason) ? "auth" : reason === "http_402" ? "quota_exhausted" : "other";
      throw new MetadataError("SKILL_JUDGE_REJECTED", kind);
    }
    // The probe takes time: the card can have changed meanwhile.
    await usable();
    await this.writeSkillModel("skill_pair", { source_group_id: JEV_CHOICE, model: "JEV", thinking: "default" });
    this.endSkillStop("skill_pair");
    return this.getSkillModelSetting("skill_pair");
  }

  /** The test call of a save had a good answer, so a stop of the setting of before is over. */
  private endSkillStop(name: SkillModelName): void {
    try {
      this.skillAnalysisHooks.endStop(SKILL_MODEL_STEPS[name].stop);
    } catch (e) {
      // The setting is stored: a failed save here would cost one more paid call, and the next good call ends the stop.
      console.warn(`[META] ${name}: saved, but the old stop was not ended: ${e instanceof Error ? e.name : "error"}`);
    }
  }

  // ── Decision provider (one row, group_type = 'decision') ─────────────

  /** Fetch used by probes. Tests replace it; unset means the global fetch. */
  setDecisionProviderFetcher(fetcher: typeof fetch | undefined): void {
    this.decisionFetcher = fetcher;
  }

  private async findDecisionRow(): Promise<InstanceUpstreamConfigEntity | undefined> {
    const rows = await this.store.listInstanceUpstreamGroups({ group_type: "decision" });
    return rows[0];
  }

  /** The row as the web sees it: never the key, only whether one is stored. */
  private toPublicDecisionProvider(row: InstanceUpstreamConfigEntity | undefined): Record<string, unknown> {
    return {
      configured: row !== undefined,
      enabled: row?.enabled ?? false,
      provider: row?.name ?? "",
      endpoint: row?.base_url ?? "",
      model: row?.model_id ?? "",
      api_key_configured: Boolean(row?.api_key),
      available_providers: listDecisionProviders(),
      version: row?.version ?? null,
      updated_at: row?.updated_at ?? null,
    };
  }

  private rejectDecisionProvider(reason: string): MetadataError {
    return new MetadataError("DECISION_PROVIDER_REJECTED", reason);
  }

  /** Checks that need no network. The reason is the name of the failed check. */
  private checkDecisionCandidate(c: DecisionCandidate): void {
    if (!DECISION_PROVIDER_NAME_RE.test(c.provider) || !hasDecisionProvider(c.provider)) {
      throw this.rejectDecisionProvider("unknown_provider");
    }
    let url: URL;
    try {
      url = new URL(c.endpoint);
    } catch {
      throw this.rejectDecisionProvider("invalid_endpoint");
    }
    if (url.username || url.password || url.search || url.hash) {
      throw this.rejectDecisionProvider("invalid_endpoint");
    }
    const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "::1";
    if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
      throw this.rejectDecisionProvider("invalid_endpoint");
    }
    if (!c.model) throw this.rejectDecisionProvider("model_empty");
    if (!c.apiKey) throw this.rejectDecisionProvider("api_key_empty");
  }

  /** One small provider call. The error carries a reason code only, never provider text. */
  private async probeDecisionProvider(c: DecisionCandidate): Promise<void> {
    let answers: Map<string, unknown>;
    try {
      const provider = buildDecisionProvider(
        c.provider,
        { endpoint: c.endpoint, apiKey: c.apiKey, model: c.model, timeoutMs: DECISION_PROVIDER_TIMEOUT_MS },
        { fetcher: this.decisionFetcher },
      );
      if (!provider.isUsable()) throw this.rejectDecisionProvider("invalid_config");
      answers = await provider.askChoices(
        "Configuration check.",
        [{ id: "probe", instructions: "Choose ok.", criteria: { ok: null } }],
        { timeoutMs: DECISION_PROVIDER_TIMEOUT_MS },
      );
    } catch (e) {
      if (e instanceof MetadataError) throw e;
      throw this.rejectDecisionProvider(decisionFailureReason(e));
    }
    if (!answers.has("probe")) throw this.rejectDecisionProvider("missing_answer");
  }

  async getDecisionProvider(): Promise<Record<string, unknown>> {
    return this.toPublicDecisionProvider(await this.findDecisionRow());
  }

  async createDecisionProvider(input: {
    provider: string;
    endpoint: string;
    model: string;
    api_key: string;
  }): Promise<Record<string, unknown>> {
    const candidate: DecisionCandidate = {
      provider: input.provider.trim(),
      endpoint: input.endpoint.trim(),
      model: input.model.trim(),
      apiKey: input.api_key.trim(),
    };
    this.checkDecisionCandidate(candidate);
    if (await this.findDecisionRow()) {
      throw new MetadataError(
        "DECISION_PROVIDER_ALREADY_CONFIGURED",
        "decision provider already exists; use /decision/update to modify",
      );
    }
    await this.probeDecisionProvider(candidate);
    try {
      const row = await this.store.createInstanceUpstreamGroup({
        group_type: "decision",
        name: candidate.provider,
        agents: [],
        enabled: true,
        mode: "custom_unified",
        base_url: candidate.endpoint,
        api_key: candidate.apiKey,
        model_id: candidate.model,
      });
      return this.toPublicDecisionProvider(row);
    } catch (e) {
      throw this.translateUpstreamConflict(e);
    }
  }

  /**
   * A save that changes a field and passes the probe turns the config on. A save that changes
   * nothing makes no probe and leaves the switch as it is; an admin turns a switched-off config on
   * again with a changed save or with a toggle to enabled, each of which needs a passing probe.
   */
  async updateDecisionProvider(input: {
    provider?: string;
    endpoint?: string;
    model?: string;
    api_key?: string;
    expected_version?: number;
  }): Promise<Record<string, unknown>> {
    const row = await this.findDecisionRow();
    if (!row) {
      throw new MetadataError("DECISION_PROVIDER_NOT_CONFIGURED", "decision provider does not exist; use /decision/create first");
    }
    const candidate: DecisionCandidate = {
      provider: input.provider?.trim() ?? row.name,
      endpoint: input.endpoint?.trim() ?? row.base_url,
      model: input.model?.trim() ?? row.model_id,
      apiKey: input.api_key !== undefined ? input.api_key.trim() : row.api_key,
    };
    this.checkDecisionCandidate(candidate);
    this.assertKeyForAddress(row.base_url, candidate.endpoint, row.api_key, input.api_key);
    const changed =
      candidate.provider !== row.name
      || candidate.endpoint !== row.base_url
      || candidate.model !== row.model_id
      || candidate.apiKey !== row.api_key;
    if (!changed) return this.toPublicDecisionProvider(row);
    await this.probeDecisionProvider(candidate);
    try {
      const saved = await this.store.updateInstanceUpstreamGroup({
        group_id: row.group_id,
        expected_group_type: "decision",
        expected_version: input.expected_version,
        name: candidate.provider,
        base_url: candidate.endpoint,
        model_id: candidate.model,
        api_key: candidate.apiKey,
        enabled: true,
      });
      return this.toPublicDecisionProvider(saved);
    } catch (e) {
      throw this.translateUpstreamConflict(e);
    }
  }

  async toggleDecisionProvider(input: { enabled: boolean; expected_version?: number }): Promise<Record<string, unknown>> {
    const row = await this.findDecisionRow();
    if (!row) throw new MetadataError("DECISION_PROVIDER_NOT_CONFIGURED", "decision provider does not exist");
    if (input.enabled) {
      const candidate: DecisionCandidate = { provider: row.name, endpoint: row.base_url, model: row.model_id, apiKey: row.api_key };
      this.checkDecisionCandidate(candidate);
      await this.probeDecisionProvider(candidate);
    }
    try {
      const saved = await this.store.toggleInstanceUpstreamGroup({
        group_id: row.group_id,
        enabled: input.enabled,
        expected_version: input.expected_version,
      });
      return this.toPublicDecisionProvider(saved);
    } catch (e) {
      throw this.translateUpstreamConflict(e);
    }
  }

  /** Idempotent. Audit records stay: they are not linked to this row. */
  async deleteDecisionProvider(): Promise<{ deleted: boolean }> {
    const row = await this.findDecisionRow();
    if (!row) return { deleted: true };
    return { deleted: await this.store.deleteInstanceUpstreamGroup({ group_id: row.group_id }) };
  }

  /**
   * Settings for a run-time call, read from the store each time so a disable or remove applies to
   * the next call. Null unless the row exists, is on and holds a key. Internal: no route returns it.
   */
  async getDecisionProviderRuntime(): Promise<DecisionRuntimeConfig | null> {
    const row = await this.findDecisionRow();
    if (!row || !row.enabled || !row.api_key) return null;
    return {
      provider: row.name,
      endpoint: row.base_url,
      model: row.model_id,
      apiKey: row.api_key,
      timeoutMs: DECISION_PROVIDER_TIMEOUT_MS,
      version: row.version,
    };
  }

  /**
   * The provider answered 401 or 403 to a run-time call: switch the config off until an admin saves
   * it again. Only the config that made the call is switched off: a row saved after the call loaded
   * it, or removed, stays as it is.
   */
  async disableDecisionProviderAfterAuthFailure(loaded: DecisionRuntimeConfig): Promise<void> {
    const row = await this.findDecisionRow();
    if (!row || !row.enabled || row.version !== loaded.version) return;
    try {
      await this.store.toggleInstanceUpstreamGroup({ group_id: row.group_id, enabled: false, expected_version: loaded.version });
    } catch (e) {
      const err = this.translateUpstreamConflict(e);
      if (err.code === "WRITE_CONFLICT" || err.code === "GROUP_NOT_FOUND") return;
      throw err;
    }
  }


  // ── Model sources ────────────────────────────────────────────────────

  /** Check the source fields of a group write and return the fields to store. */
  private async resolveGroupSource(params: {
    groupType: GroupType;
    mode: UpstreamMode;
    existing?: InstanceUpstreamConfigEntity;
    name: string;
    agents: string[];
    modelId: string;
    input: SourceInput;
    supportedAgents: SupportedAgent[];
  }): Promise<{ patch: SourceInput; isSource: boolean }> {
    const needsNames = Boolean(params.input.source_name) && !params.existing?.source_name;
    const takenNames = needsNames
      ? await this.takenSourceNames(INSTANCE_SCOPE, params.existing?.group_id)
      : new Set<string>();
    try {
      return resolveSourceWrite({ ...params, takenNames });
    } catch (e) {
      throw e instanceof SourceRuleError ? new MetadataError(e.code, e.message, e.detail) : e;
    }
  }

  /** Source names held in one scope: the instance (`''`) or one team. The same name may repeat across scopes. */
  private async takenSourceNames(scopeTeamId: string, exceptGroupId?: string): Promise<Set<string>> {
    const groups = await this.store.listInstanceUpstreamGroups(undefined, []);
    return new Set(
      groups
        .filter((g) => g.source_name && g.group_id !== exceptGroupId && g.team_id === scopeTeamId)
        .map((g) => g.source_name),
    );
  }

  /** Propose a free source name for a new source: `sub-claude`, `sub-openai`, `api-<provider>`, then `-2`, `-3`. */
  async suggestSourceName(input: { kind: "subscription" | "api"; provider: string }): Promise<{ source_name: string }> {
    // A subscription source is a pool row. Its name is fixed and repeats in every team, so no name is taken.
    const taken = input.kind === "subscription" ? new Set<string>() : await this.takenSourceNames(INSTANCE_SCOPE);
    try {
      return { source_name: suggestSourceName(input.kind, input.provider, taken) };
    } catch (e) {
      throw e instanceof SourceRuleError ? new MetadataError(e.code, e.message, e.detail) : e;
    }
  }

  /**
   * Groups for any signed-in user: custom groups except subscription pools, with no key field
   * at all (not even a masked one), only whether a key is stored.
   */
  async listInstanceUpstreamGroupsView(): Promise<{ items: Record<string, unknown>[] }> {
    const rows = await this.store.listInstanceUpstreamGroups(undefined, []);
    const items = rows
      .filter((r) => r.group_type === "custom" && r.mode !== "subscription_pool")
      .map((r) => this.toPublicGroup(r));
    return { items };
  }

  /** Clients that use a source group: its multi-source clients and the clients routed to it. */
  private sourceClients(group: InstanceUpstreamConfigEntity): string[] {
    if (group.group_type !== "custom" || (!group.source_name && group.mode !== "subscription_pool")) return [];
    return Array.from(new Set([...group.source_agents, ...group.agents]));
  }

  /** A source that a client still uses can be neither turned off nor deleted. */
  private assertSourceNotInUse(group: InstanceUpstreamConfigEntity): void {
    const clients = this.sourceClients(group);
    if (clients.length === 0) return;
    throw new MetadataError(
      "SOURCE_IN_USE",
      `source ${group.source_name || group.name} is used by: ${clients.join(",")}`,
      { source_name: group.source_name, group_id: group.group_id, clients },
    );
  }

  private static clientFormats(agent: SupportedAgent): string[] {
    return agent.formats && agent.formats.length > 0 ? agent.formats : [MetadataService.PROTOCOL_FORMAT[agent.protocol]];
  }

  private static readonly PROTOCOL_FORMAT: Record<SupportedAgent["protocol"], string> = {
    anthropic: "anthropic-messages",
    "openai-chat": "openai-chat",
    "openai-responses": "openai-responses",
    gemini: "gemini",
  };

  /** Sources a client may choose on the instance level. Pool rows belong to a team and are set with the pool clients. */
  private clientSourceGroups(groups: InstanceUpstreamConfigEntity[]): InstanceUpstreamConfigEntity[] {
    return groups
      .filter((g) => g.group_type === "custom" && g.source_name && g.mode !== "custom_passthrough" && g.mode !== "subscription_pool")
      .sort((a, b) => (a.source_name < b.source_name ? -1 : a.source_name > b.source_name ? 1 : 0));
  }

  private static sourceIsOn(group: InstanceUpstreamConfigEntity): boolean {
    return group.enabled && group.source_enabled;
  }

  private buildClientSources(
    groups: InstanceUpstreamConfigEntity[],
    supportedAgents: SupportedAgent[],
  ): { agents: Record<string, unknown>[]; sources: Record<string, unknown>[] } {
    const sources = this.clientSourceGroups(groups);
    return {
      agents: supportedAgents.map((a) => {
        const multi = a.multi_source === true;
        const chosen = sources.filter((g) => (multi ? g.source_agents : g.agents).includes(a.agent_source));
        return {
          agent: a.agent_source,
          display_name: a.display_name,
          mode: multi ? "multi" : "single",
          ...(multi ? {} : { format: MetadataService.PROTOCOL_FORMAT[a.protocol] }),
          formats: MetadataService.clientFormats(a),
          selected: chosen.map((g) => g.source_name),
        };
      }),
      sources: sources.map((g) => ({
        source_name: g.source_name,
        source_type: "api",
        provider: g.source_provider,
        formats: g.source_formats,
        enabled: MetadataService.sourceIsOn(g),
        models_on: g.source_models.filter((m) => m.enabled).length,
        models_total: g.source_models.length,
      })),
    };
  }

  /** Which sources each client uses, for any signed-in user. No key field is returned. */
  async listClientSources(supportedAgents: SupportedAgent[]): Promise<{ agents: Record<string, unknown>[]; sources: Record<string, unknown>[] }> {
    const groups = await this.store.listInstanceUpstreamGroups(undefined, []);
    return this.buildClientSources(groups, supportedAgents);
  }

  /**
   * Set the sources of one client. A multi-source client is added to or removed from the
   * `source_agents` of every source group. A single-source client moves into the one group
   * that serves its format.
   */
  async updateClientSources(input: { agent: string; sources: string[] }, supportedAgents: SupportedAgent[]): Promise<Record<string, unknown>> {
    const agent = supportedAgents.find((a) => a.agent_source === input.agent);
    if (!agent) throw new MetadataError("INVALID_AGENTS", `unknown agent: ${input.agent}`, { unknown_agents: [input.agent] });
    const names = Array.from(new Set(input.sources));
    await this.store.ensureDefaultSeeded(supportedAgents);
    const groups = await this.store.listInstanceUpstreamGroups(undefined, supportedAgents);
    const sources = this.clientSourceGroups(groups);
    const chosen = names.map((n) => sources.find((g) => g.source_name === n));
    const unknown = names.filter((_, i) => !chosen[i]);
    if (unknown.length > 0) {
      throw new MetadataError("SOURCE_NOT_FOUND", `unknown sources: ${unknown.join(",")}`, { unknown_sources: unknown });
    }
    const off = chosen.filter((g): g is InstanceUpstreamConfigEntity => Boolean(g) && !MetadataService.sourceIsOn(g!)).map((g) => g.source_name);
    if (off.length > 0) {
      throw new MetadataError("SOURCE_DISABLED", `sources are off: ${off.join(",")}`, { disabled_sources: off });
    }
    if (agent.multi_source === true) {
      const clientFormats = MetadataService.clientFormats(agent);
      for (const g of chosen as InstanceUpstreamConfigEntity[]) {
        if (!g.source_formats.some((f) => clientFormats.includes(f))) {
          throw new MetadataError(
            "SOURCE_FORMAT_MISMATCH",
            `source ${g.source_name} shares no format with ${agent.agent_source}`,
            { source_name: g.source_name, client_formats: clientFormats },
          );
        }
      }
      await this.setMultiSourceClient(agent.agent_source, sources, new Set(names));
    } else {
      await this.setSingleSourceClient(agent, groups, chosen as InstanceUpstreamConfigEntity[]);
    }
    const after = await this.store.listInstanceUpstreamGroups(undefined, []);
    const entry = this.buildClientSources(after, [agent]).agents[0]!;
    return entry;
  }

  private async setMultiSourceClient(agent: string, sources: InstanceUpstreamConfigEntity[], wanted: Set<string>): Promise<void> {
    try {
      for (const group of sources) {
        const has = group.source_agents.includes(agent);
        if (has === wanted.has(group.source_name)) continue;
        await this.store.updateInstanceUpstreamGroup({
          group_id: group.group_id,
          expected_group_type: "custom",
          expected_version: group.version,
          source_agents: has ? group.source_agents.filter((a) => a !== agent) : [...group.source_agents, agent],
        });
      }
    } catch (e) {
      throw this.translateUpstreamConflict(e);
    }
  }

  private async setSingleSourceClient(
    agent: SupportedAgent,
    groups: InstanceUpstreamConfigEntity[],
    chosen: InstanceUpstreamConfigEntity[],
  ): Promise<void> {
    if (chosen.length !== 1) {
      throw new MetadataError("INVALID_SOURCES", `${agent.agent_source} uses exactly one source`, { agent: agent.agent_source });
    }
    const target = chosen[0]!;
    const format = MetadataService.PROTOCOL_FORMAT[agent.protocol];
    if (!target.source_formats.includes(format)) {
      throw new MetadataError(
        "SOURCE_FORMAT_MISMATCH",
        `source ${target.source_name} does not serve ${format}`,
        { source_name: target.source_name, required_format: format, client_formats: [format] },
      );
    }
    // Pool rows keep their clients in a separate team layer; they never hold an instance-level client.
    const holders = groups.filter((g) => g.mode !== "subscription_pool" && g.agents.includes(agent.agent_source));
    if (holders.length === 1 && holders[0]!.group_id === target.group_id) return;
    try {
      await this.store.moveAgentBetweenUpstreamGroups({
        agent: agent.agent_source,
        from: holders.filter((g) => g.group_id !== target.group_id).map((g) => ({ group_id: g.group_id })),
        to: { group_id: target.group_id },
      });
    } catch (e) {
      throw this.translateUpstreamConflict(e);
    }
  }

  /** Tick models of a source on or off. Models are matched by their provider id. */
  async updateSourceModels(input: {
    group_id: string;
    models: { id: string; enabled: boolean }[];
    expected_version?: number;
  }): Promise<Record<string, unknown>> {
    const existing = await this.store.getInstanceUpstreamGroup(input.group_id);
    if (existing?.group_type === "decision") {
      throw new MetadataError("GROUP_TYPE_MISMATCH", "use the /decision routes for the decision provider");
    }
    const group = await this.requireSourceGroup(input.group_id);
    const wanted = new Map(input.models.map((m) => [m.id, m.enabled]));
    const known = new Set(group.source_models.map((m) => m.id));
    const unknown = [...wanted.keys()].filter((id) => !known.has(id));
    if (unknown.length > 0) {
      throw new MetadataError("SOURCE_MODEL_NOT_FOUND", `unknown source models: ${unknown.join(",")}`, { unknown_models: unknown });
    }
    try {
      const row = await this.store.updateInstanceUpstreamGroup({
        group_id: group.group_id,
        expected_group_type: "custom",
        expected_version: input.expected_version,
        source_models: group.source_models.map((m) => (wanted.has(m.id) ? { ...m, enabled: wanted.get(m.id)! } : m)),
      });
      return this.toPublicGroup(row);
    } catch (e) {
      throw this.translateUpstreamConflict(e);
    }
  }

  /**
   * Fetch the model list of a source now. A failed fetch is not an error for the caller: the last
   * good list stays and the redacted reason is stored in `source_models_error`.
   */
  async refreshSourceModels(input: { group_id: string }): Promise<Record<string, unknown>> {
    const existing = await this.store.getInstanceUpstreamGroup(input.group_id);
    if (existing?.group_type === "decision") {
      throw new MetadataError("GROUP_TYPE_MISMATCH", "use the /decision routes for the decision provider");
    }
    const group = await this.requireSourceGroup(input.group_id);
    if (group.mode === "subscription_pool" && !group.enabled) {
      throw new MetadataError("SOURCE_DISABLED", "the subscription pool is off, so its source is off");
    }
    return this.toPublicGroup(await this.fetchGroupSourceModels(group));
  }

  /** Read the model list of every enabled source. For the scheduler. One failing source does not stop the rest. */
  async refreshAllSourceModels(): Promise<{ refreshed: number; failed: number }> {
    const groups = await this.store.listInstanceUpstreamGroups(undefined, []);
    let refreshed = 0;
    let failed = 0;
    for (const group of groups) {
      // A passthrough group forwards the client credential, so it never has a model list to read.
      if (group.group_type !== "custom" || !group.source_name || group.mode === "custom_passthrough") continue;
      const open = group.mode === "subscription_pool" ? group.enabled : group.mode === "custom_unified" && group.source_enabled;
      if (!open) continue;
      try {
        const row = await this.fetchGroupSourceModels(group);
        if (row.source_models_error) failed += 1;
        else refreshed += 1;
      } catch (e) {
        failed += 1;
        this.logger.debug?.(`[model-source] refresh failed group=${group.group_id}: ${e instanceof Error ? e.name : "error"}`);
      }
    }
    return { refreshed, failed };
  }

  private readonly sourceModelFetches = new Map<string, Promise<InstanceUpstreamConfigEntity>>();

  /** One fetch per group at a time; a second caller waits for the first. */
  private fetchGroupSourceModels(group: InstanceUpstreamConfigEntity): Promise<InstanceUpstreamConfigEntity> {
    const running = this.sourceModelFetches.get(group.group_id);
    if (running) return running;
    const task = this.runSourceModelFetch(group).finally(() => this.sourceModelFetches.delete(group.group_id));
    this.sourceModelFetches.set(group.group_id, task);
    return task;
  }

  private async runSourceModelFetch(group: InstanceUpstreamConfigEntity): Promise<InstanceUpstreamConfigEntity> {
    const isPool = group.mode === "subscription_pool";
    let readings: SourceModelReading[] | null = null;
    let failure = "";
    try {
      readings = isPool
        ? await this.readPoolModels(group)
        : await fetchApiSourceModels(group, this.subscriptionPoolHooks.sourceFetch);
      if (readings.length === 0) throw new ModelCatalogError("provider returned an empty model list");
    } catch (e) {
      readings = null;
      failure = describeFetchError(e, [group.api_key]);
      this.logger.debug?.(`[model-source] fetch failed group=${group.group_id}: ${failure}`);
    }
    const now = new Date().toISOString();
    // Subscription models start on; models of an API-key source start off, also when they appear later.
    return this.store.updateGroupSourceModels(group.group_id, (current) => readings
      ? {
        // A pool lists exactly what its accounts can use now, so a model they lost leaves the catalog.
        source_models: mergeSourceModels(current.source_models, readings, isPool, now, isPool),
        source_models_fetched_at: now,
        source_models_error: null,
      }
      : { source_models_error: failure });
  }

  private async readPoolModels(group: InstanceUpstreamConfigEntity): Promise<SourceModelReading[]> {
    const stored = (await this.store.listSubscriptionAccounts())
      // Only shared accounts feed the catalog of the shared pool: a model list read with an owned account would
      // publish what that private plan can use to the whole Team.
      .filter((a) => a.group_id === group.group_id && a.enabled && a.status === "active" && a.owner_user_id === null);
    // A token that is about to expire is renewed first, so the call does not start with a 401.
    const accounts: SubscriptionAccountEntity[] = [];
    for (const account of stored) {
      let usable = account;
      if (account.refresh_fail_count === 0) {
        try {
          usable = (await this.runSubscriptionTokenRefresh(account.account_id, { ifExpiresWithinMs: 60_000 })).account;
        } catch {
          // The fetch below reports a refused token.
        }
      }
      accounts.push(usable);
    }
    const result = await fetchPoolSourceModels(accounts, {
      adapterFor: this.subscriptionPoolHooks.adapterFor,
      options: { codexClientVersion: this.subscriptionPoolHooks.codexClientVersion ?? DEFAULT_CODEX_CLIENT_VERSION },
      refreshAfterUnauthorized: async (account) => {
        const refreshed = await this.runSubscriptionTokenRefresh(account.account_id, { heldExpiresAt: account.token_expires_at });
        return refreshed.failed ? null : refreshed.account;
      },
      onAccountError: (accountId, error) => {
        this.logger.debug?.(`[model-source] account fetch failed account=${accountId} error=${error instanceof Error ? error.name : "error"}`);
      },
    });
    if (result.succeeded === 0) throw result.lastError;
    return result.models;
  }

  /** Tell the gateway a group became a source, so it reads the models without delaying the save. */
  private notifySourceAttached(before: InstanceUpstreamConfigEntity | null | undefined, row: InstanceUpstreamConfigEntity): void {
    if (!row.source_name || before?.source_name) return;
    try {
      this.subscriptionPoolHooks.onSourceAttached?.(row.group_id);
    } catch (e) {
      this.logger.debug?.(`[model-source] attach hook failed group=${row.group_id}: ${e instanceof Error ? e.name : "error"}`);
    }
  }

  private async requireSourceGroup(groupId: string): Promise<InstanceUpstreamConfigEntity> {
    const group = await this.store.getInstanceUpstreamGroup(groupId);
    if (!group || group.group_type === "extraction") {
      throw new MetadataError("GROUP_NOT_FOUND", `group not found: ${groupId}`);
    }
    if (group.group_type !== "custom" || group.mode === "custom_passthrough") {
      throw new MetadataError(
        "SOURCE_MODE_NOT_ALLOWED",
        "a custom_passthrough group forwards the client credential and cannot be a model source",
      );
    }
    if (!group.source_name) {
      throw new MetadataError("SOURCE_NOT_CONFIGURED", "the group has no source name yet");
    }
    return group;
  }

  // ── 内部工具 ─────────────────────────────────────────────

  /** A subscription pool belongs to a team. The generic group calls never create, change or delete one. */
  private assertNotPoolGroup(mode: UpstreamMode): void {
    if (mode === "subscription_pool") {
      throw new MetadataError("POOL_GROUP_TEAM_SCOPED", "a subscription pool belongs to a team; change it with the subscription-pool calls");
    }
  }

  private assertGroupName(name: string): void {
    const trimmed = (name ?? "").trim();
    if (!trimmed) {
      throw new MetadataError("MISSING_GROUP_NAME", "group name is required");
    }
    if (trimmed.length > MetadataService.NAME_MAX_LEN) {
      throw new MetadataError(
        "MISSING_GROUP_NAME",
        `group name exceeds ${MetadataService.NAME_MAX_LEN} chars`,
      );
    }
    if (MetadataService.NAME_INVALID_RE.test(trimmed)) {
      throw new MetadataError(
        "MISSING_GROUP_NAME",
        "group name contains invalid characters (newline / quotes / angle brackets / slashes)",
      );
    }
  }

  private assertAgents(agents: string[], supported: SupportedAgent[], groupType: GroupType, isSource = false): void {
    if (groupType === "custom" && agents.length === 0 && !isSource) {
      throw new MetadataError("INVALID_AGENTS", "custom group must have at least 1 agent");
    }
    if (supported.length === 0) return; // 无 supported 列表时跳过枚举校验(仅 boot-time 极端情况)
    const supportedSet = new Set(supported.map((a) => a.agent_source));
    const unknown = agents.filter((a) => !supportedSet.has(a));
    if (unknown.length > 0) {
      throw new MetadataError(
        "INVALID_AGENTS",
        `unknown agents: ${unknown.join(",")}`,
        { unknown_agents: unknown },
      );
    }
  }

  private assertModeForGroupType(gt: GroupType, mode: UpstreamMode): void {
    if (gt === "custom" && mode === "official") {
      throw new MetadataError(
        "INVALID_MODE_FOR_GROUP_TYPE",
        "custom group cannot use official mode",
      );
    }
    if (gt === "default" && mode !== "official") {
      throw new MetadataError(
        "INVALID_MODE_FOR_GROUP_TYPE",
        "default group must use official mode",
      );
    }
    if (gt === "extraction" && mode !== "custom_unified") {
      throw new MetadataError(
        "INVALID_MODE_FOR_GROUP_TYPE",
        "extraction row must use custom_unified mode",
      );
    }
  }

  private toPublicGroup(row: InstanceUpstreamConfigEntity): Record<string, unknown> {
    return {
      group_id: row.group_id,
      group_type: row.group_type,
      name: row.name,
      agents: row.agents,
      enabled: row.enabled,
      mode: row.mode,
      base_url: row.base_url,
      api_key_configured: Boolean(row.api_key),
      model_id: row.model_id,
      description: row.description,
      source_name: row.source_name,
      source_provider: row.source_provider,
      source_formats: row.source_formats,
      source_agents: row.source_agents,
      source_enabled: row.source_enabled,
      source_models: row.source_models,
      source_models_fetched_at: row.source_models_fetched_at,
      source_models_error: row.source_models_error,
      team_id: row.team_id,
      version: row.version,
      updated_at: row.updated_at,
    };
  }

  private toPublicEmbedding(row: InstanceUpstreamConfigEntity): Record<string, unknown> {
    return {
      configured: true,
      enabled: row.enabled,
      provider: row.source_provider || "openai",
      endpoint: row.base_url,
      model: row.model_id,
      dimensions: row.embedding_dimensions,
      api_key_configured: Boolean(row.api_key),
      available_providers: ["openai"],
      version: row.version,
      updated_at: row.updated_at,
    };
  }

  private toPublicExtraction(row: InstanceUpstreamConfigEntity): Record<string, unknown> {
    return {
      configured: true,
      enabled: row.enabled,
      base_url: row.base_url,
      api_key_masked: row.api_key ? maskKeyValue(row.api_key) : "",
      model_id: row.model_id,
      description: row.description,
      version: row.version,
      updated_at: row.updated_at,
    };
  }

  private translateUpstreamConflict(e: unknown): MetadataError {
    if (e instanceof InstanceUpstreamWriteConflictError) {
      const codeMap: Record<string, string> = {
        agents_overlap: "AGENTS_OVERLAP",
        name_duplicate: "DUPLICATE_GROUP_NAME",
        group_not_found: "GROUP_NOT_FOUND",
        group_type_mismatch: "GROUP_TYPE_MISMATCH",
        version_mismatch: "WRITE_CONFLICT",
        default_already_exists: "CANNOT_CREATE_DEFAULT",
        extraction_already_exists: "EXTRACTION_ALREADY_CONFIGURED",
        embedding_already_exists: "EMBEDDING_ALREADY_CONFIGURED",
        decision_already_exists: "DECISION_PROVIDER_ALREADY_CONFIGURED",
        source_name_duplicate: "SOURCE_NAME_TAKEN",
      };
      const mapped = codeMap[e.reason] ?? e.reason;
      return new MetadataError(mapped, e.message, e.detail);
    }
    if (e instanceof MetadataError) return e;
    // 未知错误:包装抛出
    return new MetadataError("internal_error", e instanceof Error ? e.message : String(e));
  }
}

/**
 * /skill/* HTTP handlers — v3 (migrated from v2, 2026-06-17).
 *
 * 设计文档对应：docs/design/2026-06-17-skill-redesign-v2.md §3.5 / §3.6。
 *
 * 错误码映射（核心层 SkillCoreError → HTTP envelope code）：
 *   INVALID_FRONTMATTER       → 40001  (frontmatter.name 与 body/head 不一致)
 *   INVALID_PATH              → 40001
 *   SKILL_NOT_OWNER           → 40301
 *   SKILL_TEAM_MISMATCH       → 40302
 *   SKILL_NOT_FOUND           → 40401
 *   SKILL_VERSION_STALE       → 40901
 *   RESOURCE_TOO_LARGE        → 41301
 *   SKILL_NAME_DUPLICATE      → 42201
 *   SKILL_PATCH_NOT_UNIQUE    → 42202
 *   SKILL_FRONTMATTER_INVALID → 42203  (frontmatter parse / 长度 / regex)
 *   SKILL_NAME_SCOPE_CONFLICT → 42204  (name used by a skill of another scope or project)
 *   SKILL_PROJECT_REQUIRED    → 42205  (project skill without valid project_hash; extracted skill without project in code mode)
 *   SKILL_CHANGE_INVALID      → 40001  (missing reason / summary, rollback to head, ...)
 *   SKILL_PROPOSAL_NOT_FOUND  → 40401
 *   SKILL_PROPOSAL_STATE_INVALID → 40902 (proposal already decided)
 *   STORAGE_NOT_FOUND         → 50301  (版本目录被 GC)
 *   QUEUE_UNAVAILABLE         → 50301  (extract 时队列未就绪)
 *   LLM_UNAVAILABLE           → 50302  (LLM 不可用)
 *   其他                       → 50001
 *
 * Team catalog routes add `data.error_code` (stable string) to a refusal:
 *   TEAM_CATALOG_ADMIN_REQUIRED        → 40301 (upsert for every caller, because direct writes are closed;
 *                                               delete, request approve/reject/review by a non-admin;
 *                                               a member can use team-catalog/request/submit instead)
 *   TEAM_CATALOG_MEMBER_REQUIRED       → 40301 (request submit/submit-changes/upload-part/list by a non-member)
 *   TEAM_CATALOG_REQUEST_FORBIDDEN     → 40301 (request get/withdraw by someone who is not the submitter or an admin,
 *                                               or whose active membership of the request's team ended)
 *   (history/list and history/get answer a non-member with the same 40301 as get; an unknown version is 40401)
 *   TEAM_CATALOG_REQUEST_NOT_FOUND     → 40401
 *   TEAM_CATALOG_REQUEST_LIMIT         → 42901 (submitter has the maximum of pending requests in the team; data.limit)
 *   TEAM_CATALOG_REQUEST_NOT_PENDING   → 40902 (data.request = current state)
 *   TEAM_CATALOG_REQUEST_STALE         → 40901 (request base_version is not the stored version; data.current_version;
 *                                               on approve also data.request, now stale)
 *   TEAM_CATALOG_UPLOAD_PARTS_MISSING  → 40901 (submit with zip_upload; data.missing = indexes to send,
 *                                               or data.restart = send the whole upload again)
 */

import { randomUUID } from "node:crypto";

import { ZodError } from "zod";

import { errorEnvelope, successEnvelope } from "./v2-router.js";
import {
  createRequestSchema,
  updateRequestSchema,
  patchRequestSchema,
  deleteRequestSchema,
  getRequestSchema,
  getByNameRequestSchema,
  listRequestSchema,
  searchRequestSchema,
  versionsRequestSchema,
  filesWriteRequestSchema,
  filesRemoveRequestSchema,
  filesReadRequestSchema,
  listingRequestSchema,
  extractRequestSchema,
  resolveRequestProject,
  exportRequestSchema,
  conversationAddRequestSchema,
  forceArchiveRequestSchema,
  rollbackRequestSchema,
  promoteRequestSchema,
  versionsDiffRequestSchema,
  proposalsListRequestSchema,
  proposalDecisionRequestSchema,
  localInventoryReplaceSchema,
  localInventoryListSchema,
  teamCatalogDeleteSchema,
  teamCatalogListSchema,
  teamCatalogGetSchema,
  teamCatalogHistoryListSchema,
  teamCatalogHistoryGetSchema,
  teamCatalogRequestSubmitSchema,
  teamCatalogRequestSubmitChangesSchema,
  teamCatalogRequestUploadPartSchema,
  teamCatalogRequestListSchema,
  teamCatalogRequestIdBodySchema,
  teamCatalogRequestRejectSchema,
  teamSkillsListSchema,
  skillCopyRequestSchema,
  skillCopyListSchema,
  skillCopySendSchema,
  skillCopyGetSchema,
  skillCopyCloseSchema,
  usageRecordSchema,
  usageListSchema,
} from "./skill-schemas.js";
import type { ApiResponseEnvelope, V2AuthContext } from "./v2-schemas.js";
import { authenticateV3 } from "../metadata/router/auth.js";
import { SkillCopyError, groupTeamSkills, type SkillCopyRecord } from "../core/skill/skill-copy.js";
import { SkillApprovalRequiredError, SkillCoreError, type SkillCore } from "../core/skill/skill-core.js";
import { SkillSyncError, type SyncedCopyAssets } from "../core/skill/skill-sync.js";
import { SkillResourceError } from "../core/skill/skill-resource-store.js";
import { TeamCatalogError, type TeamCatalogVersionSummary } from "../core/skill/team-catalog.js";
import type { SkillChangeProposal } from "../core/skill/skill-proposal-types.js";
import type { SkillExtractor } from "../core/skill/skill-extractor.js";
import type { Logger } from "../core/types.js";
import { SYNCED_ORIGIN, type Skill, type ResolvedSkillConfig } from "../core/skill/types.js";
import { isVisibleToProject, listVisibleSkills, searchVisibleSkills } from "../core/skill/skill-project-view.js";
import { DEFAULT_COMPRESS_OPTIONS } from "../core/skill/conversation-add/message-compressor.js";
import { DEFAULT_OVERSIZE_OPTIONS } from "../core/skill/conversation-add/oversize-strategy.js";
import { prepareArchivePayload } from "../core/skill/conversation-add/prepare-archive.js";
import { stampProject } from "../core/skill/conversation-add/add-handler.js";
import type { MemoryPromptMode } from "../config.js";
import type { CompressibleMessage } from "../core/skill/conversation-add/message-compressor.js";
import { trace } from "../core/report/trace.js";
import { metricProducer } from "../core/report/kafka-metric-producer.js";
import { obsLogger } from "../core/report/obs-logger.js";

const TAG = "[skill-handlers]";

// [obs] 观测埋点全部走 obsLogger 底座（`src/core/report/obs-logger.ts`）；
// 事件名 `skill.<xxx>.done` / `skill.<xxx>.<phase>` 直接字面量写，字段直接
// inline 字典。undefined 值直接传，不加过滤 —— 跟仓库其他模块（e.g.
// core/report/traced-task-executor.ts）保持完全一致。降级由 obsLogger 内
// 部 try/catch 提供，业务代码不加额外防御。

// ═════════════════════════════════════════════════════════════════════
//  Deps
// ═════════════════════════════════════════════════════════════════════

export interface SkillRouterDeps {
  getSkillCore: () => SkillCore | undefined;
  /** Optional. 抽取器实例（供 worker 内部驱动）。 */
  getSkillExtractor?: () => SkillExtractor | undefined;
  /** Optional. 已解析的 skill 配置；handleListing 用 searchTopK 限制注入条目数。 */
  getResolvedSkillConfig?: () => ResolvedSkillConfig | undefined;
  /**
   * Prompt mode of the instance. In `code` mode a session import must name a
   * project. Absent means `chat`, which keeps the earlier behavior.
   */
  getPromptMode?: () => MemoryPromptMode;
  logger: Logger;
  /**
   * Service mode: resolve per-instance SkillCore (TcvdbSkillStore + COS).
   * When provided, takes precedence over getSkillCore() for /v3/skill/* requests
   * that carry x-tdai-service-id.
   */
  resolveSkillCore?: (instanceId: string) => Promise<SkillCore | undefined>;
  /** Quota manager for skill count limit checks (like memory's checkMemoryQuota). */
  quotaManager?: import("../core/quota/quota-manager.js").QuotaManager;
  /**
   * Service mode: build a SkillExtractor for a given SkillCore.
   * 传入 per-instance SkillCore（TCVDB + COS）+ 当次请求的 instanceId，返回 extractor。
   * 用于 service 模式下 /v3/skill/extract 的同步抽取，替代 standalone 的队列异步模式。
   *
   * `instanceId` 会传给 `resolveStandaloneLlmForRuntime` 以拼出
   * `${baseUrl}/proxy/<instanceId>/v1` —— 缺少它会导致 `provider=proxy`
   * 场景下 skill extractor 直接打错 upstream URL。
   */
  buildSkillExtractor?: (
    core: SkillCore,
    instanceId: string,
  ) => SkillExtractor | Promise<SkillExtractor>;
  /**
   * 拿到 (per instance) 的 MetadataService。用于 handleCreate 成功后自动登记
   * skill 资产（asset_id === skill_id）并绑定到 owner agent 的 fixed-asset。
   *
   * standalone 模式下 SkillCore 是 TdaiCore 全局构造的（不带钩子），所以由 handler
   * 层做这个登记；service 模式下 buildSkillCore 里的 onSkillCreated 钩子会做同样的
   * 事（幂等，重复调用无副作用）。两条路径都覆盖，保证前端管控页永远能看到 skill。
   *
   * 语义与 v2-router 里 handleConversationAdd 用同一 dep 自动登记 chat_memory 资产
   * 一致（详见 v2-router.ts:648 及 metadata-service.ts:ensureSkillAsset）。
   */
  getMetadataService?: (instanceId: string) => Promise<import("../metadata/service/metadata-service.js").MetadataService>;
  /**
   * `POST /v3/skill/conversation/add` + `POST /v3/skill/extract`
   * 共用的 wired 结果提供者。返回一整套 { handler, trigger, buffer, ... }：
   *   - handleConversationAdd 用 .handler
   *   - handleExtract 用 .trigger
   *
   * Service 模式下每租户各持一份；standalone 模式返回单例。由 wiring 层
   * (server.ts) 按 auth.serviceId 缓存 + resolve。
   */
  resolveConversationAdd?: (instanceId: string) => Promise<
    import("../core/skill/conversation-add/wire.js").WiredConversationAddHandler | undefined
  >;
  /**
   * Optional. False when skill extraction is off (`skill.extraction.enabled`
   * not true). Then conversation-add answers "skipped" and buffers nothing:
   * no worker consumes the queue, so an archived task would never be
   * processed. Absent means on (earlier behavior).
   */
  isSkillExtractionEnabled?: () => boolean;
  /**
   * 可选. Analytics ClickHouse 只读客户端 (跟 /v3/analytics/* 复用同一 lazy singleton)。
   * 用于 `handleListing` 的 `mode='activity'` 分支读 `skill_usage_logs` 计算 MRR。
   *
   * 未提供 / 返回 null → activity 模式直接 fallback 到原 BM25/full 逻辑, 主链路无感知。
   *
   * 设计: docs/design/2026-09-09-skill-usage-telemetry-and-default-task-recall.md
   */
  getAnalyticsChClient?: () => Promise<
    import("./analytics/analytics-ch-client.js").AnalyticsChClient | null
  >;
  /** Optional. Whether the member's plugin on this machine holds the device channel. Absent means offline. */
  isMachineOnline?: (userId: string, machineId: string) => boolean;
  /** Optional. The machine names of one user by machine id. Empty for an instance that has no device logins. */
  listMachineNames?: (instanceId: string, userId: string) => ReadonlyMap<string, string>;
  /** Optional. Tells that machine to read its skill copies again. */
  nudgeMachine?: (userId: string, machineId: string) => void;
}

// ═════════════════════════════════════════════════════════════════════
//  错误映射
// ═════════════════════════════════════════════════════════════════════

const ERROR_CODE_MAP: Record<string, number> = {
  INVALID_FRONTMATTER: 40001,
  INVALID_PATH: 40001,
  SKILL_NOT_OWNER: 40301,
  SKILL_TEAM_MISMATCH: 40302,
  SKILL_NOT_FOUND: 40401,
  SKILL_VERSION_STALE: 40901,
  RESOURCE_TOO_LARGE: 41301,
  SKILL_NAME_DUPLICATE: 42201,
  SKILL_PATCH_NOT_UNIQUE: 42202,
  SKILL_FRONTMATTER_INVALID: 42203,
  SKILL_NAME_SCOPE_CONFLICT: 42204,
  SKILL_PROJECT_REQUIRED: 42205,
  SKILL_CHANGE_INVALID: 40001,
  SKILL_PROPOSAL_NOT_FOUND: 40401,
  SKILL_PROPOSAL_STATE_INVALID: 40902,
  SKILL_FILTER_UNSUPPORTED: 501,
  STORAGE_NOT_FOUND: 50301,
  LLM_UNAVAILABLE: 50302,
  SKILL_COS_REQUIRED: 50303,
  SKILL_ID_COLLISION: 50304,
  SKILL_VERSION_EXPIRED: 41002,
  SKILL_EXPORT_TOO_LARGE: 41301,
};

function mapCoreError(e: unknown, requestId: string, deps?: SkillRouterDeps, meta?: Record<string, unknown>): ApiResponseEnvelope {
  // A change that waits for approval is not a failure: the request was valid
  // and a proposal exists. Answer with success and say that nothing was applied.
  if (e instanceof SkillApprovalRequiredError) {
    return successEnvelope(
      { applied: false, skill_id: e.proposal.skill_id, proposal: toProposalView(e.proposal) },
      requestId,
    );
  }
  if (e instanceof SkillCoreError) {
    const code = ERROR_CODE_MAP[e.code] ?? 50001;

    // 版本冲突时记录 warn 日志，便于后续统计冲突频率
    if (e.code === "SKILL_VERSION_STALE" && deps) {
      deps.logger.warn(
        `${TAG} version_conflict requestId=${requestId} skill_id=${meta?.skill_id ?? "?"} ` +
        `expected_version=${meta?.expected_version ?? "?"} detail="${e.message}"`,
      );
    }

    // 版本冲突 409 响应里额外带上 current_version，方便调用方重试
    if (e.code === "SKILL_VERSION_STALE") {
      const match = e.message?.match(/head is (\d+)/);
      const currentVersion = match ? Number(match[1]) : undefined;
      return errorEnvelope(code, e.message, requestId, { current_version: currentVersion });
    }

    // 版本过期 410 响应里额外带上 latest_version，方便调用方升级
    if (e.code === "SKILL_VERSION_EXPIRED") {
      const match = e.message?.match(/latest version v(\d+)/);
      const latestVersion = match ? Number(match[1]) : undefined;
      return errorEnvelope(code, e.message, requestId, { latest_version: latestVersion });
    }

    return errorEnvelope(code, e.message, requestId);
  }
  return errorEnvelope(50001, (e as Error).message ?? "internal error", requestId);
}

/**
 * Log the failure of a write handler. A change that became a proposal is an
 * expected outcome, so it is logged at info level, not as an error.
 */
function logWriteFailure(event: string, fields: Record<string, unknown>, e: unknown): void {
  if (e instanceof SkillApprovalRequiredError) {
    obsLogger.info(event, { ...fields, code: 0, applied: false, proposal_id: e.proposal.proposal_id });
    return;
  }
  obsLogger.error(event, fields, e instanceof Error ? e : undefined);
}

export function formatZodErr(err: ZodError): string {
  return err.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
}

// ═════════════════════════════════════════════════════════════════════
//  Read rule of a synced copy
// ═════════════════════════════════════════════════════════════════════

/**
 * True when the request may not see the skill: the skill is a synced copy, and the `user_key` of the body is not
 * that of its owner or of a current admin of its team. Every current member of the team reads a shared copy, but
 * with `forProposals` only an admin passes there: no person owns a third-party skill, and a suggestion stays for an
 * admin. The `user_id` of a body is a claim of the client, so it gives no access. The request of an ordinary skill
 * is not looked at.
 */
async function isCopyClosedTo(
  core: Pick<SkillCore, "syncedCopyTeam">,
  skillId: string,
  body: unknown,
  auth: V2AuthContext,
  deps: SkillRouterDeps,
  requestId: string,
  forProposals = false,
): Promise<boolean> {
  const teamId = await core.syncedCopyTeam(skillId);
  if (teamId === null) return false;
  const userKey = (body as { user_key?: unknown }).user_key;
  if (typeof userKey !== "string" || !userKey) return true;
  const caller = await resolveCatalogUser(userKey, auth, deps, requestId);
  if (!caller.ok) return true;
  const member = await caller.meta.getTeamMember(teamId, caller.userId);
  if (member?.status !== "active") return true;
  if (member.role === "admin") return false;
  const asset = await caller.meta.getAssetById(skillId);
  if (asset?.visibility === "team") return forProposals;
  return asset?.owner_user_id !== caller.userId;
}

// ═════════════════════════════════════════════════════════════════════
//  共享前置
// ═════════════════════════════════════════════════════════════════════

/**
 * 统一前置校验：优先通过 resolveSkillCore(auth.serviceId) 获取
 * per-instance SkillCore（TCVDB + COS），fallback 到 getSkillCore()（standalone）。
 *
 * 修复 (2026-07-04)：service 模式下 read handlers 之前只用 getSkillCore()（standalone
 * SQLite），导致写入 per-instance TCVDB 后读却查空 SQLite。现在读/写路径对齐同一套
 * store 解析逻辑。
 *
 * A request that names a synced copy that is closed to it goes on with an id that names nothing, so each route
 * gives its own answer for an unknown id.
 */
async function precheck<T>(
  schema: { safeParse(b: unknown): { success: true; data: T } | { success: false; error: ZodError } },
  body: unknown,
  auth: V2AuthContext,
  deps: SkillRouterDeps,
  requestId: string,
  /** The route filters its rows itself: a list of a closed skill is empty, not refused. */
  filtersRows = false,
): Promise<{ ok: true; core: SkillCore; data: T } | { ok: false; envelope: ApiResponseEnvelope }> {
  let core: SkillCore | undefined;
  if (deps.resolveSkillCore) {
    core = await deps.resolveSkillCore(auth.serviceId);
  }
  if (!core) {
    core = deps.getSkillCore();
  }
  if (!core) return { ok: false, envelope: errorEnvelope(404, "Skill module not enabled", requestId) };
  const parsed = schema.safeParse(body);
  if (!parsed.success) return { ok: false, envelope: errorEnvelope(40001, formatZodErr(parsed.error), requestId) };
  const { skill_id } = parsed.data as { skill_id?: string };
  if (skill_id !== undefined && !filtersRows) {
    try {
      if (await isCopyClosedTo(core, skill_id, body, auth, deps, requestId)) {
        obsLogger.warn("skill.precheck.closed_copy", { req_id: requestId, skill_id });
        return { ok: true, core, data: { ...parsed.data, skill_id: "" } };
      }
    } catch (e) {
      return { ok: false, envelope: mapCoreError(e, requestId) };
    }
  }
  return { ok: true, core, data: parsed.data };
}

/**
 * 写路径的 precheck：与 precheck 逻辑完全一致，只是名字更明确表达"写入语义"。
 * 保留以维持既有 handler 命名一致性；两者可以合并，但先保持向后兼容。
 */
const precheckWrite = precheck;

// 把 Skill 行形成 SkillSummary 形态（不带 content；带 manifest 当 detail 时再加）
// 字段对齐设计文档 §3.4 SkillSummary。
/** 反序列化 skill.metadata_json 到 metadata 对象；无效 JSON 返回 undefined。 */
/**
 * Project view of a read request. `undefined` means no filtering (Hub, Panel and
 * old proxies). A `null` hash means a session without a project: global skills only.
 */
type ReadView = { hash: string | null };

function readView(d: { project_hash?: string; scope_filter?: "global_only" }): ReadView | undefined {
  if (d.project_hash) return { hash: d.project_hash };
  if (d.scope_filter === "global_only") return { hash: null };
  return undefined;
}

/**
 * The requested view is echoed so a proxy can detect an old Core that ignored it
 * and returned every skill: `project_hash` for a project view, `scope_filter`
 * for a global-only view.
 */
function viewEcho(d: { project_hash?: string; scope_filter?: "global_only" }): { project_hash?: string; scope_filter?: "global_only" } {
  if (d.project_hash) return { project_hash: d.project_hash };
  return d.scope_filter ? { scope_filter: d.scope_filter } : {};
}

function hiddenByView(view: ReadView | undefined, s: Pick<Skill, "scope" | "project_hash">): boolean {
  return view !== undefined && !isVisibleToProject(s, view.hash);
}

/**
 * Refuses a skill hidden by the request view, the same way as a missing skill.
 * Returns the 40401 envelope, or null when the skill is visible or no view was sent.
 */
async function refuseHidden(
  core: SkillCore,
  data: { project_hash?: string; scope_filter?: "global_only"; user_id?: string; team_id?: string; agent_id?: string; skill_id: string },
  requestId: string,
  event: string,
  t0: number,
): Promise<ApiResponseEnvelope | null> {
  const view = readView(data);
  if (!view) return null;
  const head = await core.get({
    user_id: data.user_id, team_id: data.team_id, agent_id: data.agent_id,
    skill_id: data.skill_id, include_content: false, include_manifest: false,
  });
  if (!hiddenByView(view, head)) return null;
  obsLogger.warn(event, { req_id: requestId, code: 40401, dur_ms: Date.now() - t0, skill_id: data.skill_id, reason: "hidden_by_view" });
  return errorEnvelope(40401, `SKILL_NOT_FOUND: ${data.skill_id}`, requestId);
}

function parseMetadata(s: Skill): Record<string, unknown> | undefined {
  const raw = s.metadata_json;
  if (!raw || raw === "{}" || raw === "") return undefined;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

function toSummary(s: Skill) {
  const metadata = parseMetadata(s);
  return {
    skill_id: s.skill_id,
    name: s.name,
    description: s.description,
    version: s.version,
    is_head: s.is_head,
    status: s.status,
    owner_user_id: s.user_id,
    owner_agent_id: s.owner_agent_id,
    team_id: s.team_id,
    task_id: s.task_id,
    created_at_ms: s.created_at_ms,
    updated_at_ms: s.updated_at_ms,
    // Scope and audit fields (additive). Rows written before they existed read
    // as global / extracted with an empty trail; `change_source` is null then.
    scope: s.scope,
    project_key: s.project_key,
    project_hash: s.project_hash,
    project_name: s.project_name,
    origin: s.origin,
    source_session_id: s.source_session_id,
    change_source: s.change_source || null,
    change_reason: s.change_reason,
    change_summary: s.change_summary,
    approved_by: s.approved_by,
    approved_at_ms: s.approved_at_ms,
    base_version: s.base_version,
    proposal_id: s.proposal_id,
    ...(metadata ? { metadata } : {}),
  };
}

function toProposalView(p: SkillChangeProposal) {
  return { ...p };
}

// ═════════════════════════════════════════════════════════════════════
//  Handlers
// ═════════════════════════════════════════════════════════════════════

async function isSyncedCopy(core: SkillCore, skillId: string): Promise<boolean> {
  try {
    return (await core.get({ skill_id: skillId })).origin === SYNCED_ORIGIN;
  } catch (e) {
    if ((e as { code?: string }).code === "SKILL_NOT_FOUND") return false;
    throw e;
  }
}

export async function handleCreate(body: unknown, auth: V2AuthContext, requestId: string, deps: SkillRouterDeps): Promise<ApiResponseEnvelope> {
  const t0 = Date.now();
  const pre = await precheckWrite(createRequestSchema, body, auth, deps, requestId);
  if (!pre.ok) { obsLogger.warn("skill.handleCreate.done", { req_id: requestId, code: pre.envelope.code, dur_ms: Date.now() - t0, reason: "precheck" }); return pre.envelope; }

  // Quota check (like memory's checkMemoryQuota)
  if (deps.quotaManager) {
    const check = await deps.quotaManager.checkMemoryQuota(auth.serviceId, 1);
    if (!check.allowed) {
      obsLogger.warn("skill.handleCreate.done", { req_id: requestId, code: 4291, dur_ms: Date.now() - t0, reason: "quota", current: check.current, limit: check.limit });
      return errorEnvelope(4291, `Memory limit exceeded (current=${check.current}, limit=${check.limit})`, requestId);
    }
  }

  try {
    // A synced copy stays out of selection, and a fork would put its content in an agent.
    const forkedFrom = pre.data.metadata?.forked_from?.skill_id;
    if (typeof forkedFrom === "string" && (await isSyncedCopy(pre.core, forkedFrom))) {
      obsLogger.warn("skill.handleCreate.done", { req_id: requestId, code: 40001, dur_ms: Date.now() - t0, reason: "forked_synced_copy" });
      return errorEnvelope(40001, "a synced copy cannot be forked", requestId, { error_code: "SKILL_SYNC_COPY_NOT_FORKABLE" });
    }
    const r = await pre.core.create(pre.data);
    try { trace.report("skill.create", { skill_id: r.skill_id, team_id: r.team_id, agent_id: r.owner_agent_id, name: r.name }); } catch { /* noop */ }

    // ── 自动登记 skill 资产（asset_id === skill_id）+ 绑定到 owner agent 的 fixed-asset ──
    //
    // 为什么要在这里做：
    //   - standalone 模式下 SkillCore 由 TdaiCore 全局构造（无 onSkillCreated 钩子）；
    //   - 若不在这里补登记，asset/list-accessible / acl/* 等元数据层接口就查不到这个 skill，
    //     前端管控页的"团队资产 / 授权"链路完全断开。
    //
    // 与 service 模式的关系：
    //   - service 模式下 gateway 用 buildSkillCore 构造 per-instance SkillCore 时挂了同名钩子，
    //     两条路径都调 `metaSvc.ensureSkillAsset({ skill_id, team_id, agent_id, name })`，
    //     该方法在 metadata-service.ts 内已实现幂等（LRU + 主键去重），重复调用无副作用。
    //
    // 失败策略：
    //   - 抛出异常 → create 请求整体返回错误。避免出现"skill 落库但 asset 缺失"
    //     的静默不一致状态（用户会疑惑"我创建成功了但看不到"）。
    //   - 与 v2-router.ts handleConversationAdd 里 ensureChatMemoryAsset 的做法一致。
    if (deps.getMetadataService && r.team_id && r.owner_agent_id) {
      try {
        const metaSvc = await deps.getMetadataService(auth.serviceId);
        await metaSvc.ensureSkillAsset({
          skill_id: r.skill_id,
          team_id: r.team_id,
          agent_id: r.owner_agent_id,
          name: r.name,
          source_type: r.origin,
        });
      } catch (err) {
        deps.logger.error(
          `${TAG} ensureSkillAsset failed for ${r.skill_id}: ` +
            (err instanceof Error ? err.message : String(err)),
        );
        obsLogger.error("skill.handleCreate.done", { req_id: requestId, dur_ms: Date.now() - t0, skill_id: r.skill_id, phase: "ensureSkillAsset" }, err instanceof Error ? err : undefined);
        return mapCoreError(err, requestId, deps, { skill_id: r.skill_id });
      }
    }

    obsLogger.info("skill.handleCreate.done", { req_id: requestId, code: 0, dur_ms: Date.now() - t0, skill_id: r.skill_id, name: r.name, version: r.version });
    return successEnvelope(toSummary(r), requestId);
  } catch (e) { obsLogger.error("skill.handleCreate.done", { req_id: requestId, dur_ms: Date.now() - t0 }, e instanceof Error ? e : undefined); return mapCoreError(e, requestId); }
}

export async function handleUpdate(body: unknown, auth: V2AuthContext, requestId: string, deps: SkillRouterDeps): Promise<ApiResponseEnvelope> {
  const t0 = Date.now();
  const pre = await precheckWrite(updateRequestSchema, body, auth, deps, requestId);
  if (!pre.ok) { obsLogger.warn("skill.handleUpdate.done", { req_id: requestId, code: pre.envelope.code, dur_ms: Date.now() - t0, reason: "precheck" }); return pre.envelope; }

  if (deps.quotaManager) {
    const check = await deps.quotaManager.checkMemoryQuota(auth.serviceId, 1);
    if (!check.allowed) {
      obsLogger.warn("skill.handleUpdate.done", { req_id: requestId, code: 4291, dur_ms: Date.now() - t0, reason: "quota", current: check.current, limit: check.limit });
      return errorEnvelope(4291, `Memory limit exceeded (current=${check.current}, limit=${check.limit})`, requestId);
    }
  }

  try {
    const hidden = await refuseHidden(pre.core, pre.data, requestId, "skill.handleUpdate.done", t0);
    if (hidden) return hidden;
    const r = await pre.core.update(pre.data);
    try { trace.report("skill.update", { skill_id: r.skill_id, team_id: r.team_id, agent_id: r.owner_agent_id, name: r.name, version: r.version }); } catch { /* noop */ }
    obsLogger.info("skill.handleUpdate.done", { req_id: requestId, code: 0, dur_ms: Date.now() - t0, skill_id: r.skill_id, name: r.name, version: r.version });
    return successEnvelope(toSummary(r), requestId);
  } catch (e) {
    logWriteFailure("skill.handleUpdate.done", { req_id: requestId, dur_ms: Date.now() - t0, skill_id: pre.data.skill_id, expected_version: pre.data.expected_version }, e);
    return mapCoreError(e, requestId, deps, { skill_id: pre.data.skill_id, expected_version: pre.data.expected_version });
  }
}

export async function handlePatch(body: unknown, auth: V2AuthContext, requestId: string, deps: SkillRouterDeps): Promise<ApiResponseEnvelope> {
  const t0 = Date.now();
  const pre = await precheckWrite(patchRequestSchema, body, auth, deps, requestId);
  if (!pre.ok) { obsLogger.warn("skill.handlePatch.done", { req_id: requestId, code: pre.envelope.code, dur_ms: Date.now() - t0, reason: "precheck" }); return pre.envelope; }

  if (deps.quotaManager) {
    const check = await deps.quotaManager.checkMemoryQuota(auth.serviceId, 1);
    if (!check.allowed) {
      obsLogger.warn("skill.handlePatch.done", { req_id: requestId, code: 4291, dur_ms: Date.now() - t0, reason: "quota", current: check.current, limit: check.limit });
      return errorEnvelope(4291, `Memory limit exceeded (current=${check.current}, limit=${check.limit})`, requestId);
    }
  }

  try {
    const hidden = await refuseHidden(pre.core, pre.data, requestId, "skill.handlePatch.done", t0);
    if (hidden) return hidden;
    const r = await pre.core.patch(pre.data);
    try { trace.report("skill.patch", { skill_id: r.skill_id, team_id: r.team_id, agent_id: r.owner_agent_id, name: r.name, version: r.version }); } catch { /* noop */ }
    obsLogger.info("skill.handlePatch.done", { req_id: requestId, code: 0, dur_ms: Date.now() - t0, skill_id: r.skill_id, name: r.name, version: r.version });
    return successEnvelope(toSummary(r), requestId);
  } catch (e) {
    logWriteFailure("skill.handlePatch.done", { req_id: requestId, dur_ms: Date.now() - t0, skill_id: pre.data.skill_id, expected_version: pre.data.expected_version }, e);
    return mapCoreError(e, requestId, deps, { skill_id: pre.data.skill_id, expected_version: pre.data.expected_version });
  }
}

export async function handleDelete(body: unknown, _auth: V2AuthContext, requestId: string, deps: SkillRouterDeps): Promise<ApiResponseEnvelope> {
  const t0 = Date.now();
  const pre = await precheck(deleteRequestSchema, body, _auth, deps, requestId);
  if (!pre.ok) { obsLogger.warn("skill.handleDelete.done", { req_id: requestId, code: pre.envelope.code, dur_ms: Date.now() - t0, reason: "precheck" }); return pre.envelope; }
  try {
    const hidden = await refuseHidden(pre.core, pre.data, requestId, "skill.handleDelete.done", t0);
    if (hidden) return hidden;
    await pre.core.assertDeletableSkill(pre.data, async () =>
      deps.getMetadataService && syncedCopyAssets(await deps.getMetadataService(_auth.serviceId)));
    const r = await pre.core.delete(pre.data);

    // ── asset 物理删除兜底：DELETE meta_assets + 级联清 agent 绑定 / ACL ──
    //
    // 为什么在这里再做一次：
    //   - service 模式：buildSkillCore 里的 onSkillArchived 钩子已经调过一次；这里再
    //     调是幂等收敛（deleteAssets 对已不存在的 asset 视为成功，无副作用）。
    //   - standalone 模式：SkillCore 由 TdaiCore 全局构造，未注入钩子（避免耦合
    //     MetadataService 拉起时序）。handler 层这一次调用是唯一联动入口。
    //
    // 失败策略：fire-and-forget，warn 不回退 delete。二次 delete 会重触发 core 钩子
    // 与本次兜底，最终收敛。参考 handleCreate 里 ensureSkillAsset 的对称做法
    // （只是失败策略相反：create 严格失败，delete 宽松以保证 skill 侧一定成功）。
    let assetSynced = false;
    if (r.archived && deps.getMetadataService && pre.data.team_id) {
      try {
        const metaSvc = await deps.getMetadataService(_auth.serviceId);
        await metaSvc.deleteAssets([r.skill_id]);
        assetSynced = true;
      } catch (err) {
        deps.logger.warn(
          `${TAG} [skill-asset-sync] deleteAssets(archive) failed for ${r.skill_id}: ` +
            (err instanceof Error ? err.message : String(err)),
        );
      }
    }

    try {
      trace.report("skill.delete", {
        skill_id: r.skill_id,
        team_id: pre.data.team_id,
        agent_id: pre.data.agent_id,
        asset_synced: assetSynced,
      });
    } catch { /* noop */ }
    obsLogger.info("skill.handleDelete.done", { req_id: requestId, code: 0, dur_ms: Date.now() - t0, skill_id: r.skill_id, archived: r.archived, asset_synced: assetSynced });
    return successEnvelope(r, requestId);
  } catch (e) {
    obsLogger.error("skill.handleDelete.done", { req_id: requestId, dur_ms: Date.now() - t0, skill_id: pre.data.skill_id, expected_version: pre.data.expected_version }, e instanceof Error ? e : undefined);
    // The same error as the stop route gives for this copy.
    if (e instanceof SkillSyncError) return errorEnvelope(40001, e.message, requestId, { error_code: `SKILL_SYNC_${e.code}` });
    return mapCoreError(e, requestId, deps, { skill_id: pre.data.skill_id, expected_version: pre.data.expected_version });
  }
}

/**
 * `POST /v3/skill/get-by-name` —— (team_id, agent_id, skill_name) → skill 详情。
 *
 * 见 skill-schemas.ts 里 `getByNameRequestSchema` 的动机注释。实现路径:
 *   1) schema 已强制 team_id + agent_id + skill_name 必填
 *   2) 走 `SkillCore.list` 拿到 (team, agent, name_prefix=name) 的候选(1-2 条)
 *   3) 精确名字匹配一条,交给 `SkillCore.get(skill_id)` 复用 include_content /
 *      include_manifest / version 分支,保证与 /v3/skill/get 输出体一致
 *
 * 找不到 → 40401 SKILL_NOT_FOUND(与 get 对齐,agent 视角看不出"是没这名字
 * 还是没这 id",统一一种错误码)。
 */
export async function handleGetByName(body: unknown, _auth: V2AuthContext, requestId: string, deps: SkillRouterDeps): Promise<ApiResponseEnvelope> {
  const t0 = Date.now();
  const pre = await precheck(getByNameRequestSchema, body, _auth, deps, requestId);
  if (!pre.ok) { obsLogger.warn("skill.handleGetByName.done", { req_id: requestId, code: pre.envelope.code, dur_ms: Date.now() - t0, reason: "precheck" }); return pre.envelope; }
  try {
    // 用 name 当 prefix 拉 1-2 条候选(prefix LIKE 会命中同前缀的邻居,
    // 显式再 exact-match 一次;不用 limit=1 以便 exact 命中稳定)。
    const listed = await pre.core.list({
      team_id: pre.data.team_id,
      agent_id: pre.data.agent_id,
      filters: { name_prefix: pre.data.skill_name },
      pagination: { limit: 10 },
    });
    const view = readView(pre.data);
    const hit = listed.items.find((s) => s.name === pre.data.skill_name && !hiddenByView(view, s));
    if (!hit) {
      obsLogger.info("skill.handleGetByName.done", {
        req_id: requestId, code: 40401, dur_ms: Date.now() - t0,
        team_id: pre.data.team_id, agent_id: pre.data.agent_id, skill_name: pre.data.skill_name,
        reason: "not_found",
      });
      // 与 handleGet SKILL_NOT_FOUND 走同一路径:errorEnvelope(40401, ...)
      return errorEnvelope(40401, `SKILL_NOT_FOUND: no skill named "${pre.data.skill_name}" for agent ${pre.data.agent_id}`, requestId);
    }

    // 复用 handleGet 主体:构造 get input 走 core.get,保证行为完全一致
    // (含 version 分支、include_content / include_manifest 语义)。
    const row = await pre.core.get({
      user_id: pre.data.user_id,
      team_id: pre.data.team_id,
      agent_id: pre.data.agent_id,
      task_id: pre.data.task_id,
      skill_id: hit.skill_id,
      version: pre.data.version,
      include_content: pre.data.include_content,
      include_manifest: pre.data.include_manifest,
    });
    const includeContent = pre.data.include_content ?? true;
    const includeManifest = pre.data.include_manifest ?? true;
    const data = {
      ...toSummary(row),
      ...(row.content_hash ? { content_hash: row.content_hash } : {}),
      ...(row.storage_dir ? { storage_dir: row.storage_dir } : {}),
      ...(includeContent ? { content: row.content } : {}),
      ...(includeManifest ? { manifest: row.manifest } : {}),
    };
    obsLogger.info("skill.handleGetByName.done", {
      req_id: requestId, code: 0, dur_ms: Date.now() - t0,
      skill_id: row.skill_id, version: row.version,
      content_len: row.content?.length ?? 0,
      manifest_n: row.manifest?.length ?? 0,
    });
    return successEnvelope(data, requestId);
  } catch (e) {
    obsLogger.error("skill.handleGetByName.done", {
      req_id: requestId, dur_ms: Date.now() - t0,
      skill_name: pre.data.skill_name,
    }, e instanceof Error ? e : undefined);
    return mapCoreError(e, requestId);
  }
}

export async function handleGet(body: unknown, _auth: V2AuthContext, requestId: string, deps: SkillRouterDeps): Promise<ApiResponseEnvelope> {
  const t0 = Date.now();
  const pre = await precheck(getRequestSchema, body, _auth, deps, requestId);
  if (!pre.ok) { obsLogger.warn("skill.handleGet.done", { req_id: requestId, code: pre.envelope.code, dur_ms: Date.now() - t0, reason: "precheck" }); return pre.envelope; }
  try {
    const row = await pre.core.get(pre.data);
    // A skill of another project reads as missing, the same as an unknown id.
    if (hiddenByView(readView(pre.data), row)) {
      obsLogger.info("skill.handleGet.done", { req_id: requestId, code: 40401, dur_ms: Date.now() - t0, skill_id: pre.data.skill_id, reason: "hidden_by_view" });
      return errorEnvelope(40401, `SKILL_NOT_FOUND: ${pre.data.skill_id}`, requestId);
    }
    const includeContent = pre.data.include_content ?? true;
    const includeManifest = pre.data.include_manifest ?? true;
    // Detail view 额外附上 content_hash / storage_dir（summary 没输出这些）。
    // 参考 docs/design/2026-06-17-skill-redesign-v2.md §3.4 SkillDetail 字段。
    const data = {
      ...toSummary(row),
      ...(row.content_hash ? { content_hash: row.content_hash } : {}),
      ...(row.storage_dir ? { storage_dir: row.storage_dir } : {}),
      ...(includeContent ? { content: row.content } : {}),
      ...(includeManifest ? { manifest: row.manifest } : {}),
    };
    obsLogger.info("skill.handleGet.done", { req_id: requestId, code: 0, dur_ms: Date.now() - t0, skill_id: row.skill_id,
      version: row.version,
      content_len: row.content?.length ?? 0,
      manifest_n: row.manifest?.length ?? 0, });
    return successEnvelope(data, requestId);
  } catch (e) { obsLogger.error("skill.handleGet.done", { req_id: requestId, dur_ms: Date.now() - t0, skill_id: pre.data.skill_id }, e instanceof Error ? e : undefined); return mapCoreError(e, requestId); }
}

export async function handleList(body: unknown, _auth: V2AuthContext, requestId: string, deps: SkillRouterDeps): Promise<ApiResponseEnvelope> {
  const t0 = Date.now();
  const pre = await precheck(listRequestSchema, body, _auth, deps, requestId);
  if (!pre.ok) { obsLogger.warn("skill.handleList.done", { req_id: requestId, code: pre.envelope.code, dur_ms: Date.now() - t0, reason: "precheck" }); return pre.envelope; }
  try {
    // 归档语义说明：`filters.status` 允许显式传 `['archived']` / `['active','archived']`，
    // 仅供管控台"回收站"视图使用。不传 status 时默认只返回 active（见
    // SqliteSkillStore.listSkills / TcvdbSkillStore.listSkills 中的默认值）。
    // 普通业务调用方 **不应** 显式请求 archived——它对读/写 API 已经不可见。
    const view = readView(pre.data);
    // With a view the store rows are filtered here, so `total` counts visible skills only.
    const r = view
      ? await listVisibleSkills(
          pre.core,
          { user_id: pre.data.user_id, team_id: pre.data.team_id, agent_id: pre.data.agent_id },
          view.hash,
          pre.data.pagination?.limit ?? 50,
          { offset: pre.data.pagination?.offset, filters: pre.data.filters },
        )
      : await pre.core.list(pre.data);
    obsLogger.info("skill.handleList.done", { req_id: requestId, code: 0, dur_ms: Date.now() - t0, items: r.items.length, total: r.total });
    return successEnvelope({ items: r.items.map(toSummary), total: r.total, ...viewEcho(pre.data) }, requestId);
  } catch (e) { obsLogger.error("skill.handleList.done", { req_id: requestId, dur_ms: Date.now() - t0 }, e instanceof Error ? e : undefined); return mapCoreError(e, requestId); }
}

export async function handleSearch(body: unknown, _auth: V2AuthContext, requestId: string, deps: SkillRouterDeps): Promise<ApiResponseEnvelope> {
  const t0 = Date.now();
  const pre = await precheck(searchRequestSchema, body, _auth, deps, requestId);
  if (!pre.ok) { obsLogger.warn("skill.handleSearch.done", { req_id: requestId, code: pre.envelope.code, dur_ms: Date.now() - t0, reason: "precheck" }); return pre.envelope; }
  try {
    // scope="team" → strip agent_id so store does team-wide search (no owner filter).
    // The v3 isolation middleware already verified team_id + agent_id + user_id are present.
    const { scope, project_hash: _projectHash, scope_filter: _scopeFilter, ...data } = pre.data;
    const searchInput = scope === "team"
      ? { ...data, agent_id: undefined }
      : data;
    const view = readView(pre.data);
    const hits = view
      ? await searchVisibleSkills(
          pre.core,
          { user_id: searchInput.user_id, team_id: searchInput.team_id, agent_id: searchInput.agent_id },
          view.hash,
          searchInput.query,
          searchInput.top_k ?? 10,
          searchInput.mode,
        )
      : await pre.core.search(searchInput);
    const items = hits.map((h) => ({
      ...toSummary(h.skill),
      score: h.score,
      // FTS5 snippet 可能为空（content 太短）；fallback 到 description。
      snippet: h.snippet && h.snippet.length > 0 ? h.snippet : h.skill.description,
    }));
    obsLogger.info("skill.handleSearch.done", { req_id: requestId, code: 0, dur_ms: Date.now() - t0, items: items.length, scope: pre.data.scope ?? "agent" });
    return successEnvelope({ items, ...viewEcho(pre.data) }, requestId);
  } catch (e) { obsLogger.error("skill.handleSearch.done", { req_id: requestId, dur_ms: Date.now() - t0 }, e instanceof Error ? e : undefined); return mapCoreError(e, requestId); }
}

export async function handleVersions(body: unknown, _auth: V2AuthContext, requestId: string, deps: SkillRouterDeps): Promise<ApiResponseEnvelope> {
  const t0 = Date.now();
  const pre = await precheck(versionsRequestSchema, body, _auth, deps, requestId);
  if (!pre.ok) { obsLogger.warn("skill.handleVersions.done", { req_id: requestId, code: pre.envelope.code, dur_ms: Date.now() - t0, reason: "precheck" }); return pre.envelope; }
  try {
    const hidden = await refuseHidden(pre.core, pre.data, requestId, "skill.handleVersions.done", t0);
    if (hidden) return hidden;
    const r = await pre.core.listVersions(pre.data);
    if (r.total === 0) {
      obsLogger.warn("skill.handleVersions.done", { req_id: requestId, code: 40401, dur_ms: Date.now() - t0, skill_id: pre.data.skill_id, reason: "not_found" });
      return errorEnvelope(40401, "skill not found", requestId);
    }
    const items = r.items.map((s) => ({
      ...toSummary(s),
      is_expired: (s as Skill & { is_expired: boolean }).is_expired ?? false,
      // Only this answer gives it: a client maps the folder hashes of a machine to version numbers.
      folder_hash: s.folder_hash || null,
    }));
    obsLogger.info("skill.handleVersions.done", { req_id: requestId, code: 0, dur_ms: Date.now() - t0, skill_id: pre.data.skill_id, items: items.length, total: r.total });
    return successEnvelope({ items, total: r.total, ...viewEcho(pre.data) }, requestId);
  } catch (e) { obsLogger.error("skill.handleVersions.done", { req_id: requestId, dur_ms: Date.now() - t0, skill_id: pre.data.skill_id }, e instanceof Error ? e : undefined); return mapCoreError(e, requestId); }
}

/**
 * `POST /v3/skill/rollback` — restore an older version as a new version.
 * Nothing is deleted: the version that was current and every version after
 * the target stay in the history.
 */
export async function handleRollback(body: unknown, auth: V2AuthContext, requestId: string, deps: SkillRouterDeps): Promise<ApiResponseEnvelope> {
  const t0 = Date.now();
  const pre = await precheckWrite(rollbackRequestSchema, body, auth, deps, requestId);
  if (!pre.ok) { obsLogger.warn("skill.handleRollback.done", { req_id: requestId, code: pre.envelope.code, dur_ms: Date.now() - t0, reason: "precheck" }); return pre.envelope; }

  try {
    const teamId = await pre.core.syncedCopyTeam(pre.data.skill_id);
    let owner: string | undefined;
    const userKey = (body as { user_key?: unknown }).user_key;
    if (teamId !== null && (pre.data.team_id ?? teamId) === teamId && typeof userKey === "string") {
      const caller = await resolveCatalogUser(userKey, auth, deps, requestId);
      if (!caller.ok) return caller.envelope;
      const asset = await caller.meta.getAssetById(pre.data.skill_id);
      if (asset?.visibility !== "team" && asset?.owner_user_id === caller.userId) owner = caller.userId;
    }
    let full: ApiResponseEnvelope | undefined;
    const mayWrite = async () => !(full = await overQuota(deps, auth, requestId, "skill.handleRollback.done", t0));
    if (!owner && !(await mayWrite())) return full!;
    const input = {
      user_id: owner ?? pre.data.user_id,
      team_id: pre.data.team_id,
      agent_id: pre.data.agent_id,
      task_id: pre.data.task_id,
      skill_id: pre.data.skill_id,
      target_version: pre.data.target_version,
      reason: pre.data.reason,
      expected_version: pre.data.expected_version,
    };
    const r = owner
      ? await pre.core.undoSyncedCopy({ ...input, team_id: teamId!, agent_id: undefined }, mayWrite)
      : await pre.core.rollback(input);
    if (!r) return full!;
    try { trace.report("skill.rollback", { skill_id: r.skill_id, team_id: r.team_id, agent_id: r.owner_agent_id, name: r.name, version: r.version, target_version: pre.data.target_version }); } catch { /* noop */ }
    obsLogger.info("skill.handleRollback.done", { req_id: requestId, code: 0, dur_ms: Date.now() - t0, skill_id: r.skill_id, version: r.version, target_version: pre.data.target_version });
    return successEnvelope(toSummary(r), requestId);
  } catch (e) {
    obsLogger.error("skill.handleRollback.done", { req_id: requestId, dur_ms: Date.now() - t0, skill_id: pre.data.skill_id }, e instanceof Error ? e : undefined);
    return mapCoreError(e, requestId, deps, { skill_id: pre.data.skill_id, expected_version: pre.data.expected_version });
  }
}

/** `POST /v3/skill/mark-template` — mark a skill as a global template; the content stays the same. */
export async function handleMarkTemplate(body: unknown, auth: V2AuthContext, requestId: string, deps: SkillRouterDeps): Promise<ApiResponseEnvelope> {
  const t0 = Date.now();
  const pre = await precheckWrite(promoteRequestSchema, body, auth, deps, requestId);
  if (!pre.ok) { obsLogger.warn("skill.handleMarkTemplate.done", { req_id: requestId, code: pre.envelope.code, dur_ms: Date.now() - t0, reason: "precheck" }); return pre.envelope; }
  try {
    const r = await pre.core.markTemplate(pre.data);
    obsLogger.info("skill.handleMarkTemplate.done", { req_id: requestId, code: 0, dur_ms: Date.now() - t0, skill_id: r.skill_id, version: r.version });
    return successEnvelope(toSummary(r), requestId);
  } catch (e) {
    obsLogger.error("skill.handleMarkTemplate.done", { req_id: requestId, dur_ms: Date.now() - t0, skill_id: pre.data.skill_id }, e instanceof Error ? e : undefined);
    return mapCoreError(e, requestId, deps, { skill_id: pre.data.skill_id, expected_version: pre.data.expected_version });
  }
}

/** `POST /v3/skill/versions/diff` — line diff of SKILL.md between any two versions. */
export async function handleVersionsDiff(body: unknown, auth: V2AuthContext, requestId: string, deps: SkillRouterDeps): Promise<ApiResponseEnvelope> {
  const t0 = Date.now();
  const pre = await precheck(versionsDiffRequestSchema, body, auth, deps, requestId);
  if (!pre.ok) { obsLogger.warn("skill.handleVersionsDiff.done", { req_id: requestId, code: pre.envelope.code, dur_ms: Date.now() - t0, reason: "precheck" }); return pre.envelope; }
  try {
    const r = await pre.core.diffVersions(pre.data);
    obsLogger.info("skill.handleVersionsDiff.done", { req_id: requestId, code: 0, dur_ms: Date.now() - t0, skill_id: r.skill_id, from: r.from_version, to: r.to_version, added: r.added, removed: r.removed });
    return successEnvelope(r, requestId);
  } catch (e) {
    obsLogger.error("skill.handleVersionsDiff.done", { req_id: requestId, dur_ms: Date.now() - t0, skill_id: pre.data.skill_id }, e instanceof Error ? e : undefined);
    return mapCoreError(e, requestId);
  }
}

/** `POST /v3/skill/proposals/list` — newest first; filter by status, agent or skill. */
export async function handleProposalsList(body: unknown, auth: V2AuthContext, requestId: string, deps: SkillRouterDeps): Promise<ApiResponseEnvelope> {
  const t0 = Date.now();
  const pre = await precheck(proposalsListRequestSchema, body, auth, deps, requestId, true);
  if (!pre.ok) { obsLogger.warn("skill.handleProposalsList.done", { req_id: requestId, code: pre.envelope.code, dur_ms: Date.now() - t0, reason: "precheck" }); return pre.envelope; }
  try {
    // Each skill is read once: whether it is a synced copy serves the read rule and the mark of the rows.
    const teams = new Map<string, Promise<string | null>>();
    const copies: Pick<SkillCore, "syncedCopyTeam"> = {
      syncedCopyTeam: (skillId) => {
        let team = teams.get(skillId);
        if (!team) teams.set(skillId, (team = pre.core.syncedCopyTeam(skillId)));
        return team;
      },
    };
    const open = new Map<string, Promise<boolean>>();
    const isOpen = (p: SkillChangeProposal) => {
      let verdict = open.get(p.skill_id);
      if (!verdict) {
        verdict = isCopyClosedTo(copies, p.skill_id, body, auth, deps, requestId, true).then((closed) => !closed);
        open.set(p.skill_id, verdict);
      }
      return verdict;
    };
    // A list without a user keeps the earlier behavior: no viewer filter.
    const gate = pre.data.user_id && pre.data.team_id
      ? await proposalGate(pre.data.team_id, { user_id: pre.data.user_id, agent_id: pre.data.agent_id }, auth, deps)
      : undefined;
    const r = await listDecidableProposals(pre.core, pre.data, isOpen, gate);
    const owners = await proposalOwners(r.items, auth, deps);
    const inHub = await privateCopies(copies, r.items, auth, deps);
    obsLogger.info("skill.handleProposalsList.done", { req_id: requestId, code: 0, dur_ms: Date.now() - t0, items: r.items.length, total: r.total });
    const items = r.items.map((p) => ({
      ...toProposalView(p),
      ...owners.get(p.owner_agent_id),
      ...(inHub.has(p.skill_id) && { decide_in_skill_hub: true }),
    }));
    return successEnvelope({ items, total: r.total }, requestId);
  } catch (e) {
    obsLogger.error("skill.handleProposalsList.done", { req_id: requestId, dur_ms: Date.now() - t0 }, e instanceof Error ? e : undefined);
    return mapCoreError(e, requestId);
  }
}

/**
 * Who may see and decide on the proposals of a team.
 *
 * With a metadata service: an active team admin may decide on every proposal of
 * the team, also for a private skill of another user. Any other user needs write
 * access to the skill asset (asset id equals skill id): the owner, or an explicit
 * grant. A skill without an asset row is refused for a non-admin until a read has
 * registered it. Without a metadata service (embedded tests), the team of the
 * request has already been matched to the proposal, and an `agent_id` that is
 * sent must be the owner agent.
 */
interface ProposalGate {
  /** True when the gate lets every proposal of the team through. */
  readonly allowsAll: boolean;
  allows(proposal: SkillChangeProposal): Promise<boolean>;
}

async function proposalGate(
  teamId: string,
  input: { user_id: string; agent_id?: string },
  auth: V2AuthContext,
  deps: SkillRouterDeps,
): Promise<ProposalGate> {
  if (!deps.getMetadataService) {
    const allowsAll = !input.agent_id;
    return { allowsAll, allows: async (p) => allowsAll || input.agent_id === p.owner_agent_id };
  }
  const metaSvc = await deps.getMetadataService(auth.serviceId);
  const member = await metaSvc.getTeamMember(teamId, input.user_id);
  if (member?.status === "active" && member.role === "admin") {
    return { allowsAll: true, allows: async () => true };
  }
  const bySkill = new Map<string, Promise<boolean>>();
  return {
    allowsAll: false,
    allows: (p) => {
      let verdict = bySkill.get(p.skill_id);
      if (!verdict) {
        verdict = metaSvc
          .checkAssetPermission({ user_id: input.user_id, asset_id: p.skill_id, action: "write" })
          .then((r) => r.allowed);
        bySkill.set(p.skill_id, verdict);
      }
      return verdict;
    },
  };
}

/** Who owns the skill of a proposal, for the person who decides. */
interface ProposalOwner {
  owner_user_id?: string;
  owner_name?: string;
  owner_agent_name?: string;
}

/**
 * Looks up the owner of each proposal's skill: the agent, its owner user, and
 * the user's display name (or username). One lookup per agent. Best effort: a
 * failed or missing lookup leaves the fields out, and the list still answers.
 */
async function proposalOwners(
  proposals: SkillChangeProposal[],
  auth: V2AuthContext,
  deps: SkillRouterDeps,
): Promise<Map<string, ProposalOwner>> {
  const owners = new Map<string, ProposalOwner>();
  if (!deps.getMetadataService || proposals.length === 0) return owners;
  try {
    const metaSvc = await deps.getMetadataService(auth.serviceId);
    for (const agentId of new Set(proposals.map((p) => p.owner_agent_id))) {
      const agent = await metaSvc.getAgentById(agentId).catch(() => null);
      if (!agent) continue;
      const user = agent.owner_user_id ? await metaSvc.getUserById(agent.owner_user_id).catch(() => null) : null;
      owners.set(agentId, {
        owner_user_id: agent.owner_user_id || undefined,
        owner_name: user ? user.display_name || user.username : undefined,
        owner_agent_name: agent.name || undefined,
      });
    }
  } catch (e) {
    obsLogger.warn("skill.proposalOwners.failed", { error: e instanceof Error ? e.message : String(e) });
  }
  return owners;
}

/** The skills of these proposals that are private synced copies: only their owner decides on them, in the Skill Hub. */
async function privateCopies(
  copies: Pick<SkillCore, "syncedCopyTeam">,
  proposals: SkillChangeProposal[],
  auth: V2AuthContext,
  deps: SkillRouterDeps,
): Promise<Set<string>> {
  const found = new Set<string>();
  for (const skillId of new Set(proposals.map((p) => p.skill_id))) {
    if ((await copies.syncedCopyTeam(skillId)) === null) continue;
    try {
      // A listed copy passed the read rule, which needs the metadata service.
      const asset = await (await deps.getMetadataService!(auth.serviceId)).getAssetById(skillId);
      if (asset?.visibility !== "team") found.add(skillId);
    } catch (e) {
      // A page offers a decision for a row with no mark, so a copy with an unknown visibility gets the mark.
      found.add(skillId);
      obsLogger.warn("skill.privateCopies.failed", { skill_id: skillId, error: e instanceof Error ? e.message : String(e) });
    }
  }
  return found;
}

/** Page size used to read every matching proposal before the gate filters them. */
const PROPOSAL_SCAN_PAGE = 200;

/**
 * Proposals of skills that are open to the request and, with a gate, that the user may decide on. All matching
 * proposals are read, filtered, and then paginated, so `total` counts only the proposals of the answer.
 */
async function listDecidableProposals(
  core: SkillCore,
  input: Parameters<SkillCore["listProposals"]>[0],
  isOpen: (proposal: SkillChangeProposal) => Promise<boolean>,
  gate?: ProposalGate,
): Promise<{ items: SkillChangeProposal[]; total: number }> {
  const visible: SkillChangeProposal[] = [];
  for (let offset = 0; ; offset += PROPOSAL_SCAN_PAGE) {
    const page = await core.listProposals({ ...input, pagination: { limit: PROPOSAL_SCAN_PAGE, offset } });
    for (const p of page.items) {
      if (await isOpen(p) && (!gate || gate.allowsAll || await gate.allows(p))) visible.push(p);
    }
    if (page.items.length < PROPOSAL_SCAN_PAGE || offset + page.items.length >= page.total) break;
  }
  const offset = input.pagination?.offset ?? 0;
  // An admin and a list without a user keep the page size of the store.
  const limit = input.pagination?.limit ?? (!gate || gate.allowsAll ? 50 : visible.length);
  return { items: visible.slice(offset, offset + limit), total: visible.length };
}

async function overQuota(
  deps: SkillRouterDeps, auth: V2AuthContext, requestId: string, event: string, t0: number,
): Promise<ApiResponseEnvelope | undefined> {
  const check = await deps.quotaManager?.checkMemoryQuota(auth.serviceId, 1);
  if (!check || check.allowed) return undefined;
  obsLogger.warn(event, { req_id: requestId, code: 4291, dur_ms: Date.now() - t0, reason: "quota", current: check.current, limit: check.limit });
  return errorEnvelope(4291, `Memory limit exceeded (current=${check.current}, limit=${check.limit})`, requestId);
}

type ProposalDecision = "approve" | "reject";

async function handleProposalDecision(
  decision: ProposalDecision,
  body: unknown,
  auth: V2AuthContext,
  requestId: string,
  deps: SkillRouterDeps,
): Promise<ApiResponseEnvelope> {
  const t0 = Date.now();
  const event = decision === "approve" ? "skill.handleProposalApprove.done" : "skill.handleProposalReject.done";
  const pre = await precheckWrite(proposalDecisionRequestSchema, body, auth, deps, requestId);
  if (!pre.ok) { obsLogger.warn(event, { req_id: requestId, code: pre.envelope.code, dur_ms: Date.now() - t0, reason: "precheck" }); return pre.envelope; }
  const { proposal_id, team_id, user_id, agent_id, reason } = pre.data;

  try {
    // team_id is part of the lookup: a proposal of another team reads as not found.
    const proposal = await pre.core.getProposal(proposal_id, team_id);
    // A proposal holds the text of its skill, so it is closed with the skill; a shared copy gives it to admins only.
    if (!proposal || await isCopyClosedTo(pre.core, proposal.skill_id, body, auth, deps, requestId, true)) {
      obsLogger.info(event, { req_id: requestId, code: 40401, dur_ms: Date.now() - t0, proposal_id, reason: "not_found" });
      return errorEnvelope(40401, "SKILL_PROPOSAL_NOT_FOUND: proposal not found", requestId);
    }
    const synced = (await pre.core.syncedCopyTeam(proposal.skill_id)) !== null;
    // The user of the key when it owns this private copy: only the owner rejects or applies its suggestion, and `user_id` is a claim.
    let owner: string | undefined;
    if (synced) {
      // The request passed the read rule of the copy, so it has a key that Core accepts.
      const caller = await resolveCatalogUser((body as { user_key: string }).user_key, auth, deps, requestId);
      if (!caller.ok) return caller.envelope;
      const asset = await caller.meta.getAssetById(proposal.skill_id);
      if (asset?.visibility !== "team") {
        if (asset?.owner_user_id === caller.userId) {
          if (decision === "reject" && !reason?.trim()) return errorEnvelope(40001, "SKILL_CHANGE_INVALID: a rejection of this suggestion needs a reason", requestId);
          owner = caller.userId;
        } else if (decision === "reject") {
          obsLogger.warn(event, { req_id: requestId, code: 40301, dur_ms: Date.now() - t0, proposal_id, reason: "forbidden" });
          return errorEnvelope(40301, "SKILL_NOT_OWNER: only the owner of this copy rejects its suggestion", requestId);
        }
      }
    }
    if (!owner) {
      const gate = await proposalGate(proposal.team_id, { user_id, agent_id }, auth, deps);
      if (!(await gate.allows(proposal))) {
        obsLogger.warn(event, { req_id: requestId, code: 40301, dur_ms: Date.now() - t0, proposal_id, reason: "forbidden" });
        return errorEnvelope(40301, "SKILL_NOT_OWNER: user may not decide on this proposal", requestId);
      }
    }

    if (decision === "reject") {
      const rejected = await pre.core.rejectProposal({ proposal_id, team_id, user_id: owner ?? user_id, reason });
      obsLogger.info(event, { req_id: requestId, code: 0, dur_ms: Date.now() - t0, proposal_id, skill_id: rejected.skill_id });
      return successEnvelope({ proposal: toProposalView(rejected) }, requestId);
    }

    // The service refuses the write of another caller to a synced copy after its claim, so a suggestion that could be applied is refused
    // before it. One for an older version keeps the answer of a stale one.
    if (synced && !owner && proposal.status === "pending") {
      const [head] = (await pre.core.listVersions({ skill_id: proposal.skill_id, team_id, pagination: { limit: 1 } })).items;
      if (head?.version === proposal.base_version) {
        obsLogger.info(event, { req_id: requestId, code: 40001, dur_ms: Date.now() - t0, proposal_id, reason: "synced_copy" });
        return errorEnvelope(40001, "SKILL_CHANGE_INVALID: a synced copy changes only from the machine of its owner; the suggestion closes when the machine sends this text", requestId);
      }
    }
    // Approving creates a version, so it counts against the quota like an update.
    let full: ApiResponseEnvelope | undefined;
    const mayWrite = async () => !(full = await overQuota(deps, auth, requestId, event, t0));
    if (!owner && !(await mayWrite())) return full!;
    const result = owner
      ? await pre.core.approveSyncedCopy({ proposal_id, team_id, user_id: owner, reason }, mayWrite)
      : await pre.core.approveProposal({ proposal_id, team_id, user_id, reason });
    if (!result) return full!;
    if (result.status === "stale") {
      obsLogger.info(event, { req_id: requestId, code: 40901, dur_ms: Date.now() - t0, proposal_id, reason: "stale", current_version: result.current_version });
      return errorEnvelope(
        40901,
        `SKILL_VERSION_STALE: proposal is based on v${result.proposal.base_version}, head is ${result.current_version}; the proposal is marked stale and was not applied`,
        requestId,
        { current_version: result.current_version, proposal: toProposalView(result.proposal) },
      );
    }
    try { trace.report("skill.proposal_approve", { skill_id: result.skill.skill_id, team_id, version: result.skill.version, proposal_id }); } catch { /* noop */ }
    obsLogger.info(event, { req_id: requestId, code: 0, dur_ms: Date.now() - t0, proposal_id, skill_id: result.skill.skill_id, version: result.skill.version });
    return successEnvelope(
      { applied: true, proposal: toProposalView(result.proposal), skill: toSummary(result.skill) },
      requestId,
    );
  } catch (e) {
    obsLogger.error(event, { req_id: requestId, dur_ms: Date.now() - t0, proposal_id }, e instanceof Error ? e : undefined);
    if (e instanceof TeamCatalogError || e instanceof SkillResourceError) return catalogFailure(e, requestId, deps);
    return mapCoreError(e, requestId);
  }
}

/** `POST /v3/skill/proposals/approve` — approve and apply in the same call. */
export function handleProposalApprove(body: unknown, auth: V2AuthContext, requestId: string, deps: SkillRouterDeps): Promise<ApiResponseEnvelope> {
  return handleProposalDecision("approve", body, auth, requestId, deps);
}

/** `POST /v3/skill/proposals/reject` — reject a pending or stale proposal. */
export function handleProposalReject(body: unknown, auth: V2AuthContext, requestId: string, deps: SkillRouterDeps): Promise<ApiResponseEnvelope> {
  return handleProposalDecision("reject", body, auth, requestId, deps);
}

export async function handleFilesWrite(body: unknown, auth: V2AuthContext, requestId: string, deps: SkillRouterDeps): Promise<ApiResponseEnvelope> {
  const t0 = Date.now();
  const pre = await precheckWrite(filesWriteRequestSchema, body, auth, deps, requestId);
  if (!pre.ok) { obsLogger.warn("skill.handleFilesWrite.done", { req_id: requestId, code: pre.envelope.code, dur_ms: Date.now() - t0, reason: "precheck" }); return pre.envelope; }

  if (deps.quotaManager) {
    const check = await deps.quotaManager.checkMemoryQuota(auth.serviceId, 1);
    if (!check.allowed) {
      obsLogger.warn("skill.handleFilesWrite.done", { req_id: requestId, code: 4291, dur_ms: Date.now() - t0, reason: "quota", current: check.current, limit: check.limit });
      return errorEnvelope(4291, `Memory limit exceeded (current=${check.current}, limit=${check.limit})`, requestId);
    }
  }

  try {
    const hidden = await refuseHidden(pre.core, pre.data, requestId, "skill.handleFilesWrite.done", t0);
    if (hidden) return hidden;
    const r = await pre.core.writeFiles(pre.data);
    obsLogger.info("skill.handleFilesWrite.done", { req_id: requestId, code: 0, dur_ms: Date.now() - t0, skill_id: r.skill_id, version: r.version, files: pre.data.files.length });
    return successEnvelope(toSummary(r), requestId);
  } catch (e) {
    logWriteFailure("skill.handleFilesWrite.done", { req_id: requestId, dur_ms: Date.now() - t0, skill_id: pre.data.skill_id, expected_version: pre.data.expected_version }, e);
    return mapCoreError(e, requestId, deps, { skill_id: pre.data.skill_id, expected_version: pre.data.expected_version });
  }
}

export async function handleFilesRemove(body: unknown, auth: V2AuthContext, requestId: string, deps: SkillRouterDeps): Promise<ApiResponseEnvelope> {
  const t0 = Date.now();
  const pre = await precheckWrite(filesRemoveRequestSchema, body, auth, deps, requestId);
  if (!pre.ok) { obsLogger.warn("skill.handleFilesRemove.done", { req_id: requestId, code: pre.envelope.code, dur_ms: Date.now() - t0, reason: "precheck" }); return pre.envelope; }

  if (deps.quotaManager) {
    const check = await deps.quotaManager.checkMemoryQuota(auth.serviceId, 1);
    if (!check.allowed) {
      obsLogger.warn("skill.handleFilesRemove.done", { req_id: requestId, code: 4291, dur_ms: Date.now() - t0, reason: "quota", current: check.current, limit: check.limit });
      return errorEnvelope(4291, `Memory limit exceeded (current=${check.current}, limit=${check.limit})`, requestId);
    }
  }

  try {
    const hidden = await refuseHidden(pre.core, pre.data, requestId, "skill.handleFilesRemove.done", t0);
    if (hidden) return hidden;
    const r = await pre.core.removeFiles(pre.data);
    obsLogger.info("skill.handleFilesRemove.done", { req_id: requestId, code: 0, dur_ms: Date.now() - t0, skill_id: r.skill_id, version: r.version, paths: pre.data.paths.length });
    return successEnvelope(toSummary(r), requestId);
  } catch (e) {
    logWriteFailure("skill.handleFilesRemove.done", { req_id: requestId, dur_ms: Date.now() - t0, skill_id: pre.data.skill_id, expected_version: pre.data.expected_version }, e);
    return mapCoreError(e, requestId, deps, { skill_id: pre.data.skill_id, expected_version: pre.data.expected_version });
  }
}

export async function handleFilesRead(body: unknown, _auth: V2AuthContext, requestId: string, deps: SkillRouterDeps): Promise<ApiResponseEnvelope> {
  const t0 = Date.now();
  const pre = await precheck(filesReadRequestSchema, body, _auth, deps, requestId);
  if (!pre.ok) { obsLogger.warn("skill.handleFilesRead.done", { req_id: requestId, code: pre.envelope.code, dur_ms: Date.now() - t0, reason: "precheck" }); return pre.envelope; }
  try {
    const view = readView(pre.data);
    if (view) {
      const head = await pre.core.get({
        user_id: pre.data.user_id, team_id: pre.data.team_id, agent_id: pre.data.agent_id,
        skill_id: pre.data.skill_id, include_content: false, include_manifest: false,
      });
      if (hiddenByView(view, head)) {
        obsLogger.info("skill.handleFilesRead.done", { req_id: requestId, code: 40401, dur_ms: Date.now() - t0, skill_id: pre.data.skill_id, reason: "hidden_by_view" });
        return errorEnvelope(40401, `SKILL_NOT_FOUND: ${pre.data.skill_id}`, requestId);
      }
    }
    const r = await pre.core.readFile(pre.data);
    obsLogger.info("skill.handleFilesRead.done", { req_id: requestId, code: 0, dur_ms: Date.now() - t0, skill_id: pre.data.skill_id,
      version: r.version,
      size_bytes: r.size_bytes,
      encoding: r.encoding, });
    return successEnvelope({ ...r, ...viewEcho(pre.data) }, requestId);
  } catch (e) { obsLogger.error("skill.handleFilesRead.done", { req_id: requestId, dur_ms: Date.now() - t0, skill_id: pre.data.skill_id }, e instanceof Error ? e : undefined); return mapCoreError(e, requestId); }
}

export async function handleExport(body: unknown, _auth: V2AuthContext, requestId: string, deps: SkillRouterDeps): Promise<ApiResponseEnvelope> {
  const t0 = Date.now();
  const pre = await precheck(exportRequestSchema, body, _auth, deps, requestId);
  if (!pre.ok) {
    obsLogger.warn("skill.handleExport.done", {
      req_id: requestId, code: pre.envelope.code, dur_ms: Date.now() - t0, reason: "precheck",
    });
    return pre.envelope;
  }
  try {
    const r = await pre.core.exportSkill(pre.data);
    obsLogger.info("skill.handleExport.done", {
      req_id: requestId, code: 0, dur_ms: Date.now() - t0,
      skill_id: pre.data.skill_id, version: r.version,
      file_count: r.file_count, total_bytes: r.total_bytes,
    });
    return successEnvelope(r, requestId);
  } catch (e) {
    obsLogger.error("skill.handleExport.done", {
      req_id: requestId, dur_ms: Date.now() - t0, skill_id: pre.data.skill_id,
    }, e instanceof Error ? e : undefined);
    return mapCoreError(e, requestId);
  }
}

/**
 * `handleListing` 的 `mode='activity'` 分支实现 —— default-task 活跃度召回。
 *
 * 流程 (3 段式, 设计: docs/design/2026-09-09-skill-usage-telemetry-and-default-task-recall.md):
 *   1. CH 查 skill_usage_logs 拿近 30 天 view/search 计数 + 最近活跃时间 top 60
 *      (`WINDOW_DAYS × CANDIDATE_MULTIPLIER × top_k` 的超集, 保证 version 强
 *       信号能翻盘挤进最终 top_k)
 *   2. 批量拿这些 skill 的 head (name/description/version/updated_at_ms)
 *   3. 4 维等权 MRR 打分 → 按 score DESC 取 top_k
 *
 * **绝不 throw**: 返回 null 表示"降级信号"(CH 不可用 / 查询失败 / 缺少必要 dep),
 * 由 handleListing 落到 auto 分支。空数组表示"数据窗内 0 活跃 skill"(冷启动),
 * 同样由 handleListing 落到 auto 分支。
 *
 * @returns
 *   - `null`: 无法执行(不可用/异常); 语义 = "请走 fallback"
 *   - `[]`  : 执行了但数据窗内无活跃 skill; 语义 = "请走 fallback (冷启动)"
 *   - `Item[]`: 有 N 个活跃 skill (最多 top_k 个)
 */
async function resolveActivityHits(args: {
  deps: SkillRouterDeps;
  core: SkillCore;
  team_id: string;
  agent_id: string;
  top_k: number;
  view?: ReadView;
}): Promise<Array<{ skill_id: string; name: string; description: string; version: number }> | null> {
  const { deps, core, team_id, agent_id, top_k, view } = args;

  // 无 CH client dep → 未装配, 直接降级 (向后兼容: 老 deployment 完全不受影响)
  if (!deps.getAnalyticsChClient) return null;

  const ch = await deps.getAnalyticsChClient().catch(() => null);
  if (!ch) return null;                              // CH 未配置

  const WINDOW_DAYS = 30;
  const CANDIDATE_MULTIPLIER = 3;                    // 超集: 20 * 3 = 60
  const candidateK = Math.max(top_k, top_k * CANDIDATE_MULTIPLIER);

  // Step 1: CH 查 view/search count + last_active_ts
  type ActivityRow = {
    skill_id: string;
    view_cnt: string | number;
    search_cnt: string | number;
    last_active_ts: string;             // CH DateTime64 → ISO string in JSONEachRow
  };
  let candidates: ActivityRow[];
  try {
    candidates = await ch.query<ActivityRow>({
      query: `
        SELECT
          skill_id,
          countIf(event_type = 'view')       AS view_cnt,
          countIf(event_type = 'search_hit') AS search_cnt,
          max(timestamp)                     AS last_active_ts
        FROM skill_usage_logs
        WHERE team_id = {team_id:String}
          AND agent_id = {agent_id:String}
          AND timestamp >= now() - INTERVAL {window_days:UInt16} DAY
        GROUP BY skill_id
        ORDER BY view_cnt DESC, search_cnt DESC, last_active_ts DESC
        LIMIT {candidate_k:UInt16}
      `,
      query_params: {
        team_id,
        agent_id,
        window_days: WINDOW_DAYS,
        candidate_k: candidateK,
      },
    });
  } catch (err) {
    deps.logger.warn?.(`${TAG} activity: CH query failed`, err instanceof Error ? err.message : String(err));
    return null;                                     // CH 查询挂 → 降级
  }
  if (!candidates || candidates.length === 0) return [];   // 冷启动 → 降级

  // Step 2: 批量 getHead 拿 name/description/version/updated_at_ms
  // 不用 SkillCore.get (它有权限校验+审计, 不适合批查); 直接过 store。
  // 内部错误吞掉不 throw, 单个 skill 失败不影响其他。
  type Enriched = {
    skill_id: string;
    name: string;
    description: string;
    version: number;
    view_cnt: number;                 // 从 candidates 透传, 强制 Number() 防 CH JSONEachRow string
    search_cnt: number;               // 同上
    version_cnt: number;              // 版本数近似 = head.version (每次 patch/update 递增)
    last_active: number;              // max(events last_active, head.updated_at_ms)
  };
  const enriched: Enriched[] = [];
  await Promise.all(candidates.map(async (c) => {
    try {
      const head = await core.get({ skill_id: c.skill_id, team_id });
      if (head.origin === SYNCED_ORIGIN || hiddenByView(view, head)) return;
      const eventTs = Date.parse(String(c.last_active_ts));    // ISO → ms; 失败为 NaN
      const eventTsSafe = Number.isFinite(eventTs) ? eventTs : 0;
      // CH JSONEachRow 对 UInt64 count 默认返回 string (output_format_json_quote_64bit_integers=1);
      // 不强转直接给 rankBy 用 → keyFn 拿到 undefined 或 string 都会让排序坏掉。
      // Number(undefined) = NaN, Number("16") = 16, 都是安全的兜底。
      const viewCnt = Number(c.view_cnt) || 0;
      const searchCnt = Number(c.search_cnt) || 0;
      enriched.push({
        skill_id: head.skill_id,
        name: head.name,
        description: head.description,
        version: head.version,
        view_cnt: viewCnt,
        search_cnt: searchCnt,
        version_cnt: head.version,                              // = countVersions 的近似
        last_active: Math.max(eventTsSafe, head.updated_at_ms),
      });
    } catch {
      // skill 可能已删/无权访问 → 跳过, 不影响其他候选
    }
  }));
  if (enriched.length === 0) return [];

  // Step 3: 4 维 MRR 打分 + top_k slice
  // 权重先都相等 (0.25), 上线看 dashboard 数据后调
  const W = { view: 0.25, search: 0.25, recency: 0.25, version: 0.25 };

  // 竞赛式排名 (同分同名次, 下一名跳过); tiebreaker: last_active DESC
  function rankBy<K>(list: Enriched[], keyFn: (s: Enriched) => number): Map<string, number> {
    const sorted = [...list].sort((a, b) => {
      const dk = keyFn(b) - keyFn(a);
      if (dk !== 0) return dk;
      return b.last_active - a.last_active;
    });
    const ranks = new Map<string, number>();
    let currentRank = 0;
    let lastKey: number | null = null;
    for (let i = 0; i < sorted.length; i++) {
      const key = keyFn(sorted[i]);
      if (lastKey === null || key !== lastKey) {
        currentRank = i + 1;
        lastKey = key;
      }
      ranks.set(sorted[i].skill_id, currentRank);
    }
    return ranks;
  }

  const rView    = rankBy(enriched, (s) => s.view_cnt);
  const rSearch  = rankBy(enriched, (s) => s.search_cnt);
  const rRecency = rankBy(enriched, (s) => s.last_active);
  const rVersion = rankBy(enriched, (s) => s.version_cnt);

  const scored = enriched.map((s) => ({
    ...s,
    score:
        W.view    * (1 / (rView.get(s.skill_id)    ?? enriched.length))
      + W.search  * (1 / (rSearch.get(s.skill_id)  ?? enriched.length))
      + W.recency * (1 / (rRecency.get(s.skill_id) ?? enriched.length))
      + W.version * (1 / (rVersion.get(s.skill_id) ?? enriched.length)),
  }));

  // 同分 tiebreaker: skill_id ASC —— enriched 由 Promise.all + push 组装,
  // 天然顺序不稳定; 没有 tiebreaker 会让"view=4 search=6" 和 "view=3 search=6
  // last_active_newer" 这种严格 MRR 相等的 skill 每次返回顺序不同。
  // 按 skill_id 字典序做兜底保证幂等。
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.skill_id < b.skill_id ? -1 : (a.skill_id > b.skill_id ? 1 : 0);
  });

  return scored.slice(0, top_k).map((s) => ({
    skill_id: s.skill_id,
    name: s.name,
    description: s.description,
    version: s.version,
  }));
}

export async function handleListing(body: unknown, _auth: V2AuthContext, requestId: string, deps: SkillRouterDeps): Promise<ApiResponseEnvelope> {
  const t0 = Date.now();
  const pre = await precheck(listingRequestSchema, body, _auth, deps, requestId);
  if (!pre.ok) { obsLogger.warn("skill.handleListing.done", { req_id: requestId, code: pre.envelope.code, dur_ms: Date.now() - t0, reason: "precheck" }); return pre.envelope; }
  try {
    const charBudget = pre.data.char_budget ?? 8000;
    const query = (pre.data.query ?? "").trim();
    const useSearch = query.length > 0;
    const view = readView(pre.data);

    // 从配置读 routing：searchTopK（listing 最多注入多少条）+ mode（bm25/embedding/hybrid）。
    const routing = deps.getResolvedSkillConfig?.()?.routing;
    const topK = routing?.searchTopK ?? 20;

    type Item = { skill_id: string; name: string; description: string; version: number };
    let items: Item[] = [];
    let mode: "full" | "search" | "activity" = "full";

    // 活跃度召回优先路径 (仅当调用方显式指定 mode='activity')。
    // 任何环节失败/空 → 落到下面的老逻辑, 主链路无感知。
    // 设计: docs/design/2026-09-09-skill-usage-telemetry-and-default-task-recall.md
    const wantActivity = pre.data.mode === "activity";
    let activityAttempted = false;
    let activityFallbackReason: string | undefined;
    if (wantActivity) {
      activityAttempted = true;
      try {
        const activityItems = await resolveActivityHits({
          deps,
          core: pre.core,
          team_id: pre.data.team_id!,
          agent_id: pre.data.agent_id!,
          top_k: topK,
          view,
        });
        if (activityItems && activityItems.length > 0) {
          items = activityItems;
          mode = "activity";
        } else {
          activityFallbackReason = activityItems === null ? "unavailable" : "empty";
        }
      } catch (err) {
        // resolveActivityHits 内部已经吞了大部分异常, 到这里说明极端情况。
        activityFallbackReason = "exception";
        deps.logger.warn?.(
          `${TAG} activity recall failed, falling back to auto`,
          err instanceof Error ? err.message : String(err),
        );
      }
    }

    // 老 auto 逻辑 —— 未走 activity 或 activity 空/失败 时走此路径。
    // search 模式：按 routing.mode 选检索算法；fallback 到 list head（query 为空）。
    if (mode !== "activity") {
      if (useSearch) {
        const listingIds = { user_id: pre.data.user_id, team_id: pre.data.team_id, agent_id: pre.data.agent_id };
        const hits = view
          ? await searchVisibleSkills(pre.core, listingIds, view.hash, query, topK, routing?.mode)
          : await pre.core.search({ ...listingIds, query, top_k: topK, mode: routing?.mode });
        items = hits.map((h) => ({
          skill_id: h.skill.skill_id,
          name: h.skill.name,
          description: h.skill.description,
          version: h.skill.version,
        }));
        mode = "search";
      } else {
        const listIds = { user_id: pre.data.user_id, team_id: pre.data.team_id, agent_id: pre.data.agent_id };
        // Filter before the limit, so a hidden skill never takes a slot of a visible one.
        const r = view
          ? await listVisibleSkills(pre.core, listIds, view.hash, topK)
          : await pre.core.list({ ...listIds, pagination: { limit: topK } });
        items = r.items.map((s) => ({
          skill_id: s.skill_id,
          name: s.name,
          description: s.description,
          version: s.version,
        }));
        mode = items.length < topK ? "full" : "search";
      }
    }

    // 渲染 listing；按 char_budget 截断（保留头部 + 显式截断标记）。
    // 默认 id 模式: 每行结构化 `- id=<skill_id>, name=<name>, desc=<description>`,
    //   并在块内顶部加一行格式说明,让 agent 明确知道哪个字段是 skill_id、调 skill_view 时用它。
    // SKILL_VIEW_MODE=name 时回退旧格式 `- name: description`(不暴露 id)。
    // 见 skill_eval v9(name) vs v10(id) 对比实验。
    const exposeSkillId = (process.env.SKILL_VIEW_MODE ?? "id").toLowerCase() !== "name";
    // description 里的换行会破坏"每行一个 skill"的结构,折成空格。
    const flat = (s: string) => (s ?? "").replace(/\s*\n\s*/g, " ").trim();
    const lines = items.map((s) =>
      exposeSkillId
        ? `- id=${s.skill_id}, name=${s.name}, desc=${flat(s.description)}`
        : `- ${s.name}: ${s.description}`,
    );
    const formatHint = exposeSkillId
      ? "# 每行一个 skill,字段以逗号分隔: id=<skill_id>, name=<名字>, desc=<描述>。\n" +
        "# 调用 skill_view 时传 id 字段的值(形如 skl-xxxxxx)。\n"
      : "";
    const listingHeader = `<available_skills>\n${formatHint}`;
    let listing = lines.length === 0
      ? "<available_skills>\n(none)\n</available_skills>"
      : `${listingHeader}${lines.join("\n")}\n</available_skills>`;

    let wasTruncated = false;
    if (listing.length > charBudget) {
      const truncated = listing.slice(0, Math.max(0, charBudget - 32));
      listing = `${truncated}\n... [truncated]\n</available_skills>`;
      wasTruncated = true;
    }

    // ── 结构化候选 (`candidates`) ────────────────────────────────────────
    // 动机: 调用方 (proxy 的 skill selector) 需要 description 才能判断相关性,
    // 而 `hits` 出于向后兼容只有 skill_id/version/name, 且不受 char_budget 影响。
    //
    // 硬约束: candidates 必须与**实际渲染进 listing 的可见条目**一字对应 ——
    // 截断掉的行不能出现在 candidates 里, 否则调用方拿到的候选集比注入到
    // prompt 的目录更大, 等于悄悄改变了召回范围。
    //
    // 可见性计算复刻 `lines.join("\n")` 的偏移: 第 0 行从 header 末尾开始,
    // 后续每行前面多一个 `\n` 分隔符; 只有整行落在 cutoff 内才算可见。
    let visibleCount = items.length;
    if (wasTruncated) {
      const cutoff = Math.max(0, charBudget - 32);
      let pos = listingHeader.length;
      visibleCount = 0;
      for (let i = 0; i < lines.length; i++) {
        const start = i === 0 ? pos : pos + 1;
        const end = start + lines[i]!.length;
        if (end > cutoff) break;
        visibleCount++;
        pos = end;
      }
    }
    const candidates = items.slice(0, visibleCount).map((s) => ({
      skill_id: s.skill_id,
      version: s.version,
      name: s.name,
      description: flat(s.description),
    }));

    obsLogger.info("skill.handleListing.done", { req_id: requestId, code: 0, dur_ms: Date.now() - t0, mode,
      hits: items.length,
      listing_len: listing.length,
      truncated: listing.length >= charBudget,
      candidates: candidates.length,
      activity_attempted: activityAttempted,
      activity_fallback_reason: activityFallbackReason, });
    return successEnvelope({
      mode,
      listing,
      hits: items.map((s) => ({ skill_id: s.skill_id, version: s.version, name: s.name })),
      candidates,
      ...viewEcho(pre.data),
    }, requestId);
  } catch (e) { obsLogger.error("skill.handleListing.done", { req_id: requestId, dur_ms: Date.now() - t0 }, e instanceof Error ? e : undefined); return mapCoreError(e, requestId); }
}

/**
 * `POST /v3/skill/extract` — direct-trigger 归档一次会话切片。
 *
 * 改造前是"入 Redis job 队列 + 轮询 /result"; 改造后走跟 conversation/add
 * 完全同一套下游 (`SkillTriggerService.archive()` → agent 队列 → 复用
 * `SkillConversationExtractWorker`)，只是不写 data-current/meta，一次调用
 * 产生一个独立 archive + 一条 SkillTaskEntry。
 *
 * 详见 `docs/design/2026-07-17-skill-extract-direct-trigger-plan.md`。
 */
export async function handleExtract(body: unknown, auth: V2AuthContext, requestId: string, deps: SkillRouterDeps): Promise<ApiResponseEnvelope> {
  // [obs] handler 内部分段走 obsLogger：每段一次 info 事件，字段结构化
  // (req_id / dur_ms / …)，一路都能按 req_id 关联；obsLogger 内部 try/catch，
  // logger 后端挂了也不影响业务。
  const t0 = Date.now();

  const t0Parse = Date.now();
  const parsed = extractRequestSchema.safeParse(body);
  obsLogger.info("skill.handleExtract.schema_parse", {
    req_id: requestId, dur_ms: Date.now() - t0Parse, ok: parsed.success,
  });
  if (!parsed.success) {
    obsLogger.warn("skill.handleExtract.done", { req_id: requestId, code: 40001, dur_ms: Date.now() - t0, reason: "schema" });
    return errorEnvelope(40001, formatZodErr(parsed.error), requestId);
  }
  const input = parsed.data;

  // An import in `code` mode needs a project: extraction refuses a task without
  // exactly one project, so accepting the import would only drop it later.
  const project = resolveRequestProject(input);
  if (!project && deps.getPromptMode?.() === "code") {
    obsLogger.warn("skill.handleExtract.done", { req_id: requestId, code: 40001, dur_ms: Date.now() - t0, reason: "project_required" });
    return errorEnvelope(40001, "project_key and project_hash are required to extract skills in code mode", requestId);
  }

  if (!deps.resolveConversationAdd) {
    obsLogger.warn("skill.handleExtract.done", { req_id: requestId, code: 50301, dur_ms: Date.now() - t0, reason: "not_wired" });
    return errorEnvelope(50301, "skill extract not wired (resolveConversationAdd missing)", requestId);
  }
  const t0Wire = Date.now();
  const wired = await deps.resolveConversationAdd(auth.serviceId);
  obsLogger.info("skill.handleExtract.resolve_wired", {
    req_id: requestId, dur_ms: Date.now() - t0Wire, service_id: auth.serviceId, hit: !!wired,
  });
  if (!wired) {
    obsLogger.warn("skill.handleExtract.done", { req_id: requestId, code: 50301, dur_ms: Date.now() - t0, reason: "not_wired_for_instance" });
    return errorEnvelope(50301, "skill extract not wired for this instance", requestId);
  }

  // direct-trigger 恒生成一次性 session id (前缀 sx-) —— 因为它没有跨轮 buffer,
  // session_id 只决定 COS 归档路径分段, 每次调用独立即可; caller 传了也接受。
  const sessionId = input.session_id ?? `sx-${randomUUID().replace(/-/g, "").slice(0, 8)}`;

  // 压缩 + 兜底策略 (2026-08-10 重新设计):
  //   ① 总量 < chunkMax → 全量归档, 不压不截
  //   ② 总量 ≥ chunkMax → 压缩 tool 消息 (> threshold 的 tool_call/tool_result 截头尾)
  //   ③ 压缩后仍 ≥ chunkMax → 走 oversize 兜底截断 (保留头 + 尾, 中间砍掉)
  // 从 resolvedSkillConfig 取参数; DEFAULT_* 仅作 fallback (standalone 未配置场景)。
  const skillCfg = deps.getResolvedSkillConfig?.();
  const compressOpts = skillCfg
    ? {
        toolContentThresholdBytes: skillCfg.compress.toolContentThresholdBytes,
        headBytes: skillCfg.compress.headBytes,
        tailBytes: skillCfg.compress.tailBytes,
      }
    : DEFAULT_COMPRESS_OPTIONS;
  const oversizeOpts = skillCfg
    ? {
        chunkMaxBytes: skillCfg.extraction.chunkMaxBytes,
        headKeepBytes: skillCfg.extraction.headKeepBytes,
        tailKeepBytes: skillCfg.extraction.tailKeepBytes,
      }
    : DEFAULT_OVERSIZE_OPTIONS;
  const chunkMax = oversizeOpts.chunkMaxBytes ?? DEFAULT_OVERSIZE_OPTIONS.chunkMaxBytes;

  const t0Prep = Date.now();
  const incoming: CompressibleMessage[] = stampProject(
    input.messages.map((m) => ({
      role: m.role,
      content: m.content,
      tool_name: m.tool_name,
      tool_call_id: m.tool_call_id,
    })),
    project,
  );

  // 先算原始字节, 只有超过 chunkMax 时才走压缩 + 兜底
  const rawBytes = incoming.reduce(
    (sum, m) => sum + Buffer.byteLength(JSON.stringify(m), "utf8"), 0,
  );
  const needCompress = rawBytes >= chunkMax;

  const prepared = prepareArchivePayload(
    /* existing */ [],
    incoming,
    {
      compress: compressOpts,
      oversize: oversizeOpts,
      forceCompress: needCompress,
    },
  );
  obsLogger.info("skill.handleExtract.prepare_archive", {
    req_id: requestId, dur_ms: Date.now() - t0Prep,
    msg_in: input.messages.length, msg_out: prepared.messages.length,
    raw_bytes: rawBytes, need_compress: needCompress,
    used_compress: prepared.usedCompress, used_oversize: prepared.usedOversize,
  });

  // space_id 优先取 body（向后兼容早期调用方），缺省回落到 auth.serviceId ——
  // 两个值在设计上就该相等（都是"当前登录实例"）。不等则记一条告警, 帮助早发现
  // 调用方传错实例的 bug；隔离/鉴权/路由都靠 auth.serviceId 做，跟 body 无关。
  const spaceId = input.space_id ?? auth.serviceId;
  if (input.space_id && input.space_id !== auth.serviceId) {
    deps.logger.warn(
      `${TAG} /v3/skill/extract space_id mismatch: body=${input.space_id} auth=${auth.serviceId}; using body`,
    );
  }

  try {
    const t0Archive = Date.now();
    const res = await wired.trigger.archive({
      session: {
        // 2026-07-30 instance_id 塞进 tuple; worker pool 从队列出来后按此路由
        // 到对应 instance 的资源 (CoS bucket / VDB collection / LLM key)。
        instance_id: auth.serviceId,
        space_id: spaceId,
        user_id: input.user_id,
        team_id: input.team_id,
        agent_id: input.agent_id,
        session_id: sessionId,
      },
      bufferAtTrigger: { messages: prepared.messages as Array<Record<string, unknown>> },
      taskRefId: input.task_id,
      reason: input.reason,
      maxIterations: input.options?.max_iterations,
      // strict_mode:true 时落 SkillTaskEntry.mode='strict', Worker 消费时透传给
      // SkillExtractor 用 STRICT prompt。老 client 不传 → 恒走 default (v2 宽松)。
      ...(input.strict_mode === true ? { mode: 'strict' as const } : {}),
      // 透传 requestId 给 trigger 内部分段 obsLogger 事件用作 anchor
      perfRequestId: requestId,
    });
    obsLogger.info("skill.handleExtract.trigger_archive", {
      req_id: requestId, dur_ms: Date.now() - t0Archive,
      task_id: res.taskId, archive_key: res.archiveKey,
    });

    try {
      metricProducer.send({ metric: "skill.extract.request", instanceId: input.team_id, value: 1 });
    } catch { /* noop */ }

    // trace.report 后端 span：跟 create/update/patch/delete 对齐；task_id 是 anchor，
    // clickhouse 里按 task_id 就能拉到 worker 侧 skill.worker.task_done。
    try {
      trace.report("skill.extract", {
        task_id: res.taskId,
        task_ref_id: input.task_id,
        team_id: input.team_id,
        agent_id: input.agent_id,
        session_id: sessionId,
        msg_count: prepared.messages.length,
        success: true,
      });
    } catch { /* noop */ }

    obsLogger.info("skill.handleExtract.done", { req_id: requestId, code: 0, dur_ms: Date.now() - t0, task_id: res.taskId, msg_count: prepared.messages.length, });
    return successEnvelope({
      ok: true,
      task_id: res.taskId,
      archived_at_ms: res.archivedAtMs,
      archive_key: res.archiveKey,
    }, requestId);
  } catch (e) {
    deps.logger.warn(`${TAG} /v3/skill/extract archive failed: ${(e as Error).message} req_id=${requestId}`);
    obsLogger.error("skill.handleExtract.done", { req_id: requestId, dur_ms: Date.now() - t0, reason: "archive_failed" }, e instanceof Error ? e : undefined);
    return errorEnvelope(50001, (e as Error).message ?? "internal error", requestId);
  }
}

// ═════════════════════════════════════════════════════════════════════
//  /v3/skill/conversation/add  —  新链路: 每轮对话增量入口
// ═════════════════════════════════════════════════════════════════════

/**
 * `POST /v3/skill/conversation/add`
 *
 * Client (proxy) 每轮对话结束后同步调用一次。Handler 内部完成
 * 拼接 + 阈值判定 + 归档段（先登记后落 archive）。返回 { status, archived? }.
 *
 * 参考 `docs/design/2026-07-15-skill-trigger-in-core-design.md` §11.1。
 */
export async function handleConversationAdd(
  body: unknown,
  auth: V2AuthContext,
  requestId: string,
  deps: SkillRouterDeps,
): Promise<ApiResponseEnvelope> {
  // [obs] proxy 每轮结束都会打，是最高频的 skill 接口。分段事件：
  //   skill.handleConversationAdd.schema_parse / resolve_wired / handler_handle / done
  // handler.handle 内部还会分 read_buffer / prepare_archive / trigger.archive /
  // write_back 四段（由 SkillConversationAddHandler 内部走 obsLogger，跟 trigger
  // 复用同一 req_id 关联）。
  const t0 = Date.now();

  if (!deps.resolveConversationAdd) {
    obsLogger.warn("skill.handleConversationAdd.done", { req_id: requestId, code: 404, dur_ms: Date.now() - t0, reason: "not_wired" });
    return errorEnvelope(404, "Skill conversation-add module not enabled", requestId);
  }
  const t0Parse = Date.now();
  const parsed = conversationAddRequestSchema.safeParse(body);
  obsLogger.info("skill.handleConversationAdd.schema_parse", {
    req_id: requestId, dur_ms: Date.now() - t0Parse, ok: parsed.success,
  });
  if (!parsed.success) {
    obsLogger.warn("skill.handleConversationAdd.done", { req_id: requestId, code: 40001, dur_ms: Date.now() - t0, reason: "schema" });
    return errorEnvelope(40001, formatZodErr(parsed.error), requestId);
  }
  const input = parsed.data;

  if (deps.isSkillExtractionEnabled && !deps.isSkillExtractionEnabled()) {
    obsLogger.info("skill.handleConversationAdd.done", {
      req_id: requestId, code: 0, dur_ms: Date.now() - t0, reason: "extraction_disabled",
    });
    return successEnvelope({ status: "skipped", reason: "extraction_disabled" }, requestId);
  }

  // service 模式下用 auth.serviceId 解析租户级 wired; standalone 忽略 serviceId
  // 由 wiring 返回单例。
  const t0Wire = Date.now();
  const wired = await deps.resolveConversationAdd(auth.serviceId);
  obsLogger.info("skill.handleConversationAdd.resolve_wired", {
    req_id: requestId, dur_ms: Date.now() - t0Wire, service_id: auth.serviceId, hit: !!wired,
  });
  if (!wired) {
    obsLogger.warn("skill.handleConversationAdd.done", { req_id: requestId, code: 404, dur_ms: Date.now() - t0, reason: "not_wired_for_instance" });
    return errorEnvelope(404, "Skill conversation-add module not enabled for this instance", requestId);
  }

  // A strict-mode import exists only to create skills. In `code` mode a task
  // without a project is dropped by the extraction gate, so refuse the import
  // now instead of answering "ok" and creating nothing.
  if (input.strict_mode === true && deps.getPromptMode?.() === "code" && !resolveRequestProject(input)) {
    obsLogger.warn("skill.handleConversationAdd.done", { req_id: requestId, code: 40001, dur_ms: Date.now() - t0, reason: "project_required" });
    return errorEnvelope(40001, "project_key and project_hash are required to import skills in code mode", requestId);
  }

  // space_id 优先取 body, 缺省回落到 auth.serviceId (跟 handleExtract 同一处理).
  // 两个值在设计上就该相等；不等则告警。
  const spaceId = input.space_id ?? auth.serviceId;
  if (input.space_id && input.space_id !== auth.serviceId) {
    deps.logger.warn(
      `${TAG} /v3/skill/conversation/add space_id mismatch: body=${input.space_id} auth=${auth.serviceId}; using body`,
    );
  }

  try {
    const t0Handle = Date.now();
    const out = await wired.handler.handle({
      // 2026-07-30 instance_id 塞进 tuple; worker pool 从队列出来后按此路由。
      instance_id: auth.serviceId,
      session_id: input.session_id,
      space_id: spaceId,
      user_id: input.user_id,
      team_id: input.team_id,
      agent_id: input.agent_id,
      task_id: input.task_id,
      project: resolveRequestProject(input),
      // schema 保证 role 合法, tool_name/tool_call_id 由 handler 内校验
      messages: input.messages.map((m) => ({
        role: m.role,
        content: m.content,
        tool_name: m.tool_name,
        tool_call_id: m.tool_call_id,
        timestamp: typeof m.timestamp === "number" ? m.timestamp : undefined,
      })),
      // strict_mode:true 时归档段落 SkillTaskEntry.mode='strict', Worker 消费时用
      // STRICT prompt (SKILL_REVIEW_PROMPT_STRICT)。老 client 不传即走 default。
      ...(input.strict_mode === true ? { mode: 'strict' as const } : {}),
      // 透传 requestId 给 handler 内部分段 obsLogger 用；trigger.archive 也会再透传一层
      perfRequestId: requestId,
    });
    obsLogger.info("skill.handleConversationAdd.handler_handle", {
      req_id: requestId, dur_ms: Date.now() - t0Handle,
      status: out.status, reason: out.archived?.reason,
    });

    try {
      trace.report("skill.conversation_add", {
        session_id: input.session_id,
        task_ref_id: input.task_id,
        team_id: input.team_id,
        agent_id: input.agent_id,
        status: out.status,
        archived_task_id: out.archived?.task_id,
        reason: out.archived?.reason,
        msg_count: input.messages.length,
        success: true,
      });
    } catch { /* noop */ }

    obsLogger.info("skill.handleConversationAdd.done", { req_id: requestId, code: 0, dur_ms: Date.now() - t0, status: out.status,
      reason: out.archived?.reason,
      task_id: out.archived?.task_id,
      msg_count: input.messages.length, });
    return successEnvelope(out, requestId);
  } catch (err) {
    // HandlerValidationError → 400；其他 → 500
    const isValidation = err instanceof Error && err.name === "HandlerValidationError";
    if (isValidation) {
      obsLogger.error("skill.handleConversationAdd.done", { req_id: requestId, dur_ms: Date.now() - t0, field: (err as { field?: string }).field }, err instanceof Error ? err : undefined);
      return errorEnvelope(40001, err.message, requestId);
    }
    deps.logger.warn(`${TAG} /v3/skill/conversation/add failed: ${(err as Error).message}`);
    obsLogger.error("skill.handleConversationAdd.done", { req_id: requestId, dur_ms: Date.now() - t0 }, err instanceof Error ? err : undefined);
    return errorEnvelope(50001, (err as Error).message ?? "internal error", requestId);
  }
}

// ═════════════════════════════════════════════════════════════════════
//  POST /v3/skill/conversation/force-archive
//  手动强制归档当前 session buffer（第三个触发条件：跳过阈值）
// ═════════════════════════════════════════════════════════════════════

export async function handleForceArchive(
  body: unknown,
  auth: V2AuthContext,
  requestId: string,
  deps: SkillRouterDeps,
): Promise<ApiResponseEnvelope> {
  const t0 = Date.now();

  if (!deps.resolveConversationAdd) {
    obsLogger.warn("skill.handleForceArchive.done", { req_id: requestId, code: 50301, dur_ms: Date.now() - t0, reason: "not_wired" });
    return errorEnvelope(50301, "skill force-archive not wired (resolveConversationAdd missing)", requestId);
  }

  const parsed = forceArchiveRequestSchema.safeParse(body);
  if (!parsed.success) {
    obsLogger.warn("skill.handleForceArchive.done", { req_id: requestId, code: 40001, dur_ms: Date.now() - t0, reason: "schema" });
    return errorEnvelope(40001, formatZodErr(parsed.error), requestId);
  }
  const input = parsed.data;

  const wired = await deps.resolveConversationAdd(auth.serviceId);
  if (!wired) {
    obsLogger.warn("skill.handleForceArchive.done", { req_id: requestId, code: 50301, dur_ms: Date.now() - t0, reason: "not_wired_for_instance" });
    return errorEnvelope(50301, "skill force-archive not wired for this instance", requestId);
  }

  const sess = {
    // 2026-08-04 修复: 缺 instance_id 会让 trigger.archive → serializeAgentTuple
    // 抛 `instance_id must be a non-empty string`, handler 把它包成 envelope
    // 50001 返给 proxy, 面板 / mem:create-skill "强制归档" 100% 失败。
    // 跟 handleExtract / handleConversationAdd 保持一致, 从 auth.serviceId 兜底。
    instance_id: auth.serviceId,
    space_id: input.space_id,
    user_id: input.user_id,
    team_id: input.team_id,
    agent_id: input.agent_id,
    session_id: input.session_id,
  };

  try {
    // 读取当前 buffer
    const [current, meta] = await Promise.all([
      wired.buffer.readCurrent(sess),
      wired.buffer.readMeta(sess),
    ]);

    // Buffer 为空：无需归档
    if (!current.messages || current.messages.length === 0) {
      obsLogger.info("skill.handleForceArchive.done", { req_id: requestId, code: 0, dur_ms: Date.now() - t0, status: "empty" });
      return successEnvelope({ status: "empty", message: "No messages in buffer to archive" }, requestId);
    }

    // 无条件调 trigger.archive（跳过阈值判断）
    const archiveRes = await wired.trigger.archive({
      session: sess,
      bufferAtTrigger: { messages: current.messages },
      taskRefId: input.task_id,
      reason: input.reason,
      perfRequestId: requestId,
    });

    // 归档后清空 buffer + 重置 meta（与 add-handler 归档后行为一致）
    const nowMs = Date.now();
    await Promise.all([
      wired.buffer.writeCurrent(sess, { messages: [] }),
      wired.buffer.writeMeta(sess, {
        session_id: sess.session_id,
        space_id: sess.space_id,
        user_id: sess.user_id,
        team_id: sess.team_id,
        agent_id: sess.agent_id,
        tool_call_count: 0,
        byte_count: 0,
        last_appended_at_ms: nowMs,
        last_archived_at_ms: archiveRes.archivedAtMs,
      }),
    ]);

    obsLogger.info("skill.handleForceArchive.done", {
      req_id: requestId, code: 0, dur_ms: Date.now() - t0,
      status: "archived", task_id: archiveRes.taskId,
    });
    return successEnvelope({
      status: "archived",
      task_id: archiveRes.taskId,
      archived_at_ms: archiveRes.archivedAtMs,
      archive_key: archiveRes.archiveKey,
    }, requestId);
  } catch (err) {
    deps.logger.warn(`${TAG} /v3/skill/conversation/force-archive failed: ${(err as Error).message} req_id=${requestId}`);
    obsLogger.error("skill.handleForceArchive.done", { req_id: requestId, dur_ms: Date.now() - t0 }, err instanceof Error ? err : undefined);
    return errorEnvelope(50001, (err as Error).message ?? "internal error", requestId);
  }
}

// ═════════════════════════════════════════════════════════════════════
//  Local folder report
//  The user id comes from the same user-key check as /v3/meta/auth/verify.
//  The body must not choose the user id and must not carry file bytes.
// ═════════════════════════════════════════════════════════════════════

async function resolveInventoryCaller(
  userKey: string,
  auth: V2AuthContext,
  deps: SkillRouterDeps,
  requestId: string,
): Promise<{ ok: true; userId: string } | { ok: false; envelope: ApiResponseEnvelope }> {
  if (!deps.getMetadataService) {
    return { ok: false, envelope: errorEnvelope(401, "invalid_user_key", requestId) };
  }
  const meta = await deps.getMetadataService(auth.serviceId);
  const result = await authenticateV3(userKey, meta);
  if (!result.ok || !result.ctx?.userId) {
    return { ok: false, envelope: errorEnvelope(401, "invalid_user_key", requestId) };
  }
  return { ok: true, userId: result.ctx.userId };
}

export async function resolveInventoryCore(
  auth: V2AuthContext,
  deps: SkillRouterDeps,
  requestId: string,
): Promise<{ ok: true; core: SkillCore } | { ok: false; envelope: ApiResponseEnvelope }> {
  let core: SkillCore | undefined;
  if (deps.resolveSkillCore) core = await deps.resolveSkillCore(auth.serviceId);
  if (!core) core = deps.getSkillCore();
  if (!core) return { ok: false, envelope: errorEnvelope(404, "Skill module not enabled", requestId) };
  return { ok: true, core };
}

function inventoryFailure(e: unknown, requestId: string, deps: SkillRouterDeps): ApiResponseEnvelope {
  if (e instanceof Error && e.message === "LOCAL_SKILL_INVENTORY_UNSUPPORTED") {
    return errorEnvelope(50301, "local skill inventory requires the sqlite skill store", requestId);
  }
  if (e instanceof Error && e.message === "LOCAL_SKILL_PATH_REJECTED") {
    return errorEnvelope(40001, "relative_path is not allowed", requestId);
  }
  deps.logger.warn(`${TAG} local skill inventory failed: ${(e as Error).message} req_id=${requestId}`);
  return errorEnvelope(50001, (e as Error).message ?? "internal error", requestId);
}

/** `POST /v3/skill/local-inventory/replace` — full snapshot for one machine. */
export async function handleLocalInventoryReplace(
  body: unknown,
  auth: V2AuthContext,
  requestId: string,
  deps: SkillRouterDeps,
): Promise<ApiResponseEnvelope> {
  const parsed = localInventoryReplaceSchema.safeParse(body);
  if (!parsed.success) return errorEnvelope(40001, formatZodErr(parsed.error), requestId);
  const caller = await resolveInventoryCaller(parsed.data.user_key, auth, deps, requestId);
  if (!caller.ok) return caller.envelope;
  const loaded = await resolveInventoryCore(auth, deps, requestId);
  if (!loaded.ok) return loaded.envelope;
  try {
    const result = loaded.core.replaceLocalSkillInventory({
      user_id: caller.userId,
      machine_id: parsed.data.machine_id,
      items: parsed.data.items.map((item) => ({
        ...item,
        content_hash: item.content_hash.toLowerCase(),
      })),
    });
    obsLogger.info("skill.handleLocalInventoryReplace.done", {
      req_id: requestId, code: 0, user_id: caller.userId, machine_id: result.machine_id, count: result.count,
    });
    return successEnvelope(result, requestId);
  } catch (e) {
    return inventoryFailure(e, requestId, deps);
  }
}

/** `POST /v3/skill/local-inventory/list` — this user's present rows only. */
export async function handleLocalInventoryList(
  body: unknown,
  auth: V2AuthContext,
  requestId: string,
  deps: SkillRouterDeps,
): Promise<ApiResponseEnvelope> {
  const parsed = localInventoryListSchema.safeParse(body);
  if (!parsed.success) return errorEnvelope(40001, formatZodErr(parsed.error), requestId);
  const caller = await resolveInventoryCaller(parsed.data.user_key, auth, deps, requestId);
  if (!caller.ok) return caller.envelope;
  const loaded = await resolveInventoryCore(auth, deps, requestId);
  if (!loaded.ok) return loaded.envelope;
  try {
    const items = loaded.core.listLocalSkillInventory({
      user_id: caller.userId,
      machine_id: parsed.data.machine_id,
    });
    obsLogger.info("skill.handleLocalInventoryList.done", {
      req_id: requestId, code: 0, user_id: caller.userId, count: items.length,
    });
    return successEnvelope({ items }, requestId);
  } catch (e) {
    return inventoryFailure(e, requestId, deps);
  }
}

// ═════════════════════════════════════════════════════════════════════
//  Team catalog and usage events
// ═════════════════════════════════════════════════════════════════════

type CatalogMeta = {
  getTeamMember(teamId: string, userId: string): Promise<{ status?: string; role?: string } | null>;
  listTeamsByUser(
    userId: string,
    pagination: { limit: number; offset: number },
  ): Promise<{ items: Array<{ team_id: string; status?: string }>; total: number }>;
  listTeamMembers(
    teamId: string,
    pagination: { limit: number; offset: number },
  ): Promise<{ items: Array<{ user_id: string; status?: string }>; total: number }>;
  getUserById(userId: string): Promise<{ username?: string; display_name?: string | null } | null>;
  getAssetById(assetId: string): Promise<{ owner_user_id?: string; visibility?: string } | null>;
  listAssetsByTeam(
    teamId: string,
    pagination: { limit: number; offset: number },
    filter: { asset_type: "skill"; owner_user_id: string },
  ): Promise<{ items: Array<{ asset_id: string; visibility: string; source_type: string }>; total: number }>;
};

/** The sync of machine skills reads who owns a copy from the asset of the copy. */
export function skillOwnerLookup(meta: CatalogMeta) {
  return async (skillId: string): Promise<string | null> => (await meta.getAssetById(skillId))?.owner_user_id ?? null;
}

/** The owner of a skill only while its asset is private, else null. */
export function privateSkillOwnerLookup(meta: CatalogMeta) {
  return async (skillId: string): Promise<string | null> => {
    const asset = await meta.getAssetById(skillId);
    return asset?.visibility === "private" ? asset.owner_user_id ?? null : null;
  };
}

export function syncedCopyAssets(meta: CatalogMeta): SyncedCopyAssets {
  return {
    ownerOf: skillOwnerLookup(meta),
    listOf: async (teamId, ownerId) => {
      const copies = [];
      for (let offset = 0; ; offset += 100) {
        const page = await meta.listAssetsByTeam(teamId, { limit: 100, offset }, { asset_type: "skill", owner_user_id: ownerId });
        for (const asset of page.items) {
          if (asset.source_type === SYNCED_ORIGIN) copies.push({ skill_id: asset.asset_id, visibility: asset.visibility });
        }
        if (offset + page.items.length >= page.total || page.items.length === 0) return copies;
      }
    },
  };
}

export async function resolveCatalogUser(
  userKey: string,
  auth: V2AuthContext,
  deps: SkillRouterDeps,
  requestId: string,
): Promise<
  { ok: true; userId: string; isSystemAdmin: boolean; meta: CatalogMeta }
  | { ok: false; envelope: ApiResponseEnvelope }
> {
  if (!deps.getMetadataService) {
    return { ok: false, envelope: errorEnvelope(401, "invalid_user_key", requestId) };
  }
  const meta = await deps.getMetadataService(auth.serviceId);
  const result = await authenticateV3(userKey, meta);
  if (!result.ok || !result.ctx?.userId) {
    return { ok: false, envelope: errorEnvelope(401, "invalid_user_key", requestId) };
  }
  return {
    ok: true,
    userId: result.ctx.userId,
    isSystemAdmin: result.ctx.isSystemAdmin,
    meta: meta as unknown as CatalogMeta,
  };
}

async function catalogWriteAllowed(meta: CatalogMeta, userId: string, isSystemAdmin: boolean, teamId: string): Promise<boolean> {
  if (isSystemAdmin) return true;
  const member = await meta.getTeamMember(teamId, userId);
  return member?.status === "active" && member.role === "admin";
}

/** A current admin of the team. A system admin gets no pass: personal copies are for the admins of their team. */
export async function isActiveTeamAdmin(meta: CatalogMeta, teamId: string, userId: string): Promise<boolean> {
  const member = await meta.getTeamMember(teamId, userId);
  return member?.status === "active" && member.role === "admin";
}

async function catalogReadAllowed(meta: CatalogMeta, userId: string, isSystemAdmin: boolean, teamId: string): Promise<boolean> {
  if (isSystemAdmin) return true;
  const member = await meta.getTeamMember(teamId, userId);
  return member?.status === "active";
}

export async function activeCatalogTeamIds(meta: CatalogMeta, userId: string): Promise<string[]> {
  const ids: string[] = [];
  let offset = 0;
  const limit = 100;
  for (;;) {
    const page = await meta.listTeamsByUser(userId, { limit, offset });
    const items = page.items ?? [];
    for (const team of items) {
      if (team.status === "archived") continue;
      const member = await meta.getTeamMember(team.team_id, userId);
      if (member?.status === "active") ids.push(team.team_id);
    }
    offset += items.length;
    if (items.length === 0 || offset >= page.total) break;
  }
  return ids;
}

function adminRequired(requestId: string): ApiResponseEnvelope {
  return errorEnvelope(40301, "team catalog write requires a team admin", requestId, {
    error_code: "TEAM_CATALOG_ADMIN_REQUIRED",
  });
}

export function catalogFailure(e: unknown, requestId: string, deps: SkillRouterDeps): ApiResponseEnvelope {
  if (e instanceof TeamCatalogError) {
    if (e.code === "UNSUPPORTED") {
      return errorEnvelope(50301, "team catalog requires the sqlite skill store", requestId);
    }
    if (e.code === "TOO_LARGE") return errorEnvelope(41301, e.message, requestId);
    if (e.code === "INVALID") return errorEnvelope(40001, e.message, requestId);
    if (e.code === "VERSION_CONFLICT") {
      return errorEnvelope(40901, e.message, requestId, { error_code: "TEAM_CATALOG_VERSION_CONFLICT", ...e.details });
    }
    if (e.code === "STALE") {
      return errorEnvelope(40901, e.message, requestId, { error_code: "TEAM_CATALOG_REQUEST_STALE", ...e.details });
    }
    if (e.code === "REQUEST_LIMIT") {
      return errorEnvelope(42901, e.message, requestId, { error_code: "TEAM_CATALOG_REQUEST_LIMIT", ...e.details });
    }
    if (e.code === "REQUEST_NOT_FOUND") {
      return errorEnvelope(40401, e.message, requestId, { error_code: "TEAM_CATALOG_REQUEST_NOT_FOUND" });
    }
    if (e.code === "REQUEST_NOT_PENDING") {
      return errorEnvelope(40902, e.message, requestId, { error_code: "TEAM_CATALOG_REQUEST_NOT_PENDING", ...e.details });
    }
    if (e.code === "UPLOAD_PARTS_MISSING") {
      return errorEnvelope(40901, e.message, requestId, { error_code: "TEAM_CATALOG_UPLOAD_PARTS_MISSING", ...e.details });
    }
    return errorEnvelope(50001, e.message, requestId);
  }
  if (e instanceof SkillResourceError) {
    if (e.code === "RESOURCE_TOO_LARGE") return errorEnvelope(41301, e.message, requestId);
    if (e.code === "INVALID_PATH") return errorEnvelope(40001, e.message, requestId);
  }
  if (e instanceof Error && e.message === "LOCAL_SKILL_USAGE_UNSUPPORTED") {
    return errorEnvelope(50301, "skill usage requires the sqlite skill store", requestId);
  }
  deps.logger.warn(`${TAG} team catalog or usage failed: ${(e as Error).message} req_id=${requestId}`);
  return errorEnvelope(50001, (e as Error).message ?? "internal error", requestId);
}

/**
 * Direct writes are closed: every change goes through a request that an admin approves. The answer
 * keeps the admin-required code because older plugin builds turn it into a change request.
 */
export async function handleTeamCatalogUpsert(
  _body: unknown,
  _auth: V2AuthContext,
  requestId: string,
  _deps: SkillRouterDeps,
): Promise<ApiResponseEnvelope> {
  return errorEnvelope(40301, "direct catalog writes are closed; submit a change request", requestId, {
    error_code: "TEAM_CATALOG_ADMIN_REQUIRED",
  });
}

export async function handleTeamCatalogDelete(
  body: unknown,
  auth: V2AuthContext,
  requestId: string,
  deps: SkillRouterDeps,
): Promise<ApiResponseEnvelope> {
  const parsed = teamCatalogDeleteSchema.safeParse(body);
  if (!parsed.success) return errorEnvelope(40001, formatZodErr(parsed.error), requestId);
  const caller = await resolveCatalogUser(parsed.data.user_key, auth, deps, requestId);
  if (!caller.ok) return caller.envelope;
  if (!(await catalogWriteAllowed(caller.meta, caller.userId, caller.isSystemAdmin, parsed.data.team_id))) {
    return adminRequired(requestId);
  }
  const loaded = await resolveInventoryCore(auth, deps, requestId);
  if (!loaded.ok) return loaded.envelope;
  try {
    const deleted = await loaded.core.deleteTeamCatalog({
      team_id: parsed.data.team_id,
      kind: parsed.data.kind,
      name: parsed.data.name,
    });
    return successEnvelope({
      team_id: parsed.data.team_id,
      kind: parsed.data.kind,
      name: parsed.data.name,
      deleted,
    }, requestId);
  } catch (e) {
    return catalogFailure(e, requestId, deps);
  }
}

export async function handleTeamCatalogList(
  body: unknown,
  auth: V2AuthContext,
  requestId: string,
  deps: SkillRouterDeps,
): Promise<ApiResponseEnvelope> {
  const parsed = teamCatalogListSchema.safeParse(body);
  if (!parsed.success) return errorEnvelope(40001, formatZodErr(parsed.error), requestId);
  const caller = await resolveCatalogUser(parsed.data.user_key, auth, deps, requestId);
  if (!caller.ok) return caller.envelope;
  let teamIds: string[];
  if (parsed.data.team_id) {
    if (!(await catalogReadAllowed(caller.meta, caller.userId, caller.isSystemAdmin, parsed.data.team_id))) {
      return errorEnvelope(40301, "team catalog read requires an active team member", requestId);
    }
    teamIds = [parsed.data.team_id];
  } else {
    teamIds = await activeCatalogTeamIds(caller.meta, caller.userId);
  }
  const loaded = await resolveInventoryCore(auth, deps, requestId);
  if (!loaded.ok) return loaded.envelope;
  try {
    const items = loaded.core.listTeamCatalog(teamIds, parsed.data.kind);
    return successEnvelope({ items }, requestId);
  } catch (e) {
    return catalogFailure(e, requestId, deps);
  }
}

export async function handleTeamCatalogGet(
  body: unknown,
  auth: V2AuthContext,
  requestId: string,
  deps: SkillRouterDeps,
): Promise<ApiResponseEnvelope> {
  const parsed = teamCatalogGetSchema.safeParse(body);
  if (!parsed.success) return errorEnvelope(40001, formatZodErr(parsed.error), requestId);
  const caller = await resolveCatalogUser(parsed.data.user_key, auth, deps, requestId);
  if (!caller.ok) return caller.envelope;
  if (!(await catalogReadAllowed(caller.meta, caller.userId, caller.isSystemAdmin, parsed.data.team_id))) {
    return errorEnvelope(40301, "team catalog read requires an active team member", requestId);
  }
  const loaded = await resolveInventoryCore(auth, deps, requestId);
  if (!loaded.ok) return loaded.envelope;
  try {
    const result = await loaded.core.getTeamCatalog({
      team_id: parsed.data.team_id,
      kind: parsed.data.kind,
      name: parsed.data.name,
    });
    if (!result) return errorEnvelope(40401, "team catalog item not found", requestId);
    return successEnvelope(result, requestId);
  } catch (e) {
    return catalogFailure(e, requestId, deps);
  }
}

/** The public shape of a version row: the item key is already in the request, `item_id` is internal. */
function historyVersionRow({ item_id: _itemId, team_id: _teamId, kind: _kind, name: _name, ...row }: TeamCatalogVersionSummary) {
  return row;
}

/** `POST /v3/skill/team-catalog/history/list` — version rows of one item, newest first, for any active team member. */
export async function handleTeamCatalogHistoryList(
  body: unknown,
  auth: V2AuthContext,
  requestId: string,
  deps: SkillRouterDeps,
): Promise<ApiResponseEnvelope> {
  const parsed = teamCatalogHistoryListSchema.safeParse(body);
  if (!parsed.success) return errorEnvelope(40001, formatZodErr(parsed.error), requestId);
  const caller = await resolveCatalogUser(parsed.data.user_key, auth, deps, requestId);
  if (!caller.ok) return caller.envelope;
  if (!(await catalogReadAllowed(caller.meta, caller.userId, caller.isSystemAdmin, parsed.data.team_id))) {
    return errorEnvelope(40301, "team catalog read requires an active team member", requestId);
  }
  const loaded = await resolveInventoryCore(auth, deps, requestId);
  if (!loaded.ok) return loaded.envelope;
  try {
    const versions = loaded.core.listTeamCatalogVersions({
      team_id: parsed.data.team_id,
      kind: parsed.data.kind,
      name: parsed.data.name,
      limit: parsed.data.limit ?? DEFAULT_HISTORY_LIST_LIMIT,
    });
    return successEnvelope({ versions: versions.map(historyVersionRow) }, requestId);
  } catch (e) {
    return catalogFailure(e, requestId, deps);
  }
}

/** `POST /v3/skill/team-catalog/history/get` — one version with its files, for any active team member. */
export async function handleTeamCatalogHistoryGet(
  body: unknown,
  auth: V2AuthContext,
  requestId: string,
  deps: SkillRouterDeps,
): Promise<ApiResponseEnvelope> {
  const parsed = teamCatalogHistoryGetSchema.safeParse(body);
  if (!parsed.success) return errorEnvelope(40001, formatZodErr(parsed.error), requestId);
  const caller = await resolveCatalogUser(parsed.data.user_key, auth, deps, requestId);
  if (!caller.ok) return caller.envelope;
  if (!(await catalogReadAllowed(caller.meta, caller.userId, caller.isSystemAdmin, parsed.data.team_id))) {
    return errorEnvelope(40301, "team catalog read requires an active team member", requestId);
  }
  const loaded = await resolveInventoryCore(auth, deps, requestId);
  if (!loaded.ok) return loaded.envelope;
  try {
    const result = await loaded.core.getTeamCatalogVersion({
      team_id: parsed.data.team_id,
      kind: parsed.data.kind,
      name: parsed.data.name,
      version: parsed.data.version,
    });
    if (!result) return errorEnvelope(40401, "team catalog version not found", requestId);
    return successEnvelope({ version: historyVersionRow(result.version), files: result.files }, requestId);
  } catch (e) {
    return catalogFailure(e, requestId, deps);
  }
}

// ─── Member requests: a member stages a plugin, a team admin approves or rejects it ───

const DEFAULT_REQUEST_LIST_LIMIT = 50;
const DEFAULT_HISTORY_LIST_LIMIT = 50;

function memberRequired(requestId: string): ApiResponseEnvelope {
  return errorEnvelope(40301, "team catalog request requires an active team member", requestId, {
    error_code: "TEAM_CATALOG_MEMBER_REQUIRED",
  });
}

/** Load a request and decide who may act on it: `admin` = team admin, `submitter` = the member who sent it. */
async function loadCatalogRequest(
  requestIdValue: string,
  caller: { userId: string; isSystemAdmin: boolean; meta: CatalogMeta },
  core: SkillCore,
  requestId: string,
): Promise<
  { ok: true; isAdmin: boolean; isSubmitter: boolean }
  | { ok: false; envelope: ApiResponseEnvelope }
> {
  const found = core.getTeamCatalogRequestRecord(requestIdValue);
  if (!found) {
    return {
      ok: false,
      envelope: errorEnvelope(40401, "team catalog request not found", requestId, {
        error_code: "TEAM_CATALOG_REQUEST_NOT_FOUND",
      }),
    };
  }
  // The submitter only acts while still an active member of the team; a removed member loses access.
  return {
    ok: true,
    isAdmin: await catalogWriteAllowed(caller.meta, caller.userId, caller.isSystemAdmin, found.team_id),
    isSubmitter: found.submitted_by === caller.userId
      && await catalogReadAllowed(caller.meta, caller.userId, caller.isSystemAdmin, found.team_id),
  };
}

function requestForbidden(
  requestId: string,
  message = "only the submitter or a team admin may do this",
): ApiResponseEnvelope {
  return errorEnvelope(40301, message, requestId, {
    error_code: "TEAM_CATALOG_REQUEST_FORBIDDEN",
  });
}

/** `POST /v3/skill/team-catalog/request/submit` — any active member stages a plugin for admin review. */
export async function handleTeamCatalogRequestSubmit(
  body: unknown,
  auth: V2AuthContext,
  requestId: string,
  deps: SkillRouterDeps,
): Promise<ApiResponseEnvelope> {
  const parsed = teamCatalogRequestSubmitSchema.safeParse(body);
  if (!parsed.success) return errorEnvelope(40001, formatZodErr(parsed.error), requestId);
  const caller = await resolveCatalogUser(parsed.data.user_key, auth, deps, requestId);
  if (!caller.ok) return caller.envelope;
  if (!(await catalogReadAllowed(caller.meta, caller.userId, caller.isSystemAdmin, parsed.data.team_id))) {
    return memberRequired(requestId);
  }
  const loaded = await resolveInventoryCore(auth, deps, requestId);
  if (!loaded.ok) return loaded.envelope;
  try {
    const result = await loaded.core.submitTeamCatalogRequest({
      team_id: parsed.data.team_id,
      kind: parsed.data.kind,
      name: parsed.data.name,
      description: parsed.data.description,
      base_version: parsed.data.base_version ?? 0,
      note: parsed.data.note,
      upstream_url: parsed.data.upstream_url,
      upstream_path: parsed.data.upstream_path,
      upstream_commit: parsed.data.upstream_commit,
      upstream_entry: parsed.data.upstream_entry,
      submitted_by: caller.userId,
      files: parsed.data.files,
      zip_base64: parsed.data.zip_base64,
      zip_upload: parsed.data.zip_upload,
    });
    return successEnvelope(result, requestId);
  } catch (e) {
    return catalogFailure(e, requestId, deps);
  }
}

/**
 * `POST /v3/skill/team-catalog/request/upload-part` — one part of a package zip that a later
 * `request/submit` names with `zip_upload`. The same callers as `request/submit`.
 */
export async function handleTeamCatalogRequestUploadPart(
  body: unknown,
  auth: V2AuthContext,
  requestId: string,
  deps: SkillRouterDeps,
): Promise<ApiResponseEnvelope> {
  const parsed = teamCatalogRequestUploadPartSchema.safeParse(body);
  if (!parsed.success) return errorEnvelope(40001, formatZodErr(parsed.error), requestId);
  const caller = await resolveCatalogUser(parsed.data.user_key, auth, deps, requestId);
  if (!caller.ok) return caller.envelope;
  if (!(await catalogReadAllowed(caller.meta, caller.userId, caller.isSystemAdmin, parsed.data.team_id))) {
    return memberRequired(requestId);
  }
  const loaded = await resolveInventoryCore(auth, deps, requestId);
  if (!loaded.ok) return loaded.envelope;
  try {
    const result = loaded.core.putTeamCatalogUploadPart({
      user_id: caller.userId,
      team_id: parsed.data.team_id,
      upload_id: parsed.data.upload_id,
      index: parsed.data.index,
      total: parsed.data.total,
      size: parsed.data.size,
      sha256: parsed.data.sha256,
      data: parsed.data.data,
    });
    return successEnvelope(result, requestId);
  } catch (e) {
    return catalogFailure(e, requestId, deps);
  }
}

/**
 * `POST /v3/skill/team-catalog/request/submit-changes` — the same request as `request/submit`, but the caller
 * sends only the changes of the live version.
 */
export async function handleTeamCatalogRequestSubmitChanges(
  body: unknown,
  auth: V2AuthContext,
  requestId: string,
  deps: SkillRouterDeps,
): Promise<ApiResponseEnvelope> {
  const parsed = teamCatalogRequestSubmitChangesSchema.safeParse(body);
  if (!parsed.success) return errorEnvelope(40001, formatZodErr(parsed.error), requestId);
  const caller = await resolveCatalogUser(parsed.data.user_key, auth, deps, requestId);
  if (!caller.ok) return caller.envelope;
  if (!(await catalogReadAllowed(caller.meta, caller.userId, caller.isSystemAdmin, parsed.data.team_id))) {
    return memberRequired(requestId);
  }
  const loaded = await resolveInventoryCore(auth, deps, requestId);
  if (!loaded.ok) return loaded.envelope;
  try {
    const { user_key: _userKey, ...changes } = parsed.data;
    const result = await loaded.core.submitTeamCatalogChanges({ ...changes, submitted_by: caller.userId });
    return successEnvelope(result, requestId);
  } catch (e) {
    return catalogFailure(e, requestId, deps);
  }
}

/**
 * `POST /v3/skill/team-catalog/request/list` — `review`: pending requests of the teams where the
 * caller is admin; `mine`: the caller's own requests in any status, in teams where the caller is an active member. Both newest first, bounded by limit.
 */
export async function handleTeamCatalogRequestList(
  body: unknown,
  auth: V2AuthContext,
  requestId: string,
  deps: SkillRouterDeps,
): Promise<ApiResponseEnvelope> {
  const parsed = teamCatalogRequestListSchema.safeParse(body);
  if (!parsed.success) return errorEnvelope(40001, formatZodErr(parsed.error), requestId);
  const caller = await resolveCatalogUser(parsed.data.user_key, auth, deps, requestId);
  if (!caller.ok) return caller.envelope;
  let teamIds: string[];
  if (parsed.data.team_id) {
    if (!(await catalogReadAllowed(caller.meta, caller.userId, caller.isSystemAdmin, parsed.data.team_id))) {
      return memberRequired(requestId);
    }
    teamIds = [parsed.data.team_id];
  } else {
    teamIds = await activeCatalogTeamIds(caller.meta, caller.userId);
  }
  const adminTeamIds: string[] = [];
  for (const teamId of teamIds) {
    if (await catalogWriteAllowed(caller.meta, caller.userId, caller.isSystemAdmin, teamId)) adminTeamIds.push(teamId);
  }
  const loaded = await resolveInventoryCore(auth, deps, requestId);
  if (!loaded.ok) return loaded.envelope;
  try {
    const limit = parsed.data.limit ?? DEFAULT_REQUEST_LIST_LIMIT;
    const review = await loaded.core.listTeamCatalogRequests({ team_ids: adminTeamIds, status: "pending", limit });
    // A former member keeps no view of their old requests: only teams where they are still active.
    const mine = await loaded.core.listTeamCatalogRequests({
      team_ids: teamIds,
      submitted_by: caller.userId,
      limit,
    });
    return successEnvelope({ review, mine }, requestId);
  } catch (e) {
    return catalogFailure(e, requestId, deps);
  }
}

/** `POST /v3/skill/team-catalog/request/get` — request and staged files, for a team admin or the submitter. */
export async function handleTeamCatalogRequestGet(
  body: unknown,
  auth: V2AuthContext,
  requestId: string,
  deps: SkillRouterDeps,
): Promise<ApiResponseEnvelope> {
  const parsed = teamCatalogRequestIdBodySchema.safeParse(body);
  if (!parsed.success) return errorEnvelope(40001, formatZodErr(parsed.error), requestId);
  const caller = await resolveCatalogUser(parsed.data.user_key, auth, deps, requestId);
  if (!caller.ok) return caller.envelope;
  const loaded = await resolveInventoryCore(auth, deps, requestId);
  if (!loaded.ok) return loaded.envelope;
  try {
    const access = await loadCatalogRequest(parsed.data.request_id, caller, loaded.core, requestId);
    if (!access.ok) return access.envelope;
    if (!access.isAdmin && !access.isSubmitter) return requestForbidden(requestId);
    const result = await loaded.core.getTeamCatalogRequest(parsed.data.request_id);
    if (!result) throw new TeamCatalogError("REQUEST_NOT_FOUND", "team catalog request not found");
    return successEnvelope(result, requestId);
  } catch (e) {
    return catalogFailure(e, requestId, deps);
  }
}

/** `POST /v3/skill/team-catalog/request/approve` — team admin publishes the request as a new catalog version. */
export async function handleTeamCatalogRequestApprove(
  body: unknown,
  auth: V2AuthContext,
  requestId: string,
  deps: SkillRouterDeps,
): Promise<ApiResponseEnvelope> {
  const parsed = teamCatalogRequestIdBodySchema.safeParse(body);
  if (!parsed.success) return errorEnvelope(40001, formatZodErr(parsed.error), requestId);
  const caller = await resolveCatalogUser(parsed.data.user_key, auth, deps, requestId);
  if (!caller.ok) return caller.envelope;
  const loaded = await resolveInventoryCore(auth, deps, requestId);
  if (!loaded.ok) return loaded.envelope;
  try {
    const access = await loadCatalogRequest(parsed.data.request_id, caller, loaded.core, requestId);
    if (!access.ok) return access.envelope;
    if (!access.isAdmin) return adminRequired(requestId);
    const result = await loaded.core.approveTeamCatalogRequest({
      request_id: parsed.data.request_id,
      approved_by: caller.userId,
    });
    return successEnvelope(result, requestId);
  } catch (e) {
    return catalogFailure(e, requestId, deps);
  }
}

/** `POST /v3/skill/team-catalog/request/reject` — team admin closes the request with an optional reason. */
export async function handleTeamCatalogRequestReject(
  body: unknown,
  auth: V2AuthContext,
  requestId: string,
  deps: SkillRouterDeps,
): Promise<ApiResponseEnvelope> {
  const parsed = teamCatalogRequestRejectSchema.safeParse(body);
  if (!parsed.success) return errorEnvelope(40001, formatZodErr(parsed.error), requestId);
  const caller = await resolveCatalogUser(parsed.data.user_key, auth, deps, requestId);
  if (!caller.ok) return caller.envelope;
  const loaded = await resolveInventoryCore(auth, deps, requestId);
  if (!loaded.ok) return loaded.envelope;
  try {
    const access = await loadCatalogRequest(parsed.data.request_id, caller, loaded.core, requestId);
    if (!access.ok) return access.envelope;
    if (!access.isAdmin) return adminRequired(requestId);
    const request = await loaded.core.rejectTeamCatalogRequest({
      request_id: parsed.data.request_id,
      decided_by: caller.userId,
      reason: parsed.data.reason,
    });
    return successEnvelope({ request }, requestId);
  } catch (e) {
    return catalogFailure(e, requestId, deps);
  }
}

/** `POST /v3/skill/team-catalog/request/withdraw` — the submitter takes back a pending request. */
export async function handleTeamCatalogRequestWithdraw(
  body: unknown,
  auth: V2AuthContext,
  requestId: string,
  deps: SkillRouterDeps,
): Promise<ApiResponseEnvelope> {
  const parsed = teamCatalogRequestIdBodySchema.safeParse(body);
  if (!parsed.success) return errorEnvelope(40001, formatZodErr(parsed.error), requestId);
  const caller = await resolveCatalogUser(parsed.data.user_key, auth, deps, requestId);
  if (!caller.ok) return caller.envelope;
  const loaded = await resolveInventoryCore(auth, deps, requestId);
  if (!loaded.ok) return loaded.envelope;
  try {
    const access = await loadCatalogRequest(parsed.data.request_id, caller, loaded.core, requestId);
    if (!access.ok) return access.envelope;
    if (!access.isSubmitter) return requestForbidden(requestId, "only the submitter may withdraw a request");
    const request = await loaded.core.withdrawTeamCatalogRequest({
      request_id: parsed.data.request_id,
      withdrawn_by: caller.userId,
    });
    return successEnvelope({ request }, requestId);
  } catch (e) {
    return catalogFailure(e, requestId, deps);
  }
}

export async function handleUsageRecord(
  body: unknown,
  auth: V2AuthContext,
  requestId: string,
  deps: SkillRouterDeps,
): Promise<ApiResponseEnvelope> {
  const parsed = usageRecordSchema.safeParse(body);
  if (!parsed.success) return errorEnvelope(40001, formatZodErr(parsed.error), requestId);
  const caller = await resolveCatalogUser(parsed.data.user_key, auth, deps, requestId);
  if (!caller.ok) return caller.envelope;
  const loaded = await resolveInventoryCore(auth, deps, requestId);
  if (!loaded.ok) return loaded.envelope;
  try {
    // Read once for the batch. Only a team that the user is an active member of reaches Core.
    const named = parsed.data.events.some((event) => event.team_id !== undefined);
    const teams = new Set(named ? await activeCatalogTeamIds(caller.meta, caller.userId) : []);
    const { answers, ...saved } = await loaded.core.recordLocalSkillUsage({
      user_id: caller.userId,
      events: parsed.data.events.map((event) => ({
        event_id: event.event_id ?? randomUUID(),
        machine_id: event.machine_id,
        harness: event.harness,
        source: event.source,
        skill_name: event.skill_name,
        root_kind: event.root_kind ?? null,
        relative_path: event.relative_path ?? null,
        content_hash: event.content_hash ? event.content_hash.toLowerCase() : null,
        folder_hash: event.folder_hash ? event.folder_hash.toLowerCase() : null,
        team_id: event.team_id && teams.has(event.team_id) ? event.team_id : null,
        used_at_ms: event.used_at_ms,
        agent_id: event.agent_id,
        turn_id: event.turn_id,
        call_id: event.call_id,
      })),
    }, skillOwnerLookup(caller.meta));
    if (!named) return successEnvelope(saved, requestId);
    // One answer for each event that names a team, in event order; null when Core gives none.
    return successEnvelope({ ...saved, answers: answers.filter((_, i) => parsed.data.events[i]!.team_id !== undefined) }, requestId);
  } catch (e) {
    return catalogFailure(e, requestId, deps);
  }
}

export async function handleUsageList(
  body: unknown,
  auth: V2AuthContext,
  requestId: string,
  deps: SkillRouterDeps,
): Promise<ApiResponseEnvelope> {
  const parsed = usageListSchema.safeParse(body);
  if (!parsed.success) return errorEnvelope(40001, formatZodErr(parsed.error), requestId);
  const caller = await resolveCatalogUser(parsed.data.user_key, auth, deps, requestId);
  if (!caller.ok) return caller.envelope;
  const loaded = await resolveInventoryCore(auth, deps, requestId);
  if (!loaded.ok) return loaded.envelope;
  const { owner_user_id: owner = caller.userId, team_id } = parsed.data;
  try {
    if (owner !== caller.userId && !(team_id && await isActiveTeamAdmin(caller.meta, team_id, caller.userId))) {
      return errorEnvelope(40301, "only the owner or a team admin reads this", requestId, { error_code: "SKILL_SYNC_READ_REFUSED" });
    }
    const items = loaded.core.listLocalSkillUsage({
      user_id: owner,
      team_id,
      machine_id: parsed.data.machine_id,
      harness: parsed.data.harness,
      skill_name: parsed.data.skill_name,
      limit: parsed.data.limit ?? 100,
    });
    return successEnvelope({ items }, requestId);
  } catch (e) {
    return catalogFailure(e, requestId, deps);
  }
}

// ═════════════════════════════════════════════════════════════════════
//  Copies of a teammate's skill
//  A caller sees a skill or a copy only while an active team is shared.
// ═════════════════════════════════════════════════════════════════════

async function teammateIds(meta: CatalogMeta, userId: string): Promise<string[]> {
  const ids = new Set<string>();
  for (const teamId of await activeCatalogTeamIds(meta, userId)) {
    let offset = 0;
    for (;;) {
      const page = await meta.listTeamMembers(teamId, { limit: 100, offset });
      const items = page.items ?? [];
      for (const member of items) {
        if (member.status === "active" && member.user_id !== userId) ids.add(member.user_id);
      }
      offset += items.length;
      if (items.length === 0 || offset >= page.total) break;
    }
  }
  return [...ids];
}

async function sharesTeam(meta: CatalogMeta, userId: string, otherUserId: string): Promise<boolean> {
  if (userId === otherUserId) return false;
  for (const teamId of await activeCatalogTeamIds(meta, userId)) {
    if ((await meta.getTeamMember(teamId, otherUserId))?.status === "active") return true;
  }
  return false;
}

function memberNames(meta: CatalogMeta): (userId: string) => Promise<string> {
  const seen = new Map<string, Promise<string>>();
  return (userId) => {
    let name = seen.get(userId);
    if (!name) {
      name = meta.getUserById(userId).then((user) => user?.display_name || user?.username || userId);
      seen.set(userId, name);
    }
    return name;
  };
}

/** What one side of a copy sees. The requester never gets the owner's folder path or machine id. */
async function skillCopyView(
  copy: SkillCopyRecord,
  role: "owner" | "requester",
  nameOf: (userId: string) => Promise<string>,
  deps: SkillRouterDeps,
  /** False when the requester shares no team with the owner any more. */
  sharesOwner = true,
) {
  const common = {
    copy_id: copy.copy_id,
    role,
    name: copy.name,
    harness: copy.harness,
    status: copy.status,
    reason: copy.reason,
    requested_hash: copy.requested_hash,
    sent_hash: copy.sent_hash,
    created_at_ms: copy.created_at_ms,
    updated_at_ms: copy.updated_at_ms,
  };
  if (role === "owner") {
    return {
      ...common,
      requester_user_id: copy.requester_user_id,
      requester_name: await nameOf(copy.requester_user_id),
      root_kind: copy.root_kind,
      relative_path: copy.relative_path,
    };
  }
  return {
    ...common,
    owner_user_id: copy.owner_user_id,
    owner_name: await nameOf(copy.owner_user_id),
    owner_online: sharesOwner && (deps.isMachineOnline?.(copy.owner_user_id, copy.owner_machine_id) ?? false),
  };
}

/** A lost nudge costs a delay, never a request: the plugin reads its copies again on each connect. */
function nudge(deps: SkillRouterDeps, userId: string, machineId: string): void {
  try {
    deps.nudgeMachine?.(userId, machineId);
  } catch (e) {
    deps.logger.warn(`${TAG} skill copy nudge failed: ${(e as Error).name}`);
  }
}

function skillCopyNotFound(requestId: string): ApiResponseEnvelope {
  return errorEnvelope(40401, "skill copy not found", requestId, { error_code: "SKILL_COPY_NOT_FOUND" });
}

/** The log holds the error kind only: a message can name a file path of the skill. */
function skillCopyFailure(e: unknown, requestId: string, deps: SkillRouterDeps): ApiResponseEnvelope {
  if (e instanceof SkillCopyError) {
    if (e.code === "UNSUPPORTED") return errorEnvelope(50301, "skill copy requires the sqlite skill store", requestId);
    if (e.code === "NOT_FOUND") return skillCopyNotFound(requestId);
    return errorEnvelope(40902, e.message, requestId, { error_code: "SKILL_COPY_STATE_INVALID", status: e.status });
  }
  if (e instanceof TeamCatalogError || e instanceof SkillResourceError) return catalogFailure(e, requestId, deps);
  deps.logger.warn(`${TAG} skill copy failed: ${(e as Error).name} req_id=${requestId}`);
  return errorEnvelope(50001, "internal error", requestId);
}

/** `POST /v3/skill/team-skills/list` — personal skills of members of the caller's teams. */
export async function handleTeamSkillsList(
  body: unknown,
  auth: V2AuthContext,
  requestId: string,
  deps: SkillRouterDeps,
): Promise<ApiResponseEnvelope> {
  const parsed = teamSkillsListSchema.safeParse(body);
  if (!parsed.success) return errorEnvelope(40001, formatZodErr(parsed.error), requestId);
  const caller = await resolveCatalogUser(parsed.data.user_key, auth, deps, requestId);
  if (!caller.ok) return caller.envelope;
  const loaded = await resolveInventoryCore(auth, deps, requestId);
  if (!loaded.ok) return loaded.envelope;
  try {
    const entries = loaded.core.listTeamSkillEntries(await teammateIds(caller.meta, caller.userId));
    const skills = groupTeamSkills(entries, (userId, machineId) => deps.isMachineOnline?.(userId, machineId) ?? false);
    const nameOf = memberNames(caller.meta);
    const items = await Promise.all(skills.map(async (skill) => ({ ...skill, owner_name: await nameOf(skill.owner_user_id) })));
    obsLogger.info("skill.handleTeamSkillsList.done", {
      req_id: requestId, code: 0, user_id: caller.userId, count: items.length,
    });
    return successEnvelope({ items }, requestId);
  } catch (e) {
    return skillCopyFailure(e, requestId, deps);
  }
}

/** `POST /v3/skill/skill-copy/request` — ask for one teammate's skill on one of the caller's machines. */
export async function handleSkillCopyRequest(
  body: unknown,
  auth: V2AuthContext,
  requestId: string,
  deps: SkillRouterDeps,
): Promise<ApiResponseEnvelope> {
  const parsed = skillCopyRequestSchema.safeParse(body);
  if (!parsed.success) return errorEnvelope(40001, formatZodErr(parsed.error), requestId);
  const caller = await resolveCatalogUser(parsed.data.user_key, auth, deps, requestId);
  if (!caller.ok) return caller.envelope;
  const loaded = await resolveInventoryCore(auth, deps, requestId);
  if (!loaded.ok) return loaded.envelope;
  try {
    const source = loaded.core.getTeamSkillEntry(parsed.data.inventory_id);
    if (!source || !(await sharesTeam(caller.meta, caller.userId, source.user_id))) return skillCopyNotFound(requestId);
    const copy = loaded.core.requestSkillCopy({
      source, requester_user_id: caller.userId, requester_machine_id: parsed.data.machine_id,
    });
    if (copy.status === "waiting") nudge(deps, copy.owner_user_id, copy.owner_machine_id);
    obsLogger.info("skill.handleSkillCopyRequest.done", {
      req_id: requestId, code: 0, user_id: caller.userId, copy_id: copy.copy_id, status: copy.status,
    });
    return successEnvelope(await skillCopyView(copy, "requester", memberNames(caller.meta), deps), requestId);
  } catch (e) {
    return skillCopyFailure(e, requestId, deps);
  }
}

/** `POST /v3/skill/skill-copy/list` — the open work of one machine, and its recent results. */
export async function handleSkillCopyList(
  body: unknown,
  auth: V2AuthContext,
  requestId: string,
  deps: SkillRouterDeps,
): Promise<ApiResponseEnvelope> {
  const parsed = skillCopyListSchema.safeParse(body);
  if (!parsed.success) return errorEnvelope(40001, formatZodErr(parsed.error), requestId);
  const caller = await resolveCatalogUser(parsed.data.user_key, auth, deps, requestId);
  if (!caller.ok) return caller.envelope;
  const loaded = await resolveInventoryCore(auth, deps, requestId);
  if (!loaded.ok) return loaded.envelope;
  try {
    const rows = await loaded.core.listSkillCopies(caller.userId, parsed.data.machine_id);
    const nameOf = memberNames(caller.meta);
    const items = [];
    const shared = new Map<string, boolean>();
    const shares = async (userId: string) => {
      let known = shared.get(userId);
      if (known === undefined) shared.set(userId, (known = await sharesTeam(caller.meta, caller.userId, userId)));
      return known;
    };
    for (const copy of rows) {
      if (copy.requester_user_id === caller.userId) {
        items.push(await skillCopyView(copy, "requester", nameOf, deps, await shares(copy.owner_user_id)));
      } else if (await shares(copy.requester_user_id)) {
        items.push(await skillCopyView(copy, "owner", nameOf, deps));
      }
    }
    obsLogger.info("skill.handleSkillCopyList.done", {
      req_id: requestId, code: 0, user_id: caller.userId, count: items.length,
    });
    return successEnvelope({ items }, requestId);
  } catch (e) {
    return skillCopyFailure(e, requestId, deps);
  }
}

/** `POST /v3/skill/skill-copy/send` — the owner's machine sends the files, or why it cannot. */
export async function handleSkillCopySend(
  body: unknown,
  auth: V2AuthContext,
  requestId: string,
  deps: SkillRouterDeps,
): Promise<ApiResponseEnvelope> {
  const parsed = skillCopySendSchema.safeParse(body);
  if (!parsed.success) return errorEnvelope(40001, formatZodErr(parsed.error), requestId);
  const caller = await resolveCatalogUser(parsed.data.user_key, auth, deps, requestId);
  if (!caller.ok) return caller.envelope;
  const loaded = await resolveInventoryCore(auth, deps, requestId);
  if (!loaded.ok) return loaded.envelope;
  try {
    const found = loaded.core.findSkillCopy(parsed.data.copy_id);
    if (!found || found.owner_user_id !== caller.userId || found.owner_machine_id !== parsed.data.machine_id
      || !(await sharesTeam(caller.meta, caller.userId, found.requester_user_id))) {
      return skillCopyNotFound(requestId);
    }
    const copy = await loaded.core.sendSkillCopy({
      copy_id: found.copy_id, files: parsed.data.files, reason: parsed.data.reason,
    });
    nudge(deps, copy.requester_user_id, copy.requester_machine_id);
    obsLogger.info("skill.handleSkillCopySend.done", {
      req_id: requestId, code: 0, user_id: caller.userId, copy_id: copy.copy_id, status: copy.status,
      file_count: copy.files.length,
    });
    return successEnvelope(await skillCopyView(copy, "owner", memberNames(caller.meta), deps), requestId);
  } catch (e) {
    return skillCopyFailure(e, requestId, deps);
  }
}

/** `POST /v3/skill/skill-copy/get` — the requester's machine takes the files of a ready copy. */
export async function handleSkillCopyGet(
  body: unknown,
  auth: V2AuthContext,
  requestId: string,
  deps: SkillRouterDeps,
): Promise<ApiResponseEnvelope> {
  const parsed = skillCopyGetSchema.safeParse(body);
  if (!parsed.success) return errorEnvelope(40001, formatZodErr(parsed.error), requestId);
  const caller = await resolveCatalogUser(parsed.data.user_key, auth, deps, requestId);
  if (!caller.ok) return caller.envelope;
  const loaded = await resolveInventoryCore(auth, deps, requestId);
  if (!loaded.ok) return loaded.envelope;
  try {
    const found = loaded.core.findSkillCopy(parsed.data.copy_id);
    if (!found || found.requester_user_id !== caller.userId || found.requester_machine_id !== parsed.data.machine_id
      || !(await sharesTeam(caller.meta, caller.userId, found.owner_user_id))) {
      return skillCopyNotFound(requestId);
    }
    const { copy, files } = await loaded.core.getSkillCopyFiles(found.copy_id);
    obsLogger.info("skill.handleSkillCopyGet.done", {
      req_id: requestId, code: 0, user_id: caller.userId, copy_id: copy.copy_id, file_count: files.length,
    });
    return successEnvelope({ copy: await skillCopyView(copy, "requester", memberNames(caller.meta), deps), files }, requestId);
  } catch (e) {
    return skillCopyFailure(e, requestId, deps);
  }
}

/**
 * `POST /v3/skill/skill-copy/close` — the requester's machine ends a copy. It needs no shared team:
 * it gives nothing back and it drops the files.
 */
export async function handleSkillCopyClose(
  body: unknown,
  auth: V2AuthContext,
  requestId: string,
  deps: SkillRouterDeps,
): Promise<ApiResponseEnvelope> {
  const parsed = skillCopyCloseSchema.safeParse(body);
  if (!parsed.success) return errorEnvelope(40001, formatZodErr(parsed.error), requestId);
  const caller = await resolveCatalogUser(parsed.data.user_key, auth, deps, requestId);
  if (!caller.ok) return caller.envelope;
  const loaded = await resolveInventoryCore(auth, deps, requestId);
  if (!loaded.ok) return loaded.envelope;
  try {
    const found = loaded.core.findSkillCopy(parsed.data.copy_id);
    if (!found || found.requester_user_id !== caller.userId || found.requester_machine_id !== parsed.data.machine_id) {
      return skillCopyNotFound(requestId);
    }
    const copy = await loaded.core.closeSkillCopy({
      copy_id: found.copy_id, result: parsed.data.result, reason: parsed.data.reason,
    });
    const sharesOwner = await sharesTeam(caller.meta, caller.userId, copy.owner_user_id);
    obsLogger.info("skill.handleSkillCopyClose.done", {
      req_id: requestId, code: 0, user_id: caller.userId, copy_id: copy.copy_id, status: copy.status,
    });
    return successEnvelope(await skillCopyView(copy, "requester", memberNames(caller.meta), deps, sharesOwner), requestId);
  } catch (e) {
    return skillCopyFailure(e, requestId, deps);
  }
}

// ═════════════════════════════════════════════════════════════════════
//  Route table
// ═════════════════════════════════════════════════════════════════════

export type SkillHandler = (
  body: unknown,
  auth: V2AuthContext,
  requestId: string,
  deps: SkillRouterDeps,
) => Promise<ApiResponseEnvelope>;

export function makeSkillRouteTable(): Record<string, SkillHandler> {
  return {
    "/v3/skill/create": handleCreate,
    "/v3/skill/update": handleUpdate,
    "/v3/skill/patch": handlePatch,
    "/v3/skill/delete": handleDelete,
    "/v3/skill/get": handleGet,
    "/v3/skill/get-by-name": handleGetByName,
    "/v3/skill/list": handleList,
    "/v3/skill/search": handleSearch,
    "/v3/skill/versions": handleVersions,
    "/v3/skill/versions/diff": handleVersionsDiff,
    "/v3/skill/rollback": handleRollback,
    "/v3/skill/mark-template": handleMarkTemplate,
    "/v3/skill/proposals/list": handleProposalsList,
    "/v3/skill/proposals/approve": handleProposalApprove,
    "/v3/skill/proposals/reject": handleProposalReject,
    "/v3/skill/files/write": handleFilesWrite,
    "/v3/skill/files/remove": handleFilesRemove,
    "/v3/skill/files/read": handleFilesRead,
    "/v3/skill/export": handleExport,
    "/v3/skill/listing": handleListing,
    "/v3/skill/extract": handleExtract,
    "/v3/skill/conversation/add": handleConversationAdd,
    "/v3/skill/conversation/force-archive": handleForceArchive,
    "/v3/skill/local-inventory/replace": handleLocalInventoryReplace,
    "/v3/skill/local-inventory/list": handleLocalInventoryList,
    "/v3/skill/team-skills/list": handleTeamSkillsList,
    "/v3/skill/skill-copy/request": handleSkillCopyRequest,
    "/v3/skill/skill-copy/list": handleSkillCopyList,
    "/v3/skill/skill-copy/send": handleSkillCopySend,
    "/v3/skill/skill-copy/get": handleSkillCopyGet,
    "/v3/skill/skill-copy/close": handleSkillCopyClose,
    "/v3/skill/team-catalog/upsert": handleTeamCatalogUpsert,
    "/v3/skill/team-catalog/delete": handleTeamCatalogDelete,
    "/v3/skill/team-catalog/list": handleTeamCatalogList,
    "/v3/skill/team-catalog/get": handleTeamCatalogGet,
    "/v3/skill/team-catalog/history/list": handleTeamCatalogHistoryList,
    "/v3/skill/team-catalog/history/get": handleTeamCatalogHistoryGet,
    "/v3/skill/team-catalog/request/submit": handleTeamCatalogRequestSubmit,
    "/v3/skill/team-catalog/request/submit-changes": handleTeamCatalogRequestSubmitChanges,
    "/v3/skill/team-catalog/request/upload-part": handleTeamCatalogRequestUploadPart,
    "/v3/skill/team-catalog/request/list": handleTeamCatalogRequestList,
    "/v3/skill/team-catalog/request/get": handleTeamCatalogRequestGet,
    "/v3/skill/team-catalog/request/approve": handleTeamCatalogRequestApprove,
    "/v3/skill/team-catalog/request/reject": handleTeamCatalogRequestReject,
    "/v3/skill/team-catalog/request/withdraw": handleTeamCatalogRequestWithdraw,
    "/v3/skill/usage/record": handleUsageRecord,
    "/v3/skill/usage/list": handleUsageList,
  };
}

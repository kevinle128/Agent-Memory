/**
 * Zod schemas for `/skill/*` (v2 redesign, 2026-06-17).
 *
 * 与 docs/design/2026-06-17-skill-redesign-v2.md §3.4 / §3.5 对齐。
 *
 * team_id / agent_id 约束：
 *   - agent_id 必须以 team_id 为命名空间（有 agent 必须有 team）
 *   - 可以只传 team_id 不传 agent_id（团队维度查询）
 *   - 可以都不传（全局查询，不限制 scope）
 *   - 写接口额外要求 user_id 也必须提供
 *   - user_id / task_id 独立可选
 */

import { z } from "zod";
import { LOCAL_SKILL_HARNESSES, LOCAL_SKILL_SOURCES, localSkillNameError, relativeSkillPathError } from "../core/skill/local-skill-inventory.js";
import { usageEventIdError, usageSkillNameError } from "../core/skill/local-skill-usage.js";
import { TEAM_CATALOG_UPLOAD_PART_MAX_CHARS, teamCatalogNameError } from "../core/skill/team-catalog.js";
import {
  SKILL_COPY_CLOSE_RESULTS,
  SKILL_COPY_MAX_FILES,
  SKILL_COPY_SEND_REASONS,
} from "../core/skill/skill-copy.js";
import { projectHashSchema, resolveProjectFields } from "./v2-schemas.js";

export { relativeSkillPathError };

// ═════════════════════════════════════════════════════════════════════
//  公共片段
// ═════════════════════════════════════════════════════════════════════

const idFieldsShape = {
  user_id: z.string().min(1).optional(),
  team_id: z.string().min(1).optional(),
  agent_id: z.string().min(1).optional(),
  task_id: z.string().min(1).optional(),
};

/** agent_id 必须以 team_id 为命名空间：有 agent 必须有 team；team 可以单独存在。 */
function refineAgentNeedsTeam(data: { team_id?: string; agent_id?: string }, ctx: z.RefinementCtx) {
  const hasAgent = !!data.agent_id;
  const hasTeam = !!data.team_id;
  if (hasAgent && !hasTeam) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "agent_id requires team_id — agent is scoped under a team",
      path: ["agent_id"],
    });
  }
}

export const idFieldsReadSchema = z.object(idFieldsShape).superRefine(refineAgentNeedsTeam);
export const idFieldsWriteSchema = z.object(idFieldsShape).superRefine(refineAgentNeedsTeam);

/**
 * Why a write is made. A request without `change_source` is a person's edit.
 * `extracted` marks a change the system proposes; on a global skill it waits
 * for approval instead of creating a version.
 */
const changeNoteShape = {
  change_source: z.enum(["manual", "extracted"]).optional(),
  change_reason: z.string().min(1).max(1000).optional(),
  /** 1-5 short strings: what the change adds, fixes or removes. */
  change_summary: z.array(z.string().min(1).max(200)).min(1).max(5).optional(),
  source_session_id: z.string().min(1).max(128).optional(),
};

/** Where a new skill lives. Absent scope means a global skill. */
const placementShape = {
  scope: z.enum(["global", "project"]).optional(),
  project_key: z.string().min(1).max(512).optional(),
  /** 16 lowercase hex characters, the same form the proxy sends. */
  project_hash: z.string().regex(/^[0-9a-f]{16}$/, "project_hash must be 16 lowercase hex characters").optional(),
  project_name: z.string().min(1).max(512).optional(),
};

/**
 * Project the client hook reported for the session. The fields are read as
 * plain strings and checked by `resolveRequestProject`, so a bad value drops
 * the project of the round and does not fail the request (same rule as the
 * L0 write).
 */
const projectReportShape = {
  project_key: z.string().optional(),
  project_hash: z.string().optional(),
  project_name: z.string().optional(),
};

/** The validated project of a request: all three fields, or none. */
export interface RequestProject {
  projectKey: string;
  projectHash: string;
  /** Empty when the request carried no valid name. */
  projectName: string;
}

/**
 * Validate the reported project with the same helper as the L0 write: the key
 * and the hash are all-or-nothing, the hash has 16 lowercase hex characters,
 * and a bad name is dropped. Returns undefined for "no project".
 */
export function resolveRequestProject(input: {
  project_key?: unknown;
  project_hash?: unknown;
  project_name?: unknown;
}): RequestProject | undefined {
  const r = resolveProjectFields(input.project_key, input.project_hash, input.project_name);
  if (!r.projectKey || !r.projectHash) return undefined;
  return { projectKey: r.projectKey, projectHash: r.projectHash, projectName: r.projectName ?? "" };
}

export const skillResourcePayloadSchema = z.object({
  path: z.string().min(1).max(512),
  content: z.string(),
  encoding: z.enum(["utf-8", "base64"]),
  mime_type: z.string().max(128).optional(),
  is_executable: z.boolean().optional(),
});

export const extractMessageSchema = z.object({
  // 五种 role, 对齐 conversation/add 侧的 conversationMessageSchema
  role: z.enum(["user", "assistant", "tool_call", "tool_result", "system"]),
  content: z.string().min(1),
  timestamp: z.string().datetime().optional(),
  // tool_call/tool_result 携带的锚点字段。tool_name 可选（OpenAI 协议无 tool_name
  // 字段, 见 conversationMessageSchema 上的注释）；tool_call_id 也 optional（schema 层不强制，
  // 具体校验由 direct-trigger handler 决定；本 schema 只做形状约束）。
  tool_name: z.string().min(1).max(128).optional(),
  tool_call_id: z.string().min(1).max(128).optional(),
});

/**
 * 与 extractMessageSchema 类似但允许 system role（对齐 /v3/skill/conversation/add
 * §11.1 请求体的 5 种 role）。
 *
 * tool_name / tool_call_id / timestamp（数值）用于 tool_call/tool_result:
 *   - tool_call_id: schema 上 optional, 但 conversation-add handler 会强制
 *     tool_call/tool_result 必须携带（配对锚点）
 *   - tool_name: schema 和 handler 都 optional —— OpenAI 协议 role=tool 消息
 *     没有 tool_name 字段, 强制反查是绕圈; 对 skill 抽取而言, content 才是关键
 */
export const conversationMessageSchema = z.object({
  role: z.enum(["user", "assistant", "tool_call", "tool_result", "system"]),
  content: z.string(),
  timestamp: z.union([z.number(), z.string()]).optional(),
  tool_name: z.string().min(1).max(128).optional(),
  tool_call_id: z.string().min(1).max(128).optional(),
});

export const paginationSchema = z.object({
  limit: z.number().int().min(1).max(1000).optional(),
  offset: z.number().int().min(0).optional(),
});

// ═════════════════════════════════════════════════════════════════════
//  请求 schemas
// ═════════════════════════════════════════════════════════════════════

export const createRequestSchema = z.object({
  ...idFieldsShape,
  ...changeNoteShape,
  ...placementShape,
  name: z.string().min(1).max(64),
  content: z.string().min(1),
  resources: z.array(skillResourcePayloadSchema).max(100).optional(),
  metadata: z.record(z.string(), z.any()).optional(),
}).superRefine(refineAgentNeedsTeam);

/**
 * Optional project view of a request. A read returns only visible skills; a write
 * of a skill hidden by the view is refused.
 * With `project_hash`: global skills plus the skills of that project.
 * With `scope_filter: "global_only"` and no `project_hash`: global skills only.
 * With neither: every skill (Hub and Panel callers).
 */
const projectViewShape = {
  project_hash: projectHashSchema.optional(),
  scope_filter: z.enum(["global_only"]).optional(),
};

export const updateRequestSchema = z.object({
  ...idFieldsShape,
  ...projectViewShape,
  ...changeNoteShape,
  skill_id: z.string().min(1),
  expected_version: z.number().int().min(1),
  content: z.string().min(1),
}).superRefine(refineAgentNeedsTeam);

export const patchRequestSchema = z.object({
  ...idFieldsShape,
  ...projectViewShape,
  ...changeNoteShape,
  skill_id: z.string().min(1),
  expected_version: z.number().int().min(1),
  old_string: z.string().min(1),
  new_string: z.string(),
  replace_all: z.boolean().optional(),
}).superRefine(refineAgentNeedsTeam);

export const deleteRequestSchema = z.object({
  ...idFieldsShape,
  ...projectViewShape,
  skill_id: z.string().min(1),
}).superRefine(refineAgentNeedsTeam);

export const getRequestSchema = z.object({
  ...projectViewShape,
  ...idFieldsShape,
  skill_id: z.string().min(1),
  version: z.number().int().min(1).optional(),
  include_content: z.boolean().optional(),
  include_manifest: z.boolean().optional(),
}).superRefine(refineAgentNeedsTeam);

/**
 * `POST /v3/skill/get-by-name` —— 基于 (team_id, agent_id, skill_name) 唯一定位。
 *
 * 存在动机:agent 通过工具调用 skill 时,更自然地使用 skill_name(与
 * `<available_skills>` 块里渲染的 `- name: description` 一致),而不是内部
 * `skl-xxx` id。之前 agent 必须先 skill_list 再解析出 skill_id 才能 get,
 * 一次交互两次调用还费 tokens。新接口让 agent 一次拿到全文。
 *
 * 唯一性契约:同一 `(team_id, agent_id)` 下 skill_name 唯一(由 skill_create 侧
 * 42201 SKILL_NAME_DUPLICATE 保证)。三个字段都必填:
 *   - team_id + agent_id → owner scope
 *   - skill_name          → 具体名字
 *
 * 缺 team_id 或 agent_id 直接 40001; 找不到 name 返回 40401(与 get 对齐)。
 */
export const getByNameRequestSchema = z.object({
  ...projectViewShape,
  user_id: z.string().min(1).optional(),
  team_id: z.string().min(1),
  agent_id: z.string().min(1),
  task_id: z.string().min(1).optional(),
  skill_name: z.string().min(1).max(64),
  version: z.number().int().min(1).optional(),
  include_content: z.boolean().optional(),
  include_manifest: z.boolean().optional(),
});

export const listRequestSchema = z.object({
  ...projectViewShape,
  ...idFieldsShape,
  filters: z.object({
    owner_agent_id: z.string().min(1).optional(),
    name_prefix: z.string().min(1).max(64).optional(),
    status: z.array(z.enum(["active", "archived"])).optional(),
  }).optional(),
  pagination: paginationSchema.optional(),
}).superRefine(refineAgentNeedsTeam);

export const searchRequestSchema = z.object({
  ...projectViewShape,
  ...idFieldsShape,
  query: z.string().min(1).max(2048),
  top_k: z.number().int().min(1).max(50).optional(),
  mode: z.enum(["bm25", "embedding", "hybrid"]).optional(),
  /** When "team", the handler strips agent_id before passing to core (team-wide search, no owner filter). */
  scope: z.enum(["team"]).optional(),
}).superRefine(refineAgentNeedsTeam);

export const versionsRequestSchema = z.object({
  ...idFieldsShape,
  ...projectViewShape,
  skill_id: z.string().min(1),
  pagination: paginationSchema.optional(),
}).superRefine(refineAgentNeedsTeam);

/**
 * `POST /v3/skill/rollback` — copy an older version into a new version.
 * `reason` is required. `expected_version`, when sent, must equal the head.
 */
export const rollbackRequestSchema = z.object({
  ...idFieldsShape,
  skill_id: z.string().min(1),
  target_version: z.number().int().min(1),
  reason: z.string().trim().min(1).max(1000),
  expected_version: z.number().int().min(1).optional(),
}).superRefine(refineAgentNeedsTeam);

/** `POST /v3/skill/mark-template` — mark a skill as a global template. */
export const promoteRequestSchema = z.object({
  ...idFieldsShape,
  skill_id: z.string().min(1),
  reason: z.string().trim().max(1000).optional(),
  expected_version: z.number().int().min(1).optional(),
}).superRefine(refineAgentNeedsTeam);

/** `POST /v3/skill/versions/diff` — line diff between any two versions. */
export const versionsDiffRequestSchema = z.object({
  ...idFieldsShape,
  skill_id: z.string().min(1),
  from_version: z.number().int().min(1),
  to_version: z.number().int().min(1),
}).superRefine(refineAgentNeedsTeam);

export const proposalsListRequestSchema = z.object({
  ...idFieldsShape,
  team_id: z.string().min(1),
  skill_id: z.string().min(1).optional(),
  status: z.array(z.enum(["pending", "approved", "rejected", "stale", "expired"])).min(1).optional(),
  /** Only the proposals that came from this session. */
  source_session_id: z.string().min(1).max(128).optional(),
  pagination: paginationSchema.optional(),
}).superRefine(refineAgentNeedsTeam);

/** Approve and reject name the person who decides; team_id is required so a proposal of another team is not found. */
export const proposalDecisionRequestSchema = z.object({
  team_id: z.string().min(1),
  user_id: z.string().min(1),
  agent_id: z.string().min(1).optional(),
  proposal_id: z.string().min(1),
  /** Why the user approves or rejects. Stored with the decision. */
  reason: z.string().max(1000).optional(),
});

export const filesWriteRequestSchema = z.object({
  ...idFieldsShape,
  ...projectViewShape,
  ...changeNoteShape,
  skill_id: z.string().min(1),
  expected_version: z.number().int().min(1),
  files: z.array(skillResourcePayloadSchema).min(1).max(100),
}).superRefine(refineAgentNeedsTeam);

export const filesRemoveRequestSchema = z.object({
  ...idFieldsShape,
  ...projectViewShape,
  ...changeNoteShape,
  skill_id: z.string().min(1),
  expected_version: z.number().int().min(1),
  paths: z.array(z.string().min(1)).min(1).max(100),
}).superRefine(refineAgentNeedsTeam);

export const filesReadRequestSchema = z.object({
  ...projectViewShape,
  ...idFieldsShape,
  skill_id: z.string().min(1),
  version: z.number().int().min(1).optional(),
  path: z.string().min(1),
  encoding: z.enum(["utf-8", "base64"]).optional(),
}).superRefine(refineAgentNeedsTeam);

export const exportRequestSchema = z.object({
  ...idFieldsShape,
  skill_id: z.string().min(1),
  version: z.number().int().min(1).optional(),
  format: z.enum(["zip"]).optional(),
}).superRefine(refineAgentNeedsTeam);

export const listingRequestSchema = z.object({
  ...projectViewShape,
  ...idFieldsShape,
  query: z.string().max(2048).optional(),
  char_budget: z.number().int().min(0).max(64_000).optional(),
  /**
   * 召回模式:
   *  - undefined / 'auto': 走原逻辑 —— query 非空走 search, 空走 mode=full head
   *  - 'activity': default-task 活跃度召回 —— 读 skill_usage_logs 按 MRR 排序
   *
   * 设计: docs/design/2026-09-09-skill-usage-telemetry-and-default-task-recall.md
   *
   * `activity` 模式在下列任一情况会自动 fallback 到原逻辑, 完全向后兼容:
   *   - CH 未配置 (analytics.clickhouse.enabled=false 或 endpoint 空)
   *   - CH 查询失败 / 超时
   *   - 该 agent 近 30 天 0 活跃 skill (冷启动)
   *   - store 批查异常
   */
  mode: z.enum(["auto", "activity"]).optional(),
}).superRefine(refineAgentNeedsTeam);

/**
 * `POST /v3/skill/extract` — direct-trigger 归档一次会话切片，语义等价于
 * 手动触发一次 skill 抽取。契约照搬 `/v3/skill/conversation/add`：
 * 只是不做累计 / 阈值判定, 一次调用产生一个独立 archive + task。
 *
 * `space_id`：跟其他 12 个 skill 接口对齐 —— 从 `x-tdai-service-id` header 得到
 * (gateway 解析为 `auth.serviceId`)；body 里也接受，handler 优先用 body 值，
 * 缺省时回退到 `auth.serviceId`。两个值在设计上就该相等（都是"当前登录实例"），
 * 不等表明调用方传错实例。
 *
 * 详见 `docs/design/2026-07-17-skill-extract-direct-trigger-plan.md`。
 */
export const extractRequestSchema = z.object({
  space_id: z.string().min(1)
    .refine((v) => !v.includes("|"), "space_id must not contain '|'")
    .optional(),
  user_id: z.string().min(1).refine((v) => !v.includes("|"), "user_id must not contain '|'"),
  team_id: z.string().min(1).refine((v) => !v.includes("|"), "team_id must not contain '|'"),
  agent_id: z.string().min(1).refine((v) => !v.includes("|"), "agent_id must not contain '|'"),
  session_id: z.string().min(1).optional()
    .refine((v) => !v || !v.includes("|"), { message: "session_id must not contain '|'" }),
  task_id: z.string().min(1).max(128).optional(),   // 业务 task_ref_id, 透传到 SkillTaskEntry
  ...projectReportShape,
  messages: z.array(extractMessageSchema).min(1).max(500),
  reason: z.string().min(1).max(500).optional(),
  options: z.object({
    max_iterations: z.number().int().min(1).max(64).optional(),
  }).optional(),
  /**
   * 冷启动/批量导入场景 (agents/asset-import.ts) 显式传 true 触发严格 gate 抽取
   * (SKILL_REVIEW_PROMPT_STRICT v1 五分类+四维打分)。日常实时调用不传即可,
   * 走当前 v2 SKILL_REVIEW_PROMPT (宽松, 广召回), 老 client 完全兼容。
   */
  strict_mode: z.boolean().optional(),
});

/**
 * `POST /v3/skill/conversation/add` — 每轮对话结束后, Client 传本轮增量 messages。
 *
 * 强约束（对齐 `docs/design/2026-07-15-skill-trigger-in-core-design.md` §11.1 & §13）：
 *   - session_id / user_id / team_id / agent_id 必填
 *   - 上述 4 个 ID 字段都不能包含 `|`（跟 Redis 队列元素分隔符冲突）
 *   - `space_id` 可选：跟其他 skill 接口对齐, 从 `x-tdai-service-id` header 得到
 *     (`auth.serviceId`); body 里传了也接受, handler 优先 body、缺省回落 auth
 *   - messages 非空; 每条 role 合法; tool_call/tool_result 必须带 tool_name + tool_call_id
 *   - 单次 messages 数量最多 500（防单请求过大, 上层还有字节兜底）
 */
export const conversationAddRequestSchema = z.object({
  session_id: z.string().min(1).refine((v) => !v.includes("|"), "session_id must not contain '|'"),
  space_id: z.string().min(1)
    .refine((v) => !v.includes("|"), "space_id must not contain '|'")
    .optional(),
  user_id: z.string().min(1).refine((v) => !v.includes("|"), "user_id must not contain '|'"),
  team_id: z.string().min(1).refine((v) => !v.includes("|"), "team_id must not contain '|'"),
  agent_id: z.string().min(1).refine((v) => !v.includes("|"), "agent_id must not contain '|'"),
  task_id: z.string().min(1).max(128).optional(),
  ...projectReportShape,
  messages: z.array(conversationMessageSchema).min(1).max(500),
  /**
   * 冷启动/批量导入场景 (agents/asset-import.ts) 显式传 true 触发严格 gate 抽取
   * (SKILL_REVIEW_PROMPT_STRICT v1 五分类+四维打分)。归档时 handler 把该字段
   * 存进 SkillTaskEntry.mode='strict', worker 拿到后透传给 SkillExtractor。
   * 老 client 不传即可, 走当前 v2 SKILL_REVIEW_PROMPT (宽松, 广召回), 零回归。
   */
  strict_mode: z.boolean().optional(),
});

// ═════════════════════════════════════════════════════════════════════
//  类型导出
// ═════════════════════════════════════════════════════════════════════

export type CreateRequest = z.infer<typeof createRequestSchema>;
export type UpdateRequest = z.infer<typeof updateRequestSchema>;
export type PatchRequest = z.infer<typeof patchRequestSchema>;
export type DeleteRequest = z.infer<typeof deleteRequestSchema>;
export type GetRequest = z.infer<typeof getRequestSchema>;
export type GetByNameRequest = z.infer<typeof getByNameRequestSchema>;
export type ListRequest = z.infer<typeof listRequestSchema>;
export type SearchRequest = z.infer<typeof searchRequestSchema>;
export type VersionsRequest = z.infer<typeof versionsRequestSchema>;
export type RollbackRequest = z.infer<typeof rollbackRequestSchema>;
export type VersionsDiffRequest = z.infer<typeof versionsDiffRequestSchema>;
export type ProposalsListRequest = z.infer<typeof proposalsListRequestSchema>;
export type ProposalDecisionRequest = z.infer<typeof proposalDecisionRequestSchema>;
export type FilesWriteRequest = z.infer<typeof filesWriteRequestSchema>;
export type FilesRemoveRequest = z.infer<typeof filesRemoveRequestSchema>;
export type FilesReadRequest = z.infer<typeof filesReadRequestSchema>;
export type ExportRequest = z.infer<typeof exportRequestSchema>;
export type ListingRequest = z.infer<typeof listingRequestSchema>;
export type ExtractRequest = z.infer<typeof extractRequestSchema>;
export type ConversationAddRequest = z.infer<typeof conversationAddRequestSchema>;

// ═════════════════════════════════════════════════════════════════════
//  force-archive (手动强制归档，跳过阈值)
// ═════════════════════════════════════════════════════════════════════

// ═════════════════════════════════════════════════════════════════════
//  Local folder report. The body has no file bytes and no user_id.
//  The server sets user_id from the user key.
// ═════════════════════════════════════════════════════════════════════

const MACHINE_ID = z.string().regex(
  /^[A-Za-z0-9_-]{1,128}$/,
  "machine_id must be 1-128 characters from A-Z, a-z, 0-9, _ and -",
);

export const localInventoryItemSchema = z.object({
  harness: z.enum(LOCAL_SKILL_HARNESSES),
  source: z.enum(LOCAL_SKILL_SOURCES),
  name: z.string().superRefine((value, ctx) => {
    const reason = localSkillNameError(value);
    if (reason) ctx.addIssue({ code: z.ZodIssueCode.custom, message: reason });
  }),
  root_kind: z.string().regex(/^[a-z0-9_]{1,64}$/, "root_kind must be a short label, not a path"),
  relative_path: z.string().superRefine((value, ctx) => {
    const reason = relativeSkillPathError(value);
    if (!reason) return;
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: reason });
  }),
  content_hash: z.string().regex(/^[0-9a-fA-F]{64}$/, "content_hash must be 64 hex characters"),
}).strict();

export const localInventoryReplaceSchema = z.object({
  user_key: z.string().min(1).max(512),
  machine_id: MACHINE_ID,
  items: z.array(localInventoryItemSchema).max(2000),
}).strict();

export const localInventoryListSchema = z.object({
  user_key: z.string().min(1).max(512),
  machine_id: MACHINE_ID.optional(),
}).strict();

export type LocalInventoryReplaceRequest = z.infer<typeof localInventoryReplaceSchema>;
export type LocalInventoryListRequest = z.infer<typeof localInventoryListSchema>;

const teamCatalogKindSchema = z.enum(["skill", "plugin"]);

const teamCatalogFileSchema = z.object({
  path: z.string(),
  content: z.string(),
  encoding: z.enum(["utf-8", "base64"]),
  is_executable: z.boolean().optional(),
}).strict();

export const teamSkillsListSchema = z.object({
  user_key: z.string().min(1).max(512),
}).strict();

export const skillCopyRequestSchema = z.object({
  user_key: z.string().min(1).max(512),
  inventory_id: z.number().int().positive(),
  machine_id: MACHINE_ID,
}).strict();

export const skillCopyListSchema = z.object({
  user_key: z.string().min(1).max(512),
  machine_id: MACHINE_ID,
}).strict();

const skillCopyOne = {
  user_key: z.string().min(1).max(512),
  copy_id: z.string().min(1).max(64),
  machine_id: MACHINE_ID,
};

export const skillCopySendSchema = z.object({
  ...skillCopyOne,
  files: z.array(teamCatalogFileSchema).min(1).max(SKILL_COPY_MAX_FILES).optional(),
  reason: z.enum(SKILL_COPY_SEND_REASONS).optional(),
}).strict().refine((value) => (value.files === undefined) !== (value.reason === undefined), {
  message: "provide exactly one of files or reason",
});

export const skillCopyGetSchema = z.object(skillCopyOne).strict();

export const skillCopyCloseSchema = z.object({
  ...skillCopyOne,
  result: z.enum(SKILL_COPY_CLOSE_RESULTS),
  reason: z.string().regex(/^[a-z_]{1,64}$/).optional(),
}).strict();

export const teamCatalogUpsertSchema = z.object({
  user_key: z.string().min(1).max(512),
  team_id: z.string().min(1).max(128),
  kind: teamCatalogKindSchema,
  name: z.string().superRefine((value, ctx) => {
    const reason = teamCatalogNameError(value);
    if (reason) ctx.addIssue({ code: z.ZodIssueCode.custom, message: reason });
  }),
  description: z.string().max(4096).optional(),
  /** Stored version the caller edited; 0 = the item must not exist yet. Omit to overwrite. */
  expected_version: z.number().int().min(0).optional(),
  files: z.array(teamCatalogFileSchema).optional(),
  zip_base64: z.string().optional(),
}).strict().superRefine((value, ctx) => {
  const hasFiles = Array.isArray(value.files) && value.files.length > 0;
  const hasZip = typeof value.zip_base64 === "string" && value.zip_base64.length > 0;
  if (hasFiles === hasZip) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "provide exactly one of files or zip_base64",
    });
  }
});

export const teamCatalogDeleteSchema = z.object({
  user_key: z.string().min(1).max(512),
  team_id: z.string().min(1).max(128),
  kind: teamCatalogKindSchema,
  name: z.string().superRefine((value, ctx) => {
    const reason = teamCatalogNameError(value);
    if (reason) ctx.addIssue({ code: z.ZodIssueCode.custom, message: reason });
  }),
}).strict();

export const teamCatalogListSchema = z.object({
  user_key: z.string().min(1).max(512),
  team_id: z.string().min(1).max(128).optional(),
  kind: teamCatalogKindSchema.optional(),
}).strict();

export const teamCatalogGetSchema = teamCatalogDeleteSchema;

const teamCatalogRequestIdSchema = z.string().regex(/^tcreq-[0-9A-Za-z]{12}$/, "request_id is not valid");

const sha256HexSchema = z.string().regex(/^[0-9a-fA-F]{64}$/, "must be 64 hex characters");

/** Names one package zip that arrives in parts: `size` is the length of its base64 text, `sha256` the hash of its bytes. */
const teamCatalogUploadRefShape = {
  upload_id: sha256HexSchema,
  total: z.number().int().min(1),
  size: z.number().int().min(1),
  sha256: sha256HexSchema,
};

export const teamCatalogRequestUploadPartSchema = teamCatalogDeleteSchema
  .omit({ kind: true })
  .extend({
    ...teamCatalogUploadRefShape,
    index: z.number().int().min(0),
    /** One slice of the base64 text of the zip. A call without it only asks which parts the server holds. */
    data: z.string().min(1).max(TEAM_CATALOG_UPLOAD_PART_MAX_CHARS)
      .regex(/^[A-Za-z0-9+/=]+$/, "data must be base64 text").optional(),
  })
  .strict()
  .refine((value) => value.index < value.total, { message: "index must be below total" });

export const teamCatalogRequestSubmitSchema = z.object({
  user_key: z.string().min(1).max(512),
  team_id: z.string().min(1).max(128),
  /** Members may only request plugins; skills stay admin-published. */
  kind: z.literal("plugin"),
  name: z.string().superRefine((value, ctx) => {
    const reason = teamCatalogNameError(value);
    if (reason) ctx.addIssue({ code: z.ZodIssueCode.custom, message: reason });
  }),
  description: z.string().max(4096).optional(),
  base_version: z.number().int().min(0).optional(),
  /** Why the package changed; shown in the version history. */
  note: z.string().max(1000).optional(),
  /** GitHub repository of the package. The pattern leaves no room for a login, so no token is stored. */
  upstream_url: z.string().max(512).regex(/^https:\/\/github\.com\/[A-Za-z0-9-]+\/(?!\.\.?$)[A-Za-z0-9._-]+$/, "upstream_url must be https://github.com/<owner>/<repo>").optional(),
  /** Folder of the plugin in that repository; empty when the plugin is the whole repository. */
  upstream_path: z.string().max(512).optional(),
  upstream_commit: z.string().max(64).optional(),
  /** The marketplace repository and plugin name the install came from; the client defines the text. */
  upstream_entry: z.string().max(1024).optional(),
  files: z.array(teamCatalogFileSchema).optional(),
  zip_base64: z.string().optional(),
  zip_upload: z.object(teamCatalogUploadRefShape).strict().optional(),
}).strict().superRefine((value, ctx) => {
  const hasFiles = Array.isArray(value.files) && value.files.length > 0;
  const hasZip = typeof value.zip_base64 === "string" && value.zip_base64.length > 0;
  const sources = [hasFiles, hasZip, value.zip_upload !== undefined].filter(Boolean).length;
  if (sources !== 1) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "provide exactly one of files, zip_base64 or zip_upload" });
  }
});

export const teamCatalogRequestSubmitChangesSchema = teamCatalogDeleteSchema
  .extend({
    kind: z.literal("plugin"),
    description: z.string().max(4096).optional(),
    note: z.string().max(1000).optional(),
    /** The changes apply to a version that the server has, so 0 is not possible. */
    base_version: z.number().int().min(1),
    /** Hash of the full package of the member; the built package must give the same hash. */
    content_hash: localInventoryItemSchema.shape.content_hash,
    /** Every added or changed file. */
    files: z.array(teamCatalogFileSchema),
    /** Paths of the base version that the package of the member does not have. */
    deleted: z.array(z.string()),
  })
  .strict();

export const teamCatalogHistoryListSchema = teamCatalogDeleteSchema.extend({
  limit: z.number().int().min(1).max(200).optional(),
}).strict();

export const teamCatalogHistoryGetSchema = teamCatalogDeleteSchema.extend({
  version: z.number().int().min(1),
}).strict();

export const teamCatalogRequestListSchema = z.object({
  user_key: z.string().min(1).max(512),
  team_id: z.string().min(1).max(128).optional(),
  limit: z.number().int().min(1).max(200).optional(),
}).strict();

export const teamCatalogRequestIdBodySchema = z.object({
  user_key: z.string().min(1).max(512),
  request_id: teamCatalogRequestIdSchema,
}).strict();

export const teamCatalogRequestRejectSchema = z.object({
  user_key: z.string().min(1).max(512),
  request_id: teamCatalogRequestIdSchema,
  reason: z.string().max(1000).optional(),
}).strict();

export type TeamCatalogUpsertRequest = z.infer<typeof teamCatalogUpsertSchema>;
export type TeamCatalogDeleteRequest = z.infer<typeof teamCatalogDeleteSchema>;
export type TeamCatalogListRequest = z.infer<typeof teamCatalogListSchema>;
export type TeamCatalogGetRequest = z.infer<typeof teamCatalogGetSchema>;
export type TeamCatalogHistoryListRequest = z.infer<typeof teamCatalogHistoryListSchema>;
export type TeamCatalogHistoryGetRequest = z.infer<typeof teamCatalogHistoryGetSchema>;

const usageKeySchema = z.string().regex(/^[^\p{C}]{1,256}$/u, "must be 1-256 characters without control characters").optional();

const usageEventSchema = z.object({
  event_id: z.string().optional().superRefine((value, ctx) => {
    if (value === undefined) return;
    const reason = usageEventIdError(value);
    if (reason) ctx.addIssue({ code: z.ZodIssueCode.custom, message: reason });
  }),
  machine_id: MACHINE_ID,
  harness: z.enum(LOCAL_SKILL_HARNESSES),
  source: z.string().regex(/^[A-Za-z0-9_.:-]{1,64}$/, "source must be a short label"),
  skill_name: z.string().superRefine((value, ctx) => {
    const reason = usageSkillNameError(value);
    if (reason) ctx.addIssue({ code: z.ZodIssueCode.custom, message: reason });
  }),
  root_kind: z.string().regex(/^[a-z0-9_]{1,64}$/, "root_kind must be a short label").optional(),
  relative_path: z.string().optional().superRefine((value, ctx) => {
    if (value === undefined) return;
    const reason = relativeSkillPathError(value);
    if (reason) ctx.addIssue({ code: z.ZodIssueCode.custom, message: reason });
  }),
  content_hash: z.string().regex(/^[0-9a-fA-F]{64}$/, "content_hash must be 64 hex characters").optional(),
  // Hash of the whole used folder, and the team of the session. With a team, the reply answers the event.
  folder_hash: z.string().regex(/^[0-9a-fA-F]{64}$/, "folder_hash must be 64 hex characters").optional(),
  team_id: z.string().min(1).max(128).optional(),
  used_at_ms: z.number().int().nonnegative().optional(),
  agent_id: usageKeySchema,
  turn_id: usageKeySchema,
  call_id: usageKeySchema,
}).strict();

export const usageRecordSchema = z.object({
  user_key: z.string().min(1).max(512),
  events: z.array(usageEventSchema).min(1).max(200),
}).strict();

export const usageListSchema = z.object({
  user_key: z.string().min(1).max(512),
  // Another person's uses: only for an admin of the team, and only the uses of that team.
  owner_user_id: z.string().min(1).max(128).optional(),
  team_id: z.string().min(1).max(128).optional(),
  machine_id: MACHINE_ID.optional(),
  harness: z.enum(LOCAL_SKILL_HARNESSES).optional(),
  skill_name: z.string().optional().superRefine((value, ctx) => {
    if (value === undefined) return;
    const reason = usageSkillNameError(value);
    if (reason) ctx.addIssue({ code: z.ZodIssueCode.custom, message: reason });
  }),
  limit: z.number().int().min(1).max(1000).optional(),
}).strict();

export type UsageRecordRequest = z.infer<typeof usageRecordSchema>;
export type UsageListRequest = z.infer<typeof usageListSchema>;

export const forceArchiveRequestSchema = z.object({
  space_id: z.string().min(1),
  user_id: z.string().min(1),
  team_id: z.string().min(1),
  agent_id: z.string().min(1),
  session_id: z.string().min(1),
  reason: z.string().max(2000).optional(),
  task_id: z.string().optional(),
});
export type ForceArchiveRequest = z.infer<typeof forceArchiveRequestSchema>;

// ─── Copies synced from a machine ────────────────────────────────────

const relativeFolderPath = z.string().superRefine((value, ctx) => {
  const reason = relativeSkillPathError(value);
  if (reason) ctx.addIssue({ code: z.ZodIssueCode.custom, message: reason });
});
const sourceText = z.string().min(1).max(512).regex(/^[^\p{C}]+$/u, "must not contain control characters").optional();

const folderHash = z.string().regex(/^[0-9a-fA-F]{64}$/, "folder_hash must be 64 hex characters");

export const skillSyncSendSchema = z.object({
  user_key: z.string().min(1).max(512),
  team_id: z.string().min(1).max(128),
  machine_id: MACHINE_ID,
  harness: z.enum(LOCAL_SKILL_HARNESSES),
  root_kind: z.string().regex(/^[a-z0-9_]{1,64}$/, "root_kind must be a short label"),
  relative_path: relativeFolderPath,
  // Project skill.
  git_remote: sourceText,
  repo_path: sourceText,
  // Third-party plugin skill.
  marketplace: sourceText,
  plugin: sourceText,
  skill_path: sourceText,
  folder_hash: folderHash.optional(),
  files: z.array(teamCatalogFileSchema).min(1).max(SKILL_COPY_MAX_FILES).optional(),
  reason: z.enum(SKILL_COPY_SEND_REASONS).optional(),
  reason_path: relativeFolderPath.optional(),
}).strict()
  .refine((v) => (v.files === undefined) !== (v.reason === undefined), { message: "provide exactly one of files or reason" })
  .refine((v) => v.files === undefined || v.folder_hash !== undefined, { message: "files need folder_hash" })
  .refine((v) => v.reason_path === undefined || v.reason === "secret_found", { message: "reason_path belongs to secret_found" })
  .refine((v) => (v.git_remote === undefined) === (v.repo_path === undefined), { message: "git_remote and repo_path come together" })
  .refine((v) => new Set([v.marketplace === undefined, v.plugin === undefined, v.skill_path === undefined]).size === 1, {
    message: "marketplace, plugin and skill_path come together",
  });

export const skillSyncListSchema = z.object({
  user_key: z.string().min(1).max(512),
  team_id: z.string().min(1).max(128),
  owner_user_id: z.string().min(1).max(128),
}).strict();

/** One synced copy, for `sync/stop` and `sync/allow`. */
export const skillSyncCopySchema = z.object({
  user_key: z.string().min(1).max(512),
  team_id: z.string().min(1).max(128),
  skill_id: z.string().min(1).max(64),
}).strict();

export const skillSyncMergeSchema = skillSyncCopySchema.extend({
  expected_head_version: z.number().int().min(1),
  merged_from: z.array(z.number().int().min(1)).length(2),
  base_version: z.number().int().min(1).nullable(),
  folder_hash: folderHash,
  files: z.array(teamCatalogFileSchema).min(1).max(SKILL_COPY_MAX_FILES),
}).strict();

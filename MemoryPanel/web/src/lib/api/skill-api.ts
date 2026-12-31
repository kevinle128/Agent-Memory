/**
 * skill-api.ts — Skill 数据面 API 客户端。
 *
 * 对接文档：见团队内部知识库 Skill API 章节
 * POST 接口，前端走 Panel 后端代理 `/api/v1/skill/`，由 Panel 再转发到记忆 Gateway `/v3/skill/`。
 * 鉴权 Header：`X-Tdai-Service-Id` + `X-Tdai-User-Key`（与 meta API 一致）。
 *
 * 统一信封 `{ code, message, request_id, data }`，code === 0 为成功。
 */

import { getPanelSession } from '../panelSession';
import { formatApiErrorMessage } from '../error-message';
import i18n from '@/i18n';

// ========================= Envelope =========================

export interface SkillEnvelope<T = unknown> {
  code: number;
  message: string;
  request_id: string;
  data: T;
}

export class SkillApiError extends Error {
  code: number;
  requestId: string;
  rawMessage: string;

  constructor(code: number, message: string, requestId: string) {
    super(formatApiErrorMessage({ code, message, requestId }));
    this.name = 'SkillApiError';
    this.code = code;
    this.requestId = requestId;
    this.rawMessage = message;
  }
}

// ========================= Types =========================

/** The fields that every skill answer carries. */
export interface SkillSummary {
  skill_id: string;
  name: string;
  description: string;
  version: number;
  is_head: boolean;
  status: 'active' | 'archived';
  owner_user_id: string;
  owner_agent_id: string;
  team_id: string;
  task_id: string;
  created_at_ms: number;
  updated_at_ms: number;
  metadata?: Record<string, unknown>;
  /** Where the skill lives. Rows written before scoping read as global. */
  scope?: SkillScope;
  project_key?: string;
  project_hash?: string;
  project_name?: string;
  origin?: SkillOrigin;
  source_session_id?: string;
  /** Why this version exists. Null on rows written before audit fields. */
  change_source?: SkillChangeSource | null;
  change_reason?: string;
  change_summary?: string[];
  /** Empty string when no person approved the version. */
  approved_by?: string;
  /** 0 when there is no approval time. */
  approved_at_ms?: number;
  base_version?: number;
  proposal_id?: string;
}

export type SkillScope = 'global' | 'project';
export type SkillOrigin = 'extracted' | 'manual' | 'template';
export type SkillChangeSource = 'extracted' | 'manual' | 'rollback' | 'promotion' | 'template';

/** get 接口返回，包含完整内容 */
export interface SkillDetail extends SkillSummary {
  content: string;
  manifest: SkillManifestEntry[];
  content_hash?: string;
  storage_dir?: string;
}

export interface SkillManifestEntry {
  path: string;
  size_bytes: number;
  mime_type: string;
  is_executable: boolean;
}

// ========================= Base Request =========================

const SKILL_PREFIX = '/api/v1/skill';

/** 去除 body 中值为空字符串或 undefined 的字段（v3 校验要求字符串字段要么不传，要么非空） */
function stripEmpty(body: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(body)) {
    if (v === '' || v === undefined) continue;
    if (typeof v === 'object' && v !== null && !Array.isArray(v)) {
      const nested = stripEmpty(v as Record<string, unknown>);
      if (Object.keys(nested).length > 0) out[k] = nested;
    } else {
      out[k] = v;
    }
  }
  return out;
}

async function skillCall<T>(action: string, body: Record<string, unknown>): Promise<T> {
  const session = getPanelSession();
  const headers: Record<string, string> = {
    'content-type': 'application/json',
  };
  if (session) {
    headers['X-Tdai-Service-Id'] = session.instanceId;
    headers['X-Tdai-User-Key'] = session.userKey;
  }
  const res = await fetch(`${SKILL_PREFIX}/${action}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(stripEmpty(body)),
  });
  if (res.status === 401) {
    throw new SkillApiError(401, i18n.t('skillApi.error.unauthorized'), '');
  }
  const text = await res.text();
  let envelope: SkillEnvelope<T>;
  try {
    envelope = JSON.parse(text) as SkillEnvelope<T>;
  } catch {
    throw new SkillApiError(res.status || 500, text || res.statusText || 'Skill request failed', '');
  }
  if (!res.ok || envelope.code !== 0) {
    throw new SkillApiError(envelope.code ?? res.status, envelope.message || res.statusText, envelope.request_id);
  }
  return envelope.data;
}

// ========================= API Functions =========================

// ---- 3.5 get ----

export interface GetSkillParams {
  user_id?: string;
  team_id?: string;
  skill_id: string;
  version?: number;
  include_content?: boolean;
  include_manifest?: boolean;
}

export function getSkill(params: GetSkillParams): Promise<SkillDetail> {
  return skillCall('get', {
    user_id: params.user_id ?? '',
    team_id: params.team_id ?? '',
    skill_id: params.skill_id,
    version: params.version,
    include_content: params.include_content ?? true,
    include_manifest: params.include_manifest ?? true,
  });
}

// ========================= Proposals =========================

export type ProposalStatus = 'pending' | 'approved' | 'rejected' | 'stale' | 'expired';

export interface SkillProposal {
  proposal_id: string;
  team_id: string;
  owner_agent_id: string;
  skill_id: string;
  skill_name: string;
  base_version: number;
  proposed_content: string;
  proposed_description?: string;
  proposed_files?: { write?: unknown[]; remove?: string[] };
  change_reason: string;
  change_summary: string[];
  source_session_id?: string;
  created_by: string;
  status: ProposalStatus;
  created_at_ms: number;
  decided_at_ms?: number;
  decided_by?: string;
  result_version?: number;
  /** Owner of the skill, filled by Core when it can look them up. */
  owner_user_id?: string;
  owner_name?: string;
  owner_agent_name?: string;
  /** Extractor tool calls up to the call that made the proposal (short previews). Empty for older proposals. */
  tool_calls?: SkillProposalToolCall[];
  /** Why the person approved or rejected. Empty when no reason was given. */
  decision_reason?: string;
  /** Set for a private synced copy: only its owner decides, in the Skill Hub. */
  decide_in_skill_hub?: boolean;
}

export interface SkillProposalToolCall {
  name: string;
  input: string;
  /** Absent for the call that made the proposal. */
  output?: string;
}

export function listSkillProposals(params: {
  team_id: string;
  user_id?: string;
  skill_id?: string;
  status?: ProposalStatus[];
  pagination?: { limit?: number; offset?: number };
}): Promise<{ items: SkillProposal[]; total: number }> {
  return skillCall('proposals/list', {
    user_id: params.user_id ?? '',
    team_id: params.team_id,
    skill_id: params.skill_id,
    status: params.status,
    pagination: params.pagination ?? { limit: 200, offset: 0 },
  });
}

export function approveSkillProposal(params: {
  team_id: string;
  user_id: string;
  proposal_id: string;
  agent_id?: string;
  /** Why the user approves. Stored with the decision. */
  reason?: string;
}): Promise<{ applied: boolean; proposal: SkillProposal; skill: SkillSummary }> {
  return skillCall('proposals/approve', params as unknown as Record<string, unknown>);
}

export function rejectSkillProposal(params: {
  team_id: string;
  user_id: string;
  proposal_id: string;
  agent_id?: string;
  /** Why the user rejects. Stored with the decision. */
  reason?: string;
}): Promise<{ proposal: SkillProposal }> {
  return skillCall('proposals/reject', params as unknown as Record<string, unknown>);
}

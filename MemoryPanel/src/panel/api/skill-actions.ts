/**
 * 内核 /v3/skill/* 数据面 action 列表（全部 POST）。
 *
 * 对接文档：tdai-memory-openclaw-plugin/docs/skill-api-for-frontend.md
 *
 * 与 /v3/meta/* 不同点：
 *   - skill 数据面自带独立存储（skill_id 前缀 skl-），团队内可读、owner agent 可写；
 *   - 身份字段（user_id / team_id / agent_id / task_id）放在 body，不放 Header；
 *   - 分页用嵌套 pagination.{limit,offset}，不是顶层 limit/offset，故不需要 meta 的
 *     sanitizeBody 逻辑，body 原样透传即可。
 */

/** 读操作（可选 agent_id）；此处仅用于文档标注，透传不区分。 */
export const SKILL_LIST_ACTIONS = new Set([
  'list',
  'versions',
  'versions/diff',
  'proposals/list',
  'local-inventory/list',
  'team-skills/list',
  'skill-copy/list',
  'skill-copy/get',
  'sync/list',
  'improvements/list',
  'team-catalog/list',
  'team-catalog/get',
  'team-catalog/request/list',
  'team-catalog/request/get',
  'usage/list',
]);

export const SKILL_ACTIONS = [
  'create',
  'get',
  'list',
  'versions',
  'versions/diff',
  'rollback',
  'proposals/list',
  'proposals/approve',
  'proposals/reject',
  'files/read',
  'conversation/add',
  'local-inventory/replace',
  'local-inventory/list',
  'team-skills/list',
  'skill-copy/request',
  'skill-copy/list',
  'skill-copy/send',
  'skill-copy/get',
  'skill-copy/close',
  'team-catalog/upsert',
  'team-catalog/delete',
  'team-catalog/list',
  'team-catalog/get',
  'team-catalog/history/list',
  'team-catalog/history/get',
  'team-catalog/request/submit',
  'team-catalog/request/submit-changes',
  'team-catalog/request/upload-part',
  'team-catalog/request/list',
  'team-catalog/request/get',
  'team-catalog/request/approve',
  'team-catalog/request/reject',
  'team-catalog/request/withdraw',
  'usage/record',
  'usage/list',
  'sync/send',
  'sync/list',
  'improvements/list',
  'sync/stop',
  'sync/allow',
  'sync/merge',
] as const;

/** Actions whose user_key is taken from the authenticated panel header. */
export const SKILL_USER_KEY_ACTIONS = [
  // Core answers a synced copy only to the key of its owner or of an admin of its team.
  'get',
  'versions',
  'versions/diff',
  'files/read',
  'rollback',
  'proposals/list',
  'proposals/approve',
  'proposals/reject',
  'local-inventory/replace',
  'local-inventory/list',
  'team-skills/list',
  'skill-copy/request',
  'skill-copy/list',
  'skill-copy/send',
  'skill-copy/get',
  'skill-copy/close',
  'team-catalog/upsert',
  'team-catalog/delete',
  'team-catalog/list',
  'team-catalog/get',
  'team-catalog/history/list',
  'team-catalog/history/get',
  'team-catalog/request/submit',
  'team-catalog/request/submit-changes',
  'team-catalog/request/upload-part',
  'team-catalog/request/list',
  'team-catalog/request/get',
  'team-catalog/request/approve',
  'team-catalog/request/reject',
  'team-catalog/request/withdraw',
  'usage/record',
  'usage/list',
  'sync/send',
  'sync/list',
  'improvements/list',
  'sync/stop',
  'sync/allow',
  'sync/merge',
] as const;

export type SkillAction = (typeof SKILL_ACTIONS)[number];

export const ALLOWED_SKILL_ACTIONS = new Set<string>(SKILL_ACTIONS);

export function isAllowedSkillAction(action: string): action is SkillAction {
  return ALLOWED_SKILL_ACTIONS.has(action);
}

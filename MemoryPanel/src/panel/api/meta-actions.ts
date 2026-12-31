/**
 * 内核 /v3/meta/* 公开 action 列表（v3.2：55 条，不含 internal）。
 * 注：agent-fixed-asset/* 仍在 META_ACTIONS 登记但公开 proxy 501 NOT_IN_SCOPE；
 * Control 业务路由可通过 metaKernel.invoke 直调。
 */

export const META_LIST_ACTIONS = new Set([
  'user/list',
  'user-key/list',
  'team/list',
  'team-member/list',
  'agent/list',
  'task/list',
  'task-agent/list',
  'asset/list',
  'asset/list-accessible',
  'agent-fixed-asset/list',
  'agent-fixed-asset/list-with-detail',
  // summary-by-agents 非分页 list 信封，不进 META_LIST_ACTIONS
  'acl/list',
  'participation-log/list',
]);

export const META_ACTIONS = [
  'user/create',
  // 姊妹接口：admin 建号时显式指定 user_key，其他行为与 user/create 完全对称。
  'user/create-with-key',
  'user/get',
  'user/delete',
  'user/list',
  'user-key/create',
  'user-key/list',
  'user-key/get',
  'user-key/reveal',
  'user-key/revoke',
  'user-key/update',
  'team/create',
  'team/get',
  'team/update',
  'team/delete',
  'team/list',
  'team-member/add',
  'team-member/remove',
  'team-member/update-role',
  'team-member/list',
  'team-member/get',
  'agent/create',
  'agent/get',
  'agent/update',
  'agent/delete',
  'agent/list',
  'agent/archive',
  'agent/set-default-template',
  'agent/get-default-template',
  'agent/ensure-default',
  'task/create',
  'task/get',
  'task/update',
  'task/delete',
  'task/list',
  'task/archive',
  'task/upsert',
  'session/bind',
  'session/update',
  'task-agent/link',
  'task-agent/unlink',
  'task-agent/list',
  'participation-log/append',
  'participation-log/list',
  'asset/create',
  'asset/get',
  'asset/update',
  'asset/delete',
  'asset/list',
  'asset/list-accessible',
  'asset/touch-usage',
  'agent-fixed-asset/set',
  'agent-fixed-asset/list',
  'agent-fixed-asset/list-with-detail',
  'agent-fixed-asset/summary-by-agents',
  'acl/grant',
  'acl/revoke',
  'acl/list',
  'acl/check',
  'auth/verify',
  'instance-quota/get',
  'config/user/get',
  'config/user/set',
  // UserSessionDefault (v3.3) — 用户级 session 默认 (team, agent, task) 三元组
  // 详见 MemoryProxy/docs/design/2026-10-10-user-session-default-design.md
  'user-session-default/get',
  'user-session-default/set',
  'user-session-default/delete',
  // Subscription pool of a team: a team admin or System Admin manages it, team members view it.
  // Core enforces the roles; the System Admin alone sets the start threshold (settings/update).
  'subscription-pool/status',
  'subscription-pool/enable',
  'subscription-pool/disable',
  'subscription-pool/clients/update',
  'subscription-pool/settings/update',
  'subscription-pool/account/oauth-start',
  'subscription-pool/account/oauth-complete',
  'subscription-pool/account/update',
  'subscription-pool/account/delete',
  'subscription-pool/account/check-usage',
  'subscription-pool/account/redeem-reset-credit',
  'subscription-pool/check-all',
  // Model sources on upstream groups. `groups/view` is key-free and open to any signed-in user;
  // the other actions need System Admin and the kernel enforces the role.
  'upstream/supported-agents',
  'instance-upstream/groups/view',
  'instance-upstream/groups/create',
  'instance-upstream/groups/update',
  'instance-upstream/groups/toggle',
  'instance-upstream/groups/delete',
  'instance-upstream/groups/suggest-source-name',
  'instance-upstream/groups/source-models/update',
  'instance-upstream/groups/source-refresh',
  'instance-upstream/embedding/get',
  'instance-upstream/embedding/create',
  'instance-upstream/embedding/update',
  'instance-upstream/embedding/toggle',
  'instance-upstream/embedding/delete',
  'instance-upstream/decision/get',
  'instance-upstream/decision/create',
  'instance-upstream/decision/update',
  'instance-upstream/decision/toggle',
  'instance-upstream/decision/delete',
  // The model of each step of the skill feature. System Admin only; `update` makes a test call.
  'skill-judge/get',
  'skill-judge/update',
  'skill-split/get',
  'skill-split/update',
  'skill-group/get',
  'skill-group/update',
  'skill-pair/get',
  'skill-pair/update',
  'skill-author/get',
  'skill-author/update',
  // Which model sources each client uses. `list` is open to any signed-in user, `update` needs System Admin.
  'instance-upstream/client-sources/list',
  'instance-upstream/client-sources/update',
  // Plane workspace link and the webhook that carries session changes to it. System Admin only.
  'webhook/register',
  'webhook/delete',
  // Langfuse connection of one team: a team admin or System Admin. Core enforces the role.
  'team-langfuse/get',
  'team-langfuse/test',
  'team-langfuse/save',
  // The switch of one team for the analysis of its sessions: a team admin or System Admin. Core enforces the role.
  'team-skill-analysis/get',
  'team-skill-analysis/save',
  'team-memory-extraction/get',
  'team-memory-extraction/save',
] as const;

export type MetaAction = (typeof META_ACTIONS)[number];

/**
 * 暂未开放给面板的 action 前缀。
 *
 * asset/* 已放开：skill「分配到 Agent」走授权接口（acl/grant）时，需先把 skill
 * 登记为 meta 资产（asset/create，owner=当前登录用户），再授予目标 agent use 权限。
 * agent-fixed-asset/*（运行时固定注入绑定）仍暂不开放。
 */
const NOT_IN_SCOPE_PREFIXES = ['agent-fixed-asset/'] as const;

export function isNotInScopeAction(action: string): boolean {
  return NOT_IN_SCOPE_PREFIXES.some((prefix) => action.startsWith(prefix));
}

export const ALLOWED_PANEL_ACTIONS = new Set(
  META_ACTIONS.filter((action) => !isNotInScopeAction(action)),
);

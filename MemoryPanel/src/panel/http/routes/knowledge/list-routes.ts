/**
 * /api/v1/knowledge/wiki/team-assets
 * /api/v1/knowledge/code-graph/team-assets
 *
 * 团队池：meta list-accessible（visibility=team）→ KS get 补运营状态。
 */
import type { Hono } from 'hono';
import { validatePanelMetaHeaders } from '../../middleware/validate-panel-headers.js';
import { respondControlError, respondEnvelope } from '../../envelope.js';
import type { MetaCallContext } from '../../../kernel/types.js';
import type { PanelDeps } from '../../../panel-deps.js';
import {
  buildCtx,
  readJson,
  str,
  okEnvelope,
  requireTeamMember,
  fetchAllMetaListItems,
  joinKnowledgeAssetsWithKs,
  mergeWithKsOnlyItems,
  isActiveMetaAsset,
  fetchActiveMembers,
  isTeamOrSystemAdmin,
  ASSET_TYPE_WIKI,
  ASSET_TYPE_CODE_GRAPH,
  type KnowledgeAssetListItem,
  type KnowledgeAssetMetaRaw,
} from './common.js';

/**
 * The rule for an item that only the knowledge service lists, when its owner is no active member of the team: members
 * do not get it. An admin gets it, unless the group of absent owners already holds it (`asset/list` with
 * `owner_left`). An item without an owner stays.
 *
 * The reads of this rule are additional ones, so a failure of one does not take the list away. Without the members it
 * is not known who left: of the items without a record the caller gets only their own. Without the group an admin gets
 * every item. A failed read gives one warning, without a name or a key.
 */
async function withoutAbsentOwners(
  deps: PanelDeps,
  ctx: MetaCallContext,
  userId: string,
  teamId: string,
  assetType: typeof ASSET_TYPE_WIKI | typeof ASSET_TYPE_CODE_GRAPH,
  items: KnowledgeAssetListItem[],
): Promise<KnowledgeAssetListItem[]> {
  const ofServiceOnly = (i: KnowledgeAssetListItem) => i.meta_status === 'unregistered' && !!i.owner_user_id;
  if (!items.some(ofServiceOnly)) return items;

  // Core answers an error envelope, or the call throws when Core does not answer. Both carry a code.
  const warn = (action: string, failure: unknown) =>
    deps.logger.warn(`[knowledge-team-list] ${action} failed`, { reqId: ctx.reqId, code: (failure as { code?: number }).code });

  const members = await fetchActiveMembers(deps, ctx, teamId).catch((error: unknown) => ({ error }));
  if ('error' in members) {
    warn('team-member/list', members.error);
    return items.filter((i) => i.meta_status !== 'unregistered' || i.owner_user_id === userId);
  }
  const absent = new Set(items.filter((i) => ofServiceOnly(i) && !members.roles.has(i.owner_user_id)));
  if (absent.size === 0) return items;

  const admin = await isTeamOrSystemAdmin(deps, ctx, members.roles, userId).catch((failure: unknown) => {
    warn('auth/verify', failure);
    return false;
  });
  if (!admin) return items.filter((i) => !absent.has(i));

  let failure: unknown;
  const group = await fetchAllMetaListItems<{ asset_id: string; status: string }>(
    deps, ctx, 'asset/list', { team_id: teamId, asset_type: assetType, owner_left: true }, (env) => { failure = env; },
  ).catch((error: unknown) => {
    failure = error;
    return [];
  });
  if (failure) {
    warn('asset/list', failure);
    return items;
  }
  const grouped = new Set(group.filter((a) => isActiveMetaAsset(a.status)).map((a) => a.asset_id));
  return items.filter((i) => !(absent.has(i) && grouped.has(i.knowledge_id)));
}

function registerTeamAssets(
  api: Hono,
  deps: PanelDeps,
  path: string,
  assetType: typeof ASSET_TYPE_WIKI | typeof ASSET_TYPE_CODE_GRAPH,
): void {
  const mw = validatePanelMetaHeaders(deps);
  api.post(path, mw, async (c) => {
    const ctx = buildCtx(c);
    const body = await readJson(c);
    const teamId = str(body, 'team_id');
    if (!teamId) return respondControlError(c, 400, 'MISSING_TEAM_ID');
    const gate = await requireTeamMember(deps, c, ctx, teamId);
    if ('error' in gate) return gate.error;

    const assets = await fetchAllMetaListItems<KnowledgeAssetMetaRaw>(
      deps,
      ctx,
      'asset/list-accessible',
      {
        user_id: gate.userId,
        team_id: teamId,
        asset_type: assetType,
        action: 'read',
        visibility: 'team',
      },
    );
    const active = assets.filter((a) => isActiveMetaAsset(a.status));
    const joined = await joinKnowledgeAssetsWithKs(deps, ctx, active, assetType);
    // 补充 KS 侧未注册 meta 的资源（创建中/失败的 code-graph 等）
    const merged = await mergeWithKsOnlyItems(deps, ctx, teamId, joined, assetType);
    const items = await withoutAbsentOwners(deps, ctx, gate.userId, teamId, assetType, merged);
    return respondEnvelope(c, okEnvelope(c, { items, total: items.length }));
  });
}

export function registerKnowledgeListRoutes(api: Hono, deps: PanelDeps): void {
  registerTeamAssets(api, deps, '/knowledge/wiki/team-assets', ASSET_TYPE_WIKI);
  registerTeamAssets(api, deps, '/knowledge/code-graph/team-assets', ASSET_TYPE_CODE_GRAPH);
}

/**
 * Routes for the private copies that are synced from a machine.
 *
 *   sync/send   the owner's machine sends a used folder, or why it cannot
 *   sync/merge  the owner writes the merged files of two machines as one new version of a copy
 *   sync/list   the copies of one person in one team, for that person or a team admin
 *   sync/stop   a team admin removes the content of a copy
 *   sync/allow  a team admin lets the folder be synced again
 *
 * Every route checks the team from the request. A system admin gets no pass.
 */

import { SkillResourceError } from "../core/skill/skill-resource-store.js";
import { ownerRequired, SkillSyncError, type SyncedSkillFolderView, type SyncedSkillView } from "../core/skill/skill-sync.js";
import { TeamCatalogError } from "../core/skill/team-catalog.js";
import { obsLogger } from "../core/report/obs-logger.js";
import {
  activeCatalogTeamIds,
  catalogFailure,
  formatZodErr,
  isActiveTeamAdmin,
  resolveCatalogUser,
  syncedCopyAssets,
  resolveInventoryCore,
  type SkillRouterDeps,
} from "./skill-handlers.js";
import { skillSyncCopySchema, skillSyncListSchema, skillSyncMergeSchema, skillSyncSendSchema } from "./skill-schemas.js";
import { errorEnvelope, successEnvelope } from "./v2-router.js";
import type { ApiResponseEnvelope, V2AuthContext } from "./v2-schemas.js";

const TAG = "[skill-sync]";

type ListedSkill = Omit<SyncedSkillView, "folders"> & {
  folders: Array<SyncedSkillFolderView & { machine_name: string | null }>;
};

export async function handleSkillSyncSend(
  body: unknown,
  auth: V2AuthContext,
  requestId: string,
  deps: SkillRouterDeps,
): Promise<ApiResponseEnvelope> {
  const parsed = skillSyncSendSchema.safeParse(body);
  if (!parsed.success) return errorEnvelope(40001, formatZodErr(parsed.error), requestId);
  const caller = await resolveCatalogUser(parsed.data.user_key, auth, deps, requestId);
  if (!caller.ok) return caller.envelope;
  const loaded = await resolveInventoryCore(auth, deps, requestId);
  if (!loaded.ok) return loaded.envelope;
  const { user_key: _userKey, files, reason, reason_path, folder_hash, ...folder } = parsed.data;
  try {
    if (!(await activeCatalogTeamIds(caller.meta, caller.userId)).includes(folder.team_id)) {
      return errorEnvelope(40301, "not an active member of the team", requestId, { error_code: "SKILL_SYNC_MEMBER_REQUIRED" });
    }
    const key = { ...folder, user_id: caller.userId };
    if (reason) {
      await loaded.core.reportUnsyncedSkill({ ...key, reason_code: reason, reason_path: reason_path ?? null });
      return successEnvelope({}, requestId);
    }
    const sent = await loaded.core.receiveSyncedSkill(
      { ...key, folder_hash: folder_hash!.toLowerCase(), files: files! },
      syncedCopyAssets(caller.meta),
    );
    obsLogger.info("skill.handleSkillSyncSend.done", {
      req_id: requestId, code: 0, user_id: caller.userId, team_id: folder.team_id, skill_id: sent.skill_id ?? "", answer: sent.answer,
    });
    return successEnvelope({ answer: sent.answer, skill_id: sent.skill_id }, requestId);
  } catch (e) {
    return syncFailure(e, requestId, deps);
  }
}

export async function handleSkillSyncMerge(
  body: unknown,
  auth: V2AuthContext,
  requestId: string,
  deps: SkillRouterDeps,
): Promise<ApiResponseEnvelope> {
  const parsed = skillSyncMergeSchema.safeParse(body);
  if (!parsed.success) return errorEnvelope(40001, formatZodErr(parsed.error), requestId);
  const caller = await resolveCatalogUser(parsed.data.user_key, auth, deps, requestId);
  if (!caller.ok) return caller.envelope;
  const loaded = await resolveInventoryCore(auth, deps, requestId);
  if (!loaded.ok) return loaded.envelope;
  const { user_key: _userKey, folder_hash, ...merge } = parsed.data;
  try {
    // A person who left the team can still be the owner of the asset, so the membership is checked too.
    if (!(await activeCatalogTeamIds(caller.meta, caller.userId)).includes(merge.team_id)) throw ownerRequired();
    const merged = await loaded.core.mergeSyncedSkill(
      { ...merge, user_id: caller.userId, folder_hash: folder_hash.toLowerCase() },
      syncedCopyAssets(caller.meta),
    );
    obsLogger.info("skill.handleSkillSyncMerge.done", {
      req_id: requestId, code: 0, user_id: caller.userId, team_id: merge.team_id, skill_id: merged.skill_id, version: merged.version,
    });
    return successEnvelope(merged, requestId);
  } catch (e) {
    return syncFailure(e, requestId, deps);
  }
}

export async function handleSkillSyncList(
  body: unknown,
  auth: V2AuthContext,
  requestId: string,
  deps: SkillRouterDeps,
): Promise<ApiResponseEnvelope> {
  const parsed = skillSyncListSchema.safeParse(body);
  if (!parsed.success) return errorEnvelope(40001, formatZodErr(parsed.error), requestId);
  const caller = await resolveCatalogUser(parsed.data.user_key, auth, deps, requestId);
  if (!caller.ok) return caller.envelope;
  const loaded = await resolveInventoryCore(auth, deps, requestId);
  if (!loaded.ok) return loaded.envelope;
  const { team_id, owner_user_id } = parsed.data;
  try {
    const own = owner_user_id === caller.userId && (await activeCatalogTeamIds(caller.meta, caller.userId)).includes(team_id);
    const admin = !own && (await isActiveTeamAdmin(caller.meta, team_id, caller.userId));
    if (!own && !admin) return readRefused(requestId);
    const items = await loaded.core.listSyncedSkills({ team_id, user_id: owner_user_id }, syncedCopyAssets(caller.meta), own);
    const names = await readableMachineNames({ own, admin }, caller.meta, parsed.data, auth, requestId, deps);
    const listed: ListedSkill[] = items.map((item) => ({
      ...item,
      folders: item.folders.map((folder) => ({ ...folder, machine_name: names.get(folder.machine_id) ?? null })),
    }));
    return successEnvelope({ items: listed }, requestId);
  } catch (e) {
    return syncFailure(e, requestId, deps);
  }
}

/**
 * The owner's machine names by machine id. Only two callers get them: the owner, and a team admin while the owner
 * is a current member of the team. Empty for all others, and when the names cannot be read, so that the list still
 * answers.
 */
async function readableMachineNames(
  caller: { own: boolean; admin: boolean },
  meta: Parameters<typeof isActiveTeamAdmin>[0],
  { team_id, owner_user_id }: { team_id: string; owner_user_id: string },
  auth: V2AuthContext,
  requestId: string,
  deps: SkillRouterDeps,
): Promise<ReadonlyMap<string, string>> {
  const none = new Map<string, string>();
  try {
    const allowed = caller.own || (caller.admin && (await meta.getTeamMember(team_id, owner_user_id))?.status === "active");
    if (!allowed) return none;
    return deps.listMachineNames?.(auth.serviceId, owner_user_id) ?? none;
  } catch (e) {
    deps.logger.warn(`${TAG} machine names not read: ${(e as Error).name} req_id=${requestId}`);
    return none;
  }
}

export function handleSkillSyncStop(body: unknown, auth: V2AuthContext, requestId: string, deps: SkillRouterDeps) {
  return adminOfCopy(body, auth, requestId, deps, async (core, input, adminId, meta) => {
    await core.stopSkillSync({ ...input, admin_user_id: adminId }, syncedCopyAssets(meta));
    return {};
  });
}

export function handleSkillSyncAllow(body: unknown, auth: V2AuthContext, requestId: string, deps: SkillRouterDeps) {
  return adminOfCopy(body, auth, requestId, deps, (core, input) => core.allowSkillSync(input));
}

async function adminOfCopy(
  body: unknown,
  auth: V2AuthContext,
  requestId: string,
  deps: SkillRouterDeps,
  act: (
    core: Extract<Awaited<ReturnType<typeof resolveInventoryCore>>, { ok: true }>["core"],
    input: { team_id: string; skill_id: string },
    adminId: string,
    meta: Parameters<typeof syncedCopyAssets>[0],
  ) => Promise<object>,
): Promise<ApiResponseEnvelope> {
  const parsed = skillSyncCopySchema.safeParse(body);
  if (!parsed.success) return errorEnvelope(40001, formatZodErr(parsed.error), requestId);
  const caller = await resolveCatalogUser(parsed.data.user_key, auth, deps, requestId);
  if (!caller.ok) return caller.envelope;
  const loaded = await resolveInventoryCore(auth, deps, requestId);
  if (!loaded.ok) return loaded.envelope;
  const { team_id, skill_id } = parsed.data;
  try {
    if (!(await isActiveTeamAdmin(caller.meta, team_id, caller.userId))) {
      return errorEnvelope(40301, "a team admin of the copy is required", requestId, { error_code: "SKILL_SYNC_ADMIN_REQUIRED" });
    }
    const data = await act(loaded.core, { team_id, skill_id }, caller.userId, caller.meta);
    obsLogger.info("skill.handleSkillSyncAdmin.done", { req_id: requestId, code: 0, user_id: caller.userId, team_id, skill_id });
    return successEnvelope(data, requestId);
  } catch (e) {
    return syncFailure(e, requestId, deps);
  }
}

export function readRefused(requestId: string): ApiResponseEnvelope {
  return errorEnvelope(40301, "only the owner or a team admin reads this", requestId, { error_code: "SKILL_SYNC_READ_REFUSED" });
}

/** Every other refusal of a sync route is a bad request. */
const SYNC_ERROR_STATUS: Partial<Record<SkillSyncError["code"], number>> = {
  NOT_FOUND: 40401,
  OWNER_REQUIRED: 40301,
  STOPPED: 40301,
  HEAD_MOVED: 40901,
};

export function syncFailure(e: unknown, requestId: string, deps: SkillRouterDeps): ApiResponseEnvelope {
  if (e instanceof SkillSyncError) {
    if (e.code === "UNSUPPORTED") return errorEnvelope(50301, e.message, requestId);
    return errorEnvelope(SYNC_ERROR_STATUS[e.code] ?? 40001, e.message, requestId, { error_code: `SKILL_SYNC_${e.code}` });
  }
  if (e instanceof TeamCatalogError || e instanceof SkillResourceError) return catalogFailure(e, requestId, deps);
  deps.logger.warn(`${TAG} failed: ${(e as Error).name} req_id=${requestId}`);
  return errorEnvelope(50001, "internal error", requestId);
}

export function makeSkillSyncRouteTable(): Record<
  string,
  (body: unknown, auth: V2AuthContext, requestId: string, deps: SkillRouterDeps) => Promise<ApiResponseEnvelope>
> {
  return {
    "/v3/skill/sync/send": handleSkillSyncSend,
    "/v3/skill/sync/merge": handleSkillSyncMerge,
    "/v3/skill/sync/list": handleSkillSyncList,
    "/v3/skill/sync/stop": handleSkillSyncStop,
    "/v3/skill/sync/allow": handleSkillSyncAllow,
  };
}

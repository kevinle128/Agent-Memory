/**
 * `/v3/session-history/skill-loads/*`: which skills the captured sessions loaded. The caller is the user of the key, and
 * the read rule is applied on every call. Which stored skill a load is, and at which version, is found here and not when
 * the turn is stored, so a skill or a team that is added later is never stale.
 */
import { z } from "zod";

import type { SkillCore } from "../core/skill/skill-core.js";
import { parseSkillFile } from "../core/skill/skill-format.js";
import { skillTextSha } from "../device-capture/skill-loads.js";
import type { DeviceCaptureStore, StoredSkillLoad } from "../device-capture/store.js";
import { deviceIdOf } from "../device-logins/identity.js";
import { authenticateV3 } from "../metadata/router/auth.js";
import type { MetadataService } from "../metadata/service/metadata-service.js";
import { errorEnvelope, successEnvelope } from "./v2-router.js";
import type { ApiResponseEnvelope, V2AuthContext } from "./v2-schemas.js";

export interface SkillLoadDeps {
  /** Null on a gateway without device capture. */
  getSkillLoadStore?: () => DeviceCaptureStore | null;
  getSkillCore?: () => SkillCore | undefined;
  resolveSkillCore?: (instanceId: string) => Promise<SkillCore | undefined>;
  getMetadataService?: (instanceId: string) => Promise<MetadataService>;
}

/** A load inside a Claude native subagent is not seen, so a count can be low by those. */
const NOT_RECORDED = ["claude_subagent_loads"];
/** Most versions of one skill that are compared with the loaded text. */
const VERSION_LIMIT = 1000;
/** The folder under which each kind of inventory root keeps its skills. */
const ROOT_DIRS: Record<string, string> = {
  claude_user: ".claude/skills",
  claude_project: ".claude/skills",
  codex_agents_user: ".agents/skills",
  codex_project: ".agents/skills",
  codex_user: ".codex/skills",
  cursor_user: ".cursor/skills",
  cursor_project: ".cursor/skills",
  agy_config_user: ".gemini/config/skills",
  agy_cli_user: ".gemini/antigravity-cli/skills",
  agy_gemini_user: ".gemini/skills",
  omp_user: ".omp/agent/skills",
};
/** The plugin folder of a harness configuration folder, such as `~/.claude/plugins/`. */
const PLUGIN_ROOT = /\/\.(claude|codex|cursor|gemini|omp|agents)\/plugins\//;
/** A user's home folder, as a tool can write it. */
const HOME = /^(~|\$HOME|\$\{HOME\}|\/root|(\/|[A-Za-z]:\/)(Users|home)\/[^/]+)$/;

const id = z.string().min(1).max(512);
const sessionSchema = z.object({ user_key: id, team_id: id, user_id: id, session_id: id }).strict();
const skillSchema = z
  .object({
    user_key: id,
    team_id: id,
    skill: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("core"), skill_id: id }).strict(),
      z.object({ kind: z.literal("team_plugin"), item_id: id, path: id }).strict(),
      z.object({ kind: z.literal("local"), user_id: id, machine_id: id, harness: id, root_kind: id, relative_path: id }).strict(),
    ]),
  })
  .strict();

type SkillKey = z.infer<typeof skillSchema>["skill"] | { kind: "unknown" };
interface Resolved {
  skill: SkillKey;
  /** The Core or catalog version, the file hash of a local skill, or "unknown". */
  version: number | string;
}

const folderOf = (skillFile: string) => skillFile.split(/[\\/]/).at(-2) ?? "";
const shortName = (name: string) => name.slice(name.indexOf(":") + 1);
/** One match is the answer; with none or several nothing is guessed. */
const only = <T>(all: T[]): T | undefined => (all.length === 1 ? all[0] : undefined);

/** The hash that a load of this file text has: a Claude body comes without the frontmatter, a read with the whole file. */
function hashAsLoaded(text: string, how: string): string | null {
  if (how !== "body") return skillTextSha(text);
  try {
    return skillTextSha(parseSkillFile(text).body.trim());
  } catch {
    return null;
  }
}

/**
 * Whether a loaded path is the file of an inventory row. The relative path is not enough: the root of its kind must be
 * above it, in the home folder for a user skill and in the listed workspace for a project skill.
 */
function isInventoryFile(path: string, r: { root_kind: string; relative_path: string }): boolean {
  // A plugin's relative path names the plugin, which is exact enough.
  if (r.relative_path.includes("/skills/")) return path.endsWith(`/${r.relative_path}`);
  const root = ROOT_DIRS[r.root_kind];
  if (!root) return false;
  // A project skill is listed under the start of the hash of its workspace path.
  const project = /^ws-([0-9a-f]{12})\/(.*)$/.exec(r.relative_path);
  const tail = `/${root}/${project ? project[2] : r.relative_path}`;
  if (!path.endsWith(tail)) return false;
  const above = path.slice(0, -tail.length);
  return project ? skillTextSha(above).startsWith(project[1]!) : HOME.test(above);
}

/** A skill store that keeps no team catalog or no inventory has no skill of that kind. */
async function ifSupported<T>(read: () => T | Promise<T>, none: T): Promise<T> {
  try {
    return await read();
  } catch (e) {
    const { code, message } = e as Error & { code?: string };
    if (code === "UNSUPPORTED" || message === "LOCAL_SKILL_INVENTORY_UNSUPPORTED") return none;
    throw e;
  }
}

/** Finds the stored skill of each load of one team; each skill and version is read once in a request. */
function resolver(core: SkillCore | undefined, teamId: string) {
  const cache = new Map<string, Promise<unknown>>();
  const once = <T>(key: string, read: () => Promise<T>): Promise<T> => {
    let value = cache.get(key) as Promise<T> | undefined;
    if (!value) cache.set(key, (value = read()));
    return value;
  };

  async function coreSkill(c: SkillCore, name: string, sha: string, how: string): Promise<Resolved | undefined> {
    const named = await once(`core:${name}`, async () => (await c.list({ team_id: teamId, filters: { name_prefix: name }, pagination: { limit: VERSION_LIMIT } })).items.filter((s) => s.name === name));
    const found: Resolved[] = [];
    for (const s of named) {
      const versions = await once(`versions:${s.skill_id}`, async () => (await c.listVersions({ skill_id: s.skill_id, team_id: teamId, pagination: { limit: VERSION_LIMIT } })).items);
      const equal = versions.filter((v) => hashAsLoaded(v.content, how) === sha);
      if (equal.length > 0) found.push({ skill: { kind: "core", skill_id: s.skill_id }, version: only(equal)?.version ?? "unknown" });
    }
    return only(found);
  }

  async function pluginSkill(c: SkillCore, folder: string, path: string, sha: string, how: string): Promise<Resolved | undefined> {
    const items = await once("plugins", () => ifSupported(() => c.listTeamCatalog([teamId], "plugin"), []));
    const found = new Map<string, { item_id: string; path: string; versions: number[] }>();
    // A plugin keeps its name as a folder on the machine, so only that plugin's versions are read.
    for (const item of items.filter((i) => path.replaceAll("\\", "/").includes(`/${i.name}/`))) {
      const history = await once(`history:${item.item_id}`, async () => c.listTeamCatalogVersions({ team_id: teamId, kind: "plugin", name: item.name, limit: VERSION_LIMIT }));
      for (const { version } of history) {
        const files = await once(`files:${item.item_id}:${version}`, async () => (await c.getTeamCatalogVersion({ team_id: teamId, kind: "plugin", name: item.name, version }))?.files ?? []);
        for (const file of files.filter((f) => f.path === `${folder}/SKILL.md` || f.path.endsWith(`/${folder}/SKILL.md`))) {
          if (hashAsLoaded(Buffer.from(file.content, "base64").toString("utf8"), how) !== sha) continue;
          const key = `${item.item_id}\0${file.path}`;
          const match = found.get(key) ?? { item_id: item.item_id, path: file.path, versions: [] };
          match.versions.push(version);
          found.set(key, match);
        }
      }
    }
    const match = only([...found.values()]);
    return match && { skill: { kind: "team_plugin", item_id: match.item_id, path: match.path }, version: only(match.versions) ?? "unknown" };
  }

  async function localSkill(c: SkillCore, { turn, load }: StoredSkillLoad): Promise<Resolved | undefined> {
    const rows = await once(`inventory:${turn.userId}`, () => ifSupported(async () => c.listLocalSkillInventory({ user_id: turn.userId }), []));
    const path = load.path!.replaceAll("\\", "/");
    // The inventory names a machine by its install id; a captured turn names the device that Core makes from it.
    const row = only(rows.filter((r) => deviceIdOf(turn.userId, r.machine_id) === turn.deviceId && isInventoryFile(path, r)));
    if (!row) return undefined;
    const skill: SkillKey = { kind: "local", user_id: turn.userId, machine_id: row.machine_id, harness: row.harness, root_kind: row.root_kind, relative_path: row.relative_path };
    // The inventory holds the latest file of each folder: a read of an older one equals no stored version.
    return { skill, version: load.how === "read" && load.sha256 === row.content_hash.toLowerCase() ? load.sha256 : "unknown" };
  }

  return async function resolve(stored: StoredSkillLoad): Promise<Resolved> {
    const unknown: Resolved = { skill: { kind: "unknown" }, version: "unknown" };
    const { load } = stored;
    if (!core) return unknown;
    const folder = load.path ? folderOf(load.path) : shortName(load.name);
    if (load.sha256) {
      const sha = load.sha256;
      const asCore = () => coreSkill(core, folder, sha, load.how);
      const asPlugin = async () => (load.path ? pluginSkill(core, folder, load.path, sha, load.how) : undefined);
      // A file under a harness plugin installation (`.claude/plugins/`, `.codex/plugins/`, ...) is first a plugin skill,
      // even when a core skill has the same name and text. A `plugins` folder of a repository is not an installation.
      const underPlugin = PLUGIN_ROOT.test(load.path?.replaceAll("\\", "/") ?? "");
      const byText = underPlugin ? ((await asPlugin()) ?? (await asCore())) : ((await asCore()) ?? (await asPlugin()));
      if (byText) return byText;
    }
    return (load.path ? await localSkill(core, stored) : undefined) ?? unknown;
  };
}

function row({ turn, load }: StoredSkillLoad, found: Resolved) {
  return {
    skill: found.skill,
    version: found.version,
    name: load.name,
    path: load.path,
    how: load.how,
    partial: load.partial,
    edited: load.edited,
    session_id: turn.sessionId,
    device_id: turn.deviceId,
    stream_id: turn.streamId,
    turn_id: turn.turnId,
    item_key: load.itemKey,
    call_id: load.callId,
    user_id: turn.userId,
    project: turn.project ? { key: turn.project.key, name: turn.project.name } : null,
    harness: turn.tool,
    ts: new Date(load.ts).toISOString(),
  };
}

/** The store, the caller of the key and their place in the team; or the error answer. */
async function open(userKey: string, teamId: string, auth: V2AuthContext, requestId: string, deps: SkillLoadDeps) {
  const store = deps.getSkillLoadStore?.();
  if (!store || !deps.getMetadataService) return { error: errorEnvelope(503, "Device capture is not available", requestId) };
  const meta = await deps.getMetadataService(auth.serviceId);
  const caller = await authenticateV3(userKey, meta);
  if (!caller.ok || !caller.ctx?.userId) return { error: errorEnvelope(401, "invalid_user_key", requestId) };
  const member = await meta.getTeamMember(teamId, caller.ctx.userId);
  const core = (await deps.resolveSkillCore?.(auth.serviceId)) ?? deps.getSkillCore?.();
  return {
    store,
    meta,
    core,
    userId: caller.ctx.userId,
    isSystemAdmin: caller.ctx.isSystemAdmin,
    isMember: member?.status === "active",
    isAdmin: member?.status === "active" && member.role === "admin",
  };
}

const forbidden = (requestId: string) => errorEnvelope(403, "forbidden", requestId);
const invalid = (error: z.ZodError, requestId: string) => errorEnvelope(400, error.issues.map((i) => `${i.path.join(".") || "request"}: ${i.message}`).join("; "), requestId);

/** The loads of one session, for a team admin: the gate of the Session History page. */
async function handleSession(body: unknown, auth: V2AuthContext, requestId: string, deps: unknown): Promise<ApiResponseEnvelope> {
  const parsed = sessionSchema.safeParse(body);
  if (!parsed.success) return invalid(parsed.error, requestId);
  const { user_key, team_id, user_id, session_id } = parsed.data;
  const found = await open(user_key, team_id, auth, requestId, deps as SkillLoadDeps);
  if (found.error) return found.error;
  const { store, meta, core } = found;
  if (!found.isSystemAdmin && !found.isAdmin && (await meta.getTeamById(team_id))?.owner_user_id !== found.userId) return forbidden(requestId);

  const resolve = resolver(core, team_id);
  const loads = [];
  for (const stored of store.skillLoadsOfSession(user_id, team_id, session_id)) loads.push(row(stored, await resolve(stored)));
  const since = store.skillLoadsStartedAt();
  // Said only for a session that this team has, so the answer tells nothing about another team.
  const before = since !== null && store.teamSessionTurns(user_id, team_id, session_id).length > 0 && store.firstSessionTurnEnd(user_id, session_id, since) !== null;
  return successEnvelope(
    {
      loads,
      recording_since: since === null ? null : new Date(since).toISOString(),
      ...(before ? { no_record_before: new Date(since).toISOString() } : {}),
      not_recorded: NOT_RECORDED,
    },
    requestId,
  );
}

/**
 * The loads of one skill in one team. A team admin gets all of them. A member gets their own, and for a team skill the
 * number of loads of all users; a private or local skill is for its owner only.
 */
async function handleSkill(body: unknown, auth: V2AuthContext, requestId: string, deps: unknown): Promise<ApiResponseEnvelope> {
  const parsed = skillSchema.safeParse(body);
  if (!parsed.success) return invalid(parsed.error, requestId);
  const { user_key, team_id, skill } = parsed.data;
  const found = await open(user_key, team_id, auth, requestId, deps as SkillLoadDeps);
  if (found.error) return found.error;
  const { store, meta, core, userId, isAdmin } = found;
  if (!found.isMember) return forbidden(requestId);
  if (!core) return errorEnvelope(404, "Skill module not enabled", requestId);

  let name: string;
  let teamSkill = false;
  if (skill.kind === "core") {
    // The version list, not `get`: a read of the statistics must not count as an access of the skill.
    const [head] = (await core.listVersions({ skill_id: skill.skill_id, team_id, pagination: { limit: 1 } })).items;
    if (!head) return errorEnvelope(404, "Skill not found", requestId);
    if (!isAdmin && !(await meta.checkAssetPermission({ user_id: userId, asset_id: skill.skill_id, action: "read" })).allowed) return forbidden(requestId);
    name = head.name;
    teamSkill = (await meta.getAssetById(skill.skill_id))?.visibility === "team";
  } else if (skill.kind === "team_plugin") {
    const items = await ifSupported(() => core.listTeamCatalog([team_id], "plugin"), []);
    if (!items.some((i) => i.item_id === skill.item_id)) return errorEnvelope(404, "Skill not found", requestId);
    name = folderOf(skill.path);
    teamSkill = true;
  } else {
    if (!isAdmin && skill.user_id !== userId) return forbidden(requestId);
    name = folderOf(skill.relative_path);
  }

  const resolve = resolver(core, team_id);
  const want = JSON.stringify(skill, Object.keys(skill).sort());
  const all = [];
  for (const stored of store.skillLoadsByName(team_id, shortName(name))) {
    const match = await resolve(stored);
    if (JSON.stringify(match.skill, Object.keys(skill).sort()) === want) all.push(row(stored, match));
  }
  const loads = isAdmin ? all : all.filter((l) => l.user_id === userId);
  const counted = isAdmin || teamSkill ? all : loads;
  return successEnvelope({ skill, loads, total: counted.length, flagged: counted.filter((l) => l.edited).length, not_recorded: NOT_RECORDED }, requestId);
}

type RouteHandler = (body: unknown, auth: V2AuthContext, requestId: string, deps: unknown) => Promise<ApiResponseEnvelope>;

export function makeSkillLoadRouteTable(): Record<string, RouteHandler> {
  return {
    "/v3/session-history/skill-loads/session": handleSession,
    "/v3/session-history/skill-loads/skill": handleSkill,
  };
}

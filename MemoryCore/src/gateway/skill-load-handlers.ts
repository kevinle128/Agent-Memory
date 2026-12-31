/**
 * `/v3/session-history/skill-loads/*`: which skills the captured sessions loaded. The caller is the user of the key, and
 * the read rule is applied on every call. Which stored skill a load is, and at which version, is found here and not when
 * the turn is stored, so a skill or a team that is added later is never stale.
 */
import { z } from "zod";

import type { SkillCore } from "../core/skill/skill-core.js";
import { parseSkillFile } from "../core/skill/skill-format.js";
import type { SkillOwnerLookup, SyncFolder } from "../core/skill/skill-sync.js";
import { SYNCED_ORIGIN } from "../core/skill/types.js";
import { l0Id } from "../device-capture/service.js";
import { skillTextSha } from "../device-capture/skill-loads.js";
import type { DeviceCaptureStore, StoredSkillLoad } from "../device-capture/store.js";
import { deviceIdOf } from "../device-logins/identity.js";
import { authenticateV3 } from "../metadata/router/auth.js";
import type { MetadataService } from "../metadata/service/metadata-service.js";
import { judgementOf, scoreOf, type JudgedUse } from "../skill-judge/read.js";
import { rowReader, type CitedItem, type ReadRow, type RowReader } from "../skill-judge/store.js";
import { privateSkillOwnerLookup, skillOwnerLookup } from "./skill-handlers.js";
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
/** With the switch of the sessions file off no load is written, so a count can also be low by those turns. */
const notRecorded = (store: DeviceCaptureStore) => (store.keepsSkillLoads ? NOT_RECORDED : [...NOT_RECORDED, "loads_while_capture_sessions_file_off"]);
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
/** A user's home folder, as a tool can write it. */
const HOME = /^(~|\$HOME|\$\{HOME\}|\/root|(\/|[A-Za-z]:\/)(Users|home)\/[^/]+)$/;

const id = z.string().min(1).max(512);
const sessionSchema = z.object({ user_key: id, team_id: id, user_id: id, session_id: id }).strict();
const skillSchema = z
  .object({
    user_key: id,
    team_id: id,
    /** The score counts the loads from this time on. */
    since: z.string().datetime({ offset: true }).optional(),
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
  /** The Core or catalog version, the file hash of a local skill and of a synced copy loaded from its folder, or "unknown". */
  version: number | string;
}

const folderOf = (skillFile: string) => skillFile.split(/[\\/]/).at(-2) ?? "";
/** The folder name of a sync row, whose path can end with the folder or with its skill file. */
const syncFolderName = (path: string) => folderOf(path.endsWith("/SKILL.md") ? path : `${path}/SKILL.md`);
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

/**
 * Finds the stored skill of each load of one team; each skill and version is read once in a request.
 * `privateOwnerOf` gives the owner of a skill only while the skill is private.
 */
export function resolver(core: SkillCore | undefined, teamId: string, ownerOf: SkillOwnerLookup, privateOwnerOf: SkillOwnerLookup) {
  const cache = new Map<string, Promise<unknown>>();
  const once = <T>(key: string, read: () => Promise<T>): Promise<T> => {
    let value = cache.get(key) as Promise<T> | undefined;
    if (!value) cache.set(key, (value = read()));
    return value;
  };
  const versionsOf = (c: SkillCore, skillId: string) =>
    once(`versions:${skillId}`, () => c.listVersions({ skill_id: skillId, team_id: teamId, pagination: { limit: VERSION_LIMIT } }));

  /** The Core skills of this name that have a version with the text. */
  async function coreMatches(c: SkillCore, name: string, sha: string, how: string): Promise<Resolved[]> {
    const named = await once(`core:${name}`, async () => (await c.list({ team_id: teamId, filters: { name_prefix: name }, pagination: { limit: VERSION_LIMIT } })).items.filter((s) => s.name === name));
    const found: Resolved[] = [];
    for (const s of named) {
      const versions = (await versionsOf(c, s.skill_id)).items;
      const equal = versions.filter((v) => hashAsLoaded(v.content, how) === sha);
      if (equal.length > 0) found.push({ skill: { kind: "core", skill_id: s.skill_id }, version: only(equal)?.version ?? "unknown" });
    }
    return found;
  }

  /** The team plugin skills of this folder that have a version with the text. Only the skill file of the folder is read. */
  async function pluginMatches(c: SkillCore, folder: string, sha: string, how: string): Promise<Resolved[]> {
    const path = `skills/${folder}/SKILL.md`;
    const versions = await once(`plugin:${path}`, () => ifSupported(() => c.readTeamCatalogFileVersions({ team_id: teamId, kind: "plugin", path, limit: VERSION_LIMIT }), []));
    const found = new Map<string, number[]>();
    for (const v of versions) if (hashAsLoaded(v.text, how) === sha) found.set(v.item_id, [...(found.get(v.item_id) ?? []), v.version]);
    return [...found].map(([item_id, equal]) => ({ skill: { kind: "team_plugin", item_id, path }, version: only(equal) ?? "unknown" }));
  }

  const ownerIn = (skillId: string) => once(`owner:${skillId}`, () => ownerOf(skillId));
  const privateOwnerIn = (skillId: string) => once(`private:${skillId}`, () => privateOwnerOf(skillId));

  /** The user's own synced copy that this folder feeds. All folders that feed it are one skill. */
  async function ownCopy(c: SkillCore, folder: SyncFolder | null, userId: string, owner: SkillOwnerLookup): Promise<string | undefined> {
    // A marketplace folder feeds a copy that other users share.
    if (!folder?.skill_id || folder.marketplace) return undefined;
    const skillId = folder.skill_id;
    // The owner is the one of the asset: a version row holds its last writer.
    if ((await owner(skillId)) !== userId) return undefined;
    // A folder can also be linked to a Core skill that is no copy of it.
    return (await versionsOf(c, skillId)).items[0]?.origin === SYNCED_ORIGIN ? skillId : undefined;
  }

  /** For each text that a load of a synced copy can hold: the file hashes of the versions that give it. */
  const syncedTexts = (c: SkillCore, skillId: string, how: string) =>
    once(`texts:${how}:${skillId}`, async () => {
      const texts = new Map<string, Set<string>>();
      for (const v of (await versionsOf(c, skillId)).items) {
        const text = v.origin === SYNCED_ORIGIN ? hashAsLoaded(v.content, how) : null;
        if (text) texts.set(text, (texts.get(text) ?? new Set()).add(skillTextSha(v.content)));
      }
      return texts;
    });

  /** The file hash of the version of a synced copy with the loaded text. */
  async function syncedFileSha(c: SkillCore, skillId: string, sha: string, how: string): Promise<string | undefined> {
    const { items, total } = await versionsOf(c, skillId);
    // A version that was not read can have the same body in another file.
    if (how === "body" && total > items.length) return undefined;
    return only([...((await syncedTexts(c, skillId, how)).get(sha) ?? [])]);
  }

  /** The user's own private copies that the sync folders of this name on this device feed. */
  const copiesNamed = (c: SkillCore, userId: string, deviceId: string, name: string) =>
    once(`copies:${JSON.stringify([userId, deviceId, name])}`, async () => {
      const folders = await once(`folders:${userId}`, async () => c.findSyncFolders({ team_id: teamId, user_id: userId }));
      const copies = new Set<string>();
      for (const folder of folders) {
        if (syncFolderName(folder.relative_path) !== name || deviceIdOf(userId, folder.machine_id) !== deviceId) continue;
        const copy = await ownCopy(c, folder, userId, privateOwnerIn);
        if (copy) copies.add(copy);
      }
      return [...copies];
    });

  /**
   * For a load whose folder the inventory does not list now (a project that was not scanned, a removed worktree, a
   * relative or linked path): the one private copy of the user that a folder of this name fed and that holds the text.
   */
  async function unlistedCopy(c: SkillCore, { turn, load }: StoredSkillLoad): Promise<Resolved | undefined> {
    if (!load.sha256) return undefined;
    const holders: string[] = [];
    for (const skillId of await copiesNamed(c, turn.userId, turn.deviceId, folderOf(load.path!))) {
      // A copy that holds the text in two files also makes the answer unsure.
      if ((await syncedTexts(c, skillId, load.how)).has(load.sha256)) holders.push(skillId);
    }
    const skillId = only(holders);
    const version = skillId && (await syncedFileSha(c, skillId, load.sha256, load.how));
    return version ? { skill: { kind: "core", skill_id: skillId! }, version } : undefined;
  }

  async function localSkill(c: SkillCore, stored: StoredSkillLoad): Promise<Resolved | undefined> {
    const { turn, load } = stored;
    const rows = await once(`inventory:${turn.userId}`, () => ifSupported(async () => c.listLocalSkillInventory({ user_id: turn.userId }), []));
    const path = load.path!.replaceAll("\\", "/");
    // The inventory names a machine by its install id; a captured turn names the device that Core makes from it.
    const fitting = rows.filter((r) => deviceIdOf(turn.userId, r.machine_id) === turn.deviceId && isInventoryFile(path, r));
    if (fitting.length === 0) return unlistedCopy(c, stored);
    const row = only(fitting);
    if (!row) return undefined;
    const folder = { user_id: turn.userId, machine_id: row.machine_id, harness: row.harness, root_kind: row.root_kind, relative_path: row.relative_path };
    const key = { team_id: teamId, ...folder };
    const copy = await ownCopy(c, await once(`folder:${JSON.stringify(key)}`, async () => c.getSyncFolder(key)), turn.userId, ownerIn);
    // A complete read by Codex or Antigravity is the version also when the inventory, which holds only the latest file of
    // each folder, lists another hash. Any other load has this hash when the two are equal, else the synced copy is asked.
    // A partial read has no hash.
    let sha = load.how === "read" && (turn.tool !== "claude" || load.sha256 === row.content_hash.toLowerCase()) ? load.sha256 : null;
    if (!sha && copy && load.sha256) sha = (await syncedFileSha(c, copy, load.sha256, load.how)) ?? null;
    // A copy keeps the file hash: two of its versions can hold one SKILL.md, and a load does not say which it was.
    return { skill: copy ? { kind: "core", skill_id: copy } : { kind: "local", ...folder }, version: sha ?? "unknown" };
  }

  async function resolve(stored: StoredSkillLoad): Promise<Resolved> {
    const unknown: Resolved = { skill: { kind: "unknown" }, version: "unknown" };
    const { load } = stored;
    if (!core) return unknown;
    const folder = load.path ? folderOf(load.path) : shortName(load.name);
    // The folder name bounds the candidates of both kinds; a load without one is compared with no stored skill.
    if (load.sha256 && folder) {
      const byText = [...(await coreMatches(core, folder, load.sha256, load.how)), ...(await pluginMatches(core, folder, load.sha256, load.how))];
      // The text decides before the path. A text that two stored skills hold does not say which of them was loaded.
      if (byText.length > 0) return only(byText) ?? unknown;
    }
    return (load.path ? await localSkill(core, stored) : undefined) ?? unknown;
  }

  /**
   * The short names under which the loads of a skill can be stored. A synced copy is named from its front matter, and a
   * load is stored under the name of its folder, which can differ. `resolve` still decides which skill each load is.
   */
  async function namesOf(skill: object, name: string): Promise<string[]> {
    const { kind, skill_id: skillId } = skill as { kind?: string; skill_id?: string };
    const given = [shortName(name)];
    if (!core || kind !== "core" || !skillId) return given;
    const head = (await versionsOf(core, skillId)).items[0];
    if (head?.origin !== SYNCED_ORIGIN) return given;
    const owner = await ownerIn(skillId);
    if (!owner) return given;
    const folders = core.findSyncFolders({ team_id: teamId, skill_id: skillId, user_id: owner }).filter((f) => !f.marketplace);
    const folderNames = folders.map((f) => syncFolderName(f.relative_path));
    return [...new Set([...given, ...[head.name, ...folderNames].map(shortName)])];
  }

  // With the versions that the finder reads, so that a caller does not read them again.
  return Object.assign(resolve, { namesOf, versionsOf: (skillId: string) => versionsOf(core!, skillId) });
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

/**
 * The message that shows a turn: its first one. Null when that one is not stored. The ids of a turn are compared as a set,
 * so their order does not matter.
 */
export function messageId(store: DeviceCaptureStore, t: { deviceId: string; streamId: string; turnId: string }, sessionId: string): string | null {
  const id = l0Id(t.deviceId, t.streamId, sessionId, t.turnId, 0);
  return store.l0IdsOfTurn(t).includes(id) ? id : null;
}

/** A load with its message, and with the judgement when it is the first load of a use. */
function judgedRow(store: DeviceCaptureStore, stored: StoredSkillLoad, found: Resolved, judged: ReadRow | undefined) {
  const { turn, load } = stored;
  return {
    ...row(stored, found),
    message_id: messageId(store, turn, turn.sessionId),
    ...(judged && { judgement: judgementOf(judged, (item: CitedItem) => messageId(store, item, turn.sessionId)) }),
  };
}

const rowOfLoad = (read: RowReader, teamId: string, { turn, load }: StoredSkillLoad) =>
  read({ teamId, userId: turn.userId, sessionId: turn.sessionId }, { ...turn, itemKey: load.itemKey });

/** Loads that are worked without a pause: a skill can have thousands, and each takes several reads. */
const LOADS_PER_PART = 100;

/** Works a list in parts, so that the other requests of Core run between them. */
async function inParts<T, R>(list: readonly T[], work: (item: T) => R | Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (const [i, item] of list.entries()) {
    if (i % LOADS_PER_PART === LOADS_PER_PART - 1) await new Promise((resolve) => setImmediate(resolve));
    out.push(await work(item));
  }
  return out;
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

  const resolve = resolver(core, team_id, skillOwnerLookup(meta), privateSkillOwnerLookup(meta));
  const read = await store.readSessionSkillLoads(user_id, team_id, session_id);
  const rowsOf = rowReader(store.connection());
  const loads = await inParts(read.loads, async (stored) => judgedRow(store, stored, await resolve(stored), rowOfLoad(rowsOf, team_id, stored)));
  return successEnvelope(
    {
      loads,
      recording_since: read.since === null ? null : new Date(read.since).toISOString(),
      // Said only for a session that this team has, so the answer tells nothing about another team.
      ...(read.beganBefore ? { no_record_before: new Date(read.since!).toISOString() } : {}),
      not_recorded: notRecorded(store),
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
  const { user_key, team_id, skill, since } = parsed.data;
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

  const resolve = resolver(core, team_id, skillOwnerLookup(meta), privateSkillOwnerLookup(meta));
  const want = JSON.stringify(skill, Object.keys(skill).sort());
  const named = await inParts(store.skillLoadsByName(team_id, ...(await resolve.namesOf(skill, name))), async (stored) => ({ stored, match: await resolve(stored) }));
  const all = named.filter((l) => JSON.stringify(l.match.skill, Object.keys(skill).sort()) === want);
  const own = isAdmin ? all : all.filter((l) => l.stored.turn.userId === userId);
  const counted = isAdmin || teamSkill ? all : own;
  const rowsOf = rowReader(store.connection());
  const rows = new Map(await inParts(counted, (l) => [l, rowOfLoad(rowsOf, team_id, l.stored)] as const));
  // A load whose turn also wrote the skill file is no use, whatever was judged before it was marked.
  const uses: JudgedUse[] = counted.flatMap((l) => {
    const judged = rows.get(l);
    const { load } = l.stored;
    return judged && !load.edited && (!since || load.ts >= Date.parse(since)) ? [{ ts: load.ts, version: l.match.version, row: judged }] : [];
  });
  // A member reads the answers of their own uses; the counts of a team skill are those of all users.
  const loads = await inParts(own, (l) => judgedRow(store, l.stored, l.match, rows.get(l)));
  return successEnvelope(
    { skill, loads, total: counted.length, flagged: counted.filter((l) => l.stored.load.edited).length, score: scoreOf(uses, Date.now()), not_recorded: notRecorded(store) },
    requestId,
  );
}

type RouteHandler = (body: unknown, auth: V2AuthContext, requestId: string, deps: unknown) => Promise<ApiResponseEnvelope>;

export function makeSkillLoadRouteTable(): Record<string, RouteHandler> {
  return {
    "/v3/session-history/skill-loads/session": handleSession,
    "/v3/session-history/skill-loads/skill": handleSkill,
  };
}

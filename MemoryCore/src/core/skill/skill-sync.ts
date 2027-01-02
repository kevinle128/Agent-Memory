/**
 * Private copies of the skill folders that a user uses on a machine.
 *
 * One folder on one machine has one row per team. The row says which skill the folder feeds and
 * which folder hashes it reached. Content is written only through the change service.
 */

import { randomBase62 } from "../../utils/short-id.js";
import { isSecretSkillFile, type SkillCopySendReason } from "./skill-copy.js";
import { parseSkillFile } from "./skill-format.js";
import type { ApproveResult } from "./skill-change-service.js";
import type { DecideProposalInput, RollbackInput, SkillCore } from "./skill-core.js";
import { SkillCoreError } from "./skill-errors.js";
import type { SkillResourcePayload } from "./skill-resource-store.js";
import {
  describeTeamCatalogPackage,
  teamCatalogContentHash,
  type TeamCatalogBytesFile,
  type TeamCatalogFileMeta,
  type TeamCatalogSourceFile,
} from "./team-catalog.js";
import { SYNCED_ORIGIN, type Skill } from "./types.js";

/** What Core tells the plugin about one folder. */
export type SkillSyncAnswer = "have" | "need" | "stopped";

export interface SyncFolderKey {
  team_id: string;
  user_id: string;
  machine_id: string;
  harness: string;
  root_kind: string;
  relative_path: string;
}

/** Where a shared folder comes from: a repository (project skill) or a marketplace (third-party skill). */
export interface SyncFolderOrigin {
  git_remote: string | null;
  repo_path: string | null;
  marketplace: string | null;
  plugin: string | null;
  skill_path: string | null;
}

export interface SyncFolder extends SyncFolderKey, SyncFolderOrigin {
  /** The skill that the folder feeds: a synced copy, or a Core skill that the server already held. */
  skill_id: string | null;
  /** Set instead of `skill_id` when the server already held the folder in the team catalog. */
  catalog_item_id: string | null;
  catalog_path: string | null;
  /** Oldest first. */
  folder_hashes: string[];
  reason_code: SkillCopySendReason | null;
  reason_path: string | null;
}

/** A synced copy that an admin removed. It holds ids and hashes only. */
export interface SkillSyncStop {
  skill_id: string;
  owner_user_id: string;
  stopped_by: string;
  stopped_at_ms: number;
  /** The folder hashes of the versions that the copy had when it was removed. */
  folder_hashes: string[];
}

export interface SkillSyncStore {
  getSyncFolder(key: SyncFolderKey): SyncFolder | null;
  saveSyncFolder(folder: SyncFolder): void;
  findSyncFolders(filter: { team_id: string; user_id?: string; skill_id?: string } & Partial<SyncFolderOrigin>): SyncFolder[];
  /** A version of a synced copy that has the folder hash. */
  findSyncedVersions(input: { team_id: string; folder_hash: string }): Array<{ skill_id: string; version: number }>;
  /** `findSyncedVersions` for any number of folder hashes in one read, in the same order. */
  findSyncedVersionsByHashes(input: { team_id: string; folder_hashes: string[] }): Array<{
    skill_id: string; version: number; folder_hash: string; created_at_ms: number;
  }>;
  /** True while the skill or catalog item that the folder is linked to exists. */
  syncLinkExists(folder: SyncFolder): boolean;
  /**
   * In one transaction: remove every version, search row and proposal of the copy, and keep the stop record when
   * one is given. A proposal holds the skill text, and only the rows of the skill mark it as one of a copy.
   */
  removeSyncedSkill(input: { team_id: string; skill_id: string; stop?: { owner_user_id: string; stopped_by: string; stopped_at_ms: number } }): void;
  /** Removes the stop record. Returns how many folders are bound to the copy, or 0 when there was no record. */
  allowSyncedSkill(teamId: string, skillId: string): number;
  findSyncStops(teamId: string): SkillSyncStop[];
}

export function asSkillSyncStore(store: object): SkillSyncStore | null {
  const candidate = store as Partial<SkillSyncStore>;
  return typeof candidate.getSyncFolder === "function" && typeof candidate.removeSyncedSkill === "function"
    ? (candidate as SkillSyncStore)
    : null;
}

export class SkillSyncError extends Error {
  constructor(
    public readonly code:
      | "NOT_FOUND" | "NOT_A_COPY" | "SHARED_COPY" | "HASH_MISMATCH" | "SECRET_FILE" | "UNSUPPORTED"
      | "OWNER_REQUIRED" | "STOPPED" | "HEAD_MOVED",
    message: string,
  ) {
    super(message);
    this.name = "SkillSyncError";
  }
}

/** The owner of a skill, from its asset. The versions of a copy cannot say it, because cleanup removes them. */
export type SkillOwnerLookup = (skillId: string) => Promise<string | null>;

/** A synced copy as its asset row names it. The row goes only after the files of a removed copy. */
export interface SyncedCopyAsset {
  skill_id: string;
  visibility: string;
}

export interface SyncedCopyAssets {
  ownerOf: SkillOwnerLookup;
  /** The assets of the synced copies of one person in one team. */
  listOf: (teamId: string, ownerId: string) => Promise<SyncedCopyAsset[]>;
}

/** The skills among `skillIds` that the asset says `userId` owns. */
export async function ownedBy(ownerOf: SkillOwnerLookup, userId: string, skillIds: Array<string | null>): Promise<Set<string>> {
  const owned = new Set<string>();
  for (const id of new Set(skillIds)) if (id && (await ownerOf(id)) === userId) owned.add(id);
  return owned;
}

/** The skill that the server already holds, as a folder names it. */
export type ServerSkillLink = Pick<SyncFolder, "skill_id" | "catalog_item_id" | "catalog_path">;

/** The bound rule: the copy that the folder feeds was removed. It holds for every user of that copy. */
function isStoppedCopy(store: SkillSyncStore, teamId: string, skillId: string | null): boolean {
  return skillId !== null && store.findSyncStops(teamId).some((stop) => stop.skill_id === skillId);
}

/** The content rule: a removed copy of this user had this content, whatever kind of folder holds it now. */
function findContentStop(store: SkillSyncStore, key: SyncFolderKey, folderHash: string): SkillSyncStop | undefined {
  return store.findSyncStops(key.team_id).find((stop) => stop.owner_user_id === key.user_id && stop.folder_hashes.includes(folderHash));
}

/**
 * The answer for a used folder, without its files. A match on the user's own copy links the folder.
 * `served` is the server skill with this content, which the caller looks up when a stop holds the content.
 */
export function answerSyncedFolder(
  store: SkillSyncStore,
  key: SyncFolderKey,
  folderHash: string,
  owned: ReadonlySet<string>,
  served: ServerSkillLink | null,
): SkillSyncAnswer {
  const folder = store.getSyncFolder(key);
  if (folder && isStoppedCopy(store, key.team_id, folder.skill_id)) return "stopped";
  const versions = store.findSyncedVersions({ team_id: key.team_id, folder_hash: folderHash });
  const inCopy = folder !== null && versions.some((v) => v.skill_id === folder.skill_id);
  // A linked server skill holds only what the folder held when it was linked.
  if (folder && !inCopy && folder.folder_hashes.at(-1) === folderHash && store.syncLinkExists(folder)) {
    reach(store, folder, folderHash);
    return "have";
  }
  // A folder that only its content stops gets no binding: a binding would stop its later content too.
  if (findContentStop(store, key, folderHash)) {
    if (!served) return "stopped";
    reach(store, { ...(folder ?? emptyFolder(key)), ...served }, folderHash);
    return "have";
  }
  if (folder && inCopy) {
    reach(store, folder, folderHash);
    return "have";
  }
  // Another folder of this user sent this content: this folder has it too, at that or an older version.
  const own = versions.find((v) => owned.has(v.skill_id) && !isShared(store, key.team_id, v.skill_id));
  if (!own) return "need";
  reach(store, { ...(folder ?? emptyFolder(key)), skill_id: own.skill_id, catalog_item_id: null, catalog_path: null }, folderHash);
  return "have";
}

export interface ReceiveSyncedSkillInput extends SyncFolderKey, Partial<SyncFolderOrigin> {
  folder_hash: string;
  /** Checked package: SKILL.md at the root, limits applied. */
  files: TeamCatalogBytesFile[];
}

export interface ReceiveSyncedSkillResult {
  answer: "have" | "stopped";
  skill_id: string | null;
}

export async function receiveSyncedFolder(
  core: SkillCore,
  store: SkillSyncStore,
  input: ReceiveSyncedSkillInput,
  ownerOf: SkillOwnerLookup,
): Promise<ReceiveSyncedSkillResult> {
  const { files, folder_hash: hash, team_id: teamId, user_id: userId } = input;
  assertSentFiles(files, hash);

  const before = store.getSyncFolder(input);
  if (before && isStoppedCopy(store, teamId, before.skill_id)) return { answer: "stopped", skill_id: before.skill_id };
  const folder: SyncFolder = {
    ...(before ?? emptyFolder(input)),
    git_remote: input.git_remote ?? null,
    repo_path: input.repo_path ?? null,
    marketplace: input.marketplace ?? null,
    plugin: input.plugin ?? null,
    skill_path: input.skill_path ?? null,
    reason_code: null,
    reason_path: null,
  };
  const link = (skillId: string): ReceiveSyncedSkillResult => {
    reach(store, { ...folder, skill_id: skillId, catalog_item_id: null, catalog_path: null }, hash);
    return { answer: "have", skill_id: skillId };
  };

  const skillMd = files.find((file) => file.path === "SKILL.md")!.bytes.toString("utf8");
  const name = folderSkillName(skillMd, input.relative_path);
  const linkServed = (served: ServerSkillLink): ReceiveSyncedSkillResult => {
    reach(store, { ...folder, ...served }, hash);
    return { answer: "have", skill_id: served.skill_id };
  };
  // A server skill with these files comes before the content rule: nothing is taken for it.
  const contentStop = findContentStop(store, input, hash);
  if (contentStop) {
    const served = await findServerSkill(core, teamId, [name], hash, files);
    return served ? linkServed(served) : { answer: "stopped", skill_id: contentStop.skill_id };
  }

  const versions = store.findSyncedVersions({ team_id: teamId, folder_hash: hash });
  const bound = versions.find((v) => v.skill_id === folder.skill_id);
  if (bound) return link(bound.skill_id);

  const served = await findServerSkill(core, teamId, [name], hash, files);
  if (served) return linkServed(served);

  const sameSource = (filter: Partial<SyncFolderOrigin>) => {
    const ids = new Set(store.findSyncFolders({ team_id: teamId, ...filter }).map((f) => f.skill_id));
    return versions.find((v) => ids.has(v.skill_id));
  };
  if (folder.marketplace) {
    // One copy per content, shared by every user. A new content is a new copy, never a new version.
    const shared = sameSource({ marketplace: folder.marketplace, plugin: folder.plugin, skill_path: folder.skill_path });
    if (shared) return link(shared.skill_id);
    return link(await createCopy(core, input, name, skillMd));
  }
  if (folder.git_remote) {
    const project = sameSource({ git_remote: folder.git_remote, repo_path: folder.repo_path });
    if (project) return link(project.skill_id);
  }
  const owned = await ownedBy(ownerOf, userId, [...versions.map((v) => v.skill_id), folder.skill_id]);
  const own = versions.find((v) => owned.has(v.skill_id) && !isShared(store, teamId, v.skill_id));
  if (own) return link(own.skill_id);

  // Only the owner writes a new version, and only while the name is the same: a new name is a new line.
  if (folder.skill_id && owned.has(folder.skill_id) && !isShared(store, teamId, folder.skill_id)) {
    const head = await headOrNull(core, folder.skill_id, teamId);
    if (head?.origin === SYNCED_ORIGIN && head.name === name) {
      await appendCopy(core, input, head, skillMd);
      return link(head.skill_id);
    }
  }
  return link(await createCopy(core, input, name, skillMd));
}

export interface MergeSyncedSkillInput {
  team_id: string;
  user_id: string;
  skill_id: string;
  /** The head that the caller merged against. Any later version makes the merge stale. */
  expected_head_version: number;
  /** The two versions that were merged, and their common base: written into the change summary only. */
  merged_from: number[];
  base_version: number | null;
  folder_hash: string;
  /** Checked package: SKILL.md at the root, limits applied. */
  files: TeamCatalogBytesFile[];
}

/** One refusal for every caller who is not the owner, so that it tells nothing about the copy. */
export function ownerRequired(): SkillSyncError {
  return new SkillSyncError("OWNER_REQUIRED", "only the owner of a synced copy merges it");
}

/** A removed copy has no asset. Its stop record then names the owner, who is told that it is stopped. */
export async function assertCopyOwner(
  store: SkillSyncStore,
  input: { team_id: string; user_id: string; skill_id: string },
  ownerOf: SkillOwnerLookup,
): Promise<void> {
  const owner = (await ownerOf(input.skill_id))
    ?? store.findSyncStops(input.team_id).find((stop) => stop.skill_id === input.skill_id)?.owner_user_id;
  if (owner !== input.user_id) throw ownerRequired();
}

/**
 * Writes the merged files of two machines as one new version, only on the head that the caller saw.
 * No folder binding changes: each machine stays at the content that it has.
 */
export async function mergeSyncedCopy(
  core: SkillCore,
  store: SkillSyncStore,
  input: MergeSyncedSkillInput,
  copies: SyncedCopyAssets,
): Promise<{ skill_id: string; version: number }> {
  const { team_id: teamId, user_id: userId, skill_id: skillId, files, folder_hash: hash } = input;
  const headMoved = () => new SkillSyncError("HEAD_MOVED", "the copy has a newer version than the merge expects");
  // A removal deletes every version, so its record is read before the head.
  if (isStoppedCopy(store, teamId, skillId)) throw new SkillSyncError("STOPPED", "a team admin removed this synced copy");
  const head = await headOrNull(core, skillId, teamId);
  if (!head) throw new SkillSyncError("NOT_FOUND", "no synced copy with this id in the team");
  const asset = (await copies.listOf(teamId, userId)).find((c) => c.skill_id === skillId);
  assertPersonalCopy(store, head, teamId, asset, "a shared third-party copy is not merged");
  if (head.version !== input.expected_head_version) throw headMoved();
  assertSentFiles(files, hash);
  // One content gets one version.
  if (head.folder_hash === hash) return { skill_id: skillId, version: head.version };

  const [first, second] = input.merged_from;
  const base = input.base_version === null ? "" : ` (base v${input.base_version})`;
  const skillMd = files.find((file) => file.path === "SKILL.md")!.bytes.toString("utf8");
  try {
    const { version } = await appendCopy(core, input, head, skillMd, [`Merged v${first} and v${second}${base}`]);
    return { skill_id: skillId, version };
  } catch (e) {
    // Another writer added a version after the head was read.
    if ((e as { code?: string }).code === "SKILL_VERSION_STALE") throw headMoved();
    throw e;
  }
}

/** Keeps why the plugin could not send a folder. The next good send clears it. */
export function reportUnsyncedFolder(
  store: SkillSyncStore,
  input: SyncFolderKey & Partial<SyncFolderOrigin> & { reason_code: SkillCopySendReason; reason_path: string | null },
): void {
  const folder = store.getSyncFolder(input) ?? emptyFolder(input);
  store.saveSyncFolder({
    ...folder,
    git_remote: input.git_remote ?? folder.git_remote,
    repo_path: input.repo_path ?? folder.repo_path,
    marketplace: input.marketplace ?? folder.marketplace,
    plugin: input.plugin ?? folder.plugin,
    skill_path: input.skill_path ?? folder.skill_path,
    reason_code: input.reason_code,
    reason_path: input.reason_path,
  });
}

export interface SyncedSkillFolderView {
  machine_id: string;
  harness: string;
  root_kind: string;
  relative_path: string;
  folder_hashes: string[];
  synced_version: number | null;
  /** When the version that `synced_version` names was made. */
  synced_at_ms: number | null;
  /** False when the last inventory of the machine does not list the folder. */
  present: boolean;
  reason: { code: SkillCopySendReason; path: string | null } | null;
}

/** A version that the server wrote for an approval or an undo, so that a machine can take it. */
export interface SyncedSkillStep {
  from: number;
  to: number;
  /** The folder hash of `to`. */
  hash: string;
  kind: "approved" | "undone";
}

export interface SyncedSkillView {
  /** Oldest first. Only the list of the owner has it. */
  steps?: SyncedSkillStep[];
  /** Null for a folder that was never synced, or whose copy is gone with no stop record. */
  skill_id: string | null;
  name: string | null;
  version: number | null;
  /** Set when an admin removed the copy. It is given once, also for a copy with no folder. */
  stopped: { by: string; at_ms: number } | null;
  folders: SyncedSkillFolderView[];
}

/** The synced copies of one person in one team: those that a folder of this person feeds, and those this person owns. */
export async function listSyncedSkills(
  core: SkillCore,
  store: SkillSyncStore,
  input: { team_id: string; user_id: string },
  copies: SyncedCopyAssets,
  completeFiles?: (version: Skill) => Promise<boolean>,
): Promise<SyncedSkillView[]> {
  const inventory = core.listLocalSkillInventory({ user_id: input.user_id });
  const present = new Set(inventory.filter((row) => row.present)
    .map((row) => JSON.stringify([row.machine_id, row.harness, row.root_kind, row.relative_path])));
  const stops = new Map(store.findSyncStops(input.team_id).map((stop) => [stop.skill_id, stop]));
  const stoppedOf = (stop: SkillSyncStop) => ({ by: stop.stopped_by, at_ms: stop.stopped_at_ms });
  const skills = new Map<string, SyncedSkillView>();
  const heads = new Map<string, Skill | null>();
  const out: SyncedSkillView[] = [];
  const folders = store.findSyncFolders(input);
  const lastHashes = [...new Set(folders.flatMap((folder) => folder.folder_hashes.slice(-1)))];
  const versions = lastHashes.length ? store.findSyncedVersionsByHashes({ team_id: input.team_id, folder_hashes: lastHashes }) : [];
  // One copy can hold one content in two versions, when a merge takes one side as it is. The highest one counts,
  // so that the machine of that side is shown at the head.
  const synced = new Map<string, (typeof versions)[number]>();
  for (const row of versions) {
    const key = JSON.stringify([row.skill_id, row.folder_hash]);
    if (row.version > (synced.get(key)?.version ?? 0)) synced.set(key, row);
  }
  for (const folder of folders) {
    if (folder.catalog_item_id) continue;
    const id = folder.skill_id;
    if (id && !heads.has(id)) heads.set(id, await headOrNull(core, id, input.team_id));
    const head = id ? heads.get(id)! : null;
    // A link to a Core skill is not a copy.
    if (head && head.origin !== SYNCED_ORIGIN) continue;
    const stop = id ? stops.get(id) : undefined;
    // A removed skill leaves its folders behind. Without a stop record, such a folder has no copy.
    const copyId = head || stop ? id : null;
    let view = copyId ? skills.get(copyId) : undefined;
    if (!view) {
      view = {
        skill_id: copyId, name: head?.name ?? null, version: head?.version ?? null,
        stopped: stop ? stoppedOf(stop) : null, folders: [],
      };
      out.push(view);
      if (copyId) skills.set(copyId, view);
    }
    const last = folder.folder_hashes.at(-1);
    const version = synced.get(JSON.stringify([folder.skill_id, last]));
    view.folders.push({
      machine_id: folder.machine_id,
      harness: folder.harness,
      root_kind: folder.root_kind,
      relative_path: folder.relative_path,
      folder_hashes: folder.folder_hashes,
      synced_version: version?.version ?? null,
      synced_at_ms: version?.created_at_ms ?? null,
      present: present.has(JSON.stringify([folder.machine_id, folder.harness, folder.root_kind, folder.relative_path])),
      reason: folder.reason_code ? { code: folder.reason_code, path: folder.reason_path } : null,
    });
  }
  // A folder that got a new name feeds a new copy. The old copy stays, with no folder.
  const owned = await copies.listOf(input.team_id, input.user_id);
  for (const { skill_id } of owned) {
    if (skills.has(skill_id)) continue;
    const head = await headOrNull(core, skill_id, input.team_id);
    if (head?.origin === SYNCED_ORIGIN) out.push({ skill_id, name: head.name, version: head.version, stopped: null, folders: [] });
  }
  // A stopped copy with no folder, so that an admin can always find it and allow it again.
  for (const stop of stops.values()) {
    if (stop.owner_user_id !== input.user_id || skills.has(stop.skill_id)) continue;
    out.push({ skill_id: stop.skill_id, name: null, version: null, stopped: stoppedOf(stop), folders: [] });
  }
  if (completeFiles) {
    const ownedIds = new Set<string | null>(owned.map((copy) => copy.skill_id));
    for (const view of out) {
      view.steps = view.skill_id && view.version !== null && ownedIds.has(view.skill_id)
        ? await stepsOf(core, input.team_id, view.skill_id, view.version, completeFiles)
        : [];
    }
  }
  return out;
}

async function stepsOf(
  core: SkillCore,
  teamId: string,
  skillId: string,
  upTo: number,
  completeFiles: (version: Skill) => Promise<boolean>,
): Promise<SyncedSkillStep[]> {
  const steps: SyncedSkillStep[] = [];
  for (const version of (await versionsOf(core, teamId, skillId)).reverse()) {
    if (version.version > upTo) continue;
    const kind = version.proposal_id ? "approved" : version.change_source === "rollback" ? "undone" : null;
    if (kind && (await completeFiles(version))) {
      steps.push({ from: version.base_version, to: version.version, hash: version.folder_hash ?? "", kind });
    }
  }
  return steps;
}

async function versionsOf(core: SkillCore, teamId: string, skillId: string): Promise<Skill[]> {
  const all: Skill[] = [];
  let offset = 0;
  for (;;) {
    const { items } = await core.listVersions({ skill_id: skillId, team_id: teamId, pagination: { limit: VERSION_LIMIT, offset } });
    const lowest = all.at(-1)?.version ?? Infinity;
    if (offset > 0 && !((items[0]?.version ?? 0) >= lowest)) {
      offset = Math.max(0, offset - VERSION_LIMIT / 2);
      continue;
    }
    const fresh = items.filter((version) => version.version < lowest);
    all.push(...fresh);
    if (items.length < VERSION_LIMIT || fresh.length === 0) return all;
    offset += items.length - 1;
  }
}

interface OwnerWrite {
  mayWrite: () => Promise<boolean>;
  completeFiles: (version: Skill) => Promise<boolean>;
}

const staleCopy = (message: string) => new SkillCoreError("SKILL_VERSION_STALE", message);
const refusedCopy = (message: string) => new SkillCoreError("SKILL_CHANGE_INVALID", message);

async function assertComplete(write: OwnerWrite, version: Skill): Promise<void> {
  if (!(await write.completeFiles(version))) {
    throw new SkillCoreError("STORAGE_NOT_FOUND", `the files of v${version.version} are incomplete`);
  }
}

function assertOpenCopy(store: SkillSyncStore, teamId: string, skillId: string): void {
  if (isStoppedCopy(store, teamId, skillId)) throw refusedCopy("a team admin removed this synced copy");
  if (isShared(store, teamId, skillId)) throw refusedCopy("a shared third-party copy changes only from a machine");
}

export async function approveCopy(
  core: SkillCore,
  store: SkillSyncStore,
  input: DecideProposalInput & { team_id: string },
  write: OwnerWrite & { loadPackage: (files: TeamCatalogSourceFile[]) => Promise<TeamCatalogBytesFile[]> },
): Promise<ApproveResult | null> {
  const { team_id: teamId, proposal_id } = input;
  const proposal = await core.getProposal(proposal_id, teamId);
  if (!proposal) throw new SkillCoreError("SKILL_PROPOSAL_NOT_FOUND", `proposal ${proposal_id} not found`);
  const head = await core.get({ skill_id: proposal.skill_id, team_id: teamId });

  const written = await core.changes.approvedVersion(proposal);
  if (written) {
    await assertComplete(write, written);
    const noted = proposal.result_version === written.version
      ? proposal
      : await core.changes.noteApproval(proposal, written.version, input.user_id);
    return { status: "approved", proposal: noted ?? { ...proposal, result_version: written.version }, skill: written };
  }
  if (proposal.status === "approved" && proposal.result_version > 0) {
    throw staleCopy(`v${proposal.result_version} holds no proof of this approval any more, head is ${head.version}`);
  }
  if (!(await write.mayWrite())) return null;
  assertOpenCopy(store, teamId, head.skill_id);

  let copy: { folder_hash: string } | undefined;
  if (proposal.status === "pending" && head.version === proposal.base_version) {
    await assertComplete(write, head);
    const resources = await versionResources(core, teamId, head);
    const executable = skillFileExecBit(head.content, resources, head.folder_hash ?? "");
    if (executable === undefined) throw refusedCopy(`the files of v${head.version} do not give its folder hash`);
    const files = await write.loadPackage([
      { path: "SKILL.md", content: proposal.proposed_content, encoding: "utf-8", is_executable: executable },
      ...resources.map((f) => ({ path: f.path, content: f.bytes.toString("base64"), encoding: "base64" as const, is_executable: f.is_executable })),
    ]);
    copy = { folder_hash: teamCatalogContentHash(files) };
  }
  const result = await core.approveProposal({ ...input, copy });
  if (result.status === "approved") await assertComplete(write, result.skill);
  return result;
}

export async function undoCopy(
  core: SkillCore,
  store: SkillSyncStore,
  input: RollbackInput & { team_id: string },
  write: OwnerWrite,
): Promise<Skill | null> {
  const { team_id: teamId, skill_id: skillId, target_version: target, expected_version: expected } = input;
  if (expected === undefined) throw refusedCopy("an undo of a synced copy needs expected_version");
  const head = await core.get({ skill_id: skillId, team_id: teamId });
  const at = async (version: number) => (await headOrNull(core, skillId, teamId, version)) ?? undefined;
  const proof = await core.changes.storedVersion(skillId, expected, teamId);

  const done = await core.changes.storedVersion(skillId, expected + 1, teamId);
  if (done?.change_source === "rollback" && done.base_version === expected) {
    if (!proof) throw staleCopy(`v${expected} holds no proof of this undo any more, head is ${head.version}`);
    if (proof.base_version !== target) throw refusedCopy(`v${done.version} restored v${proof.base_version}`);
    await assertComplete(write, done);
    return done;
  }
  if (head.version !== expected) throw staleCopy(`expected version ${expected}, head is ${head.version}`);
  if (!head.proposal_id || head.base_version !== target) {
    throw refusedCopy("only the newest approval of a synced copy is undone, to the version before it");
  }
  if (!(await write.mayWrite())) return null;
  assertOpenCopy(store, teamId, skillId);
  const before = await at(target);
  if (before) await assertComplete(write, before);
  const restored = await core.rollback({ ...input, owner_of_copy: true });
  await assertComplete(write, restored);
  return restored;
}

/** Throws unless the copy can be removed by an admin. Returns false when it is already removed. */
export async function assertRemovableCopy(
  core: SkillCore,
  store: SkillSyncStore,
  teamId: string,
  skillId: string,
  asset: SyncedCopyAsset | undefined,
): Promise<boolean> {
  const head = await headOrNull(core, skillId, teamId);
  if (!head) {
    if (asset || isStoppedCopy(store, teamId, skillId)) return false;
    throw new SkillSyncError("NOT_FOUND", "no synced copy with this id in the team");
  }
  assertPersonalCopy(store, head, teamId, asset, "a shared third-party copy is not removed");
  return true;
}

/** Throws unless the head is a copy of one person. A removal and a merge hold to the same rule. */
function assertPersonalCopy(
  store: SkillSyncStore,
  head: Skill,
  teamId: string,
  asset: SyncedCopyAsset | undefined,
  sharedRefusal: string,
): void {
  if (head.origin !== SYNCED_ORIGIN) throw new SkillSyncError("NOT_A_COPY", "the skill is not a synced copy");
  // A new upstream content takes the folders to a new copy. Then only the team visibility of the asset,
  // which a third-party copy gets when it is made, says that the old copy is shared.
  const unfed = store.findSyncFolders({ team_id: teamId, skill_id: head.skill_id }).length === 0;
  if (isShared(store, teamId, head.skill_id) || (unfed && asset?.visibility === "team")) {
    throw new SkillSyncError("SHARED_COPY", sharedRefusal);
  }
}

function assertSentFiles(files: TeamCatalogBytesFile[], folderHash: string): void {
  if (files.some((file) => isSecretSkillFile(file.path))) throw new SkillSyncError("SECRET_FILE", "package holds a secret file");
  if (teamCatalogContentHash(files) !== folderHash) throw new SkillSyncError("HASH_MISMATCH", "folder_hash does not match the files");
}

function isShared(store: SkillSyncStore, teamId: string, skillId: string): boolean {
  return store.findSyncFolders({ team_id: teamId, skill_id: skillId }).some((f) => f.marketplace !== null);
}

function emptyFolder(key: SyncFolderKey): SyncFolder {
  return {
    team_id: key.team_id,
    user_id: key.user_id,
    machine_id: key.machine_id,
    harness: key.harness,
    root_kind: key.root_kind,
    relative_path: key.relative_path,
    git_remote: null,
    repo_path: null,
    marketplace: null,
    plugin: null,
    skill_path: null,
    skill_id: null,
    catalog_item_id: null,
    catalog_path: null,
    folder_hashes: [],
    reason_code: null,
    reason_path: null,
  };
}

function reach(store: SkillSyncStore, folder: SyncFolder, hash: string): void {
  const folder_hashes = folder.folder_hashes.at(-1) === hash ? folder.folder_hashes : [...folder.folder_hashes, hash];
  store.saveSyncFolder({ ...folder, folder_hashes });
}

async function headOrNull(core: SkillCore, skillId: string, teamId: string, version?: number): Promise<Skill | null> {
  try {
    return await core.get({ skill_id: skillId, team_id: teamId, version });
  } catch (e) {
    if ((e as { code?: string }).code === "SKILL_NOT_FOUND") return null;
    throw e;
  }
}

/** The name in the frontmatter, or the folder name. A synced copy keeps a name that a Core skill could not have. */
function folderSkillName(skillMd: string, relativePath: string): string {
  try {
    const name = parseSkillFile(skillMd).frontmatter.name;
    if (typeof name === "string" && name.trim() !== "") return name.trim();
  } catch {
    /* no frontmatter */
  }
  const parts = relativePath.split("/");
  if (parts.at(-1) === "SKILL.md") parts.pop();
  return parts.at(-1) || "skill";
}

const VERSION_LIMIT = 1000;

/**
 * For a use whose content a stop holds: the server skill with that content. A use carries no files,
 * so the skill is looked up by the name of the event and of the folder.
 */
export async function findServedForStoppedUse(
  core: SkillCore,
  store: SkillSyncStore,
  key: SyncFolderKey,
  folderHash: string,
  skillName: string,
): Promise<ServerSkillLink | null> {
  if (!findContentStop(store, key, folderHash)) return null;
  const names = new Set([skillName, folderSkillName("", key.relative_path)]);
  return findServerSkill(core, key.team_id, [...names], folderHash);
}

/**
 * A Core skill or a team catalog skill (alone or inside a team plugin) with exactly these files.
 * The server holds it already, so the folder is linked to it and no copy is made. Without the sent
 * files, the stored ones are compared by their hash alone.
 */
async function findServerSkill(
  core: SkillCore,
  teamId: string,
  names: string[],
  hash: string,
  files?: TeamCatalogBytesFile[],
): Promise<ServerSkillLink | null> {
  const skillFile = files?.find((file) => file.path === "SKILL.md");
  const skillMd = skillFile?.bytes.toString("utf8");
  // Paths and sizes are compared first, so that bytes are read only for a likely match.
  const shape = (entries: Array<{ path: string; size_bytes: number }>) =>
    JSON.stringify(entries.map((e) => [e.path, e.size_bytes]).sort());
  const sent = files && shape(files.map((f) => ({ path: f.path, size_bytes: f.bytes.length })));
  const sentResources = files && shape(files.filter((f) => f.path !== "SKILL.md").map((f) => ({ path: f.path, size_bytes: f.bytes.length })));
  for (const name of names) {
    const named = (await core.list({ team_id: teamId, filters: { name_prefix: name }, pagination: { limit: VERSION_LIMIT } }))
      .items.filter((s) => s.name === name);
    for (const skill of named) {
      const { items } = await core.listVersions({ skill_id: skill.skill_id, team_id: teamId, pagination: { limit: VERSION_LIMIT } });
      for (const version of items) {
        if (files && (version.content !== skillMd || shape(version.manifest) !== sentResources)) continue;
        const resources = await versionResources(core, teamId, version);
        const execBits = skillFile ? [skillFile.is_executable] : undefined;
        if (skillFileExecBit(version.content, resources, hash, execBits) !== undefined) {
          return { skill_id: skill.skill_id, catalog_item_id: null, catalog_path: null };
        }
      }
    }
  }

  const catalog = core.teamCatalogStore();
  if (!catalog) return null;
  for (const item of core.listTeamCatalog([teamId])) {
    const address = { team_id: teamId, kind: item.kind, name: item.name };
    for (const version of core.listTeamCatalogVersions({ ...address, limit: VERSION_LIMIT })) {
      if (item.kind === "skill") {
        if (version.content_hash === hash) return { skill_id: null, catalog_item_id: item.item_id, catalog_path: "" };
        continue;
      }
      const metas: TeamCatalogFileMeta[] = catalog.getTeamCatalogVersion(teamId, item.kind, item.name, version.version)?.files ?? [];
      for (const dir of skillDirs(metas)) {
        const inDir = metas.filter((m) => m.path.startsWith(dir) && !isSecretSkillFile(m.path));
        if (sent && shape(inDir.map((m) => ({ path: m.path.slice(dir.length), size_bytes: m.size_bytes }))) !== sent) continue;
        const read = await core.getTeamCatalogVersion({ ...address, version: version.version });
        const held = (read?.files ?? [])
          .filter((f) => f.path.startsWith(dir) && !isSecretSkillFile(f.path))
          .map((f) => ({ path: f.path.slice(dir.length), bytes: Buffer.from(f.content, "base64"), is_executable: f.is_executable }));
        if (teamCatalogContentHash(held) === hash) return { skill_id: null, catalog_item_id: item.item_id, catalog_path: dir.slice(0, -1) };
      }
    }
  }
  return null;
}

async function versionResources(core: SkillCore, teamId: string, version: Skill): Promise<TeamCatalogBytesFile[]> {
  const resources: TeamCatalogBytesFile[] = [];
  for (const entry of version.manifest) {
    const read = await core.readFile({ skill_id: version.skill_id, version: version.version, team_id: teamId, path: entry.path, encoding: "base64" });
    resources.push({ path: entry.path, bytes: Buffer.from(read.content, "base64"), is_executable: entry.is_executable });
  }
  return resources;
}

/** A stored version does not keep the exec bit of SKILL.md: the bit with which the files give `hash`, or undefined. */
function skillFileExecBit(content: string, resources: TeamCatalogBytesFile[], hash: string, bits = [false, true]): boolean | undefined {
  const bytes = Buffer.from(content, "utf8");
  return bits.find((is_executable) => teamCatalogContentHash([{ path: "SKILL.md", bytes, is_executable }, ...resources]) === hash);
}

/** `skills/<folder>/` prefixes of a plugin package. */
function skillDirs(metas: TeamCatalogFileMeta[]): string[] {
  return metas.flatMap((m) => /^(skills\/[^/]+\/)SKILL\.md$/.exec(m.path)?.[1] ?? []);
}

function resourcesOf(files: TeamCatalogBytesFile[]): SkillResourcePayload[] {
  return files.filter((f) => f.path !== "SKILL.md").map((f) => ({
    path: f.path,
    content: f.bytes.toString("base64"),
    encoding: "base64",
    is_executable: f.is_executable,
  }));
}

/** Authoring rules of Core skills do not apply: a folder that works on the machine is kept as it is. */
async function createCopy(core: SkillCore, input: ReceiveSyncedSkillInput, name: string, skillMd: string): Promise<string> {
  const skillId = `skl-${randomBase62(12)}`;
  await core.changes.submit({
    kind: "create",
    skill_id: skillId,
    // No agent owns a synced copy.
    // The asset gets its visibility when it is made. A third-party copy is readable by the team, like its plugin.
    actor: { user_id: input.user_id, team_id: input.team_id, agent_id: "", asset_visibility: input.marketplace ? "team" : undefined },
    head: null,
    mutation: {
      content: skillMd,
      name,
      description: describeTeamCatalogPackage("skill", input.files),
      resourcesToWrite: resourcesOf(input.files),
    },
    source: SYNCED_ORIGIN,
    placement: { origin: SYNCED_ORIGIN },
    folder_hash: input.folder_hash,
  });
  return skillId;
}

async function appendCopy(
  core: SkillCore,
  input: Pick<ReceiveSyncedSkillInput, "team_id" | "user_id" | "files" | "folder_hash">,
  head: Skill,
  skillMd: string,
  summary?: string[],
): Promise<Skill> {
  const sent = new Set(input.files.map((f) => f.path));
  const { skill } = await core.changes.submit({
    kind: "update",
    skill_id: head.skill_id,
    actor: { user_id: input.user_id, team_id: input.team_id, agent_id: "" },
    head,
    mutation: {
      content: skillMd,
      name: head.name,
      description: describeTeamCatalogPackage("skill", input.files),
      resourcesToWrite: resourcesOf(input.files),
      resourcesToRemove: head.manifest.filter((m) => !sent.has(m.path)).map((m) => m.path),
    },
    source: SYNCED_ORIGIN,
    summary,
    folder_hash: input.folder_hash,
  });
  return skill;
}

/**
 * A copy of one teammate's personal skill. The row is the truth of the request: the owner's device and
 * the requester's device both read it and do their open work. File bytes go through SkillResourceStore
 * under the copy id, and live only while the row is `ready`.
 */

import type { TeamCatalogFileMeta } from "./team-catalog.js";

export type SkillCopyStatus = "waiting" | "ready" | "installed" | "kept_existing" | "failed" | "cancelled";

/** Why the owner's device could not send the skill. */
export const SKILL_COPY_SEND_REASONS = [
  "not_found",
  "too_large",
  "too_many_files",
  "secret_found",
  "unreadable",
  "not_a_skill",
  "case_collision",
] as const;
export type SkillCopySendReason = (typeof SKILL_COPY_SEND_REASONS)[number];

/** How the requester's device may end a copy. */
export const SKILL_COPY_CLOSE_RESULTS = ["installed", "kept_existing", "cancelled", "failed"] as const;
export type SkillCopyCloseResult = (typeof SKILL_COPY_CLOSE_RESULTS)[number];

/** A `ready` copy that nobody takes is dropped after this time, with its files. A `waiting` one has no end. */
export const SKILL_COPY_READY_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** A closed copy stays in the requester's list for this long. */
export const SKILL_COPY_CLOSED_LIST_MS = 30 * 24 * 60 * 60 * 1000;
export const SKILL_COPY_MAX_FILES = 1000;

/** An install needs the files. A copy that still waits for them can only be cancelled or failed. */
export function skillCopyCloseSources(result: SkillCopyCloseResult): readonly SkillCopyStatus[] {
  return result === "installed" || result === "kept_existing" ? ["ready"] : ["waiting", "ready"];
}

const SECRET_NAMES = new Set([
  ".npmrc", ".netrc", ".pypirc", ".htpasswd", ".git-credentials", ".pgpass", "credentials", "credentials.json", "secrets.json",
]);
const SECRET_EXTENSION = /\.(key|pem|p12|pfx|jks|keystore|ppk)$/;

/** File names that hold secrets. The plugin leaves them out; Core refuses a package that still holds one. */
export function isSecretSkillFile(path: string): boolean {
  const name = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
  return name.startsWith(".env") || name.endsWith(".env") || name.startsWith("id_")
    || SECRET_NAMES.has(name) || SECRET_EXTENSION.test(name);
}

/** One personal skill folder of a user, as that user's machine last reported it. */
export interface TeamSkillEntry {
  inventory_id: number;
  user_id: string;
  machine_id: string;
  harness: string;
  name: string;
  root_kind: string;
  relative_path: string;
  content_hash: string;
  reported_at_ms: number;
}

export interface TeamSkill {
  inventory_id: number;
  owner_user_id: string;
  name: string;
  content_hash: string;
  harness: string;
  online: boolean;
  reported_at_ms: number;
}

/**
 * One owner's folders with one name and one SKILL.md hash (several tools or machines) are one skill.
 * The entry of an online machine is kept first, then the newest report.
 */
export function groupTeamSkills(
  entries: readonly TeamSkillEntry[],
  isOnline: (userId: string, machineId: string) => boolean,
): TeamSkill[] {
  const bySkill = new Map<string, TeamSkill>();
  for (const entry of entries) {
    const key = JSON.stringify([entry.user_id, entry.name, entry.content_hash]);
    const next: TeamSkill = {
      inventory_id: entry.inventory_id,
      owner_user_id: entry.user_id,
      name: entry.name,
      content_hash: entry.content_hash,
      harness: entry.harness,
      online: isOnline(entry.user_id, entry.machine_id),
      reported_at_ms: entry.reported_at_ms,
    };
    const kept = bySkill.get(key);
    const better = !kept
      || (next.online !== kept.online ? next.online : next.reported_at_ms > kept.reported_at_ms);
    if (better) bySkill.set(key, next);
  }
  return [...bySkill.values()].sort((a, b) => a.name.localeCompare(b.name) || a.inventory_id - b.inventory_id);
}

export interface SkillCopyRecord {
  copy_id: string;
  name: string;
  owner_user_id: string;
  owner_machine_id: string;
  harness: string;
  root_kind: string;
  relative_path: string;
  /** SHA-256 of SKILL.md in the report that the requester chose. */
  requested_hash: string;
  requester_user_id: string;
  requester_machine_id: string;
  status: SkillCopyStatus;
  reason: string | null;
  /** SHA-256 of the SKILL.md that was sent. It differs from `requested_hash` when the owner edited the skill. */
  sent_hash: string | null;
  /** Manifest of the stored bytes; empty when no bytes are stored. */
  files: TeamCatalogFileMeta[];
  created_at_ms: number;
  updated_at_ms: number;
}

export interface SkillCopyPatch {
  status: SkillCopyStatus;
  reason: string | null;
  sent_hash?: string;
  files?: TeamCatalogFileMeta[];
  updated_at_ms: number;
}

export interface SkillCopyStore {
  /** A present, personal skill folder; null for any other inventory row. */
  getTeamSkillEntry(inventoryId: number): TeamSkillEntry | null;
  listTeamSkillEntries(userIds: readonly string[]): TeamSkillEntry[];
  /** Answers with the open copy of the same source for this requester machine when there is one. */
  insertSkillCopy(row: SkillCopyRecord): SkillCopyRecord;
  getSkillCopy(copyId: string): SkillCopyRecord | null;
  /** Waiting copies this machine must send, and this machine's own requests (open, or closed since the time). */
  listSkillCopiesForMachine(userId: string, machineId: string, closedSinceMs: number): SkillCopyRecord[];
  /** Changes the row only while it is in one of `from`; false when another caller changed it first. */
  updateSkillCopy(copyId: string, from: readonly SkillCopyStatus[], patch: SkillCopyPatch): boolean;
  expireReadySkillCopies(cutoffMs: number, nowMs: number): void;
  /** Rows that left `ready` but still list stored bytes. */
  listEndedSkillCopiesWithFiles(): SkillCopyRecord[];
  clearSkillCopyFiles(copyId: string): void;
}

/** Return the store when it can keep copies. Otherwise return null. */
export function asSkillCopyStore(store: object): SkillCopyStore | null {
  const candidate = store as Partial<SkillCopyStore>;
  if (typeof candidate.insertSkillCopy !== "function") return null;
  if (typeof candidate.listTeamSkillEntries !== "function") return null;
  return candidate as SkillCopyStore;
}

export class SkillCopyError extends Error {
  constructor(
    readonly code: "UNSUPPORTED" | "NOT_FOUND" | "STATE_INVALID",
    message: string,
    readonly status?: SkillCopyStatus,
  ) {
    super(message);
    this.name = "SkillCopyError";
  }
}

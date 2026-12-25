/**
 * Team catalog packages (skill or plugin) stored beside the skills table.
 * File bytes go through SkillResourceStore. This module does not touch the filesystem.
 */

import { createHash } from "node:crypto";

import { unzipSync } from "fflate";
import JSZip from "jszip";

import { localSkillNameError } from "./local-skill-inventory.js";

export const PLUGIN_MANIFEST_PATHS = [
  ".claude-plugin/plugin.json",
  ".antigravity-plugin/plugin.json",
  ".gemini-plugin/plugin.json",
  ".cursor-plugin/plugin.json",
  "plugin.json",
] as const;

const WRAPPER_DIRS = new Set([
  ".claude-plugin",
  ".antigravity-plugin",
  ".gemini-plugin",
  ".cursor-plugin",
]);

export type TeamCatalogKind = "skill" | "plugin";

export interface TeamCatalogFileMeta {
  path: string;
  size_bytes: number;
  is_executable: boolean;
  /**
   * Resource path under the version key where the bytes live. Absent on items stored before keys
   * existed; those bytes live under the literal `path`.
   */
  key?: string;
}

/** Where a plugin package came from on GitHub; all null when no request named a source. */
export interface TeamCatalogSource {
  upstream_url: string | null;
  upstream_path: string | null;
  upstream_commit: string | null;
  upstream_entry: string | null;
}

/** The four values as one set; an omitted value is null. */
export function teamCatalogSource(value: Partial<TeamCatalogSource>): TeamCatalogSource {
  return {
    upstream_url: value.upstream_url ?? null,
    upstream_path: value.upstream_path ?? null,
    upstream_commit: value.upstream_commit ?? null,
    upstream_entry: value.upstream_entry ?? null,
  };
}

export interface TeamCatalogItemSummary extends TeamCatalogSource {
  item_id: string;
  team_id: string;
  kind: TeamCatalogKind;
  name: string;
  description: string;
  version: number;
  content_hash: string;
  file_count: number;
  total_bytes: number;
  updated_by: string;
  /** Team admin who approved the member request behind this version; null for a direct admin upsert. */
  approved_by: string | null;
  /** The note of the request that created this version; empty when none was given. */
  note: string;
  created_at_ms: number;
  updated_at_ms: number;
}

export interface TeamCatalogRecord extends TeamCatalogItemSummary {
  files: TeamCatalogFileMeta[];
}

export interface TeamCatalogFileChange {
  path: string;
  change: "added" | "modified" | "deleted";
}

/** What a version looked like when Core created it. `changes` is null on the first row of an item that existed before history was kept. */
export interface TeamCatalogVersionSummary extends TeamCatalogSource {
  item_id: string;
  team_id: string;
  kind: TeamCatalogKind;
  name: string;
  version: number;
  content_hash: string;
  file_count: number;
  total_bytes: number;
  description: string;
  note: string;
  updated_by: string;
  approved_by: string | null;
  request_id: string | null;
  changes: TeamCatalogFileChange[] | null;
  created_at_ms: number;
}

export interface TeamCatalogVersionRecord extends TeamCatalogVersionSummary {
  files: TeamCatalogFileMeta[];
}

export interface TeamCatalogBytesFile {
  path: string;
  bytes: Buffer;
  is_executable: boolean;
}

export interface TeamCatalogSourceFile {
  path: string;
  content: string;
  encoding: "utf-8" | "base64";
  is_executable?: boolean;
}

export interface TeamCatalogLoadInput {
  files?: TeamCatalogSourceFile[];
  zip_base64?: string;
}

export interface TeamCatalogLoadLimits {
  maxFileBytes: number;
  maxTotalBytes: number;
}

export type TeamCatalogRequestStatus = "pending" | "approved" | "rejected" | "withdrawn" | "stale" | "expired";

/** A submitter may have at most this many pending requests in one team. */
export const TEAM_CATALOG_MAX_PENDING_PER_SUBMITTER = 10;
/** A pending request older than this is expired and its staged files are deleted. */
export const TEAM_CATALOG_REQUEST_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** Closed requests (approved, rejected, withdrawn, stale, expired) are deleted this long after they were decided. */
export const TEAM_CATALOG_CLOSED_REQUEST_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;

/** Characters of base64 text in one upload part, at most. */
export const TEAM_CATALOG_UPLOAD_PART_MAX_CHARS = 256 * 1024;
/** Staged part data of one user over all uploads, at most: room for two uploads of the largest plugin. */
export const TEAM_CATALOG_UPLOAD_USER_MAX_BYTES = 27 * 1024 * 1024;
/** An upload part older than this is deleted. */
export const TEAM_CATALOG_UPLOAD_PART_TTL_MS = 24 * 60 * 60 * 1000;

/** The parts of one upload belong to one user in one team. */
export interface TeamCatalogUploadKey {
  user_id: string;
  team_id: string;
  upload_id: string;
}

/** What the member says about the zip: the part count, the length of its base64 text, and the sha256 of its bytes. */
export interface TeamCatalogUploadRef {
  upload_id: string;
  total: number;
  size: number;
  sha256: string;
}

export interface TeamCatalogUploadPart extends TeamCatalogUploadKey, TeamCatalogUploadRef {
  idx: number;
  data: string;
  received_at: number;
}

/**
 * Storage key of a package file: a hash of its path, so no package path can clash with backend
 * metadata (`name.meta.json` sidecars) or with another path that is a directory prefix of it.
 */
export function teamCatalogFileKey(path: string): string {
  return createHash("sha256").update(path, "utf8").digest("hex");
}

/** Where the bytes of a manifest entry live; items written before keys existed use the literal path. */
export function teamCatalogStorageKey(meta: TeamCatalogFileMeta): string {
  return meta.key ?? meta.path;
}

/** A member's package waiting for a team admin. Staged bytes live in SkillResourceStore under request_id, version 1. */
export interface TeamCatalogRequestSummary extends TeamCatalogSource {
  request_id: string;
  team_id: string;
  kind: TeamCatalogKind;
  name: string;
  description: string;
  content_hash: string;
  file_count: number;
  total_bytes: number;
  /** Catalog version the member started from; 0 when the item did not exist. */
  base_version: number;
  /** One free-text line the submitter wrote for the admin; empty when none was given. */
  note: string;
  submitted_by: string;
  submitted_at_ms: number;
  status: TeamCatalogRequestStatus;
  decided_by: string | null;
  decided_at_ms: number | null;
  reject_reason: string | null;
  /** Catalog version that the approval published. */
  result_version: number | null;
}

export interface TeamCatalogRequestRecord extends TeamCatalogRequestSummary {
  files: TeamCatalogFileMeta[];
}

export interface TeamCatalogRequestTransition {
  status: TeamCatalogRequestStatus;
  decided_by: string | null;
  decided_at_ms: number | null;
  reject_reason?: string | null;
  result_version?: number | null;
}

export interface ListTeamCatalogRequestsInput {
  team_ids?: string[];
  submitted_by?: string;
  status?: TeamCatalogRequestStatus;
  limit: number;
}

export type TeamCatalogErrorCode =
  | "UNSUPPORTED"
  | "TOO_LARGE"
  | "INVALID"
  | "STORAGE"
  | "STALE"
  | "VERSION_CONFLICT"
  | "REQUEST_NOT_FOUND"
  | "REQUEST_NOT_PENDING"
  | "REQUEST_LIMIT"
  | "UPLOAD_PARTS_MISSING";

export class TeamCatalogError extends Error {
  constructor(
    readonly code: TeamCatalogErrorCode,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "TeamCatalogError";
  }
}

export type TeamCatalogInsertResult =
  | { ok: true; replaced: string[] }
  | { ok: false; reason: "stale"; current_version: number }
  | { ok: false; reason: "limit" };

export interface TeamCatalogApprovalCommit {
  /** The row to store. With `advance` it is the next version; without, the stored version gets new attribution only. */
  item: TeamCatalogRecord;
  advance: boolean;
  /** File changes against the previous version, written to the version row; ignored without `advance`. */
  changes: TeamCatalogFileChange[];
  request_id: string;
  decided_by: string;
  decided_at_ms: number;
}

export interface TeamCatalogStore {
  getTeamCatalogItem(teamId: string, kind: TeamCatalogKind, name: string): TeamCatalogRecord | null;
  listTeamCatalogItems(teamIds: string[], kind?: TeamCatalogKind): TeamCatalogRecord[];
  /** Version rows of one item, newest first. */
  listTeamCatalogVersions(teamId: string, kind: TeamCatalogKind, name: string, limit: number): TeamCatalogVersionSummary[];
  getTeamCatalogVersion(teamId: string, kind: TeamCatalogKind, name: string, version: number): TeamCatalogVersionRecord | null;
  /** The versions of the team's items that hold a file at `path`, newest first, at most `limit` of each item. */
  listTeamCatalogVersionsWithFile(teamId: string, kind: TeamCatalogKind, path: string, limit: number): Array<{ item_id: string; version: number; file: TeamCatalogFileMeta }>;
  /** Deletes the row and its version rows, and keeps its version as the floor of the name, so a recreated item continues after it. */
  deleteTeamCatalogItem(teamId: string, kind: TeamCatalogKind, name: string): boolean;
  /** Highest version a deleted item of this name reached; 0 when none was deleted. */
  getTeamCatalogVersionFloor(teamId: string, kind: TeamCatalogKind, name: string): number;
  getTeamCatalogRequest(requestId: string): TeamCatalogRequestRecord | null;
  listTeamCatalogRequests(input: ListTeamCatalogRequestsInput): TeamCatalogRequestRecord[];
  /**
   * One transaction: refuse when the catalog version is not `row.base_version`, refuse when the
   * submitter already has `maxPending` pending requests in the team for other items, otherwise
   * withdraw the submitter's earlier pending request for the same item and insert the new one.
   */
  insertTeamCatalogRequest(row: TeamCatalogRequestRecord, maxPending: number): TeamCatalogInsertResult;
  /**
   * One transaction: claim the request (pending, or approved without result_version) as approved with
   * `result_version = item.version`, and write the catalog row. Nothing is kept unless both succeed.
   * `stale`: the catalog row is not at the version the commit was built on.
   */
  commitTeamCatalogApproval(input: TeamCatalogApprovalCommit): "ok" | "stale" | "not_pending";
  /** Marks pending requests submitted before `cutoffMs` as expired and returns them. */
  expireTeamCatalogRequests(cutoffMs: number, nowMs: number): TeamCatalogRequestRecord[];
  /**
   * Requests that no longer need their staged bytes (anything but pending, or approved without
   * result_version) and still list files in the manifest.
   */
  listClosedTeamCatalogRequestsWithFiles(): TeamCatalogRequestRecord[];
  /** Empties the manifest of a closed request once its staged bytes are gone; a no-op for a request that still needs them. */
  clearTeamCatalogRequestFiles(requestId: string): void;
  /** Deletes closed requests decided (or, without a decision time, submitted) before `cutoffMs`. Returns how many. */
  purgeClosedTeamCatalogRequests(cutoffMs: number): number;
  /** Compare-and-set on status. Returns null when the stored status is not in `from`. */
  transitionTeamCatalogRequest(
    requestId: string,
    from: TeamCatalogRequestStatus[],
    patch: TeamCatalogRequestTransition,
  ): TeamCatalogRequestRecord | null;
  /**
   * One transaction: keep an already stored index as it is, refuse (false) a new part that takes the
   * user over `maxUserBytes`, otherwise insert it.
   */
  putTeamCatalogUploadPart(part: TeamCatalogUploadPart, maxUserBytes: number): boolean;
  /** Rows of one upload, their data length, and how many name another total, size or sha256. */
  getTeamCatalogUploadStats(upload: TeamCatalogUploadKey & TeamCatalogUploadRef): { n: number; bytes: number; bad: number };
  listTeamCatalogUploadPartIndexes(key: TeamCatalogUploadKey): number[];
  /** The data of the parts, in index order. */
  readTeamCatalogUploadParts(key: TeamCatalogUploadKey): string[];
  deleteTeamCatalogUpload(key: TeamCatalogUploadKey): void;
  /** Deletes the parts of every upload that arrived before `cutoffMs`. */
  deleteTeamCatalogUploadPartsBefore(cutoffMs: number): void;
}

export function asTeamCatalogStore(store: object): TeamCatalogStore | null {
  const candidate = store as Partial<TeamCatalogStore>;
  const methods: Array<keyof TeamCatalogStore> = [
    "getTeamCatalogItem",
    "listTeamCatalogItems",
    "listTeamCatalogVersions",
    "getTeamCatalogVersion",
    "listTeamCatalogVersionsWithFile",
    "deleteTeamCatalogItem",
    "getTeamCatalogVersionFloor",
    "getTeamCatalogRequest",
    "listTeamCatalogRequests",
    "insertTeamCatalogRequest",
    "commitTeamCatalogApproval",
    "expireTeamCatalogRequests",
    "listClosedTeamCatalogRequestsWithFiles",
    "clearTeamCatalogRequestFiles",
    "purgeClosedTeamCatalogRequests",
    "transitionTeamCatalogRequest",
    "putTeamCatalogUploadPart",
    "getTeamCatalogUploadStats",
    "listTeamCatalogUploadPartIndexes",
    "readTeamCatalogUploadParts",
    "deleteTeamCatalogUpload",
    "deleteTeamCatalogUploadPartsBefore",
  ];
  if (methods.some((method) => typeof candidate[method] !== "function")) return null;
  return candidate as TeamCatalogStore;
}

export function teamCatalogRequestSummary(record: TeamCatalogRequestRecord): TeamCatalogRequestSummary {
  const { files: _files, ...summary } = record;
  return summary;
}

export function teamCatalogNameError(value: string): string | null {
  return localSkillNameError(value);
}

/** SHA-256 over path, executable bit, and bytes, separated by NUL. */
export function teamCatalogContentHash(files: TeamCatalogBytesFile[]): string {
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const hash = createHash("sha256");
  for (const file of sorted) {
    hash.update(file.path, "utf8");
    hash.update("\0", "utf8");
    hash.update(file.is_executable ? "1" : "0", "utf8");
    hash.update("\0", "utf8");
    hash.update(file.bytes);
    hash.update("\0", "utf8");
  }
  return hash.digest("hex");
}

/**
 * Path-level changes from the previous version to the next, sorted by path. A file is `modified`
 * when its bytes or its executable bit differ. Without a previous version every file is `added`.
 */
export function teamCatalogFileChanges(
  previous: TeamCatalogBytesFile[],
  next: TeamCatalogBytesFile[],
): TeamCatalogFileChange[] {
  const before = new Map(previous.map((file) => [file.path, file]));
  const after = new Map(next.map((file) => [file.path, file]));
  const changes: TeamCatalogFileChange[] = [];
  for (const [path, file] of after) {
    const old = before.get(path);
    if (!old) changes.push({ path, change: "added" });
    else if (old.is_executable !== file.is_executable || !old.bytes.equals(file.bytes)) changes.push({ path, change: "modified" });
  }
  for (const path of before.keys()) if (!after.has(path)) changes.push({ path, change: "deleted" });
  return changes.sort((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0));
}

export function teamCatalogSummary(record: TeamCatalogRecord): TeamCatalogItemSummary {
  return {
    item_id: record.item_id,
    team_id: record.team_id,
    kind: record.kind,
    name: record.name,
    description: record.description,
    version: record.version,
    content_hash: record.content_hash,
    file_count: record.file_count,
    total_bytes: record.total_bytes,
    updated_by: record.updated_by,
    approved_by: record.approved_by,
    note: record.note,
    created_at_ms: record.created_at_ms,
    updated_at_ms: record.updated_at_ms,
    ...teamCatalogSource(record),
  };
}

export function compareTeamCatalogItems(a: TeamCatalogItemSummary, b: TeamCatalogItemSummary): number {
  if (a.kind < b.kind) return -1;
  if (a.kind > b.kind) return 1;
  if (a.name < b.name) return -1;
  if (a.name > b.name) return 1;
  if (a.updated_at_ms !== b.updated_at_ms) return b.updated_at_ms - a.updated_at_ms;
  if (a.team_id < b.team_id) return -1;
  if (a.team_id > b.team_id) return 1;
  return 0;
}

export async function loadTeamCatalogFiles(
  input: TeamCatalogLoadInput,
  limits: TeamCatalogLoadLimits,
): Promise<TeamCatalogBytesFile[]> {
  const hasFiles = Array.isArray(input.files) && input.files.length > 0;
  const hasZip = typeof input.zip_base64 === "string" && input.zip_base64.length > 0;
  if (hasFiles === hasZip) {
    throw new TeamCatalogError("INVALID", "provide exactly one of files or zip_base64");
  }
  const loaded = hasFiles
    ? loadExplicitFiles(input.files!, limits)
    : await loadZip(input.zip_base64!, limits);
  return maybeStripWrapper(loaded);
}

export function assertTeamCatalogPackage(kind: TeamCatalogKind, files: TeamCatalogBytesFile[]): void {
  if (files.length === 0) throw new TeamCatalogError("INVALID", "package has no files");
  if (kind === "skill") {
    if (!files.some((file) => file.path === "SKILL.md")) {
      throw new TeamCatalogError("INVALID", "skill package requires SKILL.md at the root");
    }
    return;
  }
  const manifests = files.filter((file) => isPluginManifestPath(file.path));
  if (manifests.length === 0) {
    throw new TeamCatalogError("INVALID", "plugin package requires a manifest");
  }
  for (const manifest of manifests) {
    if (!isJsonObject(manifest.bytes)) {
      throw new TeamCatalogError("INVALID", `manifest ${manifest.path} must be a JSON object`);
    }
  }
}

export function describeTeamCatalogPackage(kind: TeamCatalogKind, files: TeamCatalogBytesFile[]): string {
  if (kind === "skill") {
    const skill = files.find((file) => file.path === "SKILL.md");
    return skill ? skillFrontmatterDescription(skill.bytes) : "";
  }
  for (const path of PLUGIN_MANIFEST_PATHS) {
    const file = files.find((entry) => entry.path === path);
    if (!file) continue;
    try {
      const value = JSON.parse(file.bytes.toString("utf8")) as { description?: unknown };
      if (value && typeof value.description === "string") return value.description;
    } catch {
      /* a manifest that is not JSON is rejected before describe runs */
    }
  }
  return "";
}

function loadExplicitFiles(files: TeamCatalogSourceFile[], limits: TeamCatalogLoadLimits): TeamCatalogBytesFile[] {
  const seen = new Set<string>();
  let total = 0;
  const out: TeamCatalogBytesFile[] = [];
  for (const file of files) {
    const pathError = catalogFilePathError(file.path);
    if (pathError) throw new TeamCatalogError("INVALID", pathError);
    if (seen.has(file.path)) throw new TeamCatalogError("INVALID", `duplicate path ${file.path}`);
    seen.add(file.path);
    const bytes = file.encoding === "base64" ? decodeStrictBase64(file.content) : Buffer.from(file.content, "utf8");
    total = accountBytes(bytes.length, total, limits, file.path);
    out.push({ path: file.path, bytes, is_executable: file.is_executable === true });
  }
  return out;
}

async function loadZip(zipBase64: string, limits: TeamCatalogLoadLimits): Promise<TeamCatalogBytesFile[]> {
  const zipBytes = decodeStrictBase64(zipBase64);
  if (zipBytes.length === 0) throw new TeamCatalogError("INVALID", "zip_base64 is empty");
  if (zipBytes.length > limits.maxTotalBytes) {
    throw new TeamCatalogError("TOO_LARGE", "zip exceeds the package size limit");
  }
  const declared: Array<{ name: string; originalSize: number }> = [];
  try {
    let declaredTotal = 0;
    unzipSync(zipBytes, {
      filter(file) {
        declared.push({ name: file.name, originalSize: file.originalSize });
        if (!file.name.endsWith("/")) {
          if (file.originalSize > limits.maxFileBytes) {
            throw new TeamCatalogError("TOO_LARGE", `${file.name} exceeds the file size limit`);
          }
          declaredTotal += file.originalSize;
          if (declaredTotal > limits.maxTotalBytes) {
            throw new TeamCatalogError("TOO_LARGE", "zip exceeds the package size limit");
          }
        }
        return false;
      },
    });
  } catch (err) {
    if (err instanceof TeamCatalogError) throw err;
    throw new TeamCatalogError("INVALID", "zip_base64 is not a zip archive");
  }

  const fileNames: string[] = [];
  const seen = new Set<string>();
  for (const entry of declared) {
    const raw = entry.name;
    if (raw.endsWith("/")) {
      const dirError = catalogFilePathError(raw.slice(0, -1));
      if (dirError) throw new TeamCatalogError("INVALID", dirError);
      continue;
    }
    const pathError = catalogFilePathError(raw);
    if (pathError) throw new TeamCatalogError("INVALID", pathError);
    if (seen.has(raw)) throw new TeamCatalogError("INVALID", `duplicate path ${raw}`);
    seen.add(raw);
    fileNames.push(raw);
  }

  return await inflateZip(zipBytes, fileNames, limits);
}

async function inflateZip(
  zipBytes: Buffer,
  fileNames: string[],
  limits: TeamCatalogLoadLimits,
): Promise<TeamCatalogBytesFile[]> {
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(zipBytes);
  } catch {
    throw new TeamCatalogError("INVALID", "zip_base64 is not a zip archive");
  }
  const byName = new Map<string, TeamCatalogBytesFile>();
  let total = 0;
  for (const file of Object.values(zip.files)) {
    if (file.dir) continue;
    const raw = file.unsafeOriginalName ?? file.name;
    const content = await file.async("uint8array");
    const bytes = Buffer.from(content);
    total = accountBytes(bytes.length, total, limits, raw);
    byName.set(raw, {
      path: raw,
      bytes,
      is_executable: unixModeIsExecutable(file.unixPermissions),
    });
  }
  const inflatedNames = [...byName.keys()];
  if (inflatedNames.length !== fileNames.length || inflatedNames.some((name) => !fileNames.includes(name))) {
    throw new TeamCatalogError("INVALID", "zip entry set changed between the size check and extract");
  }
  const out: TeamCatalogBytesFile[] = [];
  for (const name of fileNames) {
    const file = byName.get(name);
    if (!file) throw new TeamCatalogError("INVALID", `zip entry missing after extract: ${name}`);
    out.push(file);
  }
  return out;
}

function accountBytes(size: number, total: number, limits: TeamCatalogLoadLimits, path: string): number {
  if (size > limits.maxFileBytes) {
    throw new TeamCatalogError("TOO_LARGE", `${path} exceeds the file size limit`);
  }
  const next = total + size;
  if (next > limits.maxTotalBytes) {
    throw new TeamCatalogError("TOO_LARGE", "package exceeds the total size limit");
  }
  return next;
}

function maybeStripWrapper(files: TeamCatalogBytesFile[]): TeamCatalogBytesFile[] {
  if (files.length === 0) return files;
  const top = files[0]!.path.split("/")[0]!;
  if (!top || WRAPPER_DIRS.has(top)) return files;
  const wrapped = files.every((file) => file.path.startsWith(`${top}/`) && file.path.length > top.length + 1);
  if (!wrapped) return files;
  if (hasPackageMarker(files)) return files;
  const stripped = files.map((file) => ({ ...file, path: file.path.slice(top.length + 1) }));
  if (!hasPackageMarker(stripped)) return files;
  for (const file of stripped) {
    const pathError = catalogFilePathError(file.path);
    if (pathError) throw new TeamCatalogError("INVALID", pathError);
  }
  return stripped;
}

function hasPackageMarker(files: TeamCatalogBytesFile[]): boolean {
  return files.some((file) => file.path === "SKILL.md" || isPluginManifestPath(file.path));
}

function isPluginManifestPath(path: string): boolean {
  return (PLUGIN_MANIFEST_PATHS as readonly string[]).includes(path);
}

function isJsonObject(bytes: Buffer): boolean {
  try {
    const value = JSON.parse(bytes.toString("utf8")) as unknown;
    return value !== null && typeof value === "object" && !Array.isArray(value);
  } catch {
    return false;
  }
}

function skillFrontmatterDescription(bytes: Buffer): string {
  const text = bytes.toString("utf8");
  if (!text.startsWith("---")) return "";
  const end = text.indexOf("\n---", 3);
  if (end < 0) return "";
  const frontmatter = text.slice(text.indexOf("\n") + 1, end);
  const match = frontmatter.match(/^description:\s*(.+)$/m);
  if (!match) return "";
  let value = match[1]!.trim();
  if (
    (value.startsWith('"') && value.endsWith('"') && value.length >= 2)
    || (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
  ) {
    value = value.slice(1, -1);
  }
  return value;
}

function unixModeIsExecutable(mode: number | string | null | undefined): boolean {
  if (mode == null) return false;
  const value = typeof mode === "number" ? mode : Number.parseInt(mode, 8);
  if (!Number.isFinite(value)) return false;
  return (value & 0o111) !== 0;
}

function decodeStrictBase64(value: string): Buffer {
  if (value.length === 0) return Buffer.alloc(0);
  if (value.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
    throw new TeamCatalogError("INVALID", "base64 is not canonical");
  }
  const pad = value.indexOf("=");
  if (pad !== -1 && pad < value.length - 2) {
    throw new TeamCatalogError("INVALID", "base64 is not canonical");
  }
  const bytes = Buffer.from(value, "base64");
  if (bytes.toString("base64") !== value) {
    throw new TeamCatalogError("INVALID", "base64 is not canonical");
  }
  return bytes;
}

function catalogFilePathError(value: string): string | null {
  if (value.length < 1 || value.length > 512) return "path must be 1-512 characters";
  if (value.includes("\0") || value.includes("\\")) return "path must not contain a backslash or a null";
  if (value.startsWith("/") || value.startsWith("~") || /^[A-Za-z]:/.test(value)) return "path must be relative";
  if (value.includes("\uFF0E") || /[\p{C}]/u.test(value)) return "path must not contain a control character or a fullwidth dot";
  const parts = value.split("/");
  if (parts.some((part) => part.length === 0 || part === "." || part === "..")) {
    return "path must not contain '..' or an empty segment";
  }
  return null;
}

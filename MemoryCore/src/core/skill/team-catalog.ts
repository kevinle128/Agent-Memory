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
}

export interface TeamCatalogItemSummary {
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
  created_at_ms: number;
  updated_at_ms: number;
}

export interface TeamCatalogRecord extends TeamCatalogItemSummary {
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

export type TeamCatalogErrorCode = "UNSUPPORTED" | "TOO_LARGE" | "INVALID" | "STORAGE";

export class TeamCatalogError extends Error {
  constructor(readonly code: TeamCatalogErrorCode, message: string) {
    super(message);
    this.name = "TeamCatalogError";
  }
}

export interface TeamCatalogStore {
  getTeamCatalogItem(teamId: string, kind: TeamCatalogKind, name: string): TeamCatalogRecord | null;
  listTeamCatalogItems(teamIds: string[], kind?: TeamCatalogKind): TeamCatalogRecord[];
  upsertTeamCatalogItem(row: TeamCatalogRecord): void;
  deleteTeamCatalogItem(teamId: string, kind: TeamCatalogKind, name: string): boolean;
}

export function asTeamCatalogStore(store: object): TeamCatalogStore | null {
  const candidate = store as Partial<TeamCatalogStore>;
  if (typeof candidate.getTeamCatalogItem !== "function") return null;
  if (typeof candidate.listTeamCatalogItems !== "function") return null;
  if (typeof candidate.upsertTeamCatalogItem !== "function") return null;
  if (typeof candidate.deleteTeamCatalogItem !== "function") return null;
  return candidate as TeamCatalogStore;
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
    created_at_ms: record.created_at_ms,
    updated_at_ms: record.updated_at_ms,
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

/**
 * Per-user skill usage events. The sqlite skill store keeps these rows.
 * Other skill stores do not.
 */

export interface LocalSkillUsageEventWrite {
  event_id: string;
  machine_id: string;
  harness: string;
  source: string;
  skill_name: string;
  root_kind: string | null;
  relative_path: string | null;
  content_hash: string | null;
  used_at_ms: number;
  /** A checked team of the use, or null. */
  team_id?: string | null;
  /** The agent, turn and tool call of the use; a client that does not know them leaves them out. */
  agent_id?: string;
  turn_id?: string;
  call_id?: string;
}

export interface LocalSkillUsageRow {
  usage_id: number;
  event_id: string;
  machine_id: string;
  harness: string;
  source: string;
  skill_name: string;
  root_kind: string | null;
  relative_path: string | null;
  content_hash: string | null;
  used_at_ms: number;
}

export interface RecordLocalSkillUsageInput {
  user_id: string;
  events: LocalSkillUsageEventWrite[];
}

export interface ListLocalSkillUsageInput {
  user_id: string;
  /** Only the uses stored with this team. */
  team_id?: string;
  machine_id?: string;
  harness?: string;
  skill_name?: string;
  limit?: number;
}

export interface LocalSkillUsageStore {
  recordLocalSkillUsage(input: RecordLocalSkillUsageInput): { recorded: number; duplicates: number };
  listLocalSkillUsage(input: ListLocalSkillUsageInput): LocalSkillUsageRow[];
}

export function asLocalSkillUsageStore(store: object): LocalSkillUsageStore | null {
  const candidate = store as Partial<LocalSkillUsageStore>;
  if (typeof candidate.recordLocalSkillUsage !== "function") return null;
  if (typeof candidate.listLocalSkillUsage !== "function") return null;
  return candidate as LocalSkillUsageStore;
}

/** `plugin:skill` is one label. `/`, `\`, `..`, `%`, and controls are not. */
export function usageSkillNameError(value: string): string | null {
  if (value.length < 1 || value.length > 128) return "skill_name must be 1-128 characters";
  if (value.includes("/") || value.includes("\\") || value.includes("..") || value.includes("%")) {
    return "skill_name is not allowed";
  }
  if (/[\p{C}]/u.test(value)) return "skill_name is not allowed";
  if (!/^[\p{L}\p{M}\p{N} ._:@+-]+$/u.test(value)) return "skill_name is not allowed";
  return null;
}

/** Real event ids, including `sha256:<hex>` and `<machine>:<ts>:<skill>`. */
export function usageEventIdError(value: string): string | null {
  if (value.length < 1 || value.length > 256) return "event_id must be 1-256 characters";
  if (value !== value.trim()) return "event_id must not have leading or trailing whitespace";
  if (/[\p{C}]/u.test(value)) return "event_id must not contain a control character";
  return null;
}

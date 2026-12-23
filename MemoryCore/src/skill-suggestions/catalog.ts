/**
 * The skills a team already has: its skills, its team plugins, and the skills on the machines of its members. The machines
 * report names only, so a match with one of those is marked as a match by name.
 */

export interface CatalogEntry {
  name: string;
  /** Empty when only the name is known. */
  description: string;
  byName: boolean;
}

/** The part of the skill core that the catalog reads. */
export interface SkillSources {
  list(input: { team_id: string; filters: { status: "active"[] }; pagination: { limit: number; offset: number } }): Promise<{
    items: { name: string; description: string }[];
    total: number;
  }>;
  listTeamCatalog(teamIds: string[], kind: "plugin"): { name: string; description: string }[];
  listTeamSkillEntries(userIds: readonly string[]): { name: string }[];
}

/** The part of the metadata service that the catalog reads. */
export interface TeamMembers {
  listTeamMembers(teamId: string, page: { limit: number; offset: number }): Promise<{ items: { user_id: string; status: string }[]; total: number }>;
}

/** Process skills fit any task, so a match with one says nothing about a kind of work. Kits ship them under several prefixes. */
const GENERAL = new Set(
  ("plan cook fix test debug code-review code-reviewer review ship git scout brainstorm research docs journal team worktree deploy backend-development " +
    "frontend-development frontend-design databases problem-solving sequential-thinking project-management web-testing implement qa qa-only investigate " +
    "autoplan spec tdd ask bootstrap devops security review-pr simplify orchestrate handoff vibe predict scenario retro watzup github fullstack-guardian").split(" "),
);
const PAGE = 1000;

/** A part that the skill store of this backend does not offer holds no skill. Every other failure is one of this run. */
function supported<T>(read: () => T[]): T[] {
  try {
    return read();
  } catch (e) {
    if ((e as { code?: string }).code === "UNSUPPORTED") return [];
    throw e;
  }
}

async function activeMembers(teams: TeamMembers, teamId: string): Promise<string[]> {
  const ids: string[] = [];
  for (let offset = 0; ; ) {
    const page = await teams.listTeamMembers(teamId, { limit: 100, offset });
    ids.push(...page.items.filter((m) => m.status === "active").map((m) => m.user_id));
    offset += page.items.length;
    if (page.items.length === 0 || offset >= page.total) return ids;
  }
}

export async function teamCatalog(skills: SkillSources, teams: TeamMembers, teamId: string): Promise<CatalogEntry[]> {
  const described: { name: string; description: string }[] = [];
  for (let offset = 0; ; offset += PAGE) {
    const page = await skills.list({ team_id: teamId, filters: { status: ["active"] }, pagination: { limit: PAGE, offset } });
    described.push(...page.items);
    if (page.items.length === 0 || offset + page.items.length >= page.total) break;
  }
  described.push(...supported(() => skills.listTeamCatalog([teamId], "plugin")));
  const entries = new Map<string, CatalogEntry>();
  for (const { name, description } of described) entries.set(name, { name, description: description.replace(/\s+/g, " ").trim(), byName: false });
  const members = await activeMembers(teams, teamId);
  for (const { name } of supported(() => skills.listTeamSkillEntries(members))) {
    if (!entries.has(name)) entries.set(name, { name, description: "", byName: true });
  }
  return [...entries.values()].filter((e) => !GENERAL.has(e.name.replace(/^(ak|ck|kk)-/, ""))).sort((a, b) => a.name.localeCompare(b.name));
}

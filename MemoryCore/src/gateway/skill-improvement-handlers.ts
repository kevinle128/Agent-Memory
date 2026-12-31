/**
 * `/v3/skill/improvements/list`: the waiting suggestions for the private synced copies of one person, with what stands
 * behind each one, for that person or a team admin. The evidence is read from the judgements at the time of the list, so
 * a session that was deleted since gives none.
 */
import { parse as parseYaml } from "yaml";

import type { SkillCore } from "../core/skill/skill-core.js";
import type { SkillChangeProposal } from "../core/skill/skill-proposal-types.js";
import { SYNCED_ORIGIN, type Skill } from "../core/skill/types.js";
import { skillTextSha } from "../device-capture/skill-loads.js";
import type { DeviceCaptureStore } from "../device-capture/store.js";
import { hasGroupTable } from "../skill-judge/group-store.js";
import { countProblems, SCORED, usesByPerson } from "../skill-judge/group-uses.js";
import { ImproveStore, type LiveUse } from "../skill-judge/improve-store.js";
import { GOOD_USES } from "../skill-judge/improve.js";
import { hasJudgeTable } from "../skill-judge/store.js";
import {
  activeCatalogTeamIds,
  formatZodErr,
  isActiveTeamAdmin,
  privateSkillOwnerLookup,
  resolveCatalogUser,
  resolveInventoryCore,
  skillOwnerLookup,
  type SkillRouterDeps,
} from "./skill-handlers.js";
import { messageId, resolver, type SkillLoadDeps } from "./skill-load-handlers.js";
import { skillSyncListSchema } from "./skill-schemas.js";
import { readRefused, syncFailure } from "./skill-sync-handlers.js";
import { errorEnvelope, successEnvelope } from "./v2-router.js";
import type { ApiResponseEnvelope, V2AuthContext } from "./v2-schemas.js";

const PAGE = 200;
/** The frontmatter fields that let a skill run something, permit something, or choose what runs it. */
const PROTECTED_FIELDS = ["allowed-tools", "disallowed-tools", "permissionMode", "hooks", "mcpServers", "shell", "model"];

type Deps = SkillRouterDeps & Pick<SkillLoadDeps, "getSkillLoadStore">;
type Finder = ReturnType<typeof resolver>;
type Meta = Extract<Awaited<ReturnType<typeof resolveCatalogUser>>, { ok: true }>["meta"];

/** The waiting suggestions of the system on the present version of a private copy of this person, newest first. */
async function waitingSuggestions(core: SkillCore, finder: Finder, meta: Meta, teamId: string, ownerId: string) {
  const found: { proposal: SkillChangeProposal; head: Skill }[] = [];
  for (let offset = 0; ; offset += PAGE) {
    const { items, total } = await core.listProposals({ team_id: teamId, status: ["pending"], pagination: { limit: PAGE, offset } });
    for (const proposal of items) {
      // A proposal of the system names no person.
      if (proposal.created_by !== "") continue;
      const asset = await meta.getAssetById(proposal.skill_id);
      if (asset?.owner_user_id !== ownerId || asset.visibility !== "private") continue;
      // The version list, not `get`: a list of suggestions is no use of the skill.
      const [head] = (await finder.versionsOf(proposal.skill_id)).items;
      if (head?.origin === SYNCED_ORIGIN && head.version === proposal.base_version) found.push({ proposal, head });
    }
    if (!items.length || offset + items.length >= total) return found;
  }
}

/** The numbers of the problem, the uses that the suggestion names, and uses that followed the whole skill. */
async function evidenceOf(store: DeviceCaptureStore | null, resolve: Finder, teamId: string, ownerId: string, proposalId: string, head: Skill) {
  const none = { numbers: { sessions: 0, uses: 0, judged: 0 }, uses: [], good_uses: [] };
  if (!store || !hasJudgeTable(store.connection()) || !hasGroupTable(store.connection())) return none;
  const rows = new ImproveStore(store.connection());

  const skill = { kind: "core", skill_id: head.skill_id };
  // A use of a synced copy counts for one text of `SKILL.md`.
  const version = skillTextSha(head.content);
  // One read of the loads of the skill gives the counts and the load of each use.
  const uses = await usesByPerson({ capture: store, resolve }, teamId, head.name, skill, ownerId);
  const mine = uses.filter((u) => u.status === "judged" && u.version === version);
  const loads = new Map(uses.map((u) => [u.id, u.stored]));

  /** Each use with its load, newest first. A use whose session was deleted has none and is left out. */
  const withLoads = (live: LiveUse[]) =>
    live
      .flatMap((use) => {
        const stored = loads.get(use.id);
        return stored ? [{ use, ...stored }] : [];
      })
      .sort((a, b) => b.load.ts - a.load.ts);
  const card = ({ use, turn, load }: ReturnType<typeof withLoads>[number]) => ({ at_ms: load.ts, tool: turn.tool, task: use.taskLabel });

  const named = rows.liveUses(rows.namedBy(head.skill_id, proposalId));
  // The problem of the named uses; a correction of the user that has no problem is one of its own.
  const lead = named.find((u) => u.groupId !== null) ?? named[0];
  const problem = lead && countProblems(mine, lead.groupId === null ? (u) => u.id === lead.id : undefined)
    .find((p) => p.groupId === lead.groupId && p.version === version);
  const numbers = problem
    ? { sessions: problem.sessions, uses: problem.uses, judged: problem.judged }
    : { sessions: 0, uses: 0, judged: mine.filter((u) => SCORED.has(u.follow!)).length };

  // A use that the user corrected is no good use.
  const good = mine.filter((u) => u.follow === "full" && u.correction === null).sort((a, b) => b.judgedAt - a.judgedAt).slice(0, GOOD_USES);
  return {
    numbers,
    uses: withLoads(named).map((row) => ({
      ...card(row),
      goal: row.use.goal ?? "unknown",
      follow: row.use.follow ?? "unknown",
      corrected: row.use.correction !== null,
      step: row.use.problemStep === null ? null : (JSON.parse(row.use.problemStep) as { line: string }).line,
      problem: row.use.problemText,
      note: row.use.note,
      message_id: messageId(store, row.turn, row.turn.sessionId),
    })),
    good_uses: withLoads(rows.liveUses(good.map((u) => u.id))).map(card),
  };
}

function frontmatterOf(skillFile: string): Record<string, unknown> {
  const fenced = /^---\n([\s\S]*?)\n---(\n|$)/.exec(skillFile.replace(/\r\n?/g, "\n"));
  return (fenced && (parseYaml(fenced[1]!) as Record<string, unknown> | null)) || {};
}

/** The protected fields that the change adds, removes or gives another value. */
function protectedFields(present: string, suggested: string): string[] {
  const [before, after] = [frontmatterOf(present), frontmatterOf(suggested)];
  return PROTECTED_FIELDS.filter((field) => JSON.stringify(before[field]) !== JSON.stringify(after[field]));
}

export async function handleImprovementList(body: unknown, auth: V2AuthContext, requestId: string, deps: Deps): Promise<ApiResponseEnvelope> {
  const parsed = skillSyncListSchema.safeParse(body);
  if (!parsed.success) return errorEnvelope(40001, formatZodErr(parsed.error), requestId);
  const caller = await resolveCatalogUser(parsed.data.user_key, auth, deps, requestId);
  if (!caller.ok) return caller.envelope;
  const loaded = await resolveInventoryCore(auth, deps, requestId);
  if (!loaded.ok) return loaded.envelope;
  const { team_id, owner_user_id } = parsed.data;
  const { meta, userId } = caller;
  try {
    const own = owner_user_id === userId && (await activeCatalogTeamIds(meta, userId)).includes(team_id);
    // An admin reads the suggestions of a current member only.
    if (!own && !((await isActiveTeamAdmin(meta, team_id, userId)) && (await meta.getTeamMember(team_id, owner_user_id))?.status === "active")) {
      return readRefused(requestId);
    }
    const store = deps.getSkillLoadStore?.() ?? null;
    const resolve = resolver(loaded.core, team_id, skillOwnerLookup(meta), privateSkillOwnerLookup(meta));
    const items = [];
    for (const { proposal, head } of await waitingSuggestions(loaded.core, resolve, meta, team_id, owner_user_id)) {
      const { numbers, uses, good_uses } = await evidenceOf(store, resolve, team_id, owner_user_id, proposal.proposal_id, head);
      items.push({
        proposal_id: proposal.proposal_id,
        skill_id: proposal.skill_id,
        name: proposal.skill_name,
        base_version: proposal.base_version,
        can_decide: userId === owner_user_id,
        old_content: head.content,
        new_content: proposal.proposed_content,
        reason: proposal.change_reason,
        kind: proposal.change_summary[0],
        created_at_ms: proposal.created_at_ms,
        numbers,
        uses,
        good_uses,
        protected_fields: protectedFields(head.content, proposal.proposed_content),
      });
    }
    return successEnvelope({ items }, requestId);
  } catch (e) {
    return syncFailure(e, requestId, deps);
  }
}

export function makeSkillImprovementRouteTable(): Record<string, typeof handleImprovementList> {
  return { "/v3/skill/improvements/list": handleImprovementList };
}

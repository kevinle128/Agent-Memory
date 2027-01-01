/**
 * Writes a suggestion for a private synced copy when a problem of its owner repeats: at most one call for a row, and it never
 * applies. It withdraws a suggestion whose problem is no longer found in enough sessions.
 */

import { readFileSync } from "node:fs";
import type { ModelCallRecord } from "../core/report/llm-call-types.js";
import type { SkillCore } from "../core/skill/skill-core.js";
import { readSyncedChange } from "../core/skill/skill-format.js";
import { SYNCED_ORIGIN, type Skill } from "../core/skill/types.js";
import { skillTextSha } from "../device-capture/skill-loads.js";
import type { DeviceCaptureStore } from "../device-capture/store.js";
import { failureReason, pause } from "../skill-suggestions/model.js";
import { historyLinesAsync } from "../skill-suggestions/split.js";
import { MAX_TRIES, SkillSuggestionStore } from "../skill-suggestions/store.js";
import { itemsByTeam, type SessionItem } from "../skill-suggestions/worker.js";
import type { SubscriptionFetch } from "../subscription-pool/providers/types.js";
import { countProblems, usesByPerson, type Resolve, type SkillUse } from "./group-uses.js";
import { createImproveTable, ImproveStore, type ImproveRow, type MadeSuggestion, type UseDetail } from "./improve-store.js";
import { GOOD_USES, IMPROVE_PROMPT, improveInput, readImproveAnswer, START_SESSIONS, type ImproveFacts } from "./improve.js";
import { faultClass, stopReason } from "./judge.js";
import { callSource, SourceCallError, type SourceAnswer } from "./source-call.js";
import { loadId, type CitedItem } from "./store.js";
import { SkillJudgeWorker, type JudgeRuntime, type SkillJudgeOptions } from "./worker.js";

/** Output of one call, thinking included. */
const MAX_OUTPUT_TOKENS = 16_000;
/** A row that waits for its load, the skill store or the switch of its team is looked at again after this long. */
const WAIT_MS = 10 * 60_000;
/** Versions or proposals of one skill that one read gives. */
const PAGE = 100;
/** The owner reads it in the Panel as the reason of the end of a suggestion. */
const WITHDRAWN_REASON = "Hệ thống đã tự rút gợi ý này: sau khi chấm lại, lỗi chỉ còn ở dưới 3 phiên chat nên không đủ căn cứ để sửa skill.";

type Switch = Awaited<ReturnType<SkillImproveDeps["team"]>>;

/** What the step reads of the stored skills of one team. */
export interface TeamSkills {
  core: Pick<SkillCore, "listVersions" | "listProposals" | "suggestForSyncedCopy" | "withdrawProposal">;
  resolve: Resolve;
  asset: (skillId: string) => Promise<{ owner_user_id: string; visibility: string } | null>;
}

export interface SkillImproveDeps {
  capture: DeviceCaptureStore;
  team: (teamId: string, userId: string) => Promise<{ on: boolean; wasOn: (time: number) => boolean }>;
  /** A new reader for each row, so that nothing it read is kept past it. */
  skills: (teamId: string) => Promise<TeamSkills>;
  fetch?: SubscriptionFetch;
  now: () => number;
  log: { info(message: string): void; warn(message: string): void };
  /** Takes the input and the answer of a call that got one. It returns at once and does not throw. */
  keep?: (call: ModelCallRecord) => void;
}

/** Why the step ends without a call, and what a use holds that its input needs. */
type Ended = { end: "not_covered" | "not_yet" } | { end: "open_suggestion"; skillId: string };
type Evidence = { correction?: string; items: string[] };

/** The present head of the skill when it is a private synced copy of this person. */
async function ownCopy({ core, asset }: TeamSkills, teamId: string, userId: string, skillId: string): Promise<Skill | undefined> {
  const of = await asset(skillId);
  if (of?.owner_user_id !== userId || of.visibility !== "private") return undefined;
  // The version list, not `get`: the step is no use of the skill and must not count as an access of it.
  const [head] = (await core.listVersions({ skill_id: skillId, team_id: teamId, pagination: { limit: 1 } })).items;
  return head?.origin === SYNCED_ORIGIN ? head : undefined;
}

const waits = async ({ core }: TeamSkills, teamId: string, skillId: string) =>
  (await core.listProposals({ team_id: teamId, skill_id: skillId, status: ["pending"], pagination: { limit: 1 } })).total > 0;

async function allPages<T>(read: (pagination: { limit: number; offset: number }) => Promise<{ items: T[]; total: number }>): Promise<T[]> {
  const all: T[] = [];
  for (let total = 1; all.length < total; ) {
    const page = await read({ limit: PAGE, offset: all.length });
    if (!page.items.length) break;
    all.push(...page.items);
    total = page.total;
  }
  return all;
}

const allVersions = ({ core }: TeamSkills, teamId: string, skillId: string) =>
  allPages((pagination) => core.listVersions({ skill_id: skillId, team_id: teamId, pagination }));

/**
 * Looks at the waiting suggestions and at the rows that waited behind one. A suggestion is withdrawn when its problem is
 * found in fewer than `START_SESSIONS` sessions, and nothing that the judge or the grouping can still do is open.
 */
function lookAgain(deps: SkillImproveDeps): (current: () => boolean) => Promise<void> {
  const { capture, now } = deps;
  /** Suggestions that keep their proof are not read in full again before this time: the read goes over all loads of a skill. */
  const readAgainAt = new Map<string, number>();

  async function withdraw(rows: ImproveStore, made: MadeSuggestion[], current: () => boolean): Promise<void> {
    // By key only, for each pass: without a use that was judged again the proof stands.
    const judgedAgain = made.filter((m) => rows.replacedAny(m.named));
    if (!judgedAgain.length) return;
    const { skillId, teamId } = judgedAgain[0]!;
    const skills = await deps.skills(teamId);
    const { items } = await skills.core.listProposals({ team_id: teamId, skill_id: skillId, status: ["pending"] });
    const pending = items.find((p) => judgedAgain.some((m) => m.proposalId === p.proposal_id));
    const suggestion = judgedAgain.find((m) => m.proposalId === pending?.proposal_id);
    if (!pending || !suggestion) return;
    const { proposalId, named, userId } = suggestion;
    if (rows.correctedAny(named)) return;
    if (!(await deps.team(teamId, userId)).on) return;
    const head = await ownCopy(skills, teamId, userId, skillId);
    // Another end than this one takes a suggestion of an old version.
    if (!head || head.version !== pending.base_version || (readAgainAt.get(proposalId) ?? 0) > now() || !current()) return;

    const stamp = rows.ownerStamp(teamId, userId);
    const version = skillTextSha(head.content);
    const uses = (await usesByPerson({ capture, resolve: skills.resolve }, teamId, head.name, { kind: "core", skill_id: skillId }, userId)).filter((u) => u.version === version);
    const keep = () => void readAgainAt.set(proposalId, now() + WAIT_MS);
    const byLoad = new Map(uses.map((u) => [loadId({ ...u.stored.turn, itemKey: u.stored.load.itemKey }), u]));
    /** The sessions of the named uses that have no new answer: these keep their vote. */
    const votes = new Set<string>();
    for (const load of rows.loadsOf(named)) {
      const use = byLoad.get(loadId(load));
      // Asked also for a use of the list: its session can be deleted while the list is read. Without an answer is not lost
      // proof either: the judge gave up, or the task is not finished.
      if ((use && use.status !== "judged") || !capture.skillLoadsOfSession(userId, teamId, load.sessionId, [load]).some((l) => loadId({ ...l.turn, itemKey: l.load.itemKey }) === loadId(load))) votes.add(load.sessionId);
    }
    // A use that the judge can still take can turn out to have this problem. The state of its task is in no stamp, so it is
    // read here, after the last wait.
    if (rows.judgeable(uses.filter((u) => u.status === "waiting").map((u) => u.id)) || rows.ungrouped(uses.map((u) => u.id))) return keep();
    const sessionsOf = (groupId: number) => new Set([...votes, ...uses.filter((u) => u.status === "judged" && u.groupId === groupId).map((u) => u.sessionId)]).size;
    // From the judgements, not from the uses that can be read: the group of a deleted one counts too. The groups that the named
    // uses had count as well: other sessions can still show the problem when every named use lost it.
    const groups = new Set([...rows.groupsOf(named), ...rows.liveUses(named).flatMap((u) => u.groupId ?? [])]);
    const stands = votes.size >= START_SESSIONS || [...groups].some((g) => sessionsOf(g) >= START_SESSIONS);
    if (stands) return keep();
    // A judgement came in during the read: the next pass counts again. Nothing is awaited from here to the UPDATE.
    if (!current() || rows.ownerStamp(teamId, userId) !== stamp) return;
    // Null: somebody decided before, and the uses of that call stay seen.
    if ((await skills.core.withdrawProposal(proposalId, WITHDRAWN_REASON)) && current()) rows.markWithdrawn(skillId, proposalId);
  }

  return async (current) => {
    const rows = new ImproveStore(capture.connection());
    /** One copy that cannot be read does not hold the others. */
    const guarded = async (teamId: string, work: () => Promise<void>) => {
      if (!current()) return;
      try {
        await work();
      } catch (e) {
        deps.log.warn(`skill-author: a suggestion cannot be looked at team=${teamId}: ${failureReason(e)}`);
      }
    };
    for (const made of rows.suggestions()) await guarded(made[0]!.teamId, () => withdraw(rows, made, current));

    /** True while the copy of a row has a suggestion, by copy. */
    const waiting = new Map<string, boolean>();
    for (const { id, skillId, teamId } of rows.passedOver()) {
      await guarded(teamId, async () => {
        // A row of an older build names no copy: it waits again, and its step finds the copy.
        if (skillId !== null) {
          let open = waiting.get(skillId);
          if (open === undefined) waiting.set(skillId, (open = await waits(await deps.skills(teamId), teamId, skillId)));
          if (open) return;
        }
        if (current()) rows.wake(id, now());
      });
    }
  };
}

export function improveSkill(deps: SkillImproveDeps): (row: ImproveRow, runtime: JudgeRuntime, current: () => boolean) => Promise<void> {
  const { capture, now } = deps;

  /**
   * A reader of the correction and the cited items of uses, as the judge read them; a session that is gone gives none. Each
   * session is read once for a row, and only when a use of it is asked for.
   */
  function evidenceReader(search: SkillSuggestionStore, row: ImproveRow, team: Switch, current: () => boolean) {
    const texts = new Map<string, Map<string, string>>();
    const out = new Map<number, Evidence>();
    return async (uses: readonly UseDetail[]): Promise<Map<number, Evidence>> => {
      for (const use of uses) {
        let of = texts.get(use.sessionId);
        if (!of) {
          const span = search.turnSpan(row.userId, use.sessionId, row.teamId);
          let items: SessionItem[] = [];
          if (span) {
            // From the start of the search: a turn that no run was told of can still be cited.
            const since = search.firstStartedAt() ?? 0;
            const turns = (await capture.sessionTurns(row.userId, use.sessionId, since, span.last)).filter((t) => t.teamId === row.teamId);
            if (!current()) return new Map();
            items = (await itemsByTeam(capture, turns, () => !current(), since, async () => team))[0]?.items ?? [];
          }
          texts.set(use.sessionId, (of = new Map((await historyLinesAsync(items.map((i) => ({ ...i, id: i.key }) as SessionItem))).map((l) => [l.item.id, l.text]))));
        }
        const correction = use.correction ? of.get(use.correction) : undefined;
        // The load of a skill body is no line here, so it is left out: the skill is in the input.
        const cited = (JSON.parse(use.evidence ?? "[]") as CitedItem[]).flatMap((c) => of.get(c.key) ?? []);
        out.set(use.id, { ...(correction && { correction }), items: cited });
      }
      return out;
    };
  }

  /** A stop of Core between a suggestion and the end of its row leaves it with no row: the row takes it back. */
  async function takeBack(rows: ImproveStore, skills: TeamSkills, row: ImproveRow, skillId: string): Promise<boolean> {
    const own = rows.callOf(row.id);
    if (!own) return false;
    const taken = new Set(rows.callsOf(skillId, row.id).map((c) => c.proposalId));
    const { items } = await skills.core.listProposals({ team_id: row.teamId, skill_id: skillId, status: ["pending"] });
    const texts = new Map((await allVersions(skills, row.teamId, skillId)).map((v) => [v.version, v.content]));
    // Of the system, of no other row, and on the text of this call.
    const left = items.find((p) => p.created_by === "" && !taken.has(p.proposal_id)
      && (p.base_version === own.version || (texts.has(own.version) && texts.get(p.base_version) === texts.get(own.version))));
    if (left) rows.drop(row.id, "", { kind: left.change_summary[0], proposalId: left.proposal_id });
    return !!left;
  }

  /** The facts of the call for the problem that starts one now, or why the row ends without a call. */
  async function prepare(rows: ImproveStore, search: SkillSuggestionStore, row: ImproveRow, team: Switch, skills: TeamSkills, current: () => boolean) {
    const own = capture.skillLoadsOfSession(row.userId, row.teamId, row.sessionId, [row]).find(({ turn, load }) => loadId({ ...turn, itemKey: load.itemKey }) === loadId(row));
    if (!own) return undefined;
    const found = await skills.resolve(own);
    const skillId = (found.skill as { kind: string; skill_id?: string }).skill_id;
    if (found.skill.kind !== "core" || !skillId) return { end: "not_covered" } as Ended;
    const head = await ownCopy(skills, row.teamId, row.userId, skillId);
    // A use counts for one text of `SKILL.md`: the present one.
    const version = head && skillTextSha(head.content);
    if (!head || found.version !== version) return { end: "not_covered" } as Ended;
    // Before the suggestions and the calls of the skill are read: an answer after this refuses the claim.
    const stamp = rows.callsStamp(skillId, row.id);
    if (await waits(skills, row.teamId, skillId)) return { end: "open_suggestion", skillId } as Ended;

    const name = own.load.name.slice(own.load.name.indexOf(":") + 1);
    const onText = (await usesByPerson({ capture, resolve: skills.resolve }, row.teamId, name, found.skill, row.userId)).filter((u) => u.version === version);
    const mine = onText.filter((u) => u.status === "judged");
    const ids = mine.map((u) => u.id);
    // All of them: they come in the order in which they were made, and an old one can be rejected late.
    const decided = await allPages((pagination) => skills.core.listProposals({ team_id: row.teamId, skill_id: skillId, status: ["rejected"], pagination }));
    const calls = rows.callsOf(skillId, row.id);
    // A call was on this text when the version that it was made on has this text. A version can be cleaned up, so a use of the
    // call on this text shows it too: every use, also one that the judge has again.
    const texts = new Map(calls.length ? (await allVersions(skills, row.teamId, skillId)).map((v) => [v.version, skillTextSha(v.content)]) : []);
    const onLoads = new Set(onText.map((u) => loadId({ ...u.stored.turn, itemKey: u.stored.load.itemKey })));
    const seenLoads = new Map(rows.loadsOf(calls.flatMap((c) => c.uses.seen)).map((l) => [l.id, l]));
    const ofText = calls.filter((c) => texts.get(c.version) === version || c.uses.seen.some((id) => seenLoads.has(id) && onLoads.has(loadId(seenLoads.get(id)!))));
    /** The groups that have a problem on this text now. */
    const live = new Set(mine.filter((u) => u.problemText !== null).map((u) => u.groupId));
    // The rejections of this text, the newest first: the call that made the suggestion saw uses of it. `problem` holds the
    // groups of the rejected problem, and nothing when no group of it is left: then every problem counts as rejected.
    const rejections = decided
      .flatMap((p) => {
        const call = ofText.find((c) => c.proposalId === p.proposal_id);
        if (!call) return [];
        const problem = rows.problemOf(call.uses.seen);
        return [{ at: p.decided_at_ms, reason: p.decision_reason, problem: [...problem].some((g) => live.has(g)) ? problem : undefined }];
      })
      .sort((a, b) => b.at - a.at);
    const rejected = rejections[0];
    const since = rejected?.at ?? 0;
    const isOf = (groupId: number | null, problem: Set<number> | undefined) => !problem || (groupId !== null && problem.has(groupId));
    // The uses that only a withdrawn suggestion rests on count again. Once the owner rejected it, it is a rejected one.
    const rejectedIds = new Set(decided.map((p) => p.proposal_id));
    const holds = (c: (typeof calls)[number]) => c.reason !== "withdrawn" || rejectedIds.has(c.proposalId!);
    const seenBy = (of: typeof calls) => rows.sameUses(ids, of.flatMap((c) => c.uses.seen));
    const holding = calls.filter(holds);
    const seen = seenBy(holding);
    const everSeen = new Set([...seen, ...seenBy(calls.filter((c) => !holds(c)))]);
    /** The sessions that a call on this text saw, with each judgement of the call. */
    const called = new Set(ofText.filter(holds).flatMap((c) => c.uses.seen).flatMap((id) => seenLoads.get(id)?.sessionId ?? []));
    // A rejected problem counts only new judgements of sessions that no call saw, for as long as the text is this one.
    // Another problem counts its earlier uses too.
    const bad = mine.filter((u) => (u.problemText !== null || u.correction !== null) && !seen.has(u.id)
      && rejections.every((r) => !isOf(u.groupId, r.problem) || (u.judgedAt > r.at && !called.has(u.sessionId))));
    const read = evidenceReader(search, row, team, current);
    // Before the choice only the corrections are read: whether one has a text decides what can start a call.
    const evidence = await read(rows.details(bad.filter((u) => u.correction !== null).map((u) => u.id)));
    if (!current()) return undefined;

    // Until a call was made after a rejection, one correction alone starts nothing: it needs new judgements of 3 sessions
    // that no call saw, and for the rejected problem the 3 must be its own.
    const calledSince = !rejected || ofText.some((c) => c.at > since);
    const fresh = new Set(bad.filter((u) => u.judgedAt > since && !called.has(u.sessionId)).map((u) => u.sessionId)).size >= START_SESSIONS;
    const alone = (groupId: number | null) => calledSince || (fresh && !(rejected!.problem && isOf(groupId, rejected!.problem)));
    const corrected = (u: SkillUse) => evidence.get(u.id)?.correction !== undefined;
    const allowed = new Set(bad.map((u) => u.id));
    const chosen = countProblems(mine, (u) => allowed.has(u.id) && (u.problemText !== null || corrected(u)))
      .map((p) => ({ ...p, of: p.of!, corrected: p.of!.some(corrected) }))
      // A correction that any call saw starts nothing alone: else it is paid again without a new session.
      .filter((p) => p.sessions >= START_SESSIONS || (p.of.some((u) => corrected(u) && !everSeen.has(u.id)) && alone(p.groupId)))
      // The highest rate first; a correction goes first at the same rate, then the newest use.
      .sort((a, b) => b.rate - a.rate || Number(b.corrected) - Number(a.corrected) || Math.max(...b.of.map((u) => u.judgedAt)) - Math.max(...a.of.map((u) => u.judgedAt)))[0];
    if (!chosen) return { end: "not_yet" } as Ended;
    await read(rows.details(chosen.of.map((u) => u.id)));
    if (!current()) return undefined;

    // A use that the user corrected is no good use.
    const good = mine.filter((u) => u.follow === "full" && u.correction === null).sort((a, b) => b.judgedAt - a.judgedAt).slice(0, GOOD_USES);
    const facts: ImproveFacts = {
      skill: head.content,
      bad: rows.details(chosen.of.map((u) => u.id)).map((d) => ({
        id: d.id, at: d.at, session: d.sessionId, taskLabel: d.taskLabel, note: d.note,
        ...(d.problemStep !== null && { step: (JSON.parse(d.problemStep) as { line: string }).line }),
        ...(d.problemText !== null && { problem: d.problemText }),
        ...evidence.get(d.id)!,
      })),
      good: rows.details(good.map((u) => u.id)).sort((a, b) => b.at - a.at),
      ...(rejected?.reason && { rejection: rejected.reason }),
    };
    return { facts, skillId, head, stamp, good: good.map((u) => u.id), sessionOf: new Map(mine.map((u) => [u.id, u.sessionId])) };
  }

  async function improve(rows: ImproveStore, sources: SkillSuggestionStore, row: ImproveRow, runtime: JudgeRuntime, current: () => boolean, call: { claimed: boolean }): Promise<void> {
    // A fault of a source that answered again since was a fault of this row after all.
    if (row.faultAt !== null && (sources.answeredAt("author") ?? 0) > row.faultAt) {
      row.tries = rows.tried(row, row.reason, now(), now());
      if (row.tries >= MAX_TRIES) return;
    }
    const wait = (reason: string) => rows.hold(row.id, reason, now() + WAIT_MS);
    const switchOf = async () => {
      try {
        return await deps.team(row.teamId, row.userId);
      } catch (e) {
        if (!current()) return;
        wait("team_switch_unread");
        deps.log.warn(`skill-author: the switch of a team cannot be read team=${row.teamId}: ${failureReason(e)}`);
      }
    };
    const before = await switchOf();
    if (!before) return;

    let skills: TeamSkills;
    let made: Awaited<ReturnType<typeof prepare>>;
    try {
      skills = await deps.skills(row.teamId);
      made = await prepare(rows, sources, row, before, skills, current);
    } catch (e) {
      if (!current()) return;
      wait("skills_unread");
      deps.log.warn(`skill-author: the skills of a team cannot be read team=${row.teamId}: ${failureReason(e)}`);
      return;
    }
    if (!current()) return;
    if (!made) return wait("task_changed");
    if ("end" in made) {
      if (made.end === "open_suggestion" && (await takeBack(rows, skills, row, made.skillId))) return;
      return rows.drop(row.id, made.end, made.end === "open_suggestion" ? { skillId: made.skillId } : {});
    }

    // Directly before the call: the reads above can take long.
    const team = await switchOf();
    if (!team || !current()) return;
    if (!team.on) return wait("");
    const input = improveInput(made.facts);
    if (input === "skill_too_long") return rows.drop(row.id, input);
    // No change of a text that cannot be read passes the checks, so no call is paid for it.
    if ("fault" in readSyncedChange(made.head.content, made.head.content)) return rows.drop(row.id, "broken_file");
    if (!input.uses.length) return rows.drop(row.id, "input_too_long");

    const { source, model, level } = runtime;
    const by = { sourceName: source.source_name, model, promptVersion: IMPROVE_PROMPT.version, skillId: made.skillId, version: made.head.version, stamp: made.stamp };
    // Another call of the skill runs or has answered: the row is prepared again later, and then sees what it saw.
    if (!rows.claim(row.id, by, now())) return wait("skill_busy");
    call.claimed = true;
    const system = readFileSync(IMPROVE_PROMPT.file, "utf8");
    const started = now();
    let out: SourceAnswer | SourceCallError;
    try {
      out = await callSource({ source, model, level, system, user: input.user, maxOutputTokens: MAX_OUTPUT_TOKENS }, deps.fetch);
    } catch (e) {
      if (!(e instanceof SourceCallError)) throw e;
      out = e;
    }
    if (!(out instanceof SourceCallError)) {
      const { sessionOf, good } = made;
      // Every session whose text the call holds, so that its deletion reaches the record.
      const sent = [...input.uses.map((u) => u.id), ...good];
      deps.keep?.({
        createdAtMs: started, durationMs: now() - started, stage: "skill_author", model, teamId: row.teamId, userId: row.userId,
        system, prompt: input.user, answer: out.text, maxOutputTokens: MAX_OUTPUT_TOKENS, thinking: level,
        tokensIn: out.tokens.in, tokensOut: out.tokens.out, tokensThinking: out.tokens.thinking,
        sessions: [...new Set(sent.map((id) => sessionOf.get(id)!))].map((sessionId) => ({ userId: row.userId, sessionId })),
      });
    }
    // A cut answer is a fault with counts: it is paid for.
    const counts = Object.entries(out.tokens ?? {}).map(([name, count]) => ` tokens_${name}=${count}`).join("");
    deps.log.info(`skill-author: call model=${model} ms=${now() - started}${counts}${out instanceof SourceCallError ? ` fault=${out.kind}` : ""}`);
    // After a stop nothing is written: the next start counts the call as one try.
    if (!current()) return;
    if (out instanceof SourceCallError) return fault(rows, sources, row, runtime, out);
    sources.answered("author", now());
    const seen = input.uses.map((u) => u.id);
    rows.answered(row.id, { seen, named: [] }, now());

    // Again, directly before the suggestion: the copy and its suggestions can have changed during the call.
    const head = await ownCopy(skills, row.teamId, row.userId, made.skillId);
    if (!head) return rows.end(row.id, "not_covered");
    if (await waits(skills, row.teamId, made.skillId)) return rows.end(row.id, "open_suggestion");
    const versions = (await allVersions(skills, row.teamId, made.skillId)).map((v) => v.content);
    const answer = readImproveAnswer(out.text, input, { present: head.content, versions });
    if ("fault" in answer) return answer.fault === "unparseable" ? void rows.tried(row, answer.fault, now()) : rows.end(row.id, answer.fault);
    if (answer.result === "none") return rows.end(row.id, "no_common_cause", { kind: answer.kind });
    // Before the suggestion: after a stop of Core the row still says what the answer named.
    rows.answered(row.id, { seen, named: answer.uses }, now());
    let proposalId: string;
    try {
      ({ proposal_id: proposalId } = await skills.core.suggestForSyncedCopy({
        skill_id: made.skillId, team_id: row.teamId, base_version: head.version, content: answer.content, reason: answer.reason, kind: answer.kind,
      }));
    } catch (e) {
      if ((e as { code?: string }).code !== "SKILL_VERSION_STALE") throw e;
      return rows.end(row.id, "skill_changed");
    }
    rows.end(row.id, "", { kind: answer.kind, proposalId });
  }

  function fault(rows: ImproveStore, sources: SkillSuggestionStore, row: ImproveRow, runtime: JudgeRuntime, e: SourceCallError): void {
    const of = faultClass(e);
    if (of === "try") return void rows.tried(row, e.kind, now());
    const wait = pause(e.waitMs);
    sources.stopProvider("author", "skill_author", stopReason(e), now(), now() + wait, false, runtime.model);
    // Behind the other rows, so that they are asked first when the source is back.
    if (of === "down") rows.faulted(row.id, e.kind, now(), now() + wait);
    else rows.later(row.id, e.kind);
  }

  return async (due, runtime, current) => {
    const rows = new ImproveStore(capture.connection());
    // Read again: another worker can have taken or finished the row since it was picked.
    const row = rows.read(due.id);
    if (!row) return;
    const call = { claimed: false };
    try {
      await improve(rows, new SkillSuggestionStore(capture.connection()), row, runtime, current, call);
    } catch (e) {
      // A row that another worker holds is not counted here.
      if (!current() || (!call.claimed && rows.held(row.id))) return;
      const reason = failureReason(e);
      // An error of our own code is one try, so that one row cannot stand first in every pass and hold the others.
      rows.note(row.id, { sourceName: runtime.source.source_name, model: runtime.model });
      rows.tried(row, reason, now());
      deps.log.warn(`skill-author: a row failed team=${row.teamId} session=${row.sessionId}: ${reason}`);
    }
  };
}

/** Starts the step with the grouping, whose groups it reads. Without the grouping, or without its table, there is nothing to do. */
export function startSkillImprove(grouping: boolean, o: Omit<SkillJudgeOptions<ImproveRow>, "queue" | "stop" | "beforeRows"> & SkillImproveDeps): SkillJudgeWorker<ImproveRow> | null {
  if (!grouping) return null;
  if (!o.capture.mayKeep("skill_improvements")) {
    o.log.warn("skill-author: not started: the capture sessions file is off and the history file has no table of the suggestions");
    return null;
  }
  createImproveTable(o.capture.connection());
  const worker = new SkillJudgeWorker<ImproveRow>({ ...o, beforeRows: lookAgain(o), queue: new ImproveStore(o.capture.connection()), stop: "author" });
  worker.start();
  return worker;
}

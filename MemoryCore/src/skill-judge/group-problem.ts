/**
 * Puts one judged problem into its group: the known problems of its skill, at most one call, and what the answer or the fault
 * does to the link and to the source. No problem text, key or address goes into a stored reason or a log line.
 */

import { readFileSync } from "node:fs";
import type { ModelCallRecord } from "../core/report/llm-call-types.js";
import type { DeviceCaptureStore } from "../device-capture/store.js";
import { failureReason, pause } from "../skill-suggestions/model.js";
import { MAX_TRIES, SkillSuggestionStore } from "../skill-suggestions/store.js";
import type { SubscriptionFetch } from "../subscription-pool/providers/types.js";
import { createGroupTable, GroupStore, type LinkRow } from "./group-store.js";
import { knownProblems, type Resolve } from "./group-uses.js";
import { GROUP_PROMPT, groupInput, readGroupAnswer } from "./group.js";
import { faultClass, stopReason } from "./judge.js";
import { callSource, SourceCallError, type SourceAnswer } from "./source-call.js";
import { loadId } from "./store.js";
import { SkillJudgeWorker, type JudgeRuntime, type SkillJudgeOptions } from "./worker.js";

/** Output of one call, thinking included. */
const MAX_OUTPUT_TOKENS = 2_000;
/** A link that waits for its load, the skill store or the switch of its team is looked at again after this long. */
const WAIT_MS = 10 * 60_000;
/** No call was needed for the first problem of a skill. */
const NO_CALL = { sourceName: "", model: "", promptVersion: "" };

export interface SkillGroupDeps {
  capture: DeviceCaptureStore;
  team: (teamId: string, userId: string) => Promise<{ on: boolean; wasOn: (time: number) => boolean }>;
  /** A new finder of the stored skills of a team, so that nothing it read is kept past one link. */
  resolver: (teamId: string) => Promise<Resolve>;
  fetch?: SubscriptionFetch;
  now: () => number;
  log: { info(message: string): void; warn(message: string): void };
  /** Takes the input and the answer of a call that got one. It returns at once and does not throw. */
  keep?: (call: ModelCallRecord) => void;
}

export function groupProblem(deps: SkillGroupDeps): (link: LinkRow, runtime: JudgeRuntime, current: () => boolean) => Promise<void> {
  const { capture, now } = deps;

  async function group(links: GroupStore, search: SkillSuggestionStore, link: LinkRow, runtime: JudgeRuntime, current: () => boolean): Promise<void> {
    // A fault of a source that answered again since was a fault of this link after all.
    if (link.faultAt !== null && (search.answeredAt("group") ?? 0) > link.faultAt) {
      link.tries = links.tried(link, link.reason, now(), now());
      if (link.tries >= MAX_TRIES) return;
    }
    const wait = (reason: string) => links.later(link.id, reason, now() + WAIT_MS);

    const own = capture.skillLoadsOfSession(link.userId, link.teamId, link.sessionId, [link]).find(({ turn, load }) => loadId({ ...turn, itemKey: load.itemKey }) === loadId(link));
    if (!own) return wait("task_changed");
    const problem = { step: (JSON.parse(link.problemStep) as { line: string }).line, text: link.problemText };
    let known: Awaited<ReturnType<typeof knownProblems>>;
    try {
      const resolve = await deps.resolver(link.teamId);
      const { skill } = await resolve(own);
      const name = own.load.name.slice(own.load.name.indexOf(":") + 1);
      known = await knownProblems({ capture, resolve }, link.teamId, name, skill);
    } catch (e) {
      if (!current()) return;
      wait("skills_unread");
      deps.log.warn(`skill-group: the skills of a team cannot be read team=${link.teamId}: ${failureReason(e)}`);
      return;
    }

    // Directly before the write or the call: the reads above can take long.
    let on: boolean;
    try {
      on = (await deps.team(link.teamId, link.userId)).on;
    } catch (e) {
      if (!current()) return;
      wait("team_switch_unread");
      deps.log.warn(`skill-group: the switch of a team cannot be read team=${link.teamId}: ${failureReason(e)}`);
      return;
    }
    if (!current()) return;
    if (!on) return wait("");
    if (known.length === 0) return links.group(link.id, link.id, NO_CALL, now());

    const { source, model, level } = runtime;
    const by = { sourceName: source.source_name, model, promptVersion: GROUP_PROMPT.version };
    if (!links.claim(link.id, by, now())) return;
    const system = readFileSync(GROUP_PROMPT.file, "utf8");
    const user = groupInput(problem, known);
    const started = now();
    let out: SourceAnswer | SourceCallError;
    try {
      out = await callSource({ source, model, level, system, user, maxOutputTokens: MAX_OUTPUT_TOKENS }, deps.fetch);
    } catch (e) {
      if (!(e instanceof SourceCallError)) throw e;
      out = e;
    }
    if (!(out instanceof SourceCallError)) {
      deps.keep?.({
        createdAtMs: started, durationMs: now() - started, stage: "skill_group", model, teamId: link.teamId, userId: link.userId,
        system, prompt: user, answer: out.text, maxOutputTokens: MAX_OUTPUT_TOKENS, thinking: level,
        tokensIn: out.tokens.in, tokensOut: out.tokens.out, tokensThinking: out.tokens.thinking,
        sessions: [link, ...known].map(({ userId, sessionId }) => ({ userId, sessionId })),
      });
    }
    // A cut answer is a fault with counts: it is paid for.
    const counts = Object.entries(out.tokens ?? {}).map(([name, count]) => ` tokens_${name}=${count}`).join("");
    deps.log.info(`skill-group: call model=${model} ms=${now() - started}${counts}${out instanceof SourceCallError ? ` fault=${out.kind}` : ""}`);
    // After a stop nothing is written: the next start counts the call as one try.
    if (!current()) return;
    if (out instanceof SourceCallError) return fault(links, search, link, runtime, out);
    search.answered("group", now());
    const same = readGroupAnswer(out.text, known.length);
    if (same === undefined) return void links.tried(link, "unparseable", now());
    links.group(link.id, same === "new" ? link.id : known[same - 1]!.groupId, by, now());
  }

  function fault(links: GroupStore, search: SkillSuggestionStore, link: LinkRow, runtime: JudgeRuntime, e: SourceCallError): void {
    const of = faultClass(e);
    if (of === "try") return void links.tried(link, e.kind, now());
    const wait = pause(e.waitMs);
    search.stopProvider("group", "skill_group", stopReason(e), now(), now() + wait, false, runtime.model);
    // Behind the other links, so that they are asked first when the source is back.
    if (of === "down") links.faulted(link.id, e.kind, now(), now() + wait);
    else links.later(link.id, e.kind);
  }

  return async (due, runtime, current) => {
    const links = new GroupStore(capture.connection());
    // Read again: another worker can have taken or finished the link since it was picked.
    const link = links.read(due.id);
    if (!link) return;
    try {
      await group(links, new SkillSuggestionStore(capture.connection()), link, runtime, current);
    } catch (e) {
      if (!current()) return;
      const reason = failureReason(e);
      // An error of our own code is one try, so that one link cannot stand first in every pass and hold the others.
      links.note(link.id, { sourceName: runtime.source.source_name, model: runtime.model });
      links.tried(link, reason, now());
      deps.log.warn(`skill-group: a link failed team=${link.teamId} session=${link.sessionId}: ${reason}`);
    }
  };
}

/** Starts the grouping with the judge, whose answers it reads. Without the judge, or without its table, there is nothing to do. */
export function startSkillGroup(judging: boolean, o: Omit<SkillJudgeOptions<LinkRow>, "queue" | "stop">): SkillJudgeWorker<LinkRow> | null {
  if (!judging) return null;
  if (!o.capture.mayKeep("skill_problem_links")) {
    o.log.warn("skill-group: not started: the capture sessions file is off and the history file has no table of the problem links");
    return null;
  }
  createGroupTable(o.capture.connection());
  const worker = new SkillJudgeWorker<LinkRow>({ ...o, queue: new GroupStore(o.capture.connection()), stop: "group" });
  worker.start();
  return worker;
}

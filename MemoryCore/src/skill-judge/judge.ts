/**
 * Judges one waiting use: the content of its task as it is now, the packet, the one call, and what the answer or the fault
 * does to the row and to the source. No text of a session, key or address goes into a stored reason or a log line.
 */

import { readFileSync } from "node:fs";
import type { ModelCallRecord } from "../core/report/llm-call-types.js";
import type { LangfuseConnection } from "../device-capture/langfuse-client.js";
import type { CaptureRow, DeviceCaptureStore, TurnRecord } from "../device-capture/store.js";
import { failureReason, pause } from "../skill-suggestions/model.js";
import { MAX_TRIES, SkillSuggestionStore } from "../skill-suggestions/store.js";
import { countsFor, itemsByTeam, turnOfItem, type SessionItem } from "../skill-suggestions/worker.js";
import type { SubscriptionFetch } from "../subscription-pool/providers/types.js";
import { mask, maskSecrets } from "./mask.js";
import { cut } from "./packet.js";
import { parseAnswer, type Answer } from "./parse.js";
import { ACTIVE_PROMPT } from "./prompt.js";
import { callSource, SourceCallError, type SourceAnswer } from "./source-call.js";
import { JudgeStore, loadId, type CitedItem, type Judgement, type UseRow } from "./store.js";
import { buildUsePacket, type UsePacket } from "./use-packet.js";
import { loadsOfTask, taskDigest, taskItems } from "./uses.js";
import type { JudgeRuntime } from "./worker.js";

/** Output of one call, thinking included. */
const MAX_OUTPUT_TOKENS = 16_000;
/** A use that waits for its split or for the Langfuse of its team is looked at again after this long. */
const WAIT_MS = 10 * 60_000;
/** The first line of a broken step, as a page shows it. */
const STEP_LINE_LIMIT = 200;

/** `stop`: the source takes no call. `down`: the same, and a try once it answers again. `try`: a fault of this use. */
export function faultClass({ kind, status }: SourceCallError): "stop" | "down" | "try" {
  if (kind === "auth" || kind === "quota_exhausted" || kind === "rate_limit" || kind === "level_refused") return "stop";
  if (kind === "bad_request" && status === 404) return "stop";
  return kind === "timeout" || kind === "server_error" || kind === "overloaded" || kind === "network" ? "down" : "try";
}

/** What a stop of the source stores: the code of the fault, then its status. */
export const stopReason = ({ kind, status }: SourceCallError): string => `${kind}${status ? ` status=${status}` : ""}`;

export interface SkillJudgeDeps {
  capture: DeviceCaptureStore;
  team: (teamId: string, userId: string) => Promise<{ on: boolean; wasOn: (time: number) => boolean }>;
  /** The Langfuse of a team; null when the team has none that is on. */
  langfuse: (teamId: string) => Promise<LangfuseConnection | null>;
  rowsForTurn: (turn: TurnRecord) => Promise<CaptureRow[]>;
  fetch?: SubscriptionFetch;
  now: () => number;
  log: { warn(message: string): void };
  /** Takes the input and the answer of a call that got one. It returns at once and does not throw. */
  keep?: (call: ModelCallRecord) => void;
}

type Switch = Awaited<ReturnType<SkillJudgeDeps["team"]>>;

interface Content {
  /** The items of the session that count for the team of the use. */
  items: SessionItem[];
  /** The turn of each item, by the `turn` that the item holds. */
  turns: Map<string, TurnRecord>;
  ranges: [string, string][];
  digest: string;
  /** No split of the session is to come: the stored tasks are the ones of now. */
  covered: boolean;
  /** Whether a skill load of this turn can be of a task. */
  counts: (turn: { endedAt: number }) => boolean;
}

export function skillJudge(deps: SkillJudgeDeps): (use: UseRow, runtime: JudgeRuntime, current: () => boolean) => Promise<void> {
  const { capture, now } = deps;
  /**
   * The teams whose Langfuse did not answer or refused the keys, each until a time: it is not asked again before. Held in
   * memory, so that a start of Core asks each of them once more.
   */
  const leftAlone = new Map<string, { until: number; reason: string }>();

  /** The task of a use and its items now, built as the split built them; undefined when the task is not there. */
  async function contentOf(search: SkillSuggestionStore, use: UseRow, team: Switch, current: () => boolean): Promise<Content | undefined> {
    const span = search.turnSpan(use.userId, use.sessionId, use.teamId);
    const task = search.tasks(use.teamId, use.userId, use.sessionId).find((t) => t.taskId === use.taskId);
    if (!span || !task) return undefined;
    const first = (await capture.firstSessionTurnEndAsync(use.userId, use.sessionId, span.first)) ?? span.first;
    if (!current()) return undefined;
    const turns = (await capture.sessionTurns(use.userId, use.sessionId, first, span.last)).filter((t) => t.teamId === use.teamId);
    if (!current()) return undefined;
    const [found] = await itemsByTeam(capture, turns, () => !current(), first, async () => team);
    const items = found?.items ?? [];
    // Read after the items: a turn that arrived while they were read makes the session wait for a split.
    const covered = !!search.turnSpan(use.userId, use.sessionId, use.teamId)?.covered;
    const counts = (turn: { endedAt: number }) => countsFor(team.wasOn, first, turn.endedAt);
    return { items, turns: new Map(turns.map((t) => [turnOfItem(t), t])), ranges: task.itemRanges, digest: taskDigest(task.itemRanges, items), covered, counts };
  }

  async function judge(rows: JudgeStore, search: SkillSuggestionStore, use: UseRow, runtime: JudgeRuntime, current: () => boolean): Promise<void> {
    // A fault of a source that answered again since was a fault of this use after all.
    if (use.faultAt !== null && (search.answeredAt("judge") ?? 0) > use.faultAt) {
      use.tries = rows.tried(use, use.reason, now(), now());
      if (use.tries >= MAX_TRIES) return;
    }

    const wait = (reason: string) => rows.later(use, reason, now() + WAIT_MS);
    /** The switch now. One that cannot be read is no fault of the use: it waits, at no try. */
    const switchOf = async () => {
      try {
        return await deps.team(use.teamId, use.userId);
      } catch (e) {
        if (!current()) return;
        wait("team_switch_unread");
        deps.log.warn(`skill-judge: the switch of a team cannot be read team=${use.teamId}: ${failureReason(e)}`);
      }
    };
    // Read once for the content: what was on at a past time does not change, so a paid answer does not depend on a second read.
    const team = await switchOf();
    if (!team) return;
    const content = await contentOf(search, use, team, current);
    if (!current()) return;
    if (!content) return wait("task_changed");
    if (content.digest !== use.digest) {
      // A split that is still to come replaces the row; without one the task is judged as it is now.
      if (!content.covered) return wait("task_changed");
      if (!rows.redigest(use, content.digest)) return;
    }

    const loads = capture.skillLoadsOfSession(use.userId, use.teamId, use.sessionId);
    const own = loads.find(({ turn, load }) => loadId({ ...turn, itemKey: load.itemKey }) === loadId(use));
    if (!own) return wait("task_changed");
    const held = leftAlone.get(use.teamId);
    const asks = !held || held.until <= now();
    const made: UsePacket = await buildUsePacket({
      use: own,
      items: taskItems(content.ranges, content.items),
      // A load of a turn that is left out is in no task: its place would be in an earlier one.
      loads: loadsOfTask(content.ranges, content.items, loads.filter(({ turn }) => content.counts(turn))),
      rowsForTurn: deps.rowsForTurn,
      langfuse: asks ? await deps.langfuse(use.teamId) : null,
    });
    // The wait is of this use alone: another use of the team can have its rows, and must not stand behind this one.
    if (made.state === "wait") {
      if (!asks) return wait(held.reason);
      if (made.reason !== "langfuse_not_connected") leftAlone.set(use.teamId, { until: now() + WAIT_MS, reason: made.reason });
      return wait(made.reason);
    }

    /** The content that is judged can change while it is read or while a call runs: then nothing is stored. */
    const store = async (judgement: Judgement) => {
      // A split of the same content meanwhile gave the task a new id, and the row holds it.
      use.taskId = rows.taskOf(use.id) ?? use.taskId;
      const after = await contentOf(search, use, team, current);
      if (!current()) return;
      if (after?.digest !== use.digest) return wait("task_changed");
      rows.judged(use, judgement, now());
    };
    if (made.state === "unjudgeable") return store({ goal: "unknown", follow: "unknown", reason: made.reason });

    // The switch and the worker again: a packet can take long to build.
    if (!(await switchOf())?.on || !current()) return;
    const { source, model, level } = runtime;
    if (!rows.claim(use, { sourceName: source.source_name, model, thinking: level, promptVersion: ACTIVE_PROMPT.version }, now())) return;
    const system = readFileSync(ACTIVE_PROMPT.file, "utf8");
    // The second mask of the packet, directly before it leaves the machine.
    const user = mask(made.text);
    let out: SourceAnswer | SourceCallError;
    const started = now();
    // The one call for a use: the texts, the limit, the answer or fault, the model, the team, the user and the session are here.
    try {
      out = await callSource({ source, model, level, system, user, maxOutputTokens: MAX_OUTPUT_TOKENS }, deps.fetch);
    } catch (e) {
      if (!(e instanceof SourceCallError)) throw e;
      out = e;
    }
    if (!(out instanceof SourceCallError)) {
      deps.keep?.({
        createdAtMs: started, durationMs: now() - started, stage: "skill_judge", model, teamId: use.teamId, userId: use.userId,
        system, prompt: user, answer: out.text, maxOutputTokens: MAX_OUTPUT_TOKENS, thinking: level,
        tokensIn: out.tokens.in, tokensOut: out.tokens.out, tokensThinking: out.tokens.thinking,
        sessions: [{ userId: use.userId, sessionId: use.sessionId }],
      });
    }
    // After a stop nothing is written: the next start counts the call as one try.
    if (!current()) return;
    rows.addTokens(use.id, out.tokens);
    if (out instanceof SourceCallError) return fault(rows, search, use, runtime, out);
    search.answered("judge", now());
    const parsed = parseAnswer(out.text, { ...made.meta, id: String(use.id) });
    if ("error" in parsed) return void rows.tried(use, parsed.error, now());
    return store(stored(parsed.answer, made, content));
  }

  function fault(rows: JudgeStore, search: SkillSuggestionStore, use: UseRow, runtime: JudgeRuntime, e: SourceCallError): void {
    const of = faultClass(e);
    if (of === "try") return void rows.tried(use, e.kind, now());
    const wait = pause(e.waitMs);
    search.stopProvider("judge", "skill_judge", stopReason(e), now(), now() + wait, false, runtime.model);
    // Behind the other uses, so that they are asked first when the source is back.
    if (of === "down") rows.faulted(use, e.kind, now(), now() + wait);
    else rows.later(use, e.kind);
  }

  return async (use, runtime, current) => {
    const rows = new JudgeStore(capture.connection());
    try {
      await judge(rows, new SkillSuggestionStore(capture.connection()), use, runtime, current);
    } catch (e) {
      if (!current()) return;
      const reason = failureReason(e);
      // An error of our own code is one try, so that one row cannot stand first in every pass and hold the others.
      rows.note(use, { sourceName: runtime.source.source_name, model: runtime.model, thinking: runtime.level });
      rows.tried(use, reason, now());
      deps.log.warn(`skill-judge: a use failed team=${use.teamId} session=${use.sessionId}: ${reason}`);
    }
  };
}

/** The answer as it is stored: masked, each cited body as its load, and each cited item with the turn that holds it. */
function stored(answer: Answer, made: Extract<UsePacket, { state: "packet" }>, { items, turns }: Content): Judgement {
  const byKey = new Map(items.map((i) => [i.key, i]));
  const keyOf = (key: string) => made.loadOfBody[key] ?? key;
  const cited = answer.evidence.map(keyOf).flatMap((key): CitedItem[] => {
    const turn = turns.get(byKey.get(key)?.turn ?? "");
    return turn ? [{ key, deviceId: turn.deviceId, streamId: turn.streamId, turnId: turn.turnId }] : [];
  });
  const step = answer.problem?.step;
  const line = step ? new RegExp(`^\\[${step}\\] (.*)$`, "m").exec(made.text)?.[1] ?? "" : "";
  return {
    goal: answer.goal,
    follow: answer.follow,
    reason: answer.noEvidence ? "no_evidence" : "",
    note: maskSecrets(answer.note),
    ...(step && { problemStep: JSON.stringify({ id: step, line: cut(maskSecrets(line), STEP_LINE_LIMIT) }), problemText: maskSecrets(answer.problem!.text) }),
    ...(answer.correction && { correction: keyOf(answer.correction) }),
    evidence: JSON.stringify(cited),
  };
}

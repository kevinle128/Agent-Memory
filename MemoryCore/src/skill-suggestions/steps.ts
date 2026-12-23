/**
 * One run of a session: store the helpers it started and its root, split the history of each of its teams into tasks, and take
 * each task as far as it goes: size, summary, similar tasks, the check of each pair, its group, and the skill check of the
 * group. Each step writes its record before the next one starts, so a run that was cut off goes on from there.
 *
 * A step that has to wait for a provider stops its task only. The other tasks go on, that provider gets no further call in the
 * run, and the run ends as waiting.
 */

import { createHash } from "node:crypto";
import type { RunDecisionDeps } from "../core/decision/decision-runner.js";
import type { CatalogEntry } from "./catalog.js";
import { checkGroup } from "./check.js";
import { findSimilar, groupTask, judgeCandidates, namesSomething, PAIR_QUESTION, type Embedder } from "./compare.js";
import { judgeWith, type Judge } from "./judge.js";
import { failureReason, WaitError, type Model } from "./model.js";
import { childAgents } from "./parent-links.js";
import { NAME_PROMPT, SPLIT_PROMPT, SUMMARY_PROMPT } from "./prompts.js";
import { historyLines, runsOf, splitHistory, type Line, type Split } from "./split.js";
import { SAME_KIND, type NewTask, type SkillSuggestionStore, type StepRecord, type Task } from "./store.js";
import { summarizeTask } from "./summary.js";
import { MIN_MODEL_CALLS, modelCalls, type DueSession } from "./worker.js";

const FILTER = 2;
const SUMMARY = 3;
const SIMILAR = 4;
const JUDGE = 5;
const GROUP = 6;
const CHECK = 7;
/** A record with one of these is not written again by its own step. A `waiting` step is tried again. */
const SETTLED = new Set(["passed", "stopped", "failed"]);

const version = (prompt: string) => createHash("sha256").update(prompt).digest("hex").slice(0, 12);
const PAIR_VERSION = version(PAIR_QUESTION(0));

const key = (line: Line) => line.item.key;

export interface StepDeps {
  store: SkillSuggestionStore;
  model: () => Model;
  /** Null while no embedding provider is configured and on. */
  embedding: () => Promise<Embedder | null>;
  /** The decision provider: its settings, the audit of each answer, and the fetch it calls. */
  decision: RunDecisionDeps;
  /** Null when the skills of the team cannot be read. */
  catalog: (teamId: string) => Promise<CatalogEntry[] | null>;
  now: () => number;
}

/** The tasks of a split as they are stored: the lines of a task as runs of captured item keys, the parent by its position. */
function newTasks(split: Split, lines: readonly Line[], record: StepRecord): NewTask[] {
  const byId = new Map(lines.map((l) => [l.id, l]));
  // A split that was kept although it fails checks says which, on every task of it.
  const codes = [...new Set(split.errors.map((e) => e.code))];
  const reason = codes.length ? `check_errors:${codes.join(",")}` : "";
  return split.tasks.map((t, i) => {
    const parent = split.tasks.findIndex((other, j) => j !== i && other.label === t.parent);
    return {
      label: t.label,
      itemRanges: runsOf(t.ids).map(([a, b]) => [key(byId.get(a)!), key(byId.get(b)!)]),
      parent: t.parent && parent >= 0 ? parent : null,
      status: t.status,
      workKind: t.workKind,
      split: { ...record, reason },
    };
  });
}

/** The lines of a task: everything from the first to the last item of each of its runs. */
function linesOf(task: Task, lines: readonly Line[]): Line[] {
  const at = new Map(lines.map((l, i) => [key(l), i]));
  return task.itemRanges.flatMap(([a, b]) => lines.slice(at.get(a) ?? lines.length, (at.get(b) ?? -1) + 1));
}

/** One run of one session: the providers that asked it to wait, and the steps of its tasks. */
class Run {
  private readonly blocked = new Map<string, WaitError>();
  private readonly judge: Judge;
  private judgeModel = "";

  constructor(private readonly deps: StepDeps, private readonly session: DueSession) {
    const judge = judgeWith(deps.decision, (model) => (this.judgeModel = model));
    this.judge = (...args) => this.from("jev", () => judge(...args));
  }

  /** A provider that asked to wait is not called again in this run. */
  private async from<T>(provider: string, call: () => Promise<T>): Promise<T> {
    const held = this.blocked.get(provider);
    if (held) throw held;
    try {
      return await call();
    } catch (e) {
      if (e instanceof WaitError) this.blocked.set(e.provider, e);
      throw e;
    }
  }

  record(status: StepRecord["status"], reason: string, model = "", prompt = ""): StepRecord {
    return { status, reason, at: this.deps.now(), model, promptVersion: prompt && version(prompt) };
  }

  async task(teamId: string, taskId: string, lines: readonly Line[]): Promise<void> {
    const { store } = this.deps;
    const { session } = this;
    const read = () => store.tasks(teamId, session.userId, session.sessionId).find((t) => t.taskId === taskId);
    let task = read()!;
    const settled = (step: number) => SETTLED.has(task.steps.get(step)?.status ?? "");
    let step = FILTER;
    // What the record of a failure says about the call that failed.
    let by = { model: "", prompt: "" };
    try {
      const own = linesOf(task, lines);
      if (!task.steps.get(FILTER)) {
        const calls = modelCalls(own.map((l) => l.item));
        store.recordModelCalls(taskId, calls, calls >= MIN_MODEL_CALLS ? this.record("passed", "") : this.record("stopped", "too_few_model_calls"));
        task = read()!;
      }
      if (task.steps.get(FILTER)!.status !== "passed") return;

      step = SUMMARY;
      if (!settled(SUMMARY)) {
        const model = this.deps.model();
        by = { model: model.llm?.modelName ?? "", prompt: SUMMARY_PROMPT };
        const out = await this.from(model.provider, () => summarizeTask(model, own, session.current));
        if (!out || !session.current()) return;
        const named = out.names.length > 0;
        store.recordSummary(taskId, out.summary, out.tries, this.record(named ? "stopped" : "passed", named ? "internal_name" : "", by.model, by.prompt));
        task = read()!;
      }
      if (task.steps.get(SUMMARY)!.status !== "passed") return;

      step = SIMILAR;
      by = { model: "", prompt: "" };
      const ref = () => store.ref(taskId)!;
      if (!settled(SIMILAR)) {
        if (namesSomething(task)) {
          store.recordStep(taskId, SIMILAR, this.record("stopped", "internal_name"));
          return;
        }
        let model = "";
        const embedding = async () => {
          const embedder = await this.deps.embedding();
          model = embedder?.model ?? "";
          return embedder;
        };
        await this.from("embedding", () => findSimilar(store, embedding, ref(), (status, reason) => this.record(status, reason, model), session.current));
        if (!session.current()) return;
        task = read()!;
      }
      if (task.steps.get(SIMILAR)?.status !== "passed") return;

      // Asking and grouping look only at what has no answer yet, so a run that was cut off goes on where it stopped.
      step = JUDGE;
      by = { model: "", prompt: PAIR_QUESTION(0) };
      // A step that waited is settled here, also when other sessions answered its pairs and checked its group meanwhile.
      if (![JUDGE, GROUP, CHECK].every(settled)) {
        const pair = () => ({ ...this.record("passed", "", this.judgeModel), promptVersion: PAIR_VERSION });
        await judgeCandidates(store, this.judge, ref(), pair, session.current);
        if (!session.current()) return;
        // The step ends here even when no candidate is left to ask about.
        const yes = !!read()!.steps.get(JUDGE)?.data?.answers?.some((a) => a.probability >= SAME_KIND);
        store.recordStep(taskId, JUDGE, { ...pair(), status: yes ? "passed" : "stopped", reason: yes ? "" : "no_same_task" });
        if (!yes) return;

        step = GROUP;
        await groupTask(store, this.judge, ref(), pair, session.current, this.deps.now);
        if (!session.current()) return;
      }

      step = CHECK;
      by = { model: "", prompt: NAME_PROMPT };
      // A group is checked again while one of its tasks has no result: a task can join after the check.
      const group = store.groupOf(taskId);
      if (!group || store.members(group).every((m) => SETTLED.has(store.step(m.taskId, CHECK)?.status ?? ""))) return;
      const model = this.deps.model();
      by.model = model.llm?.modelName ?? "";
      const record = (status: "passed" | "stopped", reason: string) => this.record(status, reason, by.model, NAME_PROMPT);
      const deps = { store, model, judge: this.judge, catalog: this.deps.catalog, record };
      await this.from(model.provider, () => checkGroup(deps, group, teamId, session.current));
    } catch (e) {
      const status = session.lastTry && !(e instanceof WaitError) ? "failed" : "waiting";
      const model = step === JUDGE || step === GROUP ? this.judgeModel : by.model;
      if (session.current()) store.recordStep(taskId, step, this.record(status, failureReason(e), model, by.prompt));
      throw e;
    }
  }
}

export function skillSuggestionSteps(deps: StepDeps): (session: DueSession) => Promise<void> {
  const { store } = deps;
  return async (session) => {
    const { userId, sessionId } = session;
    const run = new Run(deps, session);
    for (const { teamId, items } of session.teams) store.storeLinks(session, teamId, childAgents(items), deps.now());
    store.setRoot(session, session.teams.map((t) => t.teamId), deps.now());

    const teams = session.teams.map(({ teamId, items }) => ({ teamId, lines: historyLines(items) }));
    // Every team is split before anything is stored: a run that is cut off here leaves the earlier tasks as they are.
    const splits: { teamId: string; tasks: NewTask[] }[] = [];
    for (const { teamId, lines } of teams) {
      if (!session.current()) return;
      if (!session.fresh && store.tasks(teamId, userId, sessionId).length) continue;
      const model = deps.model();
      const split = await splitHistory(model, lines, session.current);
      if (!split || !session.current()) return;
      splits.push({ teamId, tasks: newTasks(split, lines, run.record("passed", "", model.llm?.modelName ?? "", SPLIT_PROMPT)) });
    }
    if (splits.length && !store.storeSplits(session, splits, deps.now())) return;

    let wait: WaitError | undefined;
    for (const { teamId, lines } of teams) {
      for (const { taskId } of store.tasks(teamId, userId, sessionId)) {
        if (!session.current()) return;
        try {
          await run.task(teamId, taskId, lines);
        } catch (e) {
          if (!(e instanceof WaitError)) throw e;
          if (!wait || e.waitMs > wait.waitMs) wait = e;
        }
      }
    }
    if (wait) throw wait;
  };
}

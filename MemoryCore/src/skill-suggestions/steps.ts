/**
 * One run of a session: store the helpers it started and its root, split the history of each of its teams into tasks, and take
 * each task as far as it goes: size, summary, similar tasks, the check of each pair, its group, and the skill check of the
 * group. Each step writes its record before the next one starts, so a run that was cut off goes on from there.
 *
 * A step that has to wait for a provider stops its task only. The other tasks go on, that provider gets no further call until
 * its next test, and the run ends as waiting.
 */

import { createHash } from "node:crypto";
import type { RunDecisionDeps } from "../core/decision/decision-runner.js";
import type { StoredSkillLoad } from "../device-capture/store.js";
import { loadId } from "../skill-judge/store.js";
import { usesOfTasks } from "../skill-judge/uses.js";
import type { CatalogEntry } from "./catalog.js";
import { checkGroup } from "./check.js";
import { embed, findSimilar, groupTask, judgeCandidates, namesSomething, PAIR_QUESTION, type Embedder } from "./compare.js";
import { judgeWith, textJudge, type Judge } from "./judge.js";
import { ask, CallError, failureReason, providerGuard, WaitError, type Guard, type Model, type Provider } from "./model.js";
import { childAgents } from "./parent-links.js";
import { NAME_PROMPT, PAIR_PROMPT, SUMMARY_PROMPT } from "./prompts.js";
import { historyLines, runsOf, splitHistory, splitPrompt, type Line, type Split } from "./split.js";
import { SAME_KIND, type NewTask, type SkillSuggestionStore, type StepRecord, type Task } from "./store.js";
import { summarizeTask } from "./summary.js";
import { countsFor, MIN_MODEL_CALLS, modelCalls, type DueSession } from "./worker.js";

const FILTER = 2;
const SUMMARY = 3;
const SIMILAR = 4;
const JUDGE = 5;
const GROUP = 6;
const CHECK = 7;
/** A record with one of these is not written again by its own step. A `waiting` step is tried again. */
const SETTLED = new Set(["passed", "stopped", "failed"]);

const version = (prompt: string) => createHash("sha256").update(prompt).digest("hex").slice(0, 12);
/** What the version of a pair answer covers: the question, and the prompt that a text model answers it with. */
const PAIR_TEXT = PAIR_QUESTION(0) + PAIR_PROMPT;
const PAIR_VERSION = version(PAIR_TEXT);

const key = (line: Line) => line.item.key;
/** The item keys and the text of a history: a split is kept for this history only. */
const digestOf = (lines: readonly Line[]) => createHash("sha256").update(JSON.stringify(lines.map((l) => [key(l), l.text]))).digest("hex");

export interface StepDeps {
  store: SkillSuggestionStore;
  /** The model that splits, summarises and names; its setting is read for each call. */
  model: () => Model | Promise<Model>;
  /** Null while no embedding provider is configured and on. */
  embedding: () => Promise<Embedder | null>;
  /** What answers the pair question: JEV, or a model of a model source. Its setting is read for each call. */
  pairModel: () => Model | "jev" | Promise<Model | "jev">;
  /** JEV: its settings, the audit of each answer, and the fetch it calls. */
  decision: RunDecisionDeps;
  /** Null when the skills of the team cannot be read. */
  catalog: (teamId: string) => Promise<CatalogEntry[] | null>;
  /** The switch of a team for the judge: `on` now, and whether it was on at a time. */
  team: (teamId: string, userId: string) => Promise<{ on: boolean; wasOn: (time: number) => boolean }>;
  /** The stored skill loads of one session of one team. */
  loads: (userId: string, teamId: string, sessionId: string) => StoredSkillLoad[];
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

/** The models that the calls of now go to. A name that cannot be read is null: it counts as not changed. */
export async function currentModels(deps: Pick<StepDeps, "model" | "pairModel" | "embedding" | "decision">): Promise<Record<Provider, string | null>> {
  const name = async (read: () => Promise<string | undefined>) => read().then((n) => n || null, () => null);
  return {
    model: await name(async () => {
      const model = await deps.model();
      return model.choice ?? model.llm?.modelName;
    }),
    pair: await name(async () => {
      const chosen = await deps.pairModel();
      return chosen === "jev" ? (await deps.decision.loadConfig())?.model : (chosen.choice ?? chosen.llm?.modelName);
    }),
    embedding: await name(async () => (await deps.embedding())?.model),
  };
}

/**
 * The team of the work went off, or its switch cannot be read: its work stops. It is no wait and no fault, so it costs no try,
 * stops no provider and writes no record.
 */
class TeamLeft extends Error {}

/** One run of one session: the guard of its calls, and the steps of its tasks. */
class Run {
  private readonly guard: Guard;
  private readonly judge: Judge;
  private judgeModel = "";
  teamId = "";
  /** The teams whose work this run stopped. */
  readonly left = new Set<string>();
  private readonly kept = () => void this.deps.store.progress(this.session, this.teamId);

  constructor(private readonly deps: StepDeps, private readonly session: DueSession) {
    const asked = (model: string) => void (this.judgeModel = model);
    const jev = judgeWith(deps.decision, asked);
    // The model of a test call is not the model of a step.
    const ping = judgeWith(deps.decision, () => {});
    const guard = providerGuard({
      store: deps.store,
      session,
      teamId: () => this.teamId,
      now: deps.now,
      test: {
        model: async () => ask(await deps.model(), "test", { prompt: "answer OK", timeoutMs: 45_000 }),
        pair: async () => {
          const chosen = await deps.pairModel();
          return chosen === "jev"
            ? ping("skill-suggestion-test/v1", { text: "OK" }, [{ id: "test", instructions: "Is 2 greater than 1?", evidence: {} }])
            : ask(chosen, "test", { prompt: "answer OK", timeoutMs: 45_000 });
        },
        embedding: () => embed(deps.embedding, ["ok"]),
      },
    });
    // Read before the guard, which can make a test call first, and again directly before the call.
    this.guard = async (step, call) => {
      await this.stillOn();
      return guard(step, async () => {
        await this.stillOn();
        return call();
      });
    };
    // One read of the choice for each call: its answers, their limit and the name of the model cannot be of two settings.
    this.judge = (...args) => this.guard("judge", async () => {
      const chosen = await deps.pairModel();
      return chosen === "jev" ? jev(...args) : textJudge({ ...chosen, owner: this.owner() }, asked)(...args);
    });
  }

  private async stillOn(): Promise<void> {
    const { teamId } = this;
    let on = false;
    let fault: unknown;
    try {
      on = (await this.deps.team(teamId, this.session.userId)).on;
    } catch (e) {
      fault = e;
    }
    if (on) return;
    this.leave(teamId, fault);
    throw new TeamLeft();
  }

  leave(teamId: string, fault?: unknown): void {
    this.left.add(teamId);
    this.session.leaveOut(teamId, fault);
  }

  /** Whose session and team the calls of now are for. */
  private owner(): NonNullable<Model["owner"]> {
    const { userId, sessionId } = this.session;
    return { userId, sessionId, llmCall: { teamId: this.teamId } };
  }

  /** The model for the calls of the team whose work the run does now. */
  async model(): Promise<Model> {
    return { ...(await this.deps.model()), guard: this.guard, owner: this.owner() };
  }

  record(status: StepRecord["status"], reason: string, model = "", prompt = ""): StepRecord {
    return { status, reason, at: this.deps.now(), model, promptVersion: prompt && version(prompt) };
  }

  async task(teamId: string, taskId: string, lines: readonly Line[]): Promise<void> {
    const { store } = this.deps;
    const { session } = this;
    this.teamId = teamId;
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
        const model = await this.model();
        by = { model: model.llm?.modelName ?? "", prompt: SUMMARY_PROMPT };
        const out = await summarizeTask(model, own, session.current);
        if (!out || !session.current()) return;
        const named = out.names.length > 0;
        store.recordSummary(taskId, out.summary, out.tries, this.record(named ? "stopped" : "passed", named ? "internal_name" : "", by.model, by.prompt));
        this.kept();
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
        const call = (texts: string[]) => this.guard("embed", () => embed(this.deps.embedding, texts));
        await findSimilar(store, call, ref(), (status, reason, model) => this.record(status, reason, model), session.current);
        if (!session.current()) return;
        this.kept();
        task = read()!;
      }
      if (task.steps.get(SIMILAR)?.status !== "passed") return;

      // Asking and grouping look only at what has no answer yet, so a run that was cut off goes on where it stopped.
      step = JUDGE;
      by = { model: "", prompt: PAIR_TEXT };
      // A step that waited is settled here, also when other sessions answered its pairs and checked its group meanwhile.
      if (![JUDGE, GROUP, CHECK].every(settled)) {
        const pair = (model = this.judgeModel) => ({ ...this.record("passed", "", model), promptVersion: PAIR_VERSION });
        await judgeCandidates(store, this.judge, ref(), pair, session.current, this.kept);
        if (!session.current()) return;
        // The step ends here even when no candidate is left to ask about.
        const yes = !!read()!.steps.get(JUDGE)?.data?.answers?.some((a) => a.probability >= SAME_KIND);
        store.recordStep(taskId, JUDGE, { ...pair(), status: yes ? "passed" : "stopped", reason: yes ? "" : "no_same_task" });
        if (!yes) return;

        step = GROUP;
        await groupTask(store, this.judge, ref(), pair, session.current, this.deps.now, this.kept);
        if (!session.current()) return;
      }

      step = CHECK;
      by = { model: "", prompt: NAME_PROMPT };
      // A group is checked again while one of its tasks has no result: a task can join after the check.
      const group = store.groupOf(taskId);
      if (!group || store.members(group).every((m) => SETTLED.has(store.step(m.taskId, CHECK)?.status ?? ""))) return;
      const model = await this.model();
      by.model = model.llm?.modelName ?? "";
      const record = (status: "passed" | "stopped" | "waiting", reason: string) => this.record(status, reason, by.model, NAME_PROMPT);
      const deps = { store, model, judge: this.judge, catalog: this.deps.catalog, record, taskId, kept: this.kept };
      await checkGroup(deps, group, teamId, session.current);
    } catch (e) {
      if (e instanceof TeamLeft) throw e;
      const ends = !(e instanceof WaitError) && ((e instanceof CallError && e.final) || session.lastTry());
      const status = ends ? "failed" : "waiting";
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
      const splitBefore = !session.fresh && store.taskCount(teamId, userId, sessionId) > 0;
      const prompt = splitPrompt();
      const splitVersion = version(prompt);
      const work = store.openWork(session, teamId, digestOf(lines), splitVersion, splitBefore);
      if (work.stored) continue;
      run.teamId = teamId;
      try {
        const model = await run.model();
        const split = await splitHistory(model, lines, session.current, {
          get: (index) => work.windows[index] ?? undefined,
          put: (index, window) => store.keepWindow(session, teamId, splitVersion, index, window),
        });
        if (!split || !session.current()) return;
        splits.push({ teamId, tasks: newTasks(split, lines, run.record("passed", "", model.llm?.modelName ?? "", prompt)) });
      } catch (e) {
        if (!(e instanceof TeamLeft)) throw e;
      }
    }
    // Each switch for itself: the split of a team that is off or cannot be read is not stored, and its answers stay.
    const switches = await Promise.all(splits.map(({ teamId }) => deps.team(teamId, userId).catch((e: unknown) => void run.leave(teamId, e))));
    if (!session.current()) return;
    // No await from here to the write: the rows that are read are the ones that are replaced.
    const judged = splits.flatMap((split, i) => {
      const team = switches[i];
      if (!team) return [];
      if (!team.on) {
        run.leave(split.teamId);
        return [];
      }
      const rowed = store.rowedLoads({ teamId: split.teamId, userId, sessionId });
      const counts = ({ turn, load }: StoredSkillLoad) =>
        rowed.has(loadId({ ...turn, itemKey: load.itemKey })) || countsFor(team.wasOn, session.began, turn.endedAt);
      const items = session.teams.find((t) => t.teamId === split.teamId)!.items;
      const uses = usesOfTasks(split.tasks.map((t) => t.itemRanges), items, deps.loads(userId, split.teamId, sessionId), counts);
      return [{ teamId: split.teamId, tasks: split.tasks.map((t, j) => ({ ...t, uses: uses[j]! })), on: true }];
    });
    if ((judged.length || session.fresh) && !store.storeSplits(session, judged, deps.now())) return;

    let wait: WaitError | undefined;
    for (const { teamId, lines } of teams) {
      for (const { taskId } of store.tasks(teamId, userId, sessionId)) {
        if (run.left.has(teamId)) break;
        if (!session.current()) return;
        try {
          await run.task(teamId, taskId, lines);
        } catch (e) {
          if (e instanceof TeamLeft) continue;
          if (!(e instanceof WaitError)) throw e;
          if (!wait || e.waitMs > wait.waitMs) wait = e;
        }
      }
    }
    if (wait) throw wait;
  };
}

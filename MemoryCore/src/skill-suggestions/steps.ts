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
import type { StoredSkillLoad, TurnKey } from "../device-capture/store.js";
import { loadId } from "../skill-judge/store.js";
import { usesOfTasks } from "../skill-judge/uses.js";
import type { CatalogEntry } from "./catalog.js";
import { checkGroup } from "./check.js";
import { embed, findSimilar, groupTask, judgeCandidates, namesSomething, PAIR_QUESTION, type Embedder } from "./compare.js";
import { judgeWith, textJudge, type Judge } from "./judge.js";
import { ask, CallError, failureReason, providerGuard, WaitError, type Guard, type Model, type Provider } from "./model.js";
import { childAgents } from "./parent-links.js";
import { NAME_PROMPT, PAIR_PROMPT, SUMMARY_PROMPT } from "./prompts.js";
import { nextPass } from "./next-pass.js";
import { historyLinesAsync, MAX_ITEMS, splitHistory, splitPrompt, type Line, type PartTask, type Split, yieldToCore } from "./split.js";
import { SAME_KIND, type SkillSuggestionStore, type StepRecord, type Task, type TaskWrite, type TeamSplit } from "./store.js";
import { summarizeTask } from "./summary.js";
import { countsFor, MIN_MODEL_CALLS, modelCalls, type DueSession, type TurnItem } from "./worker.js";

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
export async function digestOf(lines: readonly Line[], now: () => number = () => performance.now()): Promise<string> {
  const hash = createHash("sha256");
  const pause = yieldToCore(now);
  hash.update("[");
  for (const [i, line] of lines.entries()) {
    if (i) hash.update(",");
    hash.update(JSON.stringify([key(line), line.text]));
    await pause();
  }
  return hash.update("]").digest("hex");
}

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
  loads: (userId: string, teamId: string, sessionId: string, turns: readonly TurnKey[]) => StoredSkillLoad[];
  now: () => number;
}

/** A split of the new lines of one team, with the tasks that it was shown. */
interface PartSplit {
  teamId: string;
  items: readonly TurnItem[];
  lines: readonly Line[];
  tables: PartTables;
  read: TeamSplit["read"];
  known: readonly Task[];
  split: Split;
  record: StepRecord;
  /** The items of the team over the turns of the tasks that need them; empty when none does. */
  span: readonly TurnItem[];
}

interface PartTables {
  lineAt: ReadonlyMap<string, number>;
  apart: ReadonlySet<unknown>;
}

function partTables(lines: readonly Line[], items: readonly TurnItem[]): PartTables {
  const lineAt = new Map<string, number>();
  const withLine = new Set<unknown>();
  for (const [i, line] of lines.entries()) {
    lineAt.set(line.id, i);
    withLine.add(line.item);
  }
  const apart = new Set<unknown>();
  let passed = false;
  for (const item of items) {
    passed ||= !!item.apart;
    if (!withLine.has(item)) continue;
    if (passed) apart.add(item);
    passed = false;
  }
  return { lineAt, apart };
}

/** The lines of each new task as runs. A run ends where a line that was read before lies, so that it takes no other line in. */
function newRuns(ids: readonly string[], lines: readonly Line[], { lineAt, apart }: PartTables): [string, string][] {
  const runs: Line[][] = [];
  for (const id of ids) {
    const i = lineAt.get(id)!;
    const run = runs.at(-1);
    if (run && lineAt.get(run.at(-1)!.id) === i - 1 && !apart.has(lines[i]!.item)) run.push(lines[i]!);
    else runs.push([lines[i]!]);
  }
  return runs.map((run) => [key(run[0]!), key(run.at(-1)!)]);
}

// The lines of a part are built from its items, which know when their turns ended.
const endsOf = (t: PartTask, lines: readonly Line[], lineAt: ReadonlyMap<string, number>) => t.ids.map((id) => (lines[lineAt.get(id)!]!.item as TurnItem).endedAt);

/** A task that is finished now and was not, or whose content the user spoke about: its skill uses are looked at. */
const judgedNow = (t: PartTask, known: readonly Task[]) => t.status === "done" && (t.known === null || known[t.known]!.status !== "done" || t.byUser);

/** The turn ends from which the items of the tasks of a split are needed; null when no task needs more than its new lines. */
function spanOf({ split, known, lines, tables }: PartSplit): { from: number | null } | null {
  let from: number | null = Number.MAX_SAFE_INTEGER;
  let needed = false;
  for (const t of split.tasks) {
    const old = t.known === null ? undefined : known[t.known]!;
    const ends = endsOf(t, lines, tables.lineAt);
    // New lines that end no later than the task can lie inside one of its runs.
    const inside = !!old && (old.lastAt === null || ends.some((end) => end <= old.lastAt!));
    if (!inside && !judgedNow(t, known)) continue;
    needed = true;
    if (old && old.firstAt === null) from = null;
    else if (from !== null) from = Math.min(from, old?.firstAt ?? from, ...ends);
  }
  return needed ? { from } : null;
}

/** The tasks of a split as they are stored: the runs they had and the new ones, the parent by its place or its id. */
function taskWrites({ split, known, lines, tables, items, span, record }: PartSplit, rows: ReadonlyMap<string, Task>): TaskWrite[] {
  const at = new Map(span.map((item, i) => [item.key, i]));
  // A split that was kept although it fails checks says which, on every task of it.
  const codes = [...new Set(split.errors.map((e) => e.code))];
  const reason = codes.length ? `check_errors:${codes.join(",")}` : "";
  return split.tasks.map((t) => {
    const old = t.known === null ? undefined : rows.get(known[t.known]!.taskId)!;
    const inside = ([a, b]: [string, string]) => old!.itemRanges.some(([x, y]) => at.get(x)! <= at.get(a)! && at.get(b)! <= at.get(y)!);
    const runs = newRuns(t.ids, lines, tables);
    const ends = endsOf(t, lines, tables.lineAt);
    // A place in two tasks goes to the later task, as the skill uses do.
    const itemRanges = old ? [...old.itemRanges, ...runs.filter((run) => !inside(run))] : runs;
    // The times of a task of an earlier version are not known, and stay so.
    const unknown = !!old && old.firstAt === null;
    return {
      taskId: old?.taskId ?? null,
      label: old?.label ?? t.label,
      itemRanges,
      parent: !t.parent ? null : "part" in t.parent ? t.parent.part : known[t.parent.known]!.taskId,
      status: t.status,
      workKind: t.workKind,
      byUser: t.byUser,
      firstAt: unknown ? null : Math.min(old?.firstAt ?? Number.MAX_SAFE_INTEGER, ...ends),
      lastAt: unknown ? null : Math.max(old?.lastAt ?? 0, ...ends),
      split: { ...record, reason },
    };
  });
}

/** The lines of a task: everything from the first to the last item of each of its runs. */
function linesOf(task: Task, lines: readonly Line[], lineAt: ReadonlyMap<string, number>): Line[] {
  return task.itemRanges.flatMap(([a, b]) => lines.slice(lineAt.get(a) ?? lines.length, (lineAt.get(b) ?? -1) + 1));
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

  async task(teamId: string, taskId: string, lines: readonly Line[], lineAt: ReadonlyMap<string, number>): Promise<void> {
    const { store } = this.deps;
    const { session } = this;
    this.teamId = teamId;
    const read = () => store.task(taskId);
    let task = read()!;
    const settled = (step: number) => SETTLED.has(task.steps.get(step)?.status ?? "");
    let step = FILTER;
    // What the record of a failure says about the call that failed.
    let by = { model: "", prompt: "" };
    try {
      const own = linesOf(task, lines, lineAt);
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

/** A step up to the summary needs the lines of its task; the steps after it read the summary. */
const needsLines = (t: Task) => !t.steps.has(FILTER) || (t.steps.get(FILTER)!.status === "passed" && !SETTLED.has(t.steps.get(SUMMARY)?.status ?? ""));

export function skillSuggestionSteps(deps: StepDeps): (session: DueSession) => Promise<void> {
  const { store } = deps;
  return async (session) => {
    const { userId, sessionId } = session;
    const run = new Run(deps, session);
    for (const { teamId, items } of session.teams) store.storeLinks(session, teamId, childAgents(items), deps.now());
    store.setRoot(session, session.teams.map((t) => t.teamId), deps.now());

    // Every team is split before anything is stored: a run that is cut off here leaves the tasks as they are.
    const splits: PartSplit[] = [];
    for (const { teamId, items, read } of session.teams) {
      if (!session.current()) return;
      const lines = await historyLinesAsync(items);
      if (!session.current()) return;
      const part = {
        teamId, items, lines, tables: partTables(lines, items), read, known: [], split: { tasks: [], errors: [] }, record: run.record("passed", ""), span: [],
      };
      if (!lines.length) {
        // New items with no line are read with nothing to split.
        if (read.length) splits.push(part);
        continue;
      }
      const known = store.tasks(teamId, userId, sessionId);
      const prompt = splitPrompt();
      // A kept answer is of one window: with another window size it is of other lines.
      const splitVersion = version(`${MAX_ITEMS}\n${prompt}`);
      const digest = await digestOf(lines);
      if (!session.current()) return;
      const work = store.openWork(session, teamId, digest, splitVersion);
      if (work.stored) continue;
      run.teamId = teamId;
      try {
        const model = await run.model();
        const split = await splitHistory(model, lines, session.current, {
          get: (index) => work.windows[index] ?? undefined,
          put: (index, window) => store.keepWindow(session, teamId, splitVersion, index, window),
        }, {
          known: known.map((t) => ({ label: t.label, workKind: t.workKind, status: t.status === "done" ? "done" : "ongoing", lastAt: t.lastAt ?? session.partEnd })),
          now: session.partEnd,
        });
        if (!split || !session.current()) return;
        splits.push({ ...part, known, split, record: run.record("passed", "", model.llm?.modelName ?? "", prompt) });
      } catch (e) {
        if (!(e instanceof TeamLeft)) throw e;
      }
    }
    for (const part of splits) {
      const span = spanOf(part);
      if (span) part.span = await session.itemsBetween(part.teamId, span.from, session.partEnd);
    }
    if (splits.length) {
      // One waiting session goes on in each pass, so Core can answer between two stores while this SQLite switch read has no real wait.
      await nextPass();
    }
    // Each switch for itself: the split of a team that is off or cannot be read is not stored, and its answers stay.
    const switches = await Promise.all(splits.map(({ teamId }) => deps.team(teamId, userId).catch((e: unknown) => void run.leave(teamId, e))));
    if (!session.current()) return;
    // No await from here to the write: the rows that are read are the ones that are written.
    const stored = splits.flatMap((part, i): TeamSplit[] => {
      const team = switches[i];
      if (!team) return [];
      if (!team.on) {
        run.leave(part.teamId);
        return [];
      }
      const { teamId, read, span, split, known } = part;
      const rows = new Map(store.tasks(teamId, userId, sessionId).map((t) => [t.taskId, t]));
      const tasks = taskWrites(part, rows);
      const rowed = store.rowedLoads({ teamId, userId, sessionId });
      // The skill body of a turn that this run does not read would take its place after the last item, in the last task.
      const counts = ({ turn, load }: StoredSkillLoad) =>
        turn.endedAt <= session.partEnd && (rowed.has(loadId({ ...turn, itemKey: load.itemKey })) || countsFor(team.wasOn, session.since, turn.endedAt));
      const judged = tasks.filter((_, j) => judgedNow(split.tasks[j]!, known));
      const turns = new Map<string, TurnKey>();
      const addTurn = (turn: TurnKey) => turns.set(`${turn.deviceId}\u0000${turn.streamId}\u0000${turn.turnId}`, turn);
      part.read.forEach(addTurn);
      for (const item of span) {
        const stream = item.key.slice(0, -(item.id.length + 1));
        const deviceAt = stream.indexOf("/");
        const at = item.turn.lastIndexOf("@");
        addTurn({ deviceId: stream.slice(0, deviceAt), streamId: stream.slice(deviceAt + 1), turnId: item.turn.slice(stream.length + 1, at) });
      }
      for (const id of rowed) {
        const [deviceId, streamId, turnId] = JSON.parse(id) as [string, string, string, string];
        addTurn({ deviceId, streamId, turnId });
      }
      const uses = usesOfTasks(judged.map((t) => t.itemRanges), span, judged.length ? deps.loads(userId, teamId, sessionId, [...turns.values()]) : [], counts);
      judged.forEach((t, j) => (t.uses = uses[j]!));
      return [{ teamId, tasks, read, on: true }];
    });
    if (stored.length && !store.storeSplits(session, stored, deps.now())) return;
    if (session.splitOnly) return;

    let wait: WaitError | undefined;
    for (const { teamId } of session.teams) {
      // Only a finished task goes past its split.
      const open = store.openTasks(teamId, userId, sessionId);
      const reading = open.filter(needsLines);
      const from = reading.some((t) => t.firstAt === null) ? null : Math.min(...reading.map((t) => t.firstAt!));
      const to = reading.some((t) => t.lastAt === null) ? session.partEnd : Math.max(...reading.map((t) => t.lastAt!));
      const lines = reading.length ? await historyLinesAsync(await session.itemsBetween(teamId, from, to)) : [];
      const lineAt = new Map<string, number>();
      for (const [i, line] of lines.entries()) lineAt.set(key(line), i);
      for (const { taskId } of open) {
        if (run.left.has(teamId)) break;
        if (!session.current()) return;
        try {
          await run.task(teamId, taskId, lines, lineAt);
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

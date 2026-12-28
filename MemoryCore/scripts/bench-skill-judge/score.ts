/** Compares two key runs and scores runs against the fixed key, question by question. Code only: no model call. */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SafeError } from "./inventory.js";
import { jevAnswer } from "./jev.js";
import type { Manifest, PacketMeta } from "./packet.js";
import { FOLLOWS, GOALS, parseAnswer, type Answer, type Follow, type Goal } from "./parse.js";
import { otherIteration, type CaseRow, type RunFile, type Tokens } from "./run.js";

export interface KeyCase {
  goal: Goal;
  follow: Follow;
  /** The accepted broken steps, when follow is broken: one value or a set. */
  problem: string | string[];
}

/** API list prices in dollars for one million tokens. */
export interface Rates {
  input: number;
  cachedInput?: number;
  /** For a token written to the cache, when the run reports such tokens; else they cost as input. */
  cacheWrite?: number;
  output: number;
}

export interface Price extends Rates {
  /** The prices of a call whose whole prompt has more tokens than `above`. */
  long?: Rates & { above: number };
  source: string;
  date: string;
}

/** The cases of a key in a case folder, and the meta of each packet. */
export function readCases(cases: string, key: Record<string, KeyCase>) {
  const read = <T>(path: string) => JSON.parse(readFileSync(join(cases, path), "utf8")) as T;
  const manifest = read<Manifest>("manifest.json");
  const ids = Object.keys(key);
  const metas = new Map(
    ids.map((id) => {
      if (!manifest.packets[id]) throw new SafeError(`the key case ${id} is not in the case set`);
      return [id, read<PacketMeta>(join(id, "packet.meta.json"))];
    }),
  );
  return { manifest, ids, metas };
}

/**
 * What a row says: its answer, parsed again from the stored raw answer so that a score never depends on an old parse,
 * and whether JEV was unsure of it.
 */
export function readCase(run: RunFile, row: CaseRow | undefined, meta: PacketMeta) {
  const answered = row?.raw != null && !["call_error", "timeout", "extra_iteration", "wrong_version"].includes(row.error ?? "");
  const parsed = !answered ? { error: row?.error ?? "missing" } : run.settings.route === "jev" ? jevAnswer(row.raw!, meta.steps) : parseAnswer(row.raw!, meta);
  return { parsed, unsure: "unsure" in parsed ? (parsed.unsure as boolean) : undefined };
}

interface Rate {
  right: number;
  n: number;
}

const rateOf = (): Rate => ({ right: 0, n: 0 });
const answerOf = (row: CaseRow | undefined): Answer | null => (row && !row.error ? row.parsed : null);
const count = (to: Record<string, number>, key: string) => (to[key] = (to[key] ?? 0) + 1);
/** A reasoning level makes another setup of the same model. */
export const nameOf = ({ model, effort }: { model: string; effort: string | null }) => (effort ? `${model} (${effort})` : model);
const tally = (rate: Rate, right: boolean) => {
  rate.n++;
  if (right) rate.right++;
};

/** The ids of the cases for which the Fable row took much more input than the Opus row: to look at, not a failure. */
function largeFablePrompts(runs: RunFile[]): string[] | null {
  const fable = runs.find((r) => r.settings.model.includes("fable"));
  const opus = runs.find((r) => r.settings.model.includes("opus"));
  if (!fable || !opus) return null;
  return Object.keys(fable.cases).filter((id) => (fable.cases[id]!.tokens?.prompt ?? 0) > 1.5 * (opus.cases[id]?.tokens?.prompt ?? Infinity));
}

/** Two key runs on the same cases, compared question by question; the step only where both say broken. */
export function compareRuns(a: RunFile, b: RunFile) {
  if (a.promptSha256 !== b.promptSha256) throw new SafeError("the two runs have another prompt");
  if (a.caseSetSha256 !== b.caseSetSha256) throw new SafeError("the two runs have another case set");
  let goals = 0;
  let follows = 0;
  let boths = 0;
  const ids = [...new Set([...Object.keys(a.cases), ...Object.keys(b.cases)])];
  const cases = Object.fromEntries(
    ids.map((id) => {
      const [x, y] = [answerOf(a.cases[id]), answerOf(b.cases[id])];
      const goal = !!x && !!y && x.goal === y.goal;
      const follow = !!x && !!y && x.follow === y.follow;
      if (goal) goals++;
      if (follow) follows++;
      if (goal && follow) boths++;
      const step = follow && (x.follow !== "broken" || x.problem?.step === y.problem?.step);
      return [id, { agreed: goal && follow && step, a: x ?? a.cases[id]?.error ?? "missing", b: y ?? b.cases[id]?.error ?? "missing" }];
    }),
  );
  const agreed = Object.values(cases).filter((c) => c.agreed).length;
  const of = (n: number) => ({ agreed: n, rate: n / ids.length });
  return { a: a.settings.model, b: b.settings.model, total: ids.length, agreed, rate: agreed / ids.length, goal: of(goals), follow: of(follows), both: of(boths), largeFablePrompts: largeFablePrompts([a, b]), cases };
}

/** The list price of one call: the length of its prompt chooses the row of the price. */
export function costOf(tokens: { prompt: number; completion: number; cacheRead: number; cacheCreation?: number }, price: Price | undefined) {
  if (!price) return null;
  const { prompt, completion, cacheRead, cacheCreation = 0 } = tokens;
  const rates = price.long && prompt > price.long.above ? price.long : price;
  const input = (prompt - cacheRead - cacheCreation) * rates.input + cacheCreation * (rates.cacheWrite ?? rates.input);
  return (input + cacheRead * (rates.cachedInput ?? rates.input) + completion * rates.output) / 1e6;
}

/**
 * The prices of a caller without a prompt cache: for a model with a price for a cache write, each input token costs as
 * input, a written one and a read one too.
 */
export const withoutCache = (prices: Record<string, Price>): Record<string, Price> =>
  Object.fromEntries(
    Object.entries(prices).map(([model, price]) => {
      if (price.cacheWrite === undefined) return [model, price];
      const { cacheWrite: _, cachedInput: __, long, ...plain } = price;
      return [model, { ...plain, ...(long && { long: { ...long, cacheWrite: undefined, cachedInput: undefined } }) }];
    }),
  );

/** A model passes with this share of the cases right in both questions, */
export const GATE = 0.8;
/** and of those, one at most this far below the best is as good as the best. */
export const WINDOW = 0.05;

export interface Contender {
  name: string;
  route: string;
  /** The share of cases right in both questions: of the first run, and the mean over all runs. */
  first: number;
  rate: number;
  cost: number | null;
}

/** A model of the FPT provider: a contestant of another maker, outside the choice among the GPT models. */
export const fromFpt = (model: string) => model.startsWith("fpt/");

/** A GPT model, the only kind that the choice and the combinations take. */
export const isGpt = (route: string, model: string) => route === "gateway" && !fromFpt(model);

/**
 * The choice rule, over the GPT models only: each model below the gate is dropped; of the rest, the cheapest one close to
 * the best is chosen. The second round takes the best two of the first runs, also when none reaches the gate, the
 * cheaper one on a tie.
 */
export function choose(models: Contender[]) {
  // Rates are fractions of whole cases, so a rate on a bound can miss it by a rounding error.
  const reaches = (rate: number, bound: number) => rate >= bound - 1e-9;
  const cheaper = (a: Contender, b: Contender) => (a.cost ?? Infinity) - (b.cost ?? Infinity) || 0;
  const gpt = models.filter((m) => isGpt(m.route, m.name));
  const passing = gpt.filter((m) => reaches(m.rate, GATE));
  const best = Math.max(0, ...gpt.map((m) => m.rate));
  const [winner] = passing.filter((m) => reaches(m.rate, best - WINDOW)).sort((a, b) => cheaper(a, b) || b.rate - a.rate);
  const roundTwo = [...gpt].sort((a, b) => b.first - a.first || cheaper(a, b));
  return { passing: passing.map((m) => m.name), winner: winner?.name ?? null, roundTwo: roundTwo.slice(0, 2).map((m) => m.name), best };
}

/** What one run of a model got right, and what a case of it cost. */
export interface RunNumbers {
  goal: Rate;
  follow: Rate;
  both: Rate;
  costPerCase: number | null;
  secondsPerCase: number;
  /** Of the cases that the key calls broken, the ones that the answer calls broken. */
  caught: Rate;
  /** Of the cases that the key calls full, the ones that the answer calls broken. */
  alarm: Rate;
}

/** A model over its runs, as shares of the cases; `best` is the rate of the best GPT model. */
export interface ModelRow {
  name: string;
  route: string;
  runs: number;
  /** Both questions right: the mean of the runs, the lowest and the highest run, and the first one. */
  both: number;
  low: number;
  high: number;
  first: number;
  goal: number;
  follow: number;
  costPerCase: number | null;
  secondsPerCase: number;
  /** Whether the mean passes the gate, and is at most 5 points below the best GPT model. */
  passes: boolean;
  close: boolean;
  /** The share of the cases that went on to a GPT model; null for a model alone. */
  sent: number | null;
  /** The cases of all runs together. */
  caught: Rate;
  alarm: Rate;
}

const mean = (values: number[]) => values.reduce((n, v) => n + v, 0) / values.length;

export function modelRow(name: string, route: string, runs: RunNumbers[], best: number, sent: number | null = null): ModelRow {
  const share = ({ right, n }: Rate) => right / n;
  const both = runs.map((r) => share(r.both));
  const costs = runs.map((r) => r.costPerCase);
  const pooled = (of: (r: RunNumbers) => Rate) => runs.reduce((all, r) => ({ right: all.right + of(r).right, n: all.n + of(r).n }), rateOf());
  return {
    name,
    route,
    runs: runs.length,
    both: mean(both),
    low: Math.min(...both),
    high: Math.max(...both),
    first: both[0]!,
    goal: mean(runs.map((r) => share(r.goal))),
    follow: mean(runs.map((r) => share(r.follow))),
    costPerCase: costs.some((c) => c === null) ? null : mean(costs as number[]),
    secondsPerCase: mean(runs.map((r) => r.secondsPerCase)),
    passes: mean(both) >= GATE - 1e-9,
    close: mean(both) >= best - WINDOW - 1e-9,
    sent,
    caught: pooled((r) => r.caught),
    alarm: pooled((r) => r.alarm),
  };
}

export function scoreRuns(options: { key: Record<string, KeyCase>; runs: RunFile[]; graders?: [RunFile, RunFile]; cases: string; prices: Record<string, Price> }) {
  const { key, runs, cases } = options;
  const { manifest, ids, metas } = readCases(cases, key);
  const counts = <T extends string>(values: readonly T[], of: (k: KeyCase) => T) => Object.fromEntries(values.map((v) => [v, ids.filter((id) => of(key[id]!) === v).length])) as Record<T, number>;
  const rates = <T extends string>(values: readonly T[]) => Object.fromEntries(values.map((v) => [v, rateOf()])) as Record<T, Rate>;
  /** For each model and level, the two answers of each case in each of its runs. */
  const outcomes = new Map<string, string[][]>();

  const scored = runs.map((run) => {
    if (run.caseSetSha256 !== manifest.caseSet) throw new SafeError(`a run of ${run.settings.model} has another case set`);
    const marks = { goal: rateOf(), follow: rateOf(), both: rateOf(), step: rateOf(), evidence: rateOf(), alarm: rateOf() };
    const byGoal = rates(GOALS);
    const byFollow = rates(FOLLOWS);
    /** What the model gave instead of the key, question by question. */
    const goalGave: Record<string, number> = {};
    const followGave: Record<string, number> = {};
    const failures: Record<string, number> = {};
    const results = ids.map((id) => {
      const { parsed } = readCase(run, run.cases[id], metas.get(id)!);
      const answer = "answer" in parsed ? parsed.answer : null;
      const failure = "error" in parsed ? parsed.error : null;
      if (failure) count(failures, failure);
      const { goal, follow, problem } = key[id]!;
      for (const rate of [marks.goal, byGoal[goal]]) tally(rate, answer?.goal === goal);
      for (const rate of [marks.follow, byFollow[follow]]) tally(rate, answer?.follow === follow);
      tally(marks.both, answer?.goal === goal && answer.follow === follow);
      if (follow === "full") tally(marks.alarm, answer?.follow === "broken");
      if (answer?.goal !== goal) count(goalGave, `${goal} → ${answer?.goal ?? failure!}`);
      if (answer?.follow !== follow) count(followGave, `${follow} → ${answer?.follow ?? failure!}`);
      // The step is scored where the key says broken: an answer that does not say broken has none.
      if (follow === "broken") tally(marks.step, answer?.follow === "broken" && [problem].flat().includes(answer.problem?.step ?? "none"));
      if (answer) {
        marks.evidence.right += answer.evidence.length;
        marks.evidence.n += answer.evidenceCited;
      }
      return answer ? `${answer.goal}/${answer.follow}` : `failed: ${failure}`;
    });
    const name = nameOf(run.settings);
    outcomes.set(name, [...(outcomes.get(name) ?? []), results]);
    const rows = Object.values(run.cases);
    const times = rows.map((r) => r.wallMs).filter((t) => t !== null).sort((a, b) => a - b);
    const middle = (times.length - 1) / 2;
    const sum = (field: keyof Tokens) => rows.reduce((n, r) => n + (r.tokens?.[field] ?? 0), 0);
    const tokens = { prompt: sum("prompt"), completion: sum("completion"), reasoning: rows.some((r) => r.tokens && r.tokens.reasoning !== null) ? sum("reasoning") : null, cacheRead: sum("cacheRead"), cacheCreation: sum("cacheCreation") };
    const { model, route, effort, run: n } = run.settings;
    return {
      model,
      route,
      effort,
      run: n,
      ...marks,
      byGoal,
      byFollow,
      goalGave,
      followGave,
      failures,
      wallMs: times.length ? { median: (times[Math.floor(middle)]! + times[Math.ceil(middle)]!) / 2, max: times.at(-1)! } : null,
      tokens,
      // Call by call: the price of a call can depend on the length of its prompt.
      cost: options.prices[model] ? rows.reduce((n, r) => n + (r.tokens ? costOf(r.tokens, options.prices[model])! : 0), 0) : null,
      secondsPerCase: mean(ids.map((id) => (run.cases[id]?.wallMs ?? 0) / 1000)),
      otherIterations: route === "claude-code" ? rows.filter((r) => r.error === "extra_iteration" || otherIteration(r.iterationTypes)).length : null,
    };
  });

  const stability = Object.fromEntries(
    [...outcomes].filter(([, all]) => all.length > 1).map(([name, all]) => [name, { same: ids.filter((_, i) => all.every((r) => r[i] === all[0]![i])).length, n: ids.length }]),
  );
  // How often the two graders agree, question by question: no model can be expected to pass that.
  let graders: Record<"goal" | "follow" | "both", Rate> | undefined;
  if (options.graders) {
    if (options.graders.some((r) => r.caseSetSha256 !== manifest.caseSet)) throw new SafeError("a grader run has another case set");
    const { goal, follow, both } = compareRuns(...options.graders);
    const of = ({ agreed }: { agreed: number }) => ({ right: agreed, n: ids.length });
    graders = { goal: of(goal), follow: of(follow), both: of(both) };
  }
  const names = [...new Set(scored.map(nameOf))];
  const ofName = (name: string) => scored.filter((r) => nameOf(r) === name).sort((a, b) => a.run - b.run);
  const numbers = (name: string) => ofName(name).map((r) => ({ goal: r.goal, follow: r.follow, both: r.both, costPerCase: r.cost === null ? null : r.cost / ids.length, secondsPerCase: r.secondsPerCase, caught: r.byFollow.broken, alarm: r.alarm }));
  const rowsOf = (best: number) => names.map((name) => modelRow(name, ofName(name)[0]!.route, numbers(name), best));
  const choice = choose(rowsOf(0).map((m) => ({ name: m.name, route: m.route, first: m.first, rate: m.both, cost: m.costPerCase })));
  return { n: ids.length, keyGoals: counts(GOALS, (k) => k.goal), keyFollows: counts(FOLLOWS, (k) => k.follow), runs: scored, stability, graders, choice, models: rowsOf(choice.best) };
}

/**
 * What stands next to the Claude contestants: the price of a case for each grader, and how often each contestant says the
 * same as the Opus grader on both questions. Null when no Claude model is a contestant.
 */
export function againstGraders(o: { key: Record<string, KeyCase>; runs: RunFile[]; graders: RunFile[]; cases: string; prices: Record<string, Price> }) {
  const contestants = o.runs.filter((r) => r.settings.route === "claude-code" && r.settings.run === 1);
  if (!contestants.length) return null;
  const opus = o.graders.find((r) => r.settings.model.includes("opus"));
  if (!opus) throw new SafeError("no grader run of an Opus model to compare the Claude contestants with");
  const scored = scoreRuns({ key: o.key, runs: [opus, ...o.graders.filter((r) => r !== opus)], cases: o.cases, prices: o.prices });
  return {
    opus: opus.settings.model,
    graders: scored.runs.map((r) => ({ model: r.model, effort: r.effort, costPerCase: r.cost === null ? null : r.cost / scored.n })),
    agreement: Object.fromEntries(contestants.map((r) => { const { both } = compareRuns(r, opus); return [nameOf(r.settings), { right: both.agreed, n: scored.n }]; })) as Record<string, Rate>,
  };
}

export interface ExpectedRun {
  model: string;
  run: number;
}

/**
 * The rows with an answer or a named failure that stays. A later run calls a failed call again, so it is not final, but
 * a failed call of jev stays: it counts as wrong.
 */
const finalRows = (run: RunFile) => Object.values(run.cases).filter((r) => r.done && (r.error !== "call_error" || run.settings.route === "jev") && r.error !== "extra_iteration").length;

/**
 * Which of the expected runs are there and complete, and whether a table may compare them. The plan has two sets of runs:
 * every model once, and more runs for some models. A table compares nothing while an expected run is missing or
 * incomplete, or when the repeated models do not have the same runs: models are not compared on unequal sets of runs.
 */
export function checkRuns(files: RunFile[], expected: ExpectedRun[], cases: number) {
  // The model of an expected run is the name that the table shows: with the reasoning level, when one was set.
  const nameOfRun = ({ model, run }: ExpectedRun) => `${model} run ${run}`;
  const nameOfFile = ({ settings }: RunFile) => nameOfRun({ model: nameOf(settings), run: settings.run });
  const byName = new Map<string, RunFile[]>();
  for (const file of files) byName.set(nameOfFile(file), [...(byName.get(nameOfFile(file)) ?? []), file]);
  const open: string[] = [];
  const lines = expected.map((pair) => {
    const name = nameOfRun(pair);
    const file = byName.get(name)?.[0];
    const done = file ? finalRows(file) : 0;
    const complete = !!file && !file.stop && done === cases;
    if (!complete) open.push(name);
    const state = !file ? "missing" : complete ? "complete" : `incomplete, ${done} of ${cases} cases with a final answer`;
    return `${name}: ${state}${file?.stop ? `, stop: ${file.stop}` : ""}`;
  });
  const wanted = new Set(expected.map(nameOfRun));
  for (const name of byName.keys()) if (!wanted.has(name)) lines.push(`${name}: not expected, not in the table`);

  const sets = new Map<string, Set<number>>();
  for (const { model, run } of expected) sets.set(model, (sets.get(model) ?? new Set()).add(run));
  // Every model has the first run, and the repeated models have one and the same set of runs.
  const first = Math.min(...expected.map((p) => p.run));
  const withoutFirst = [...sets.values()].some((s) => !s.has(first));
  const repeated = new Set([...sets.values()].filter((s) => s.size > 1).map((s) => [...s].sort((a, b) => a - b).join()));
  const twice = [...byName].filter(([name, all]) => wanted.has(name) && all.length > 1).map(([name]) => name);
  const refusal = twice.length
    ? `no table: two files hold ${twice.join(", ")}`
    : open.length
      ? `no table: missing or incomplete: ${open.join(", ")}`
      : withoutFirst || repeated.size > 1
        ? "no table: the expected runs are unequal sets: every model needs the first run, and the repeated models the same further runs"
        : null;
  return { lines, refusal, compared: refusal ? [] : expected.map((pair) => byName.get(nameOfRun(pair))![0]!) };
}

/** The 95 % Wilson interval of a rate. */
export function wilson(right: number, n: number): [number, number] {
  if (!n) return [0, 1];
  const z = 1.96;
  const p = right / n;
  const scale = 1 + (z * z) / n;
  const centre = (p + (z * z) / (2 * n)) / scale;
  const half = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / scale;
  return [Math.max(centre - half, 0), Math.min(centre + half, 1)];
}

const percent = (x: number) => Math.round(x * 100);

/** Rows as text with columns of one width; a row of one cell is a line of its own. */
const align = (rows: string[][]) => {
  const columns = Math.max(...rows.map((r) => r.length));
  const widths = Array.from({ length: columns }, (_, i) => Math.max(...rows.filter((r) => r.length > 1).map((r) => (r[i] ?? "").length)) + 2);
  return rows.map((r) => r.map((cell, i) => (r.length > 1 ? cell.padEnd(widths[i]!) : cell)).join("").trimEnd());
};

export function renderTable(
  score: ReturnType<typeof scoreRuns>,
  cascade: ModelRow | null = null,
  claude: {
    filters?: ModelRow[];
    against?: ReturnType<typeof againstGraders>;
    /** The same numbers at the prices without a cache write, shown next to each cost of a Claude model. */
    dry?: { score: ReturnType<typeof scoreRuns>; filters: ModelRow[]; against: ReturnType<typeof againstGraders> };
  } = {},
): string {
  const rate = ({ right, n }: Rate) => (n ? `${right}/${n} ${percent(right / n)}% [${wilson(right, n).map(percent).join("-")}]` : "-");
  type Run = (typeof score.runs)[number];
  const row = (label: string, cell: (run: Run) => string) => [label, ...score.runs.map(cell)];
  const { graders } = score;
  const { dry } = claude;
  const also = (cost: number | null | undefined, digits: number) => (cost == null ? "" : ` (no cache write ${cost.toFixed(digits)})`);
  const dryRows = [...(dry?.score.models ?? []), ...(dry?.filters ?? [])];
  const dryCost = (m: ModelRow) => (m.route === "claude-code" || m.route === "filter" ? dryRows.find((d) => d.name === m.name)?.costPerCase : null);
  /** A row of a whole question, with how often the two graders agree on it in a last column. */
  const whole = (question: "goal" | "follow" | "both") => [...row(`${question} right (${score.n})`, (r) => rate(r[question])), ...(graders ? [rate(graders[question])] : [])];
  const rows = [
    [...row("", (r) => `${nameOf(r)} run ${r.run}`), ...(graders ? ["the two graders agree"] : [])],
    whole("goal"),
    whole("follow"),
    whole("both"),
    ["Goal, by the goal of the key (cases)"],
    ...GOALS.map((g) => row(`${g} (${score.keyGoals[g]})`, (r) => rate(r.byGoal[g]))),
    ["Follow, by the follow of the key (cases)"],
    ...FOLLOWS.map((f) => row(`${f} (${score.keyFollows[f]})`, (r) => rate(r.byFollow[f]))),
    row("right step, where the key says broken", (r) => rate(r.step)),
    // The cited ids are not independent samples, so this rate has no interval.
    row("valid evidence ids", (r) => (r.evidence.n ? `${r.evidence.right}/${r.evidence.n}` : "-")),
    row("failed answers", (r) => Object.entries(r.failures).map(([name, n]) => `${name} ${n}`).join(", ") || "none"),
    row("calls not made in one pass", (r) => String(r.otherIterations ?? "-")),
    row("stable results", (r) => (score.stability[nameOf(r)] ? `${score.stability[nameOf(r)]!.same}/${score.stability[nameOf(r)]!.n}` : "-")),
    row("time median / max, s", (r) => (r.wallMs ? `${(r.wallMs.median / 1000).toFixed(1)} / ${(r.wallMs.max / 1000).toFixed(1)}` : "-")),
    row("tokens in / out / reasoning", (r) => `${r.tokens.prompt} / ${r.tokens.completion} / ${r.tokens.reasoning ?? "-"}`),
    row("cost, USD", (r) => (r.cost === null ? "no list price" : `${r.cost.toFixed(4)}${r.route === "claude-code" ? also(dry?.score.runs[score.runs.indexOf(r)]?.cost, 4) : ""}`)),
  ];
  const lines = align(rows);
  const share = (x: number) => `${(x * 100).toFixed(1)}%`;
  const ofModel = (m: ModelRow) => [
    m.name,
    String(m.runs),
    share(m.both),
    `${(m.low * 100).toFixed(1)}-${share(m.high)}`,
    share(m.first),
    share(m.goal),
    share(m.follow),
    m.passes ? "yes" : "no",
    m.close ? "yes" : "no",
    m.costPerCase === null ? "-" : `${m.costPerCase.toFixed(5)}${also(dryCost(m), 5)}`,
    m.secondsPerCase.toFixed(1),
    m.sent === null ? "-" : `${percent(m.sent)}%`,
    `${m.caught.right}/${m.caught.n}`,
    `${m.alarm.right}/${m.alarm.n}`,
  ];
  const group = (title: string, rows: ModelRow[]) => (rows.length ? [[title], ...rows.map(ofModel)] : []);
  const outside = [...score.models.filter((m) => m.route === "jev"), ...(cascade ? [cascade] : [])];
  const models = align([
    ["model, over its runs", "runs", "both right", "lowest-highest", "run 1", "goal", "follow", `${percent(GATE)} % gate`, `within ${percent(WINDOW)} of best GPT`, "USD/case", "s/case", "sent on", "broken caught", "good called broken"],
    ...score.models.filter((m) => m.route === "gateway").map(ofModel),
    ...group("Claude (contestant, not in the automatic choice):", score.models.filter((m) => m.route === "claude-code")),
    ...group("outside the choice (information only; the Human decides on JEV):", outside),
    ...group("first model, then the second where the first does not say goal yes and follow full:", claude.filters ?? []),
  ]);
  const { against } = claude;
  const cost = (x: number | null) => (x === null ? "no list price" : x.toFixed(5));
  const next_to = against
    ? [
        `list price per case of the graders, USD: ${against.graders.map((g, i) => `${g.model} ${cost(g.costPerCase)}${also(dry?.against?.graders[i]?.costPerCase, 5)}`).join(", ")}.`,
        `same as ${against.opus} on both questions: ${Object.entries(against.agreement).map(([name, r]) => `${name}: ${r.right}/${r.n}`).join(", ")}.`,
      ]
    : [];
  const { winner, roundTwo } = score.choice;
  const choice = winner ? `Choice (GPT models only): ${winner}, the cheapest model that passes and is at most ${percent(WINDOW)} points below the best in both right.` : `Choice (GPT models only): no model passes the gate of ${percent(GATE)} %.`;
  const next = `Round 2, from the first runs of the GPT models: ${roundTwo.join(", ") || "none"}.`;
  return [`N = ${score.n} cases, one case = ${(100 / score.n).toFixed(1)} points. In brackets after a rate: the 95 % Wilson interval.`, ...lines, "", ...models, ...next_to, choice, next].join("\n");
}

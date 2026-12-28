/**
 * What JEV and a GPT model give together, from stored answers only: no model call. JEV and each GPT model alone, the
 * cascade that sends to the best GPT model only the cases that JEV does not call clean and sure, and how often the two
 * are right when they agree and when they differ, question by question.
 */

import { SafeError } from "./inventory.js";
import { QUESTIONS, type Question } from "./key.js";
import type { RunFile } from "./run.js";
import { checkRuns, costOf, isGpt, modelRow, nameOf, readCase, readCases, type KeyCase, type ModelRow, type Price } from "./score.js";

interface Said {
  goal: string | null;
  follow: string | null;
  step: boolean;
  /** JEV only: the case goes to the stronger model. */
  sendOn: boolean;
  seconds: number;
  cost: number | null;
}

interface Column {
  name: string;
  said: Said[];
}

const mean = (values: (number | null)[]) => (values.some((v) => v === null) ? null : values.reduce<number>((a, v) => a + v!, 0) / values.length);

/**
 * The cascade from the jev run and the first run of each GPT model: its row of the model table and what `combine` says
 * about it, or null without both kinds of run. Once round 2 has run, the only GPT model of the cascade is the one that
 * the choice names. `best` is the rate of the best GPT model.
 */
export function cascadeOf(o: { key: Record<string, KeyCase>; cases: string; runs: RunFile[]; prices: Record<string, Price> }, choice: { best: number; winner: string | null }) {
  const first = new Map<string, RunFile>();
  for (const run of [...o.runs].sort((a, b) => b.settings.run - a.settings.run)) first.set(nameOf(run.settings), run);
  const jev = [...first.values()].find((r) => r.settings.route === "jev");
  let gpt = [...first.values()].filter((r) => isGpt(r.settings.route, r.settings.model));
  if (choice.winner && o.runs.some((r) => r.settings.route !== "jev" && r.settings.run > 1)) gpt = gpt.filter((r) => nameOf(r.settings) === choice.winner);
  if (!jev || !gpt.length) return null;
  const combined = combine({ ...o, runs: [jev, ...gpt] });
  const { cascade } = combined;
  const row: ModelRow = modelRow(`${jev.settings.model} first, then ${cascade.best}`, "cascade", [cascade], choice.best, cascade.sent.n / cascade.sent.of);
  return { row, combined };
}

/** The answers of each run over the cases of the key, and what a list of answers scores. */
function answers(o: { key: Record<string, KeyCase>; cases: string; runs: RunFile[]; prices: Record<string, Price> }) {
  const { ids, metas, manifest } = readCases(o.cases, o.key);
  if (o.runs.some((r) => r.caseSetSha256 !== manifest.caseSet)) throw new SafeError("a run has another case set");
  // Each model is compared on the same complete set of cases.
  const check = checkRuns(o.runs, o.runs.map((r) => ({ model: nameOf(r.settings), run: r.settings.run })), ids.length);
  if (check.refusal) throw new SafeError(check.refusal);

  const column = (run: RunFile): Column => ({
    name: nameOf(run.settings),
    said: ids.map((id) => {
      const row = run.cases[id];
      const { parsed, unsure } = readCase(run, row, metas.get(id)!);
      const answer = "answer" in parsed ? parsed.answer : null;
      return {
        goal: answer?.goal ?? null,
        follow: answer?.follow ?? null,
        step: answer?.follow === "broken" && [o.key[id]!.problem].flat().includes(answer.problem?.step ?? "none"),
        // A case with no usable answer is one that the stronger model reads.
        sendOn: !answer || answer.goal !== "yes" || answer.follow !== "full" || unsure === true,
        seconds: (row?.wallMs ?? 0) / 1000,
        // A named failure reported no usage, so it adds nothing to the price, as in the table of the runs.
        cost: row?.tokens || row?.error ? costOf(row.tokens ?? { prompt: 0, completion: 0, cacheRead: 0 }, o.prices[run.settings.model]) : null,
      };
    }),
  });

  const right = (said: Said, i: number, q: Question) => said[q] === o.key[ids[i]!]![q];
  const both = (said: Said, i: number) => right(said, i, "goal") && right(said, i, "follow");
  const keyed = (follow: string) => ids.map((_, i) => i).filter((i) => o.key[ids[i]!]!.follow === follow);
  const broken = keyed("broken");
  const full = keyed("full");
  const scores = (said: Said[]) => ({
    goal: { right: said.filter((s, i) => right(s, i, "goal")).length, n: ids.length },
    follow: { right: said.filter((s, i) => right(s, i, "follow")).length, n: ids.length },
    both: { right: said.filter(both).length, n: ids.length },
    step: { right: broken.filter((i) => said[i]!.step).length, n: broken.length },
    costPerCase: mean(said.map((s) => s.cost)),
    secondsPerCase: mean(said.map((s) => s.seconds))!,
    caught: { right: broken.filter((i) => said[i]!.follow === "broken").length, n: broken.length },
    alarm: { right: full.filter((i) => said[i]!.follow === "broken").length, n: full.length },
  });
  return { ids, column, right, both, scores };
}

/** The answer of the first model where it says that the case needs no second look, else the answer of the other one. */
const joined = (first: Column, then: Column) =>
  first.said.map((said, i): Said => {
    if (!said.sendOn) return said;
    const next = then.said[i]!;
    return { ...next, seconds: said.seconds + next.seconds, cost: said.cost === null || next.cost === null ? null : said.cost + next.cost };
  });

/**
 * A filter for each named pair of models: the first one reads each case, and the second one reads only the cases that the
 * first does not call done and done as the skill says, a failed one too. From stored answers: no model call.
 */
export function filtersOf(o: { key: Record<string, KeyCase>; cases: string; runs: RunFile[]; prices: Record<string, Price> }, pairs: [string, string][], best: number) {
  const runOf = (name: string) => {
    const run = o.runs.find((r) => r.settings.route !== "jev" && r.settings.run === 1 && nameOf(r.settings) === name);
    if (!run) throw new SafeError(`${name} is not a first run of a model in the table`);
    return run;
  };
  return pairs.map(([first, then]) => {
    const { ids, column, scores } = answers({ ...o, runs: [runOf(first), runOf(then)] });
    const from = column(runOf(first));
    const sent = { n: from.said.filter((s) => s.sendOn).length, of: ids.length };
    const made = scores(joined(from, column(runOf(then))));
    const row: ModelRow = modelRow(`${first} first, then ${then}`, "filter", [made], best, sent.n / sent.of);
    return { row, step: made.step, sent, first, then };
  });
}

export function combine(o: { key: Record<string, KeyCase>; cases: string; runs: RunFile[]; prices: Record<string, Price> }) {
  const jevRuns = o.runs.filter((r) => r.settings.route === "jev");
  const gptRuns = o.runs.filter((r) => isGpt(r.settings.route, r.settings.model));
  if (jevRuns.length !== 1 || !gptRuns.length) throw new SafeError("the combinations need one jev run and at least one GPT run");
  const { ids, column, right, both, scores } = answers(o);
  const jev = column(jevRuns[0]!);
  const gpt = gptRuns.map(column);

  const alone = [jev, ...gpt].map((c) => ({ name: c.name, ...scores(c.said) }));

  // The best GPT model: the most cases with both questions right, on a tie the cheaper one.
  const rank = (c: Column) => [c.said.filter(both).length, mean(c.said.map((s) => s.cost)) ?? Infinity] as const;
  const best = [...gpt].sort((x, y) => rank(y)[0] - rank(x)[0] || rank(x)[1] - rank(y)[1])[0]!;
  const cascade = { best: best.name, ...scores(joined(jev, best)), sent: { n: jev.said.filter((s) => s.sendOn).length, of: ids.length } };

  const agreement = Object.fromEntries(
    QUESTIONS.map((q) => {
      const agree = ids.map((_, i) => i).filter((i) => jev.said[i]![q] !== null && jev.said[i]![q] === best.said[i]![q]);
      const differ = ids.map((_, i) => i).filter((i) => !agree.includes(i));
      return [
        q,
        {
          agree: { n: agree.length, right: agree.filter((i) => right(jev.said[i]!, i, q)).length },
          differ: { n: differ.length, jevRight: differ.filter((i) => right(jev.said[i]!, i, q)).length, gptRight: differ.filter((i) => right(best.said[i]!, i, q)).length },
        },
      ];
    }),
  ) as Record<Question, { agree: { n: number; right: number }; differ: { n: number; jevRight: number; gptRight: number } }>;

  return { n: ids.length, alone, cascade, agreement, note: `${ids.length} cases are few, and the rule of JEV was fixed before the first case and not tuned on them.` };
}

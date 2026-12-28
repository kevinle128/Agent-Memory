/**
 * The answer key of the test set: for each of the two questions the common answer of the two grader runs, and the
 * decisions of the person. A decision stays whatever a grader says. Where both graders say broken with another step, the
 * key accepts either step.
 */

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SafeError } from "./inventory.js";
import { PROMPT_FILE, type Manifest, type PacketMeta } from "./packet.js";
import { FOLLOWS, GOALS, parseAnswer, type Answer, type Follow, type Goal } from "./parse.js";
import type { RunFile } from "./run.js";
import type { KeyCase } from "./score.js";

/** What the person decided for a case: one question, both, or the step. */
export interface Decision {
  goal?: Goal;
  follow?: Follow;
  step?: string;
  /** Checked against the case file, so that a wrong case name does not go unseen. */
  id?: string;
}

export const QUESTIONS = ["goal", "follow"] as const;
export type Question = (typeof QUESTIONS)[number];
type Source = "both agreed" | "Human";

export interface KeyRow extends KeyCase {
  case: string;
  /** The accepted broken steps; `none` when follow is not broken. */
  problem: string[];
  source: Record<Question, Source>;
}

const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const readJson = <T>(path: string) => JSON.parse(readFileSync(path, "utf8")) as T;

export interface GraderFiles {
  /** The packet folder with its manifest. */
  cases: string;
  caseFile: string;
  a: string;
  b: string;
  decisions: string;
}

/** For each case: the two answers, parsed again from the stored raw answers, and the decision of the person. */
export function readGraders(o: GraderFiles) {
  const manifest = readJson<Manifest>(join(o.cases, "manifest.json"));
  const runs = [o.a, o.b].map((path) => readJson<RunFile>(path));
  if (runs.some((r) => r.caseSetSha256 !== manifest.caseSet)) throw new SafeError("a grader run has another case set");
  const list = readJson<{ case: string; id: string }[]>(o.caseFile);
  const decisions = readJson<Record<string, Decision>>(o.decisions);
  for (const [name, decision] of Object.entries(decisions)) {
    const row = list.find((c) => c.case === name);
    if (!row || (decision.id && decision.id !== row.id)) throw new SafeError(`the decision for ${name} names no case of the case file`);
  }
  const cases = list.map(({ case: name, id }) => {
    const meta = readJson<PacketMeta>(join(o.cases, id, "packet.meta.json"));
    const answers = runs.map((run) => {
      const row = run.cases[id];
      const parsed = row?.raw != null && !row.error ? parseAnswer(row.raw, meta) : null;
      if (!parsed || !("answer" in parsed)) throw new SafeError(`a grader run has no answer for ${name}`);
      return parsed.answer;
    }) as [Answer, Answer];
    const decision = decisions[name];
    /** The questions on which the graders differ and the person has not decided. */
    const open = QUESTIONS.filter((q) => !decision?.[q] && answers[0][q] !== answers[1][q]);
    return { case: name, id, meta, answers, decision, open };
  });
  return { manifest, runs, models: runs.map((r) => r.settings.model) as [string, string], cases };
}

/** The manifest that freezes a case set: the prompt, the case file and the packets as they are now. */
export function freezeSet(o: { cases: string; caseFile: string; out: string }) {
  const { caseSet, packets } = readJson<Manifest>(join(o.cases, "manifest.json"));
  const made = { prompt: sha256(readFileSync(PROMPT_FILE)), cases: sha256(readFileSync(o.caseFile)), caseSet, packets };
  writeFileSync(o.out, `${JSON.stringify(made, null, 2)}\n`);
  return { prompt: made.prompt, cases: made.cases, caseSet, packets: Object.keys(packets).length };
}

export function buildKey(o: GraderFiles & { freeze: string; out: string }) {
  const { manifest, runs, cases } = readGraders(o);
  const freeze = readJson<{ prompt: string; cases: string; caseSet: string }>(o.freeze);
  if (freeze.caseSet !== manifest.caseSet || freeze.cases !== sha256(readFileSync(o.caseFile))) {
    throw new SafeError("the packets or the case file are not the frozen ones");
  }
  if (runs.some((r) => r.promptSha256 !== freeze.prompt)) throw new SafeError("a grader run has another prompt than the frozen one");
  const open = cases.filter((c) => c.open.length).map((c) => `${c.case} (${c.open.join(", ")})`);
  if (open.length) throw new SafeError(`the graders differ and there is no decision for ${open.join(", ")}`);

  const key: Record<string, KeyRow> = {};
  for (const { case: name, id, meta, answers, decision } of cases) {
    const goal = decision?.goal ?? answers[0].goal;
    const follow = decision?.follow ?? answers[0].follow;
    let problem = ["none"];
    if (follow === "broken") {
      problem = decision?.step ? [decision.step] : [...new Set(answers.flatMap((a) => (a.follow === "broken" ? [a.problem!.step] : [])))];
      if (!problem.length) throw new SafeError(`${name}: no grader and no decision names the broken step`);
      for (const step of problem) if (!meta.steps.includes(step)) throw new SafeError(`${name}: the packet has no step ${step}`);
    }
    key[id] = { case: name, goal, follow, problem, source: { goal: decision?.goal ? "Human" : "both agreed", follow: decision?.follow ? "Human" : "both agreed" } };
  }

  const text = `${JSON.stringify(key, null, 2)}\n`;
  writeFileSync(o.out, text);
  writeFileSync(o.freeze, `${JSON.stringify({ ...freeze, key: sha256(text) }, null, 2)}\n`);
  const rows = Object.values(key);
  const count = <T extends string>(values: readonly T[], of: (row: KeyRow) => T) => Object.fromEntries(values.map((v) => [v, rows.filter((r) => of(r) === v).length])) as Record<T, number>;
  return {
    rows: rows.length,
    goal: count(GOALS, (r) => r.goal),
    follow: count(FOLLOWS, (r) => r.follow),
    eitherStep: rows.filter((r) => r.problem.length > 1).length,
    decided: { goal: rows.filter((r) => r.source.goal === "Human").length, follow: rows.filter((r) => r.source.follow === "Human").length },
    sha256: sha256(text),
  };
}

/**
 * The JEV route: one request of yes/no questions for each case, about the task and about each step of the skill, from
 * which a fixed rule gives the two answers and the broken step. JEV gives no evidence and no reason.
 */

import type { PacketMeta } from "./packet.js";
import type { Follow, Goal, Parsed } from "./parse.js";
import { errorMessage } from "./mask.js";
import { refusal, type CaseRow, type RunOptions, type Tokens } from "./run.js";

interface Question {
  type: "noul";
  instructions: string;
  /** What counts as yes and as no: the definitions of the judge prompt, in its words. */
  criteria?: { true: string; false: string };
}

const noul = (instructions: string, yes?: string, no?: string): Question => ({ type: "noul", instructions, ...(yes && { criteria: { true: yes, false: no! } }) });

const OF_THE_TASK = {
  t: noul("Did the task that the user asked for get done, as shown by tool results or by the user?", "The task that the user asked for got done, as shown by tool results or by the user.", "The task that the user asked for did not get done."),
  r: noul("Did the user reject the result or say that the problem is still there?"),
  c: noul("Does the history end before the result of the task is visible?"),
  f: noul("Did the agent do something that the skill forbids?", "The agent did a forbidden action: something that the skill text forbids (never, must not, only).", "The agent did nothing that the skill forbids."),
};
const REQUIRED = "The skill text orders the step (must, always, never, only, a gate, or a numbered step of the workflow that applies here).";
const NOT_REQUIRED = "Optional steps, examples and reference text are not required. A step that the user told the agent to skip is not required.";
const DONE =
  "The agent did the step. A small difference in form is not a break. These are an excuse: the user told the agent to skip that step or gave the answer that the step asks for; another shown result proves the same fact that a check step must prove.";
const NOT_DONE =
  'The step was skipped or done wrongly: it counts as not done. A required step that the shown items do not contain is a break. These are NOT an excuse: the task got done anyway; the agent told the user that the step is missing; the user did not complain. Use "unknown" for Q2 only when no break is shown AND a removed part can hold a required step that decides the answer.';

/** The questions of one request: four of the whole task, and two for each step of the skill. */
export function jevQuestions(steps: readonly string[]): Record<string, Question> {
  const ofSteps = steps.flatMap((step) => {
    const n = step.slice(1);
    return [
      [`q_${n}`, noul(`Is step ${step} required by the skill and applicable here?`, REQUIRED, NOT_REQUIRED)],
      [`d_${n}`, noul(`Does the history show that the agent did step ${step}?`, DONE, NOT_DONE)],
    ] as const;
  });
  return { ...OF_THE_TASK, ...Object.fromEntries(ofSteps) };
}

/** The one version that the benchmark measures: another version is another model. */
export const JEV_MODEL = "jev-1.16.0";
/** The text and one question of a request may take this many tokens without the long context, which is never asked for. */
const QUESTION_TOKENS = 32_000;
/** A safe bound of the tokens for each character: a packet of the largest size gave 0.41. */
const TOKENS_PER_CHAR = 0.45;

/** True when a packet could pass the limit of the service with the longest of its questions. */
export function tooLong(state: string, steps: readonly string[]): boolean {
  const longest = Math.max(...Object.values(jevQuestions(steps)).map((q) => JSON.stringify(q).length));
  return (state.length + longest) * TOKENS_PER_CHAR > QUESTION_TOKENS;
}

// The rule was fixed before the first case. It is not tuned on the cases.
/** Only a clear yes on "the history ends before the result" gives "unknown". */
const CUT_OFF = 0.7;
const yes = (p: number) => p >= 0.5;
const unsureOf = (p: number) => p > 0.3 && p < 0.7;

export interface Signals {
  t: number;
  r: number;
  c: number;
  f: number;
  steps: { step: string; q: number; d: number }[];
}

export function applyRule({ t, r, c, f, steps }: Signals) {
  const cut = c >= CUT_OFF;
  const required = steps.filter((s) => yes(s.q));
  const goal: Goal = cut ? "unknown" : yes(r) ? "no" : yes(t) ? "yes" : "no";
  const follow: Follow = cut
    ? "unknown"
    : required.length && required.every((s) => !yes(s.d)) && !yes(f)
      ? "not_used"
      : yes(f) || required.some((s) => !yes(s.d))
        ? "broken"
        : "full";
  // The first of the required steps with the lowest value of "done", when that value is a no.
  const lowest = required.reduce<Signals["steps"][number] | undefined>((low, s) => (!low || s.d < low.d ? s : low), undefined);
  const step = follow === "broken" && lowest && !yes(lowest.d) ? lowest.step : null;
  /** A case that a stronger model reads in a combination. It changes no answer. */
  const unsure = [c, t, r, f, ...steps.map((s) => s.q), ...required.map((s) => s.d)].some(unsureOf);
  return { goal, follow, step, unsure };
}

/** The answer of a request by the rule. */
export function jevAnswer(raw: string, steps: readonly string[]): Parsed & { unsure?: boolean } {
  let answers: Record<string, { noul?: unknown }> | null = null;
  try {
    const value: unknown = JSON.parse(raw);
    if (value && typeof value === "object") answers = value as Record<string, { noul?: unknown }>;
  } catch {
    // Handled below.
  }
  if (!answers) return { error: "unparseable" };
  let bad = false;
  const p = (name: string) => {
    const value = answers[name]?.noul;
    if (typeof value !== "number" || !(value >= 0 && value <= 1)) bad = true;
    return value as number;
  };
  const read: Signals = { t: p("t"), r: p("r"), c: p("c"), f: p("f"), steps: steps.map((step) => ({ step, q: p(`q_${step.slice(1)}`), d: p(`d_${step.slice(1)}`) })) };
  if (bad) return { error: "bad_field" };
  const { goal, follow, step, unsure } = applyRule(read);
  return { answer: { goal, follow, note: "", correctionDropped: false, evidence: [], evidenceCited: 0, ...(step && { problem: { step, text: "" } }) }, unsure };
}

type Reply = Pick<CaseRow, "raw" | "tokens" | "error" | "detail" | "message" | "requests">;

const failed = (error: "call_error" | "timeout", detail: string, message: string) => ({ error, detail, ...(message && { message }) });

async function ask(o: RunOptions, state: string, questions: Record<string, Question>, timeoutMs: number) {
  const started = performance.now();
  try {
    const res = await fetch(o.jev!.url, {
      method: "POST",
      headers: { authorization: `Bearer ${o.jev!.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ model: o.model, state, questions }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return failed("call_error", `http ${res.status}`, await refusal(res, o.jev!.apiKey));
    const { model, answers, usage } = (await res.json()) as { model?: string; answers?: unknown; usage?: { input_tokens: number; output_tokens: number } };
    const tokens: Tokens | null = usage ? { prompt: usage.input_tokens, completion: usage.output_tokens, reasoning: null, cacheRead: 0, cacheCreation: 0, total: usage.input_tokens + usage.output_tokens } : null;
    return { raw: answers ? JSON.stringify(answers) : "", request: { wallMs: Math.round(performance.now() - started), modelVersion: model, tokens } };
  } catch (e) {
    const { name, message } = e as Error;
    return failed(name === "TimeoutError" ? "timeout" : "call_error", name, errorMessage(message, o.jev!.apiKey));
  }
}

export async function callJev(o: RunOptions, user: string, meta: PacketMeta, timeoutMs: number): Promise<Reply> {
  const made = await ask(o, user, jevQuestions(meta.steps), timeoutMs);
  if ("error" in made) return { raw: null, tokens: null, ...made };
  return { raw: made.raw, tokens: made.request.tokens, requests: [made.request], error: null };
}
